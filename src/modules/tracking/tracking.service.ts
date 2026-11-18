import { Injectable, Logger, Optional } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { ConfigService } from "@nestjs/config";
import * as jwt from "jsonwebtoken";
import { WsException } from "@nestjs/websockets";
import axios from "axios";
import { Socket } from "socket.io";
import { RedisService } from "../../redis/redis.service";
import { JoinJobDto, roomForJob } from "./dto/join-job.dto";
import {
  CrewLocationBroadcastDto,
  JobStatusBroadcastDto,
  JOB_STATUS_UPDATE_EVENT,
} from "./dto/crew-location-broadcast.dto";

const TRACKING_ROLES = new Set(["CUSTOMER", "DRIVER", "MECHANIC"]);
const CREW_ROLES = new Set(["DRIVER", "MECHANIC"]);

type BookingLookupResponse = {
  success?: boolean;
  data?: { id?: string };
};

@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);
  private readonly ACTIVE_JOB_PREFIX = "crew:active_job:";
  private readonly ACTIVE_JOB_TTL_SECONDS = 86400; // 24 hours

  constructor(
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
    // [AUDIT-FIX-MAPS-02] Used to relay booking status changes to the tracking room.
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Binds a crew member to an active job in Redis.
   * Called internally when crew accepts an order.
   */
  async bindActiveJob(crewId: string, jobId: string): Promise<void> {
    const client = this.redisService.getClient();
    const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;
    await client.set(key, jobId, "EX", this.ACTIVE_JOB_TTL_SECONDS);
    this.logger.log(`Bound crew [${crewId}] to active job [${jobId}] in Redis`);
  }

  /**
   * Retrieves the currently active jobId for a crew member from Redis.
   * Returns null if the crew member is idle / unassigned.
   */
  async getActiveJobForCrew(crewId: string): Promise<string | null> {
    const client = this.redisService.getClient();
    const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;
    return client.get(key);
  }

  /**
   * Removes the crew member's active job binding when trip completes or cancels.
   */
  async releaseActiveJob(crewId: string): Promise<void> {
    const client = this.redisService.getClient();
    const key = `${this.ACTIVE_JOB_PREFIX}${crewId}`;
    await client.del(key);
    this.logger.log(`Released active job for crew [${crewId}]`);
  }

  /** [AUDIT-FIX-MAPS-02] Called by obpark-backend on every booking status change; relayed to the customer's tracking room. */
  publishJobStatus(jobId: string, status: string): void {
    if (!this.eventEmitter) {
      this.logger.error("EventEmitter2 unavailable; job status not published.");
      return;
    }
    this.eventEmitter.emit(JOB_STATUS_UPDATE_EVENT, {
      jobId,
      status,
      timestamp: new Date().toISOString(),
    });
  }

  /** Verify the same HS256 access-token format issued by obpark-backend. */
  async authenticate(client: Socket): Promise<boolean> {
    const header = client.handshake.headers.authorization;
    const headerToken =
      typeof header === "string"
        ? header.match(/^Bearer\s+(.+)$/i)?.[1]
        : undefined;
    const authToken = client.handshake.auth?.token;
    const token =
      typeof authToken === "string" && authToken.trim()
        ? authToken.trim()
        : headerToken;

    if (!token) return false;

    try {
      const secret = this.configService.get<string>("JWT_ACCESS_SECRET");
      if (!secret) return false;
      const payload = jwt.verify(token, secret, {
        algorithms: ["HS256"],
      }) as jwt.JwtPayload;
      const userId = payload.sub;
      const role = payload.role;
      if (
        typeof userId !== "string" ||
        !userId.trim() ||
        typeof role !== "string" ||
        !TRACKING_ROLES.has(role) ||
        (payload.token_use !== undefined && payload.token_use !== "access")
      ) {
        return false;
      }

      client.data.userId = userId;
      client.data.role = role;
      client.data.accessToken = token;
      return true;
    } catch {
      return false;
    }
  }

  async joinJob(client: Socket, dto: JoinJobDto) {
    if (!(await this.canAccessJob(client, dto.jobId))) {
      throw new WsException({
        message: "Not authorized to track this booking",
      });
    }

    const room = roomForJob(dto.jobId);
    await client.join(room);
    this.logger.log(`Authorized user joined tracking room ${room}`);

    return {
      jobId: dto.jobId,
      room,
      status: "subscribed" as const,
      timestamp: new Date().toISOString(),
    };
  }

  async leaveJob(client: Socket, jobId: string) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        jobId,
      )
    ) {
      throw new WsException({ message: "Invalid booking ID" });
    }
    const room = roomForJob(jobId);
    const wasMember = client.rooms.has(room);
    await client.leave(room);

    return {
      jobId,
      room,
      status: "unsubscribed" as const,
      wasMember,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Access is checked against obpark-backend's GET /bookings/:id endpoint.
   * That endpoint returns a booking only to its customer or assigned crew member.
   * Fail closed on missing configuration, timeout, HTTP errors, or malformed responses.
   */
  async canAccessJob(
    client: Socket,
    bookingId: string,
    requireCrew = false,
  ): Promise<boolean> {
    if (
      !client.data?.userId ||
      typeof client.data?.accessToken !== "string" ||
      !TRACKING_ROLES.has(client.data?.role)
    ) {
      return false;
    }
    if (requireCrew && !CREW_ROLES.has(client.data.role)) return false;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        bookingId,
      )
    )
      return false;
    // [AUDIT-FIX-MAPS-01] Reuse a successful access check for 60 s instead of calling the backend on every message.
    const cacheKey = `${requireCrew ? "crew" : "any"}:${bookingId}`;
    const accessCache: Map<string, number> =
      client.data.accessCache ??
      (client.data.accessCache = new Map<string, number>());
    if ((accessCache.get(cacheKey) ?? 0) > Date.now()) return true;

    const baseUrl = this.configService.get<string>("CORE_API_BASE_URL")?.trim();
    if (!baseUrl) {
      this.logger.error(
        "CORE_API_BASE_URL is not configured; denying tracking access.",
      );
      return false;
    }

    const timeoutValue = Number(
      this.configService.get<string>("CORE_API_TIMEOUT_MS") ?? 3000,
    );
    const timeout =
      Number.isInteger(timeoutValue) &&
      timeoutValue >= 500 &&
      timeoutValue <= 10000
        ? timeoutValue
        : 3000;

    try {
      const response = await axios.get<BookingLookupResponse>(
        `${baseUrl.replace(/\/+$/, "")}/bookings/${encodeURIComponent(bookingId)}`,
        {
          headers: { Authorization: `Bearer ${client.data.accessToken}` },
          timeout,
          maxRedirects: 0,
          validateStatus: () => true,
        },
      );

      const allowed =
        response.status >= 200 &&
        response.status < 300 &&
        response.data?.success === true &&
        response.data?.data?.id === bookingId;
      if (allowed) accessCache.set(cacheKey, Date.now() + 60_000);
      return allowed;
    } catch (error) {
      this.logger.warn(
        `Booking authorization service unavailable; tracking access denied (${axios.isAxiosError(error) ? (error.code ?? error.response?.status ?? "upstream_error") : "request_error"}).`,
      );
      return false;
    }
  }

  toBroadcast(event: CrewLocationBroadcastDto): CrewLocationBroadcastDto {
    return {
      jobId: event.jobId,
      crewId: event.crewId,
      latitude: event.latitude,
      longitude: event.longitude,
      heading: event.heading,
      speed: event.speed,
      timestamp: event.timestamp,
    };
  }

  toStatusBroadcast(event: JobStatusBroadcastDto): JobStatusBroadcastDto {
    return {
      jobId: event.jobId,
      status: event.status,
      timestamp: event.timestamp,
    };
  }
}
