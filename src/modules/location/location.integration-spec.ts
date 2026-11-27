/**
 * location.integration-spec.ts
 *
 * Real Redis cross-module integration test suite between:
 *  - LocationGateway (telemetry ingestion, coordinates, 15s TTL heartbeat)
 *  - Proximity Dispatch Engine (DispatchService geo-search & candidate discovery)
 *  - DevAuthController & InternalAuthGuard (simulator authentication)
 *
 * DATA SAFETY:
 *   - Uses unique isolated test IDs prefixed with `test_loc_integ_`.
 *   - Cleans up ONLY test members and keys created during each test.
 *   - NEVER issues FLUSHDB or FLUSHALL.
 */

import Redis from "ioredis";
import { ConfigService } from "@nestjs/config";
import { LocationGateway } from "./location.gateway";
import { RedisService } from "../../redis/redis.service";
import { DispatchService } from "../dispatch/dispatch.service";
import { DevAuthController } from "../dispatch/dev-auth.controller";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import * as jwt from "jsonwebtoken";

const GEO_KEY = "crew:geo:locations";
const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;
const TEST_JWT_SECRET = "dispatch-integ-test-secret-key-32chars!!";

describe("LocationGateway & DispatchEngine — Live Cross-Module Integration", () => {
  let redisClient: Redis;
  let redisService: RedisService;
  let locationGateway: LocationGateway;
  let dispatchService: DispatchService;
  let configService: ConfigService;
  let devAuthController: DevAuthController;
  let internalAuthGuard: InternalAuthGuard;

  const createdCrewIds = new Set<string>();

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
        if (key === "REDIS_HOST") return REDIS_HOST;
        if (key === "REDIS_PORT") return REDIS_PORT;
        return null;
      }),
    } as unknown as ConfigService;

    // Instantiate RedisService with live client
    redisService = new RedisService(configService);
    (redisService as any).client = redisClient;

    locationGateway = new LocationGateway(
      redisService,
      configService,
      { emit: jest.fn() } as any,
      {
        canAccessJob: jest.fn().mockResolvedValue(true),
        getActiveJobForCrew: jest.fn().mockResolvedValue(null),
      } as any,
      {
        publishLocation: jest.fn().mockResolvedValue(undefined),
        recordHeartbeat: jest.fn().mockResolvedValue(undefined),
        recordDisconnect: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    dispatchService = new DispatchService(redisService);
    devAuthController = new DevAuthController(configService);
    internalAuthGuard = new InternalAuthGuard(configService);
  });

  afterAll(async () => {
    if (createdCrewIds.size > 0) {
      const ids = Array.from(createdCrewIds);
      await redisClient.zrem(GEO_KEY, ...ids);
      const hbKeys = ids.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
      createdCrewIds.clear();
    }
    await redisClient.quit();
  });

  beforeEach(async () => {
    // Purge any residual test members from prior interrupted tests
    const members = await redisClient.zrange(GEO_KEY, 0, -1);
    const staleTestMembers = members.filter((m) =>
      m.startsWith("test_loc_integ_"),
    );
    if (staleTestMembers.length > 0) {
      await redisClient.zrem(GEO_KEY, ...staleTestMembers);
      const hbKeys = staleTestMembers.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
    }
    createdCrewIds.clear();
  });

  afterEach(async () => {
    if (createdCrewIds.size > 0) {
      const ids = Array.from(createdCrewIds);
      await redisClient.zrem(GEO_KEY, ...ids);
      const hbKeys = ids.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
      createdCrewIds.clear();
    }
  });

  describe("LocationGateway -> Redis -> DispatchEngine Discovery", () => {
    it("should ingest telemetry via LocationGateway and discover candidate in DispatchEngine", async () => {
      const testCrewId = `test_loc_integ_driver_${Date.now()}`;
      createdCrewIds.add(testCrewId);

      // 1. Simulate WebSocket client ping to LocationGateway
      const clientMock: any = {
        id: "ws_sock_integ_1",
        data: { crewId: testCrewId },
        emit: jest.fn(),
      };

      const pingPayload = {
        crewId: testCrewId,
        latitude: 28.6304,
        longitude: 77.2177,
        heading: 90,
        speed: 30,
        timestamp: new Date().toISOString(),
      };

      await locationGateway.handleLocationPing(clientMock, pingPayload);

      // Verify WebSocket client received ack
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({
          status: "success",
          crewId: testCrewId,
          latitude: 28.6304,
          longitude: 77.2177,
        }),
      );

      // 2. Verify Redis storage directly in live Redis
      // Check coordinates stored with GEOSEARCH
      const pos = await redisClient.geopos(GEO_KEY, testCrewId);
      expect(pos).toBeDefined();
      expect(pos[0]).toBeDefined();
      const [storedLon, storedLat] = pos[0]!.map(Number);
      // Redis coordinates are lon-first: [lon, lat]
      expect(storedLon).toBeCloseTo(77.2177, 4);
      expect(storedLat).toBeCloseTo(28.6304, 4);

      // Check Heartbeat key and 15-second TTL
      const hbKey = `crew:heartbeat:${testCrewId}`;
      const hbVal = await redisClient.get(hbKey);
      expect(hbVal).toBe("online");
      const ttl = await redisClient.ttl(hbKey);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(15);

      // 3. Query DispatchEngine: Search near Connaught Place (pickup at 28.6300, 77.2170)
      const dispatchResult = await dispatchService.findNearbyCrew(
        28.63,
        77.217,
        5,
        10,
      );

      expect(dispatchResult.candidates).toBeDefined();
      const match = dispatchResult.candidates.find(
        (c) => c.crewId === testCrewId,
      );
      expect(match).toBeDefined();
      expect(match!.coordinates.latitude).toBeCloseTo(28.6304, 4);
      expect(match!.coordinates.longitude).toBeCloseTo(77.2177, 4);
      expect(match!.distanceKm).toBeGreaterThan(0);
      expect(match!.distanceKm).toBeLessThan(0.5); // Very close, < 500m
    });

    it("should exclude candidate and remove stale member when heartbeat is missing or expired", async () => {
      const testCrewId = `test_loc_integ_stale_${Date.now()}`;
      createdCrewIds.add(testCrewId);

      // Ping location to register
      const clientMock: any = {
        id: "ws_stale_1",
        data: { crewId: testCrewId },
        emit: jest.fn(),
      };
      await locationGateway.handleLocationPing(clientMock, {
        crewId: testCrewId,
        latitude: 28.6304,
        longitude: 77.2177,
      });

      // Manually delete the heartbeat key to simulate expiry
      await redisClient.del(`crew:heartbeat:${testCrewId}`);

      // Query DispatchEngine
      const result = await dispatchService.findNearbyCrew(
        28.6304,
        77.2177,
        5,
        10,
      );

      // Stale crew must be excluded from candidates
      const match = result.candidates.find((c) => c.crewId === testCrewId);
      expect(match).toBeUndefined();

      // Wait a moment for background ZREM cleanup
      await new Promise((resolve) => setTimeout(resolve, 50));
      const posAfter = await redisClient.geopos(GEO_KEY, testCrewId);
      expect(posAfter[0]).toBeNull();
    });

    it("should exclude candidate immediately when crew goes offline via crew:go_offline", async () => {
      const testCrewId = `test_loc_integ_offline_${Date.now()}`;
      createdCrewIds.add(testCrewId);

      // Ping to create
      const clientMock: any = {
        id: "ws_offline_1",
        data: { crewId: testCrewId },
        emit: jest.fn(),
      };
      await locationGateway.handleLocationPing(clientMock, {
        crewId: testCrewId,
        latitude: 28.6304,
        longitude: 77.2177,
      });

      // Crew goes offline
      await locationGateway.handleGoOffline(clientMock, { crewId: testCrewId });
      expect(clientMock.emit).toHaveBeenCalledWith(
        "crew:offline_ack",
        expect.objectContaining({ status: "offline", crewId: testCrewId }),
      );

      // Heartbeat key should be gone immediately
      const hbVal = await redisClient.get(`crew:heartbeat:${testCrewId}`);
      expect(hbVal).toBeNull();

      // Dispatch query must return 0 candidates for this crew
      const result = await dispatchService.findNearbyCrew(
        28.6304,
        77.2177,
        5,
        10,
      );
      const match = result.candidates.find((c) => c.crewId === testCrewId);
      expect(match).toBeUndefined();
    });
  });

  describe("Simulator Authentication Flow (DevAuthController & InternalAuthGuard)", () => {
    it("should generate valid dev token and allow dispatch access through InternalAuthGuard", async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "development";
      try {
        const tokenResponse = devAuthController.generateDevToken();
        expect(tokenResponse).toHaveProperty("accessToken");
        expect(tokenResponse.tokenType).toBe("Bearer");
        expect(tokenResponse.expiresIn).toBe(3600);

        // Verify the generated token is an actual valid HS256 JWT
        const decoded = jwt.verify(tokenResponse.accessToken, TEST_JWT_SECRET, {
          algorithms: ["HS256"],
        }) as any;
        expect(decoded.sub).toBe("simulator-dev-user");
        expect(decoded.role.toUpperCase()).toBe("INTERNAL");

        // Test with InternalAuthGuard
        const mockReq = {
          headers: {
            authorization: `Bearer ${tokenResponse.accessToken}`,
          },
        };
        const mockContext = {
          switchToHttp: () => ({
            getRequest: () => mockReq,
          }),
        } as unknown as ExecutionContext;

        const canActivate = internalAuthGuard.canActivate(mockContext);
        expect(canActivate).toBe(true);
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it("should block dev token endpoint when in production mode (NODE_ENV=production)", () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";

      try {
        expect(() => devAuthController.generateDevToken()).toThrow(
          ForbiddenException,
        );
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it("should reject invalid or expired tokens in InternalAuthGuard", () => {
      const expiredToken = jwt.sign(
        { sub: "simulator-dev-user", role: "internal" },
        TEST_JWT_SECRET,
        { algorithm: "HS256", expiresIn: -10 }, // expired 10s ago
      );

      const mockReq = {
        headers: {
          authorization: `Bearer ${expiredToken}`,
        },
      };
      const mockContext = {
        switchToHttp: () => ({
          getRequest: () => mockReq,
        }),
      } as unknown as ExecutionContext;

      expect(() => internalAuthGuard.canActivate(mockContext)).toThrow();
    });
  });
});
