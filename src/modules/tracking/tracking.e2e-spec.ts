import { Test, TestingModule } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as request from "supertest";
import * as jwt from "jsonwebtoken";
import { ConfigService } from "@nestjs/config";
import { TrackingController } from "./tracking.controller";
import { TrackingService } from "./tracking.service";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";

describe("TrackingController (E2E)", () => {
  let app: INestApplication;
  let trackingService: {
    bindActiveJob: jest.Mock;
    releaseActiveJob: jest.Mock;
  };

  const TEST_JWT_SECRET = "e2e-test-jwt-secret-for-internal-auth-0123456789";
  const VALID_API_KEY = "service-to-service-key-0123456789-abcdef";
  const VALID_JOB_ID = "987e6543-e21b-42d3-a456-426614174000";
  const CREW_ID = "crew_e2e_01";

  function createInternalJwt() {
    return jwt.sign(
      { sub: "test-internal-caller", role: "INTERNAL" },
      TEST_JWT_SECRET,
      { algorithm: "HS256", expiresIn: "1h" },
    );
  }

  beforeAll(async () => {
    trackingService = {
      bindActiveJob: jest.fn().mockResolvedValue(undefined),
      releaseActiveJob: jest.fn().mockResolvedValue(undefined),
    };

    const configServiceMock = {
      get: jest.fn((key: string) => {
        if (key === "MAPS_INTERNAL_API_KEY") return VALID_API_KEY;
        if (key === "JWT_ACCESS_SECRET") return TEST_JWT_SECRET;
        if (key === "NODE_ENV") return "development";
        return null;
      }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [TrackingController],
      providers: [
        { provide: TrackingService, useValue: trackingService },
        { provide: ConfigService, useValue: configServiceMock },
        InternalAuthGuard,
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: false,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("POST /tracking/bind-job", () => {
    it("returns 401 when Authorization header is missing", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .send({ crewId: CREW_ID, jobId: VALID_JOB_ID });

      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/Missing Authorization header/i);
      expect(trackingService.bindActiveJob).not.toHaveBeenCalled();
    });

    it("returns 401 when Bearer token is invalid", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", "Bearer invalid-token-string")
        .send({ crewId: CREW_ID, jobId: VALID_JOB_ID });

      expect(res.status).toBe(401);
      expect(trackingService.bindActiveJob).not.toHaveBeenCalled();
    });

    it("returns 400 when crewId is empty", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", `Bearer ${VALID_API_KEY}`)
        .send({ crewId: "", jobId: VALID_JOB_ID });

      expect(res.status).toBe(400);
      expect(trackingService.bindActiveJob).not.toHaveBeenCalled();
    });

    it("returns 400 when jobId is not a valid UUID v4", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", `Bearer ${VALID_API_KEY}`)
        .send({ crewId: CREW_ID, jobId: "not-a-uuid-format" });

      expect(res.status).toBe(400);
      expect(trackingService.bindActiveJob).not.toHaveBeenCalled();
    });

    it("returns 200 and binds active job with valid API key", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", `Bearer ${VALID_API_KEY}`)
        .send({ crewId: CREW_ID, jobId: VALID_JOB_ID });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "success",
        message: `Crew ${CREW_ID} bound to job ${VALID_JOB_ID}`,
        timestamp: expect.any(String),
      });
      expect(trackingService.bindActiveJob).toHaveBeenCalledWith(
        CREW_ID,
        VALID_JOB_ID,
      );
    });

    it("returns 200 and binds active job with valid internal JWT in dev mode", async () => {
      const token = createInternalJwt();
      const res = await request(app.getHttpServer())
        .post("/tracking/bind-job")
        .set("Authorization", `Bearer ${token}`)
        .send({ crewId: CREW_ID, jobId: VALID_JOB_ID });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("success");
      expect(trackingService.bindActiveJob).toHaveBeenCalledWith(
        CREW_ID,
        VALID_JOB_ID,
      );
    });
  });

  describe("POST /tracking/release-job", () => {
    it("returns 401 when Authorization header is missing", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/release-job")
        .send({ crewId: CREW_ID });

      expect(res.status).toBe(401);
      expect(trackingService.releaseActiveJob).not.toHaveBeenCalled();
    });

    it("returns 400 when crewId is missing or empty", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/release-job")
        .set("Authorization", `Bearer ${VALID_API_KEY}`)
        .send({});

      expect(res.status).toBe(400);
      expect(trackingService.releaseActiveJob).not.toHaveBeenCalled();
    });

    it("returns 200 and releases active job with valid API key", async () => {
      const res = await request(app.getHttpServer())
        .post("/tracking/release-job")
        .set("Authorization", `Bearer ${VALID_API_KEY}`)
        .send({ crewId: CREW_ID });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "success",
        message: `Active job released for crew ${CREW_ID}`,
        timestamp: expect.any(String),
      });
      expect(trackingService.releaseActiveJob).toHaveBeenCalledWith(CREW_ID);
    });
  });
});
