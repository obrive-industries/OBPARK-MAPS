import { Test, TestingModule } from "@nestjs/testing";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as jwt from "jsonwebtoken";
import { TrackingController } from "./tracking.controller";
import { TrackingService } from "./tracking.service";
import { BindJobDto } from "./dto/bind-job.dto";
import { ReleaseJobDto } from "./dto/release-job.dto";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";

describe("TrackingController", () => {
  let controller: TrackingController;
  let trackingServiceMock: {
    bindActiveJob: jest.Mock;
    releaseActiveJob: jest.Mock;
  };
  let configServiceMock: {
    get: jest.Mock;
  };

  const VALID_UUID_V4 = "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab";
  const TEST_API_KEY = "service-to-service-key-0123456789-abcdef";
  const TEST_JWT_SECRET = "test-jwt-secret-for-internal-auth";

  beforeEach(async () => {
    trackingServiceMock = {
      bindActiveJob: jest.fn().mockResolvedValue(undefined),
      releaseActiveJob: jest.fn().mockResolvedValue(undefined),
    };

    configServiceMock = {
      get: jest.fn((key: string) => {
        if (key === "MAPS_INTERNAL_API_KEY") return TEST_API_KEY;
        if (key === "JWT_ACCESS_SECRET") return TEST_JWT_SECRET;
        if (key === "NODE_ENV") return "development";
        return undefined;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TrackingController],
      providers: [
        { provide: TrackingService, useValue: trackingServiceMock },
        { provide: ConfigService, useValue: configServiceMock },
      ],
    }).compile();

    controller = module.get<TrackingController>(TrackingController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("Endpoints", () => {
    it("bindJob should invoke trackingService.bindActiveJob and return success response", async () => {
      const dto: BindJobDto = {
        crewId: "crew_101",
        jobId: VALID_UUID_V4,
      };

      const result = await controller.bindJob(dto);

      expect(trackingServiceMock.bindActiveJob).toHaveBeenCalledWith(
        "crew_101",
        VALID_UUID_V4,
      );
      expect(result).toEqual({
        status: "success",
        message: `Crew crew_101 bound to job ${VALID_UUID_V4}`,
        timestamp: expect.any(String),
      });
    });

    it("releaseJob should invoke trackingService.releaseActiveJob and return success response", async () => {
      const dto: ReleaseJobDto = {
        crewId: "crew_101",
      };

      const result = await controller.releaseJob(dto);

      expect(trackingServiceMock.releaseActiveJob).toHaveBeenCalledWith(
        "crew_101",
      );
      expect(result).toEqual({
        status: "success",
        message: "Active job released for crew crew_101",
        timestamp: expect.any(String),
      });
    });
  });

  describe("DTO Validation", () => {
    describe("BindJobDto", () => {
      it("should validate with valid crewId and UUID v4 jobId", async () => {
        const dto = plainToInstance(BindJobDto, {
          crewId: "crew_alpha",
          jobId: VALID_UUID_V4,
        });
        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      });

      it("should reject missing or empty crewId", async () => {
        const dto = plainToInstance(BindJobDto, {
          crewId: "",
          jobId: VALID_UUID_V4,
        });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some((e) => e.property === "crewId")).toBe(true);
      });

      it("should reject non-UUID jobId", async () => {
        const dto = plainToInstance(BindJobDto, {
          crewId: "crew_alpha",
          jobId: "invalid-job-id-12345",
        });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some((e) => e.property === "jobId")).toBe(true);
      });

      it("should reject non-v4 UUID (e.g. UUID v1)", async () => {
        // UUID v1 format (time-based, '1' in version position)
        const uuidV1 = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
        const dto = plainToInstance(BindJobDto, {
          crewId: "crew_alpha",
          jobId: uuidV1,
        });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some((e) => e.property === "jobId")).toBe(true);
      });
    });

    describe("ReleaseJobDto", () => {
      it("should validate with valid crewId", async () => {
        const dto = plainToInstance(ReleaseJobDto, {
          crewId: "crew_bravo",
        });
        const errors = await validate(dto);
        expect(errors).toHaveLength(0);
      });

      it("should reject missing or empty crewId", async () => {
        const dto = plainToInstance(ReleaseJobDto, {
          crewId: "",
        });
        const errors = await validate(dto);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.some((e) => e.property === "crewId")).toBe(true);
      });
    });
  });

  describe("InternalAuthGuard Integration", () => {
    let guard: InternalAuthGuard;

    beforeEach(() => {
      guard = new InternalAuthGuard(
        configServiceMock as unknown as ConfigService,
      );
    });

    function createMockContext(
      headers: Record<string, string>,
    ): ExecutionContext {
      return {
        switchToHttp: () => ({
          getRequest: () => ({
            headers,
          }),
        }),
      } as unknown as ExecutionContext;
    }

    it("should allow access with valid Bearer token matching MAPS_INTERNAL_API_KEY", () => {
      const context = createMockContext({
        authorization: `Bearer ${TEST_API_KEY}`,
      });
      expect(guard.canActivate(context)).toBe(true);
    });

    it("should allow access with valid internal JWT in development", () => {
      const token = jwt.sign(
        { sub: "internal_user_1", role: "INTERNAL", token_use: "access" },
        TEST_JWT_SECRET,
        { algorithm: "HS256", expiresIn: "1h" },
      );
      const context = createMockContext({ authorization: `Bearer ${token}` });
      expect(guard.canActivate(context)).toBe(true);
    });

    it("should reject request when no authentication is provided", () => {
      const context = createMockContext({});
      expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    });

    it("should reject request with invalid API key", () => {
      const context = createMockContext({
        authorization: "Bearer wrong-key-secret-12345678901234567890",
      });
      expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    });
  });
});
