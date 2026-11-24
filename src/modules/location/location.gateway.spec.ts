import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { LocationGateway } from "./location.gateway";
import { RedisService } from "../../redis/redis.service";
import { TrackingService } from "../tracking/tracking.service";
import { AdminSurveillanceBridgeService } from "../tracking/admin-surveillance-bridge.service";
import { LocationPingDto } from "./dto/location-ping.dto";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import * as jwt from "jsonwebtoken";

describe("LocationGateway Unit Tests", () => {
  let gateway: LocationGateway;
  let redisServiceMock: Partial<RedisService>;
  let configServiceMock: Partial<ConfigService>;
  let trackingServiceMock: Partial<TrackingService>;
  let eventEmitterMock: { emit: jest.Mock };

  const TEST_SECRET = "test-jwt-secret-xyz-123456789012";

  beforeEach(async () => {
    redisServiceMock = {
      updateDriverLocation: jest.fn().mockResolvedValue(undefined),
      removeDriverLocation: jest.fn().mockResolvedValue(undefined),
    };

    eventEmitterMock = { emit: jest.fn() };

    trackingServiceMock = {
      canAccessJob: jest.fn().mockResolvedValue(true),
      getActiveJobForCrew: jest.fn().mockResolvedValue(null),
    };

    configServiceMock = {
      get: jest.fn((key: string) => {
        if (key === "JWT_ACCESS_SECRET") return TEST_SECRET;
        return null;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LocationGateway,
        { provide: RedisService, useValue: redisServiceMock },
        { provide: ConfigService, useValue: configServiceMock },
        { provide: EventEmitter2, useValue: eventEmitterMock },
        { provide: TrackingService, useValue: trackingServiceMock },
        {
          provide: AdminSurveillanceBridgeService,
          useValue: { publishLocation: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    gateway = module.get<LocationGateway>(LocationGateway);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("Lifecycle & Initialization", () => {
    it("should be defined and initialize successfully", () => {
      expect(gateway).toBeDefined();
      expect(() => gateway.afterInit()).not.toThrow();
    });
  });

  describe("Connection & Handshake Authentication", () => {
    it("should authenticate client with valid JWT in handshake auth token", () => {
      const token = jwt.sign(
        { sub: "crew_conn_01", crewId: "crew_conn_01", role: "DRIVER" },
        TEST_SECRET,
        { algorithm: "HS256", expiresIn: "1h" },
      );

      const clientMock: any = {
        id: "socket_1",
        handshake: {
          auth: { token },
          headers: {},
        },
        data: {},
        disconnect: jest.fn(),
      };

      gateway.handleConnection(clientMock);

      expect(clientMock.data.crewId).toBe("crew_conn_01");
      expect(clientMock.data.authenticated).toBe(true);
      expect(clientMock.disconnect).not.toHaveBeenCalled();
    });

    it("should authenticate client with Bearer token in handshake headers", () => {
      const token = jwt.sign(
        { sub: "crew_conn_02", role: "MECHANIC" },
        TEST_SECRET,
        { algorithm: "HS256", expiresIn: "1h" },
      );

      const clientMock: any = {
        id: "socket_2",
        handshake: {
          auth: {},
          headers: {
            authorization: `Bearer ${token}`,
          },
        },
        data: {},
        disconnect: jest.fn(),
      };

      gateway.handleConnection(clientMock);

      expect(clientMock.data.crewId).toBe("crew_conn_02");
      expect(clientMock.data.authenticated).toBe(true);
      expect(clientMock.disconnect).not.toHaveBeenCalled();
    });

    it("should disconnect unauthenticated connection in production mode", () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";

      try {
        const clientMock: any = {
          id: "socket_prod_unauth",
          handshake: { auth: {}, headers: {} },
          data: {},
          disconnect: jest.fn(),
        };

        gateway.handleConnection(clientMock);

        expect(clientMock.disconnect).toHaveBeenCalledWith(true);
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it("should disconnect invalid token connection in production mode", () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";

      try {
        const clientMock: any = {
          id: "socket_prod_bad_token",
          handshake: {
            auth: { token: "invalid.jwt.token" },
            headers: {},
          },
          data: {},
          disconnect: jest.fn(),
        };

        gateway.handleConnection(clientMock);

        expect(clientMock.disconnect).toHaveBeenCalledWith(true);
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it("should reject a customer access token on the location namespace", () => {
      const token = jwt.sign(
        { sub: "customer_01", role: "CUSTOMER" },
        TEST_SECRET,
        { algorithm: "HS256", expiresIn: "1h" },
      );
      const clientMock: any = {
        id: "socket_customer",
        handshake: {
          auth: { token },
          headers: {},
          query: { crewId: "spoofed_crew" },
        },
        data: {},
        disconnect: jest.fn(),
      };

      gateway.handleConnection(clientMock);

      expect(clientMock.disconnect).toHaveBeenCalledWith(true);
      expect(clientMock.data.crewId).toBeUndefined();
    });

    it("should not fall back to a query crewId when a supplied JWT is invalid", () => {
      const clientMock: any = {
        id: "socket_bad_token_with_query",
        handshake: {
          auth: { token: "invalid.jwt.token" },
          headers: {},
          query: { crewId: "spoofed_crew" },
        },
        data: {},
        disconnect: jest.fn(),
      };

      gateway.handleConnection(clientMock);

      expect(clientMock.disconnect).toHaveBeenCalledWith(true);
      expect(clientMock.data.crewId).toBeUndefined();
    });

    it("should accept the simulator crewId query without a token in development", () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "development";

      try {
        const clientMock: any = {
          id: "socket_simulator_query",
          handshake: {
            auth: {},
            headers: {},
            query: { crewId: "crew_driver_101" },
          },
          data: {},
          disconnect: jest.fn(),
        };

        gateway.handleConnection(clientMock);

        expect(clientMock.data.crewId).toBe("crew_driver_101");
        expect(clientMock.data.role).toBe("INTERNAL");
        expect(clientMock.data.authenticated).toBe(true);
        expect(clientMock.disconnect).not.toHaveBeenCalled();
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });
  });

  describe("LocationPingDto Validation", () => {
    it("should validate valid GPS coordinates and payload", async () => {
      const dto = plainToInstance(LocationPingDto, {
        crewId: "crew_val_01",
        latitude: 28.6304,
        longitude: 77.2177,
        heading: 90,
        speed: 35.5,
        jobId: "123e4567-e89b-42d3-a456-426614174000",
        timestamp: new Date().toISOString(),
      });

      const errors = await validate(dto);
      expect(errors.length).toBe(0);
    });

    it("should reject invalid latitude (> 90 or < -90)", async () => {
      const dtoHigh = plainToInstance(LocationPingDto, {
        crewId: "crew_val_02",
        latitude: 91.5,
        longitude: 77.2177,
      });
      const errorsHigh = await validate(dtoHigh);
      expect(errorsHigh.length).toBeGreaterThan(0);

      const dtoLow = plainToInstance(LocationPingDto, {
        crewId: "crew_val_03",
        latitude: -95.0,
        longitude: 77.2177,
      });
      const errorsLow = await validate(dtoLow);
      expect(errorsLow.length).toBeGreaterThan(0);
    });

    it("should reject invalid longitude (> 180 or < -180)", async () => {
      const dtoHigh = plainToInstance(LocationPingDto, {
        crewId: "crew_val_04",
        latitude: 28.6304,
        longitude: 181.2,
      });
      const errorsHigh = await validate(dtoHigh);
      expect(errorsHigh.length).toBeGreaterThan(0);

      const dtoLow = plainToInstance(LocationPingDto, {
        crewId: "crew_val_05",
        latitude: 28.6304,
        longitude: -185.0,
      });
      const errorsLow = await validate(dtoLow);
      expect(errorsLow.length).toBeGreaterThan(0);
    });

    it("should reject empty or missing crewId", async () => {
      const dtoEmpty = plainToInstance(LocationPingDto, {
        crewId: "",
        latitude: 28.6304,
        longitude: 77.2177,
      });
      const errors = await validate(dtoEmpty);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe("handleLocationPing event", () => {
    it("should process valid location ping and update Redis", async () => {
      const clientMock: any = {
        id: "sock_ping_01",
        data: { crewId: "driver_delhi_1" },
        emit: jest.fn(),
      };

      const payload = {
        crewId: "driver_delhi_1",
        latitude: 28.6304,
        longitude: 77.2177,
        heading: 120,
        speed: 40,
        timestamp: "2026-10-27T10:00:00.000Z",
      };

      await gateway.handleLocationPing(clientMock, payload);

      expect(redisServiceMock.updateDriverLocation).toHaveBeenCalledTimes(1);
      expect(redisServiceMock.updateDriverLocation).toHaveBeenCalledWith(
        "driver_delhi_1",
        28.6304,
        77.2177,
      );

      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({
          status: "success",
          crewId: "driver_delhi_1",
          latitude: 28.6304,
          longitude: 77.2177,
          timestamp: "2026-10-27T10:00:00.000Z",
        }),
      );
    });

    it("should reject ping with invalid latitude without updating Redis", async () => {
      const clientMock: any = {
        id: "sock_ping_bad_lat",
        data: { crewId: "driver_bad_lat" },
        emit: jest.fn(),
      };

      const payload = {
        crewId: "driver_bad_lat",
        latitude: 105.0, // Invalid latitude > 90
        longitude: 77.2177,
      };

      await gateway.handleLocationPing(clientMock, payload);

      expect(redisServiceMock.updateDriverLocation).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:error",
        expect.objectContaining({
          message: "Invalid coordinate or crew identity payload",
        }),
      );
    });

    it("should reject ping with invalid longitude without updating Redis", async () => {
      const clientMock: any = {
        id: "sock_ping_bad_lon",
        data: { crewId: "driver_bad_lon" },
        emit: jest.fn(),
      };

      const payload = {
        crewId: "driver_bad_lon",
        latitude: 28.6304,
        longitude: -200.0, // Invalid longitude < -180
      };

      await gateway.handleLocationPing(clientMock, payload);

      expect(redisServiceMock.updateDriverLocation).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:error",
        expect.objectContaining({
          message: "Invalid coordinate or crew identity payload",
        }),
      );
    });

    it("should reject non-object or null payload gracefully", async () => {
      const clientMock: any = {
        id: "sock_ping_null",
        data: {},
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, null as any);

      expect(redisServiceMock.updateDriverLocation).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith("location:error", {
        message: "Invalid payload: expected JSON object",
      });
    });

    it("should forward a booking location only after core API ownership authorization", async () => {
      const clientMock: any = {
        id: "sock_ping_authorized",
        data: {
          crewId: "crew-123",
          userId: "user-123",
          role: "DRIVER",
          accessToken: "real-access-token",
        },
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, {
        crewId: "crew-123",
        latitude: 28.6304,
        longitude: 77.2177,
        jobId: "123e4567-e89b-42d3-a456-426614174000",
      });

      expect(trackingServiceMock.canAccessJob).toHaveBeenCalledWith(
        clientMock,
        "123e4567-e89b-42d3-a456-426614174000",
        true,
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        "job.location_update",
        expect.objectContaining({
          jobId: "123e4567-e89b-42d3-a456-426614174000",
          crewId: "crew-123",
        }),
      );
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({ trackingStatus: "forwarded" }),
      );
    });

    it("should resolve active job from Redis state bridge when dto.jobId is omitted", async () => {
      (
        trackingServiceMock.getActiveJobForCrew as jest.Mock
      ).mockResolvedValueOnce("456e7890-e89b-42d3-a456-426614174999");
      const clientMock: any = {
        id: "sock_ping_redis_job",
        data: {
          crewId: "crew-789",
          userId: "user-789",
          role: "DRIVER",
          accessToken: "real-access-token",
        },
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, {
        crewId: "crew-789",
        latitude: 28.6304,
        longitude: 77.2177,
      });

      expect(trackingServiceMock.getActiveJobForCrew).toHaveBeenCalledWith(
        "crew-789",
      );
      // Zero database lookup: canAccessJob should NOT be called when resolved via trusted Redis bridge
      expect(trackingServiceMock.canAccessJob).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        "job.location_update",
        expect.objectContaining({
          jobId: "456e7890-e89b-42d3-a456-426614174999",
          crewId: "crew-789",
        }),
      );
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({ trackingStatus: "forwarded" }),
      );
    });

    it("should set trackingStatus to not_requested and not broadcast when crew has no active job and dto.jobId is omitted", async () => {
      (
        trackingServiceMock.getActiveJobForCrew as jest.Mock
      ).mockResolvedValueOnce(null);
      const clientMock: any = {
        id: "sock_ping_idle",
        data: {
          crewId: "crew-idle",
          userId: "user-idle",
          role: "DRIVER",
          accessToken: "real-access-token",
        },
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, {
        crewId: "crew-idle",
        latitude: 28.6304,
        longitude: 77.2177,
      });

      expect(trackingServiceMock.getActiveJobForCrew).toHaveBeenCalledWith(
        "crew-idle",
      );
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({ trackingStatus: "not_requested" }),
      );
    });

    it("should persist GPS but not broadcast a booking when core API denies crew access", async () => {
      (trackingServiceMock.canAccessJob as jest.Mock).mockResolvedValueOnce(
        false,
      );
      const clientMock: any = {
        id: "sock_ping_denied",
        data: {
          crewId: "crew-456",
          userId: "user-456",
          role: "DRIVER",
          accessToken: "real-access-token",
        },
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, {
        crewId: "crew-456",
        latitude: 28.6304,
        longitude: 77.2177,
        jobId: "223e4567-e89b-42d3-a456-426614174001",
      });

      expect(redisServiceMock.updateDriverLocation).toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith(
        "location:ack",
        expect.objectContaining({ trackingStatus: "not_authorized" }),
      );
    });

    it("should handle Redis update errors safely", async () => {
      (
        redisServiceMock.updateDriverLocation as jest.Mock
      ).mockRejectedValueOnce(new Error("Redis connection timed out"));

      const clientMock: any = {
        id: "sock_ping_err",
        data: { crewId: "driver_fail" },
        emit: jest.fn(),
      };

      await gateway.handleLocationPing(clientMock, {
        crewId: "driver_fail",
        latitude: 28.6304,
        longitude: 77.2177,
      });

      expect(clientMock.emit).toHaveBeenCalledWith("location:error", {
        message: "Failed to persist location update",
      });
    });
  });

  describe("handleGoOffline event", () => {
    it("should remove driver from Redis and emit crew:offline_ack", async () => {
      const clientMock: any = {
        id: "sock_offline_01",
        data: { crewId: "driver_off_1" },
        emit: jest.fn(),
      };

      await gateway.handleGoOffline(clientMock, { crewId: "driver_off_1" });

      expect(redisServiceMock.removeDriverLocation).toHaveBeenCalledTimes(1);
      expect(redisServiceMock.removeDriverLocation).toHaveBeenCalledWith(
        "driver_off_1",
      );
      expect(clientMock.emit).toHaveBeenCalledWith(
        "crew:offline_ack",
        expect.objectContaining({
          status: "offline",
          crewId: "driver_off_1",
        }),
      );
    });

    it("should reject offline request if crewId is unknown", async () => {
      const clientMock: any = {
        id: "sock_offline_unknown",
        data: {},
        emit: jest.fn(),
      };

      await gateway.handleGoOffline(clientMock, {});

      expect(redisServiceMock.removeDriverLocation).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith("location:error", {
        message: "Unknown crew identity for offline request",
      });
    });

    it("should ignore a crewId supplied by a socket without an authenticated identity", async () => {
      const clientMock: any = {
        id: "sock_offline_spoof",
        data: {},
        emit: jest.fn(),
      };

      await gateway.handleGoOffline(clientMock, { crewId: "another_crew" });

      expect(redisServiceMock.removeDriverLocation).not.toHaveBeenCalled();
      expect(clientMock.emit).toHaveBeenCalledWith("location:error", {
        message: "Unknown crew identity for offline request",
      });
    });
  });

  describe("handleDisconnect & Multi-Socket Lifecycle", () => {
    it("should handle multi-socket connections safely without deleting active presence", async () => {
      const client1: any = {
        id: "sock_multi_1",
        data: { crewId: "crew_multi_tab" },
        emit: jest.fn(),
      };
      const client2: any = {
        id: "sock_multi_2",
        data: { crewId: "crew_multi_tab" },
        emit: jest.fn(),
      };

      // Both sockets ping for the same crew
      await gateway.handleLocationPing(client1, {
        crewId: "crew_multi_tab",
        latitude: 28.6304,
        longitude: 77.2177,
      });
      await gateway.handleLocationPing(client2, {
        crewId: "crew_multi_tab",
        latitude: 28.6305,
        longitude: 77.2178,
      });

      // Socket 1 disconnects (e.g., closed one tab)
      gateway.handleDisconnect(client1);

      // Verify removeDriverLocation was NOT called on disconnect (relies on natural 15s TTL)
      expect(redisServiceMock.removeDriverLocation).not.toHaveBeenCalled();

      // Socket 2 also disconnects
      gateway.handleDisconnect(client2);
      expect(redisServiceMock.removeDriverLocation).not.toHaveBeenCalled();
    });
  });
});
