import { Test, TestingModule } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as request from "supertest";
import { DispatchController } from "../dispatch/dispatch.controller";
import { DispatchService } from "../dispatch/dispatch.service";
import { TrackingController } from "../tracking/tracking.controller";
import { TrackingService } from "../tracking/tracking.service";
import { HealthController } from "../../health.controller";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import { ConfigService } from "@nestjs/config";
import { RedisService } from "../../redis/redis.service";

describe("Cross-Repository Executable HTTP Contract Tests (Maps Endpoints)", () => {
  let app: INestApplication;
  const TEST_INTERNAL_KEY = "test-internal-service-key-at-least-32-chars-long";
  const TEST_JWT_SECRET = "test-jwt-access-secret-at-least-32-chars-long";
  const VALID_AUTH_HEADER = `Bearer ${TEST_INTERNAL_KEY}`;

  let mockRedisClient: any;
  let mockRedisService: Partial<RedisService>;
  let mockTrackingService: Partial<TrackingService>;

  beforeAll(async () => {
    mockRedisClient = {
      ping: jest.fn().mockResolvedValue("PONG"),
      call: jest.fn(),
      scan: jest.fn().mockResolvedValue(["0", []]),
      pipeline: jest.fn(),
      get: jest.fn(),
      set: jest.fn().mockResolvedValue("OK"),
      del: jest.fn().mockResolvedValue(1),
    };

    mockRedisService = {
      getClient: jest.fn().mockReturnValue(mockRedisClient),
    };

    mockTrackingService = {
      bindActiveJob: jest.fn().mockResolvedValue(undefined),
      releaseActiveJob: jest.fn().mockResolvedValue(undefined),
      publishJobStatus: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [DispatchController, TrackingController, HealthController],
      providers: [
        DispatchService,
        {
          provide: TrackingService,
          useValue: mockTrackingService,
        },
        {
          provide: RedisService,
          useValue: mockRedisService,
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: any) => {
              if (key === "MAPS_INTERNAL_API_KEY") return TEST_INTERNAL_KEY;
              if (key === "JWT_ACCESS_SECRET") return TEST_JWT_SECRET;
              return defaultValue;
            }),
          },
        },
        InternalAuthGuard,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  describe("1. POST /dispatch/nearby contract", () => {
    it("rejects unauthenticated requests with 401", async () => {
      await request(app.getHttpServer())
        .post("/dispatch/nearby")
        .send({ latitude: 28.6139, longitude: 77.209 })
        .expect(401);
    });

    it("rejects invalid coordinates with 400", async () => {
      await request(app.getHttpServer())
        .post("/dispatch/nearby")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ latitude: 999, longitude: 77.209 })
        .expect(400);
    });

    it("returns candidates array matching contract with 200", async () => {
      // Mock GEOSEARCH returning crew_1 at (77.209, 28.614)
      mockRedisClient.call.mockResolvedValue([
        ["crew_1", "0.500", ["77.2090", "28.6140"]],
      ]);
      const pipelineMock = {
        get: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([[null, "online"]]),
      };
      mockRedisClient.pipeline.mockReturnValue(pipelineMock);

      const res = await request(app.getHttpServer())
        .post("/dispatch/nearby")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ latitude: 28.6139, longitude: 77.209, radiusKm: 5, limit: 10 })
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.origin).toEqual({ latitude: 28.6139, longitude: 77.209 });
      expect(res.body.radiusKm).toBe(5);
      expect(res.body.totalFound).toBe(1);
      expect(Array.isArray(res.body.candidates)).toBe(true);
      expect(res.body.candidates[0]).toEqual({
        crewId: "crew_1",
        distanceKm: 0.5,
        coordinates: {
          latitude: 28.614,
          longitude: 77.209,
        },
      });
    });
  });

  describe("2. GET /dispatch/active-drivers contract", () => {
    it("returns drivers array matching contract with 200", async () => {
      mockRedisClient.scan.mockResolvedValue([
        "0",
        ["crew:heartbeat:crew_online"],
      ]);
      mockRedisClient.geopos = jest
        .fn()
        .mockResolvedValue([["77.2090", "28.6140"]]);

      const res = await request(app.getHttpServer())
        .get("/dispatch/active-drivers")
        .set("Authorization", VALID_AUTH_HEADER)
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.totalOnline).toBe(1);
      expect(Array.isArray(res.body.drivers)).toBe(true);
      expect(res.body.drivers[0]).toEqual({
        crewId: "crew_online",
        latitude: 28.614,
        longitude: 77.209,
      });
    });
  });

  describe("3. GET /dispatch/crew/:crewId/location contract", () => {
    it("rejects invalid crewId formatting with 400", async () => {
      await request(app.getHttpServer())
        .get("/dispatch/crew/invalid_crew!/location")
        .set("Authorization", VALID_AUTH_HEADER)
        .expect(400);
    });

    it("returns online: false for unknown or offline crew with 200", async () => {
      const pipelineMock = {
        pttl: jest.fn().mockReturnThis(),
        geopos: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([
          [null, -2],
          [null, [null]],
        ]),
      };
      mockRedisClient.pipeline.mockReturnValue(pipelineMock);

      const res = await request(app.getHttpServer())
        .get("/dispatch/crew/crew_999/location")
        .set("Authorization", VALID_AUTH_HEADER)
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.crewId).toBe("crew_999");
      expect(res.body.online).toBe(false);
    });

    it("returns online: true with coordinates when crew has active heartbeat", async () => {
      const pipelineMock = {
        pttl: jest.fn().mockReturnThis(),
        geopos: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([
          [null, 12000], // 12 seconds remaining on 15s TTL
          [null, [["77.2090", "28.6140"]]],
        ]),
      };
      mockRedisClient.pipeline.mockReturnValue(pipelineMock);

      const res = await request(app.getHttpServer())
        .get("/dispatch/crew/crew_alive/location")
        .set("Authorization", VALID_AUTH_HEADER)
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.crewId).toBe("crew_alive");
      expect(res.body.online).toBe(true);
      expect(res.body.latitude).toBe(28.614);
      expect(res.body.longitude).toBe(77.209);
      expect(typeof res.body.lastPing).toBe("string");
    });
  });

  describe("4. POST /tracking/bind-job contract", () => {
    it("rejects non-UUID jobId with 400", async () => {
      await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ crewId: "crew_1", jobId: "not-a-uuid" })
        .expect(400);
    });

    it("binds crew to job with valid UUID and returns 200", async () => {
      const validUuid = "123e4567-e89b-42d3-a456-426614174000";
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ crewId: "crew_1", jobId: validUuid })
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(mockTrackingService.bindActiveJob).toHaveBeenCalledWith(
        "crew_1",
        validUuid,
      );
    });
  });

  describe("5. POST /tracking/release-job contract", () => {
    it("releases crew active job and returns 200", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/release-job")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ crewId: "crew_1" })
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(mockTrackingService.releaseActiveJob).toHaveBeenCalledWith(
        "crew_1",
      );
    });
  });

  describe("6. POST /tracking/job-status contract", () => {
    it("broadcasts job status with valid UUID and returns 200", async () => {
      const validUuid = "123e4567-e89b-42d3-a456-426614174000";
      const res = await request(app.getHttpServer())
        .post("/tracking/job-status")
        .set("Authorization", VALID_AUTH_HEADER)
        .send({ jobId: validUuid, status: "IN_PROGRESS" })
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.jobStatus).toBe("IN_PROGRESS");
      expect(mockTrackingService.publishJobStatus).toHaveBeenCalledWith(
        validUuid,
        "IN_PROGRESS",
      );
    });
  });

  describe("7. GET /health/ready contract", () => {
    it("returns 200 and healthy dependencies when Redis is connected", async () => {
      mockRedisClient.ping.mockResolvedValue("PONG");

      const res = await request(app.getHttpServer())
        .get("/health/ready")
        .expect(200);

      expect(res.body.status).toBe("ok");
      expect(res.body.dependencies.redis).toBe("ok");
      expect(res.body.dependencies.memory).toBe("ok");
      expect(typeof res.body.system?.uptimeSeconds).toBe("number");
    });

    it("returns 503 when Redis is unavailable", async () => {
      mockRedisClient.ping.mockRejectedValue(new Error("Connection reset"));

      const res = await request(app.getHttpServer())
        .get("/health/ready")
        .expect(503);

      expect(res.body.status).toBe("error");
      expect(res.body.dependencies.redis).toBe("unavailable");
    });
  });
});
