import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger, ValidationPipe, UsePipes } from '@nestjs/common';
import { Socket } from 'socket.io';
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
 * Namespace : /location
 * Port      : shared with HTTP on process.env.PORT (default 3002)
 *
 * Events handled:
 *   crew:location_ping  — ingest GPS telemetry into Redis GEO + refresh 15s heartbeat
 *   crew:go_offline     — explicitly remove crew from GEO index and delete heartbeat
 *
 * Authentication:
 *   Dev-mode only. The crew identity is trusted from socket.handshake.query.crewId.
 *   A missing or empty crewId causes the socket to be rejected immediately on connect.
 *
 * Redis cleanup on unexpected disconnect:
 *   NOT performed. The heartbeat key (crew:heartbeat:<crewId>) carries a 15-second TTL
 *   and expires naturally. The GEO entry is swept lazily by RedisService.findNearbyCrew().
 *   This avoids accidentally evicting a crew member who has already reconnected with a
 *   new socket before the old one has fully closed.
 */
@WebSocketGateway({
  namespace: '/location',
  cors: { origin: '*' },
})
export class LocationGateway
  implements OnGatewayConnection<Socket>, OnGatewayDisconnect<Socket>
{
  private readonly logger = new Logger(LocationGateway.name);

  constructor(
    private readonly redisService: RedisService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // =========================================================================
  // CONNECTION LIFECYCLE
  // =========================================================================

  /**
   * Called by Socket.io as soon as a client completes the handshake.
   *
   * Identity extraction (dev-mode):
   *   The client must supply crewId as a query parameter:
   *   ws://localhost:3002/location?crewId=crew_driver_101
   *
   *   socket.handshake.query contains all query-string key-value pairs.
   *   We attach the value to socket.data.crewId so every subsequent handler
   *   can read it without re-parsing the handshake.
   */
  handleConnection(client: Socket): void {
    const crewId = client.handshake.query?.crewId as string | undefined;

    if (!crewId || typeof crewId !== 'string' || crewId.trim() === '') {
      this.logger.warn(
        `Connection rejected — missing or empty crewId query param. Socket: ${client.id}`,
      );
      // disconnect(true) closes the underlying transport immediately.
      client.disconnect(true);
      return;
    }

    // Attach identity to the socket session for use by all event handlers.
    client.data.crewId = crewId.trim();

    this.logger.log(
      `Crew member connected  | crewId: ${client.data.crewId} | socketId: ${client.id}`,
    );
  }

  /**
   * Called when a socket disconnects for ANY reason (network loss, app killed,
   * explicit client disconnect, or our own client.disconnect() call above).
   *
   * We do NOT clean up Redis here — see class-level docstring for the rationale.
   */
  handleDisconnect(client: Socket): void {
    const crewId = client.data?.crewId ?? '(unauthenticated)';
    this.logger.log(
      `Crew member disconnected | crewId: ${crewId} | socketId: ${client.id}` +
        ` | Heartbeat TTL will expire in ≤15 s. GEO entry cleaned lazily by findNearbyCrew().`,
    );
  }

  // =========================================================================
  // EVENT: crew:location_ping
  // =========================================================================

  /**
   * Ingests a GPS telemetry packet from a crew member's mobile app.
   *
   * Validation: ValidationPipe runs class-validator rules on LocationPingDto.
   *   - whitelist: true  — strips fields not declared on the DTO
   *   - transform: true  — coerces JSON primitives to TypeScript types
   *   If validation fails, Socket.io delivers an 'exception' event to the client.
   *
   * Identity check: payload.crewId must match socket.data.crewId (set on connect).
   *   Prevents a compromised or misconfigured client from updating another crew
   *   member's location.
   *
   * Redis operations (both inside RedisService.updateDriverLocation):
   *   GEOADD crew:geo:locations <longitude> <latitude> <crewId>
   *   SET    crew:heartbeat:<crewId> online EX 15
   *
   * Returns a Socket.io acknowledgment (spec §6.2):
   *   { status: 'acknowledged', serverTimestamp: <Unix epoch ms> }
   */
  @SubscribeMessage('crew:location_ping')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async handleLocationPing(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: LocationPingDto,
  ): Promise<{ status: string; serverTimestamp: number }> {
    // Identity check — crewId in the payload must match the authenticated socket owner.
    if (dto.crewId !== client.data.crewId) {
      this.logger.warn(
        `Crew ID mismatch — socket owner: ${client.data.crewId}, payload crewId: ${dto.crewId}. Rejecting ping.`,
      );
      return { status: 'error:crew_id_mismatch', serverTimestamp: Date.now() };
    }

    // Persist geospatial coordinate and refresh 15-second heartbeat TTL.
    // RedisService.updateDriverLocation issues:
    //   GEOADD crew:geo:locations <longitude> <latitude> <crewId>
    //   SET    crew:heartbeat:<crewId> online EX 15
    await this.redisService.updateDriverLocation(
      dto.crewId,
      dto.latitude,
      dto.longitude,
    );

    this.logger.log(
      `Location ping | crewId: ${dto.crewId} | lat: ${dto.latitude} lng: ${dto.longitude}` +
        (dto.heading !== undefined ? ` heading: ${dto.heading}°` : '') +
        (dto.speed !== undefined ? ` speed: ${dto.speed}` : ''),
    );

    // Bridge: if the crew member is on an active job, forward the position to
    // TrackingGateway via an in-process EventEmitter2 event so customers watching
    // job_<jobId> receive a live `tracking:crew_location` update.
    if (dto.jobId) {
      const broadcast: CrewLocationBroadcastDto = {
        jobId:     dto.jobId,
        crewId:    dto.crewId,
        latitude:  dto.latitude,
        longitude: dto.longitude,
        heading:   dto.heading,
        speed:     dto.speed,
        timestamp: new Date().toISOString(),
      };
      this.eventEmitter.emit(JOB_LOCATION_UPDATE_EVENT, broadcast);
    }

    // Spec §6.2 — acknowledgment shape: { status: 'acknowledged', serverTimestamp: <Unix ms> }
    return { status: 'acknowledged', serverTimestamp: Date.now() };
  }

  // =========================================================================
  // EVENT: crew:go_offline
  // =========================================================================

  /**
   * Explicitly removes a crew member from the live GEO index and deletes their
   * heartbeat key. Use this for intentional "end of shift" / "going offline" flows.
   *
   * The crewId is read exclusively from socket.data (set during handleConnection),
   * NOT from any event payload. This ensures a socket can only take ITSELF offline.
   *
   * Redis operations (both inside RedisService.removeDriverLocation):
   *   ZREM crew:geo:locations <crewId>
   *   DEL  crew:heartbeat:<crewId>
   *
   * Returns a Socket.io acknowledgment:
   *   { status: 'offline', crewId: <string> }
   */
  @SubscribeMessage('crew:go_offline')
  async handleGoOffline(
    @ConnectedSocket() client: Socket,
  ): Promise<{ status: string; crewId: string }> {
    const crewId = client.data?.crewId;

    if (!crewId) {
      this.logger.warn(
        `crew:go_offline received from unauthenticated socket ${client.id}. Ignoring.`,
      );
      return { status: 'error:unauthenticated', crewId: '' };
    }

    // Remove GEO entry and delete heartbeat key immediately.
    // RedisService.removeDriverLocation issues:
    //   ZREM crew:geo:locations <crewId>
    //   DEL  crew:heartbeat:<crewId>
    await this.redisService.removeDriverLocation(crewId);

    this.logger.log(
      `Crew member went offline | crewId: ${crewId} | GEO entry and heartbeat removed from Redis.`,
    );

    return { status: 'offline', crewId };
  }
}

