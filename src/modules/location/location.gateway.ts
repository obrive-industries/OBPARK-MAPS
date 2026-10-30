import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Logger, ValidationPipe, UsePipes } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import * as jwt from 'jsonwebtoken';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RedisService } from '../../redis/redis.service';
import { LocationPingDto } from './dto/location-ping.dto';
import {
  JOB_LOCATION_UPDATE_EVENT,
  CrewLocationBroadcastDto,
} from '../tracking/dto/crew-location-broadcast.dto';

/**
 * LocationGateway — Module 4: Location Ingestion Gateway
 *
 * Real-time GPS Telemetry Ingestion Gateway for drivers and crew.
 * Listens on WebSocket namespace: `/location`
 *
 * Responsibilities:
 * 1. Validates connection authentication via internal JWT token (handshake auth or authorization header)
 *    with a fallback to query parameter `crewId` for development testing.
 * 2. Ingests high-frequency GPS telemetry via `crew:location_ping`.
 * 3. Validates geographic coordinates before persisting.
 * 4. Updates Redis GEO index (`crew:geo:locations`) with longitude-first coordinate ordering.
 * 5. Refreshes the 15-second heartbeat key (`crew:heartbeat:<crewId>`).
 * 6. Bridges location updates to `TrackingGateway` via in-process `job.location_update` events when `jobId` is set.
 * 7. Handles graceful offline events (`crew:go_offline`) and connection drops safely
 *    without prematurely deleting an active crew member with multiple sockets.
 */
@WebSocketGateway({
  namespace: '/location',
  cors: {
    origin: '*',
    credentials: true,
  },
})
export class LocationGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(LocationGateway.name);

  // Maps crewId -> Set of active socket IDs (supports multiple tabs / reconnection grace)
  private readonly crewSockets = new Map<string, Set<string>>();
  // Reverse lookup: socketId -> crewId
  private readonly socketCrewMap = new Map<string, string>();

  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
    private readonly eventEmitter?: EventEmitter2,
  ) {}

  afterInit() {
    this.logger.log('LocationGateway initialized on namespace: /location');
  }

  // =========================================================================
  // CONNECTION LIFECYCLE
  // =========================================================================

  handleConnection(client: Socket) {
    const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
    let authenticatedCrewId: string | null = null;

    // 1. Try JWT token in handshake auth or Authorization header
    const token =
      (client.handshake.auth?.token as string | undefined) ||
      this.extractBearerToken(client.handshake.headers['authorization']);

    if (token && secret) {
      try {
        const decoded = jwt.verify(token, secret, {
          algorithms: ['HS256'],
        }) as Record<string, any>;
        authenticatedCrewId =
          decoded.crewId || decoded.sub || decoded.userId || null;
      } catch (err) {
        this.logger.warn(
          `JWT verification failed for socket ${client.id}: ${(err as Error).message}`,
        );
      }
    }

    // 2. Development / Simulator fallback: accept query param ?crewId=... only when not in production
    if (!authenticatedCrewId && process.env.NODE_ENV !== 'production') {
      const queryCrewId = client.handshake.query?.crewId as string | undefined;
      if (queryCrewId && typeof queryCrewId === 'string' && queryCrewId.trim()) {
        authenticatedCrewId = queryCrewId.trim();
        this.logger.debug(
          `Socket ${client.id} authenticated via query parameter crewId: ${authenticatedCrewId}`,
        );
      }
    }

    // 3. Reject if no valid identity could be established
    if (!authenticatedCrewId) {
      this.logger.warn(
        `Connection rejected: no valid credentials for socket ${client.id}`,
      );
      if (typeof client.emit === 'function') {
        client.emit('location:error', {
          message: 'Unauthorized: missing or invalid credentials',
        });
      }
      client.disconnect(true);
      return;
    }

    // 4. Attach identity to socket session & track active connection
    client.data.crewId = authenticatedCrewId;
    client.data.authenticated = true;
    this.trackCrewSocket(authenticatedCrewId, client.id);

    this.logger.log(
      `Crew member connected  | crewId: ${authenticatedCrewId} | socketId: ${client.id}`,
    );
  }

  handleDisconnect(client: Socket) {
    const crewId =
      client.data?.crewId || this.socketCrewMap.get(client.id);

    if (crewId) {
      this.socketCrewMap.delete(client.id);
      const sockets = this.crewSockets.get(crewId);
      if (sockets) {
        sockets.delete(client.id);
        if (sockets.size === 0) {
          this.crewSockets.delete(crewId);
          this.logger.log(
            `Crew ${crewId} disconnected (all sockets closed). Heartbeat TTL (15s) will expire naturally.`,
          );
        } else {
          this.logger.log(
            `Crew ${crewId} socket ${client.id} disconnected (${sockets.size} active socket(s) remaining).`,
          );
        }
      }
    }
  }

  // =========================================================================
  // EVENT: crew:location_ping
  // =========================================================================

  @SubscribeMessage('crew:location_ping')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async handleLocationPing(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: LocationPingDto,
  ) {
    if (!dto || typeof dto !== 'object') {
      if (typeof client.emit === 'function') {
        client.emit('location:error', { message: 'Invalid payload: expected JSON object' });
      }
      return { status: 'error:invalid_payload', serverTimestamp: Date.now() };
    }

    const crewId =
      client.data?.crewId ||
      dto.crewId ||
      this.socketCrewMap.get(client.id);

    // Identity check — crewId in payload must match authenticated session identity
    if (client.data?.crewId && dto.crewId && dto.crewId !== client.data.crewId) {
      this.logger.warn(
        `Crew ID mismatch: session=${client.data.crewId}, payload=${dto.crewId}. Rejecting ping.`,
      );
      client.emit('location:error', {
        message: 'Crew identity mismatch between socket session and payload',
      });
      return { status: 'error:crew_id_mismatch', serverTimestamp: Date.now() };
    }

    const latitude = Number(dto.latitude);
    const longitude = Number(dto.longitude);

    if (
      !crewId ||
      isNaN(latitude) ||
      isNaN(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      client.emit('location:error', {
        message: 'Invalid coordinate or crew identity payload',
        received: { crewId, latitude, longitude },
      });
      return { status: 'error:invalid_coordinates', serverTimestamp: Date.now() };
    }

    this.trackCrewSocket(crewId, client.id);

    try {
      // 1. Updates Redis GEO (longitude first, latitude second) and sets 15-second TTL heartbeat
      await this.redisService.updateDriverLocation(crewId, latitude, longitude);

      // 2. Bridge: if on an active job, forward position to TrackingGateway room subscribers
      if (dto.jobId && this.eventEmitter) {
        const broadcast: CrewLocationBroadcastDto = {
          jobId: dto.jobId,
          crewId,
          latitude,
          longitude,
          heading: dto.heading,
          speed: dto.speed,
          timestamp: dto.timestamp || new Date().toISOString(),
        };
        this.eventEmitter.emit(JOB_LOCATION_UPDATE_EVENT, broadcast);
      }

      // 3. Emit matching simulator event
      client.emit('location:ack', {
        status: 'success',
        crewId,
        latitude,
        longitude,
        timestamp: dto.timestamp || new Date().toISOString(),
      });

      // 4. Return spec-compliant acknowledgment receipt for direct callback
      return { status: 'acknowledged', serverTimestamp: Date.now() };
    } catch (err) {
      this.logger.error(
        `Failed to update driver location for ${crewId}: ${(err as Error).message}`,
      );
      client.emit('location:error', {
        message: 'Failed to persist location update',
      });
      return { status: 'error:persistence_failed', serverTimestamp: Date.now() };
    }
  }

  // =========================================================================
  // EVENT: crew:go_offline
  // =========================================================================

  @SubscribeMessage('crew:go_offline')
  async handleGoOffline(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload?: { crewId?: string },
  ) {
    // Offline requests must only affect the identity bound to this socket.
    // Never trust a crewId supplied in the event payload.
    const crewId = client.data?.crewId || this.socketCrewMap.get(client.id);

    if (!crewId) {
      client.emit('location:error', {
        message: 'Unknown crew identity for offline request',
      });
      return { status: 'error:unauthenticated', crewId: '' };
    }

    try {
      await this.redisService.removeDriverLocation(crewId);
      this.logger.log(
        `Crew ${crewId} marked offline and removed from active geo index.`,
      );

      // Clean up connection maps
      const sockets = this.crewSockets.get(crewId);
      if (sockets) {
        for (const sId of sockets) {
          this.socketCrewMap.delete(sId);
        }
        this.crewSockets.delete(crewId);
      }

      client.emit('crew:offline_ack', {
        status: 'offline',
        crewId,
        timestamp: new Date().toISOString(),
      });

      return { status: 'offline', crewId };
    } catch (err) {
      this.logger.error(
        `Error going offline for ${crewId}: ${(err as Error).message}`,
      );
      return { status: 'error:offline_failed', crewId };
    }
  }

  private trackCrewSocket(crewId: string, socketId: string) {
    this.socketCrewMap.set(socketId, crewId);
    let sockets = this.crewSockets.get(crewId);
    if (!sockets) {
      sockets = new Set<string>();
      this.crewSockets.set(crewId, sockets);
    }
    sockets.add(socketId);
  }

  private extractBearerToken(authHeader?: string): string | null {
    if (!authHeader) return null;
    const parts = authHeader.split(' ');
    if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
      return parts[1];
    }
    return authHeader;
  }
}
