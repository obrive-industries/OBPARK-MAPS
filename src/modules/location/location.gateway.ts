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
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import * as jwt from 'jsonwebtoken';
import { RedisService } from '../../redis/redis.service';
import { LocationPingDto } from './dto/location-ping.dto';

/**
 * LocationGateway
 *
 * Real-time GPS Telemetry Ingestion Gateway for drivers and crew.
 * Listens on WebSocket namespace: `/location`
 *
 * Responsibilities:
 * 1. Validates connection authentication via internal JWT token (handshake auth or authorization header).
 * 2. Ingests high-frequency GPS telemetry via `crew:location_ping`.
 * 3. Validates geographic coordinates before persisting.
 * 4. Updates Redis GEO index (`crew:geo:locations`) with longitude-first coordinate ordering.
 * 5. Refreshes the 15-second heartbeat key (`crew:heartbeat:<crewId>`).
 * 6. Handles graceful offline events (`crew:go_offline`) and connection drops safely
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
  ) {}

  afterInit() {
    this.logger.log('LocationGateway initialized on namespace: /location');
  }

  handleConnection(client: Socket) {
    const token =
      client.handshake.auth?.token ||
      this.extractBearerToken(client.handshake.headers?.authorization);

    const secret = this.configService.get<string>('JWT_ACCESS_SECRET');

    if (token && secret) {
      try {
        const decoded = jwt.verify(token, secret, {
          algorithms: ['HS256'],
        }) as { sub?: string; crewId?: string; role?: string };

        const crewId = decoded.crewId || decoded.sub;
        if (crewId) {
          client.data.crewId = crewId;
          client.data.authenticated = true;
          this.logger.log(`Crew ${crewId} authenticated on socket ${client.id}`);
        }
      } catch (err) {
        this.logger.warn(`Socket authentication failed for ${client.id}: ${(err as Error).message}`);
        // If in production and invalid token, reject connection
        if (process.env.NODE_ENV === 'production') {
          client.disconnect(true);
          return;
        }
      }
    } else if (process.env.NODE_ENV === 'production') {
      this.logger.warn(`Unauthenticated connection rejected in production: ${client.id}`);
      client.disconnect(true);
      return;
    }

    this.logger.log(`Client connected to /location: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected from /location: ${client.id}`);
    const crewId = this.socketCrewMap.get(client.id);

    if (crewId) {
      this.socketCrewMap.delete(client.id);
      const sockets = this.crewSockets.get(crewId);
      if (sockets) {
        sockets.delete(client.id);
        if (sockets.size === 0) {
          this.crewSockets.delete(crewId);
          this.logger.log(`All connections closed for crew ${crewId}. Heartbeat TTL (15s) will expire naturally.`);
        }
      }
    }
  }

  /**
   * Handles incoming GPS location ping: `crew:location_ping`
   */
  @SubscribeMessage('crew:location_ping')
  async handleLocationPing(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: LocationPingDto | any,
  ) {
    if (!payload || typeof payload !== 'object') {
      client.emit('location:error', { message: 'Invalid payload: expected JSON object' });
      return;
    }

    const crewId =
      client.data?.crewId ||
      payload.crewId ||
      this.socketCrewMap.get(client.id);

    const latitude = Number(payload.latitude);
    const longitude = Number(payload.longitude);

    // Validate coordinates
    if (
      !crewId ||
      typeof crewId !== 'string' ||
      crewId.trim().length === 0 ||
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
      return;
    }

    // Track socket association
    this.trackCrewSocket(crewId, client.id);

    try {
      // Updates Redis GEO (longitude first, latitude second) and sets 15-second TTL heartbeat
      await this.redisService.updateDriverLocation(crewId, latitude, longitude);

      // Emit acknowledgment matching simulator expectation
      client.emit('location:ack', {
        status: 'success',
        crewId,
        latitude,
        longitude,
        timestamp: payload.timestamp || new Date().toISOString(),
      });
    } catch (err) {
      this.logger.error(`Failed to update driver location for ${crewId}: ${(err as Error).message}`);
      client.emit('location:error', { message: 'Failed to persist location update' });
    }
  }

  /**
   * Handles explicit offline request: `crew:go_offline`
   */
  @SubscribeMessage('crew:go_offline')
  async handleGoOffline(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload?: { crewId?: string },
  ) {
    const crewId =
      client.data?.crewId ||
      payload?.crewId ||
      this.socketCrewMap.get(client.id);

    if (!crewId) {
      client.emit('location:error', { message: 'Unknown crew identity for offline request' });
      return;
    }

    // Remove from Redis GEO index and delete heartbeat key immediately
    try {
      await this.redisService.removeDriverLocation(crewId);
      this.logger.log(`Crew ${crewId} marked offline and removed from active geo index.`);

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
    } catch (err) {
      this.logger.error(`Error going offline for ${crewId}: ${(err as Error).message}`);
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
