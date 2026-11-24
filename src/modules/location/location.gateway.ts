import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  MessageBody,
  ConnectedSocket,
} from "@nestjs/websockets";
import { Logger, ValidationPipe, UsePipes } from "@nestjs/common";
import { corsOrigin } from "../../cors.config";
import { ConfigService } from "@nestjs/config";
import { Server, Socket } from "socket.io";
import * as jwt from "jsonwebtoken";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { RedisService } from "../../redis/redis.service";
import { TrackingService } from "../tracking/tracking.service";
import { LocationPingDto } from "./dto/location-ping.dto";
import { AdminSurveillanceBridgeService } from "../tracking/admin-surveillance-bridge.service";
import {
  JOB_LOCATION_UPDATE_EVENT,
  CrewLocationBroadcastDto,
} from "../tracking/dto/crew-location-broadcast.dto";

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
  namespace: "/location",
  cors: {
    origin: corsOrigin,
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
    private readonly eventEmitter: EventEmitter2,
    private readonly trackingService: TrackingService,
    private readonly surveillanceBridge: AdminSurveillanceBridgeService,
  ) {}

  afterInit() {
    this.logger.log("LocationGateway initialized on namespace: /location");
  }

  // =========================================================================
  // CONNECTION LIFECYCLE
  // =========================================================================

  handleConnection(client: Socket) {
    const environment = process.env.NODE_ENV || "development";
    const isDevelopment =
      environment === "development" || environment === "test";
    const secret = this.configService.get<string>("JWT_ACCESS_SECRET");
    const token =
      (client.handshake.auth?.token as string | undefined) ||
      this.extractBearerToken(client.handshake.headers["authorization"]);
    const queryCrewId = client.handshake.query?.crewId;
    let authenticatedCrewId: string | null = null;

    // A supplied but invalid token is never downgraded to the development query fallback.
    if (token) {
      if (!secret) {
        this.logger.error(
          "JWT_ACCESS_SECRET is missing; refusing location socket authentication.",
        );
        client.disconnect(true);
        return;
      }

      try {
        const decoded = jwt.verify(token, secret, {
          algorithms: ["HS256"],
        }) as Record<string, unknown>;
        const role =
          typeof decoded.role === "string" ? decoded.role.toUpperCase() : "";

        if (
          (role === "DRIVER" || role === "MECHANIC") &&
          typeof decoded.sub === "string" &&
          decoded.sub.trim()
        ) {
          authenticatedCrewId =
            typeof decoded.crewId === "string" && decoded.crewId.trim()
              ? decoded.crewId.trim()
              : decoded.sub;
          client.data.userId = decoded.sub;
          client.data.role = role;
          client.data.accessToken = token;
        } else if (
          role === "INTERNAL" &&
          isDevelopment &&
          typeof queryCrewId === "string" &&
          queryCrewId.trim()
        ) {
          authenticatedCrewId = queryCrewId.trim();
          client.data.role = "INTERNAL";
        } else {
          this.logger.warn(
            `Rejected non-crew identity on /location socket ${client.id}`,
          );
          client.disconnect(true);
          return;
        }
      } catch {
        this.logger.warn(
          `Rejected invalid JWT on /location socket ${client.id}`,
        );
        client.disconnect(true);
        return;
      }
    } else if (
      isDevelopment &&
      typeof queryCrewId === "string" &&
      queryCrewId.trim()
    ) {
      // Local simulator compatibility only. Never accepted in staging or production.
      authenticatedCrewId = queryCrewId.trim();
      client.data.role = "INTERNAL";
    }

    if (
      !authenticatedCrewId ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(authenticatedCrewId)
    ) {
      this.logger.warn(
        `Rejected unauthenticated or malformed /location socket ${client.id}`,
      );
      client.disconnect(true);
      return;
    }

    client.data.crewId = authenticatedCrewId;
    client.data.authenticated = true;
    this.trackCrewSocket(authenticatedCrewId, client.id);
    this.logger.log(`Crew identity bound to /location socket ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    // [AUDIT-FIX-MAPS-03] Always clean up socket maps on disconnect; the 15 s heartbeat expires naturally (M4 spec 6.4).
    const crewId = client.data?.crewId || this.socketCrewMap.get(client.id);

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

  @SubscribeMessage("crew:location_ping")
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async handleLocationPing(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: LocationPingDto,
  ) {
    if (!dto || typeof dto !== "object") {
      if (typeof client.emit === "function") {
        client.emit("location:error", {
          message: "Invalid payload: expected JSON object",
        });
      }
      return { status: "error:invalid_payload", serverTimestamp: Date.now() };
    }

    const crewId = client.data?.crewId || this.socketCrewMap.get(client.id);

    // The connection identity is authoritative. A payload can never select another Redis member.
    if (!crewId || typeof dto.crewId !== "string" || dto.crewId !== crewId) {
      this.logger.warn(
        `Rejected location identity mismatch on socket ${client.id}`,
      );
      client.emit("location:error", {
        message: "Crew identity mismatch between socket session and payload",
      });
      return { status: "error:crew_id_mismatch", serverTimestamp: Date.now() };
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
      client.emit("location:error", {
        message: "Invalid coordinate or crew identity payload",
        received: { crewId, latitude, longitude },
      });
      return {
        status: "error:invalid_coordinates",
        serverTimestamp: Date.now(),
      };
    }

    this.trackCrewSocket(crewId, client.id);

    try {
      // 1. Updates Redis GEO (longitude first, latitude second) and sets 15-second TTL heartbeat
      await this.redisService.updateDriverLocation(crewId, latitude, longitude);
      // Forward only this validated crew point to core; booking-scoped events below remain unchanged.
      void this.surveillanceBridge.publishLocation({
        crewId,
        latitude,
        longitude,
        ...(dto.heading === undefined ? {} : { heading: dto.heading }),
        ...(dto.timestamp ? { timestamp: dto.timestamp } : {}),
      });

      // 2. Resolve active jobId:
      // First check if payload explicitly sent jobId; if not, look up in Redis state bridge!
      let activeJobId = dto.jobId;
      if (!activeJobId) {
        activeJobId =
          (await this.trackingService.getActiveJobForCrew(crewId)) || undefined;
      }

      let trackingStatus: "not_requested" | "forwarded" | "not_authorized" =
        "not_requested";

      // 3. If the driver has an active job, forward the telemetry immediately into the customer room!
      if (activeJobId && this.eventEmitter) {
        // If explicit jobId was provided by client, keep the existing security authorization check
        if (
          dto.jobId &&
          (client.data.role === "DRIVER" || client.data.role === "MECHANIC")
        ) {
          const mayBroadcast = await this.trackingService.canAccessJob(
            client,
            dto.jobId,
            true,
          );
          if (!mayBroadcast) {
            trackingStatus = "not_authorized";
          }
        }

        if (trackingStatus !== "not_authorized") {
          const broadcast: CrewLocationBroadcastDto = {
            jobId: activeJobId,
            crewId,
            latitude,
            longitude,
            heading: dto.heading ?? 0,
            speed: dto.speed ?? 0,
            timestamp: dto.timestamp || new Date().toISOString(),
          };
          // Emits in-process event; TrackingGateway picks it up and sends to room:job_{jobId}
          this.eventEmitter.emit(JOB_LOCATION_UPDATE_EVENT, broadcast);
          trackingStatus = "forwarded";
        }
      } else if (dto.jobId) {
        trackingStatus = "not_authorized";
      }

      // 4. Emit matching simulator event
      client.emit("location:ack", {
        status: "success",
        crewId,
        latitude,
        longitude,
        timestamp: dto.timestamp || new Date().toISOString(),
        trackingStatus,
      });

      // 4. Return spec-compliant acknowledgment receipt for direct callback
      return { status: "acknowledged", serverTimestamp: Date.now() };
    } catch (err) {
      this.logger.error(
        `Failed to update driver location for ${crewId}: ${(err as Error).message}`,
      );
      client.emit("location:error", {
        message: "Failed to persist location update",
      });
      return {
        status: "error:persistence_failed",
        serverTimestamp: Date.now(),
      };
    }
  }

  // =========================================================================
  // EVENT: crew:go_offline
  // =========================================================================

  @SubscribeMessage("crew:go_offline")
  async handleGoOffline(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload?: { crewId?: string },
  ) {
    // Offline requests must only affect the identity bound to this socket.
    // Never trust a crewId supplied in the event payload.
    const crewId = client.data?.crewId || this.socketCrewMap.get(client.id);

    if (!crewId) {
      client.emit("location:error", {
        message: "Unknown crew identity for offline request",
      });
      return { status: "error:unauthenticated", crewId: "" };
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

      client.emit("crew:offline_ack", {
        status: "offline",
        crewId,
        timestamp: new Date().toISOString(),
      });

      return { status: "offline", crewId };
    } catch (err) {
      this.logger.error(
        `Error going offline for ${crewId}: ${(err as Error).message}`,
      );
      return { status: "error:offline_failed", crewId };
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
    const parts = authHeader.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer") {
      return parts[1];
    }
    return authHeader;
  }
}
