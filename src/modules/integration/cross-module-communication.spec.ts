import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { EventEmitter2 } from "@nestjs/event-emitter";
import Redis from "ioredis";
import { RedisService } from "../../redis/redis.service";
import { LocationGateway } from "../location/location.gateway";
import { DispatchService } from "../dispatch/dispatch.service";
import { DispatchController } from "../dispatch/dispatch.controller";
import { TrackingService } from "../tracking/tracking.service";
import { TrackingController } from "../tracking/tracking.controller";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import { AdminSurveillanceBridgeService } from "../tracking/admin-surveillance-bridge.service";
import { CrewLocationBroadcastDto } from "../tracking/dto/crew-location-broadcast.dto";
import {
  JOB_LOCATION_UPDATE_EVENT,
  LocationPingDto,
} from "../location/dto/location-ping.dto";

describe("Unified Cross-Module Communication & End-to-End Interoperability", () => {
  let redisClient: Redis;
  let redisService: RedisService;
  let configService: ConfigService;
  let eventEmitter: EventEmitter2;
  let locationGateway: LocationGateway;
  let dispatchService: DispatchService;
  let dispatchController: DispatchController;
  let trackingService: TrackingService;
  let trackingController: TrackingController;
  let internalAuthGuard: InternalAuthGuard;

  const CREW_ID = `test_unified_crew_${Date.now()}`;
  const ACTIVE_JOB_ID = "e4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c";
  const LATITUDE = 28.6139;
  const LONGITUDE = 77.209;
  const INTERNAL_SECRET =
    "cross-module-e2e-shared-secret-long-enough-32-chars-minimum";

  const emittedBroadcasts: CrewLocationBroadcastDto[] = [];

  beforeAll(async () => {
    const redisHost = process.env.REDIS_HOST || "127.0.0.1";
    const redisPort = Number(process.env.REDIS_PORT) || 6379;

    redisClient = new Redis({
      host: redisHost,
      port: redisPort,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
    });

    try {
      await redisClient.connect();
    } catch {
      // In CI / local without active Redis daemon, use mock pipeline & methods
      const inMemoryGeo = new Map<string, { lat: number; lng: number }>();
      const inMemoryKeys = new Map<string, string>();

      (redisClient as any).geoadd = jest
        .fn()
        .mockImplementation((key, lng, lat, member) => {
          inMemoryGeo.set(member, { lat, lng });
          return Promise.resolve(1);
        });
      (redisClient as any).set = jest.fn().mockImplementation((key, val) => {
        inMemoryKeys.set(key, val);
        return Promise.resolve("OK");
      });
      (redisClient as any).get = jest
        .fn()
        .mockImplementation((key) => Promise.resolve(inMemoryKeys.get(key) || null));
      (redisClient as any).del = jest.fn().mockImplementation((key) => {
        inMemoryKeys.delete(key);
        return Promise.resolve(1);
      });
      (redisClient as any).zrem = jest.fn().mockImplementation((key, member) => {
        inMemoryGeo.delete(member);
        return Promise.resolve(1);
      });
      (redisClient as any).pipeline = jest.fn().mockReturnValue({
        exists: jest.fn().mockReturnThis(),
        hgetall: jest.fn().mockReturnThis(),
        exec: jest
          .fn()
          .mockResolvedValue([
            [null, 1],
            [null, { lat: String(LATITUDE), lng: String(LONGITUDE), timestamp: String(Date.now()) }],
          ]),
      });
      (redisClient as any).geosearch = jest
        .fn()
        .mockResolvedValue([[CREW_ID, "0.5000", [String(LONGITUDE), String(LATITUDE)]]]);
    }

    configService = {
      get: jest.fn((key: string) => {
        if (key === "MAPS_INTERNAL_API_KEY") return INTERNAL_SECRET;
        if (key === "JWT_ACCESS_SECRET") return "jwt-secret-for-simulator-auth";
        if (key === "CORE_API_BASE_URL") return "http://localhost:3000";
        if (key === "REDIS_HOST") return redisHost;
        if (key === "REDIS_PORT") return redisPort;
        return undefined;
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
      publishLocation: jest.fn().mockResolvedValue(undefined),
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
    await redisClient.del(`crew:live:${CREW_ID}`);
    if (redisClient.status === "ready") {
      await redisClient.quit();
    }
  });

  // =========================================================================
  // 1. Module 8 & Module 4 Interoperability: Active Job Telemetry Bridge
  // =========================================================================
  describe("1. Module 8 & Module 4 Interoperability: Active Job Telemetry Bridge", () => {
    it("binds an active job to crew via TrackingController/TrackingService in Redis", async () => {
      const result = await trackingController.bindActiveJob({
        crewId: CREW_ID,
        jobId: ACTIVE_JOB_ID,
      });

      expect(result).toEqual({
        success: true,
        crewId: CREW_ID,
        jobId: ACTIVE_JOB_ID,
      });

      const activeJob = await trackingService.getActiveJobForCrew(CREW_ID);
      expect(activeJob).toBe(ACTIVE_JOB_ID);
    });

    it("resolves omitted jobId from Redis and forwards telemetry to tracking event bridge", async () => {
      emittedBroadcasts.length = 0;

      const mockSocket = {
        id: "socket_test_unified_1",
        data: { crewId: CREW_ID },
      } as any;

      const pingDto: LocationPingDto = {
        latitude: LATITUDE,
        longitude: LONGITUDE,
        heading: 180,
      };

      await locationGateway.handleUpdateLocation(mockSocket, pingDto);

      expect(emittedBroadcasts.length).toBeGreaterThan(0);
      const broadcast = emittedBroadcasts[0];
      expect(broadcast.crewId).toBe(CREW_ID);
      expect(broadcast.jobId).toBe(ACTIVE_JOB_ID);
      expect(broadcast.latitude).toBe(LATITUDE);
      expect(broadcast.longitude).toBe(LONGITUDE);
      expect(broadcast.heading).toBe(180);
      expect(broadcast.source).toBe("driver_push");
    });
  });

  // =========================================================================
  // 2. Module 4 & Module 2 Interoperability: Proximity Dispatch Discovery
  // =========================================================================
  describe("2. Module 4 & Module 2 Interoperability: Proximity Dispatch Discovery", () => {
    it("discovers ingested crew location within radius with active heartbeat", async () => {
      const response = await dispatchController.findNearbyCrew({
        latitude: LATITUDE,
        longitude: LONGITUDE,
        radiusKm: 5,
        limit: 10,
      });

      expect(response.totalFound).toBeGreaterThanOrEqual(1);
      const found = response.crew.find((c) => c.crewId === CREW_ID);
      expect(found).toBeDefined();
      expect(found?.latitude).toBeCloseTo(LATITUDE, 3);
      expect(found?.longitude).toBeCloseTo(LONGITUDE, 3);
      expect(found?.distanceKm).toBeDefined();
    });
  });

  // =========================================================================
  // 3. Module 4 & Module 9 Interoperability: Admin Surveillance Radar
  // =========================================================================
  describe("3. Module 4 & Module 9 Interoperability: Admin Surveillance Radar", () => {
    it("discovers online crew in active drivers surveillance radar (GET /dispatch/active-drivers)", async () => {
      const activeDrivers = await dispatchController.getActiveDrivers();
      expect(Array.isArray(activeDrivers)).toBe(true);

      const inSurveillance = activeDrivers.find((d) => d.crewId === CREW_ID);
      expect(inSurveillance).toBeDefined();
      expect(inSurveillance?.latitude).toBeCloseTo(LATITUDE, 3);
      expect(inSurveillance?.longitude).toBeCloseTo(LONGITUDE, 3);
      expect(inSurveillance?.activeJobId).toBe(ACTIVE_JOB_ID);
    });

    it("fetches single crew live position and last ping timestamp (GET /dispatch/crew/:crewId/location)", async () => {
      const location = await dispatchController.getCrewLocation(CREW_ID);
      expect(location).not.toBeNull();
      expect(location?.crewId).toBe(CREW_ID);
      expect(location?.latitude).toBeCloseTo(LATITUDE, 3);
      expect(location?.longitude).toBeCloseTo(LONGITUDE, 3);
      expect(location?.lastPing).toBeDefined();
    });
  });

  // =========================================================================
  // 4. Lifecycle & Offline Handling: Job Release and Graceful Disconnect
  // =========================================================================
  describe("4. Lifecycle & Offline Handling: Job Release and Graceful Disconnect", () => {
    it("releases active job via TrackingController", async () => {
      const result = await trackingController.releaseActiveJob({
        crewId: CREW_ID,
      });
      expect(result).toEqual({ success: true, crewId: CREW_ID });

      const activeJob = await trackingService.getActiveJobForCrew(CREW_ID);
      expect(activeJob).toBeNull();
    });

    it("removes crew from geo-index and surveillance when crew goes offline", async () => {
      const mockSocket = {
        id: "socket_test_unified_1",
        data: { crewId: CREW_ID },
      } as any;

      (locationGateway as any).socketCrewMap.set(mockSocket.id, CREW_ID);
      await locationGateway.handleDisconnect(mockSocket);

      const location = await dispatchService.getCrewLocation(CREW_ID);
      expect(location).toBeNull();
    });
  });

  // =========================================================================
  // 5. Shared InternalAuthGuard Across Dispatch & Tracking Endpoints
  // =========================================================================
  describe("5. Shared InternalAuthGuard Across Dispatch & Tracking Endpoints", () => {
    it("authorizes requests with MAPS_INTERNAL_API_KEY", () => {
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: {
              authorization: `Bearer ${INTERNAL_SECRET}`,
            },
          }),
        }),
      } as any;

      expect(internalAuthGuard.canActivate(mockContext)).toBe(true);
    });

    it("authorizes requests with local simulator INTERNAL JWT", () => {
      const jwt = require("jsonwebtoken");
      const token = jwt.sign(
        { role: "INTERNAL", sub: "test-simulator" },
        "jwt-secret-for-simulator-auth",
      );

      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: {
              authorization: `Bearer ${token}`,
            },
          }),
        }),
      } as any;

      expect(internalAuthGuard.canActivate(mockContext)).toBe(true);
    });

    it("rejects unauthorized requests with invalid credentials", () => {
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => ({
            headers: {
              authorization: "Bearer invalid-tampered-token-123456",
            },
          }),
        }),
      } as any;

      expect(() => internalAuthGuard.canActivate(mockContext)).toThrow();
    });
  });
});
