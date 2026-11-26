import Redis from "ioredis";
import { ConfigService } from "@nestjs/config";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { LocationGateway } from "../location/location.gateway";
import { RedisService } from "../../redis/redis.service";
import { TrackingService } from "../tracking/tracking.service";
import { DispatchService } from "../dispatch/dispatch.service";
import { DispatchController } from "../dispatch/dispatch.controller";
import { TrackingController } from "../tracking/tracking.controller";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import {
  JOB_LOCATION_UPDATE_EVENT,
  CrewLocationBroadcastDto,
} from "../tracking/dto/crew-location-broadcast.dto";
import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import * as jwt from "jsonwebtoken";

/**
 * Cross-Module Unified Integration & Communication Test Suite
 *
 * Verifies end-to-end communication and interoperability between:
 *  1. Module 8: Job Telemetry Bridge (Active job Redis state & resolution)
 *  2. Module 4: Location Ingestion Gateway (GPS ingestion & telemetry bridging)
 *  3. Module 2: Proximity Dispatch Engine (Geo-radius search & heartbeat verification)
 *  4. Module 9: Security Surveillance (Admin radar & single-crew location monitoring)
 *  5. Shared InternalAuthGuard (Service-to-service authentication across modules)
 */
describe("Unified Cross-Module Communication & End-to-End Interoperability", () => {
  let redisClient: Redis;
  let redisService: RedisService;
  let configService: ConfigService;
  let eventEmitter: EventEmitter2;
  let trackingService: TrackingService;
  let locationGateway: LocationGateway;
  let dispatchService: DispatchService;
  let dispatchController: DispatchController;
  let trackingController: TrackingController;
  let internalAuthGuard: InternalAuthGuard;

  const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
  const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;
  const TEST_JWT_SECRET = "unified-cross-module-test-secret-32-chars!";
  const SERVICE_API_KEY = "service-to-service-key-0123456789-abcdef";

  const CREW_ID = `test_unified_crew_${Date.now()}`;
  const JOB_ID = "e4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c";
  const CONNAUGHT_PLACE_LAT = 28.6328;
  const CONNAUGHT_PLACE_LNG = 77.2195;

  const emittedBroadcasts: CrewLocationBroadcastDto[] = [];

  beforeAll(async () => {
    redisClient = new Redis({
      host: REDIS_HOST,
      port: REDIS_PORT,
      lazyConnect: false,
      maxRetriesPerRequest: 3,
    });

    const ping = await redisClient.ping();
    expect(ping).toBe("PONG");

    configService = {
      get: jest.fn((key: string) => {
        if (key === "JWT_ACCESS_SECRET") return TEST_JWT_SECRET;
        if (key === "MAPS_INTERNAL_API_KEY") return SERVICE_API_KEY;
        if (key === "REDIS_HOST") return REDIS_HOST;
        if (key === "REDIS_PORT") return REDIS_PORT;
        return null;
      }),
    } as unknown as ConfigService;

    redisService = new RedisService(configService);
    (redisService as any).client = redisClient;

    eventEmitter = new EventEmitter2();
    eventEmitter.on(
      JOB_LOCATION_UPDATE_EVENT,
      (payload: CrewLocationBroadcastDto) => {
        emittedBroadcasts.push(payload);
      },
    );

    trackingService = new TrackingService(configService, redisService);
    const mockSurveillanceBridge = {
      recordHeartbeat: jest.fn().mockResolvedValue(undefined),
      recordDisconnect: jest.fn().mockResolvedValue(undefined),
    } as any;
    locationGateway = new LocationGateway(
      redisService,
      configService,
      eventEmitter,
      trackingService,
      mockSurveillanceBridge,
    );
    dispatchService = new DispatchService(redisService);
    dispatchController = new DispatchController(dispatchService);
    trackingController = new TrackingController(trackingService);
    internalAuthGuard = new InternalAuthGuard(configService);
  });

  afterAll(async () => {
    await redisClient.zrem("crew:geo:locations", CREW_ID);
    await redisClient.del(`crew:heartbeat:${CREW_ID}`);
    await redisClient.del(`crew:active_job:${CREW_ID}`);
    await redisClient.quit();
  });

  describe("1. Module 8 & Module 4 Interoperability: Active Job Telemetry Bridge", () => {
    it("binds an active job to crew via TrackingController/TrackingService in Redis", async () => {
      const response = await trackingController.bindJob({
        crewId: CREW_ID,
        jobId: JOB_ID,
      });

      expect(response).toEqual({
        status: "success",
        message: `Crew ${CREW_ID} bound to job ${JOB_ID}`,
        timestamp: expect.any(String),
      });

      const activeJob = await trackingService.getActiveJobForCrew(CREW_ID);
      expect(activeJob).toBe(JOB_ID);
    });

    it("resolves omitted jobId from Redis and forwards telemetry to tracking event bridge", async () => {
      emittedBroadcasts.length = 0;

      const mockClient: any = {
        id: "socket_unified_crew_001",
        data: { crewId: CREW_ID, role: "DRIVER", authenticated: true },
        handshake: { auth: {}, headers: {}, query: {} },
        emit: jest.fn(),
      };

      // Register connection in gateway
      (locationGateway as any).trackCrewSocket(CREW_ID, mockClient.id);

      const emitSpy = jest.spyOn(eventEmitter, "emit");

      // Ping GPS coordinates WITHOUT jobId
      const pingResult = await locationGateway.handleLocationPing(mockClient, {
        crewId: CREW_ID,
        latitude: CONNAUGHT_PLACE_LAT,
        longitude: CONNAUGHT_PLACE_LNG,
      } as any);

      expect(pingResult.status).toBe("acknowledged");
      expect(mockClient.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.anything(),
      );

      // Module 8 Bridge verification: LocationGateway resolved JOB_ID from Redis
      expect(emitSpy).toHaveBeenCalledWith(
        JOB_LOCATION_UPDATE_EVENT,
        expect.objectContaining({
          jobId: JOB_ID,
          crewId: CREW_ID,
          latitude: CONNAUGHT_PLACE_LAT,
          longitude: CONNAUGHT_PLACE_LNG,
        }),
      );
    });
  });

  describe("2. Module 4 & Module 2 Interoperability: Proximity Dispatch Discovery", () => {
    it("discovers ingested crew location within radius with active heartbeat", async () => {
      // Search near Connaught Place (1 km radius)
      const nearby = await dispatchService.findNearbyCrew(
        CONNAUGHT_PLACE_LAT + 0.005,
        CONNAUGHT_PLACE_LNG + 0.005,
        5.0,
        10,
      );

      expect(nearby.status).toBe("success");
      expect(nearby.totalFound).toBeGreaterThanOrEqual(1);

      const foundCandidate = nearby.candidates.find(
        (c) => c.crewId === CREW_ID,
      );
      expect(foundCandidate).toBeDefined();
      expect(foundCandidate?.coordinates.latitude).toBeCloseTo(
        CONNAUGHT_PLACE_LAT,
        4,
      );
      expect(foundCandidate?.coordinates.longitude).toBeCloseTo(
        CONNAUGHT_PLACE_LNG,
        4,
      );
      expect(foundCandidate?.distanceKm).toBeLessThan(2.0);
    });
  });

  describe("3. Module 4 & Module 9 Interoperability: Admin Surveillance Radar", () => {
    it("discovers online crew in active drivers surveillance radar (GET /dispatch/active-drivers)", async () => {
      const radar = await dispatchController.getActiveDrivers();

      expect(radar.status).toBe("success");
      expect(radar.totalOnline).toBeGreaterThanOrEqual(1);

      const driver = radar.drivers.find((d) => d.crewId === CREW_ID);
      expect(driver).toBeDefined();
      expect(driver?.latitude).toBeCloseTo(CONNAUGHT_PLACE_LAT, 4);
      expect(driver?.longitude).toBeCloseTo(CONNAUGHT_PLACE_LNG, 4);
    });

    it("fetches single crew live position and last ping timestamp (GET /dispatch/crew/:crewId/location)", async () => {
      const crewStatus = await dispatchController.getCrewLocation(CREW_ID);

      expect(crewStatus.status).toBe("success");
      expect(crewStatus.crewId).toBe(CREW_ID);
      expect(crewStatus.online).toBe(true);

      if (crewStatus.online) {
        expect(crewStatus.latitude).toBeCloseTo(CONNAUGHT_PLACE_LAT, 4);
        expect(crewStatus.longitude).toBeCloseTo(CONNAUGHT_PLACE_LNG, 4);
        expect(crewStatus.lastPing).toBeDefined();

        const lastPingTime = new Date(crewStatus.lastPing).getTime();
        expect(Date.now() - lastPingTime).toBeLessThan(5000); // within last 5 seconds
      }
    });
  });

  describe("4. Lifecycle & Offline Handling: Job Release and Graceful Disconnect", () => {
    it("releases active job via TrackingController", async () => {
      const releaseResponse = await trackingController.releaseJob({
        crewId: CREW_ID,
      });
      expect(releaseResponse).toEqual({
        status: "success",
        message: `Active job released for crew ${CREW_ID}`,
        timestamp: expect.any(String),
      });

      const activeJob = await trackingService.getActiveJobForCrew(CREW_ID);
      expect(activeJob).toBeNull();
    });

    it("removes crew from geo-index and surveillance when crew goes offline", async () => {
      const mockClient: any = {
        id: "socket_unified_crew_001",
        data: { crewId: CREW_ID, authenticated: true },
        emit: jest.fn(),
      };

      await locationGateway.handleGoOffline(mockClient);
      expect(mockClient.emit).toHaveBeenCalledWith("crew:offline_ack", {
        status: "offline",
        crewId: CREW_ID,
        timestamp: expect.any(String),
      });

      // Verification in Module 9: Single-crew location shows offline
      const crewLocation = await dispatchController.getCrewLocation(CREW_ID);
      expect(crewLocation.online).toBe(false);

      // Verification in Module 2: Proximity search no longer finds crew
      const nearby = await dispatchService.findNearbyCrew(
        CONNAUGHT_PLACE_LAT,
        CONNAUGHT_PLACE_LNG,
        5.0,
        10,
      );
      const foundCandidate = nearby.candidates.find(
        (c) => c.crewId === CREW_ID,
      );
      expect(foundCandidate).toBeUndefined();
    });
  });

  describe("5. Shared InternalAuthGuard Across Dispatch & Tracking Endpoints", () => {
    function buildContext(authHeader?: string): ExecutionContext {
      return {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: authHeader ? { authorization: authHeader } : {},
          }),
        }),
      } as unknown as ExecutionContext;
    }

    it("authorizes requests with MAPS_INTERNAL_API_KEY", () => {
      expect(
        internalAuthGuard.canActivate(
          buildContext(`Bearer ${SERVICE_API_KEY}`),
        ),
      ).toBe(true);
    });

    it("authorizes requests with local simulator INTERNAL JWT", () => {
      const token = jwt.sign(
        { sub: "simulator-dev-user", role: "INTERNAL" },
        TEST_JWT_SECRET,
        { expiresIn: "1h", algorithm: "HS256" },
      );
      expect(
        internalAuthGuard.canActivate(buildContext(`Bearer ${token}`)),
      ).toBe(true);
    });

    it("rejects unauthorized requests with invalid credentials", () => {
      expect(() =>
        internalAuthGuard.canActivate(buildContext("Bearer wrong-key")),
      ).toThrow(UnauthorizedException);
    });
  });
});
