/**
 * dispatch.e2e-spec.ts
 *
 * Controller-level E2E tests for POST /dispatch/nearby.
 *
 * HOW THIS WORKS:
 *   Uses @nestjs/testing TestingModule + supertest to spin up a real NestJS
 *   application context without an actual HTTP server (uses `getHttpServer()`
 *   after `app.init()`). Redis is mocked — all tests run without a live Redis
 *   or network connection.
 *
 * MOCK vs REAL:
 *   ALL tests in this file use a mocked RedisService.
 *   None require a live Redis instance.
 *   Real Redis integration remains NOT VERIFIED (see final report).
 *
 * AUTHENTICATION:
 *   The guard uses JWT_ACCESS_SECRET from ConfigService. We override that with
 *   a dedicated test secret so tokens are predictably verifiable.
 *   No production secrets are used or exposed.
 */

import { Test, TestingModule } from "@nestjs/testing";
import { INestApplication, ValidationPipe } from "@nestjs/common";
import * as supertest from "supertest";
import * as jwt from "jsonwebtoken";
import { ConfigModule } from "@nestjs/config";
import { DispatchController } from "../../modules/dispatch/dispatch.controller";
import { DispatchService } from "../../modules/dispatch/dispatch.service";
import { InternalAuthGuard } from "../../modules/dispatch/guards/internal-auth.guard";
import { RedisService } from "../../redis/redis.service";

// ─── Constants ───────────────────────────────────────────────────────────────

const E2E_JWT_SECRET = "e2e-test-only-secret-do-not-use-in-production";

function validToken(overrides: jwt.SignOptions = {}) {
  return jwt.sign({ sub: "simulator-e2e", role: "INTERNAL" }, E2E_JWT_SECRET, {
    expiresIn: "1h",
    ...overrides,
  });
}

// ─── Redis mock factory ──────────────────────────────────────────────────────

/**
 * Builds a mock RedisService whose GEOSEARCH response is fully controlled
 * per-test via `setGeoEntries()` and `setHeartbeats()`.
 */
function buildControllableRedisMock() {
  let geoEntries: [string, string, [string, string]][] = [];
  let heartbeats: Record<string, string | null> = {};

  const pipelineCommands: string[] = [];
  const pipelineMock = {
    get: jest.fn((key: string) => {
      const crewId = key.replace("crew:heartbeat:", "");
      pipelineCommands.push(crewId);
      return pipelineMock;
    }),
    exec: jest.fn(async () =>
      pipelineCommands.map((id) => [null, heartbeats[id] ?? null]),
    ),
  };

  const clientMock = {
    call: jest.fn(async () => geoEntries),
    pipeline: jest.fn(() => {
      pipelineCommands.length = 0;
      return pipelineMock;
    }),
    zrem: jest.fn().mockResolvedValue(1),
  };

  return {
    mock: { getClient: () => clientMock },
    setGeoEntries(entries: [string, string, [string, string]][]) {
      geoEntries = entries;
    },
    setHeartbeats(hb: Record<string, string | null>) {
      heartbeats = hb;
      pipelineCommands.length = 0;
    },
    clientMock,
    pipelineMock,
  };
}

// ─── Test Suite ───────────────────────────────────────────────────────────────

describe("POST /dispatch/nearby (E2E — mocked Redis)", () => {
  let app: INestApplication;
  let redisMock: ReturnType<typeof buildControllableRedisMock>;
  let request: ReturnType<typeof supertest>;

  beforeAll(async () => {
    redisMock = buildControllableRedisMock();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        // Provide test-only JWT secret without touching real .env
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_ACCESS_SECRET: E2E_JWT_SECRET })],
        }),
      ],
      controllers: [DispatchController],
      providers: [
        DispatchService,
        InternalAuthGuard,
        // Override RedisService with our controllable mock
        { provide: RedisService, useValue: redisMock.mock },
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
    request = supertest(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    // Reset mock state before each test
    redisMock.setGeoEntries([]);
    redisMock.setHeartbeats({});
    jest.clearAllMocks();
  });

  // ─── Authentication ──────────────────────────────────────────────────────────

  describe("Authentication", () => {
    it("401 — missing Authorization header", async () => {
      await request
        .post("/dispatch/nearby")
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(401);
    });

    it("401 — malformed header (no Bearer prefix)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", "NotBearer some.token.here")
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(401);
    });

    it("401 — invalid (garbage) token", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", "Bearer this.is.garbage")
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(401);
    });

    it("401 — token signed with wrong secret", async () => {
      const token = jwt.sign({ sub: "attacker" }, "wrong-secret", {
        expiresIn: "1h",
      });
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${token}`)
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(401);
    });

    it("401 — expired token", async () => {
      const token = jwt.sign({ sub: "internal" }, E2E_JWT_SECRET, {
        expiresIn: -1,
      });
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${token}`)
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(401);
    });

    it("200 — valid authenticated request passes guard", async () => {
      redisMock.setGeoEntries([]);
      redisMock.setHeartbeats({});
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(200);
    });
  });

  // ─── Input Validation ────────────────────────────────────────────────────────

  describe("Input validation", () => {
    const auth = () => validToken();

    it("400 — missing latitude", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ longitude: 77.2177 })
        .expect(400);
    });

    it("400 — missing longitude", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304 })
        .expect(400);
    });

    it("400 — latitude out of range (< -90)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: -91, longitude: 77.2177 })
        .expect(400);
    });

    it("400 — latitude out of range (> 90)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 91, longitude: 77.2177 })
        .expect(400);
    });

    it("400 — longitude out of range (< -180)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: -181 })
        .expect(400);
    });

    it("400 — longitude out of range (> 180)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: 181 })
        .expect(400);
    });

    it("400 — radiusKm below minimum (< 0.5)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, radiusKm: 0.4 })
        .expect(400);
    });

    it("400 — radiusKm above maximum (> 50)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, radiusKm: 51 })
        .expect(400);
    });

    it("400 — limit above maximum (> 50)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, limit: 51 })
        .expect(400);
    });

    it("400 — limit below minimum (< 1)", async () => {
      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${auth()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, limit: 0 })
        .expect(400);
    });
  });

  // ─── Success Scenarios ───────────────────────────────────────────────────────

  describe("Success scenarios", () => {
    it("returns empty candidates when no crew found (mocked Redis)", async () => {
      redisMock.setGeoEntries([]);
      redisMock.setHeartbeats({});

      const res = await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(200);

      expect(res.body.status).toBe("success");
      expect(res.body.totalFound).toBe(0);
      expect(res.body.candidates).toEqual([]);
      expect(res.body.origin).toEqual({
        latitude: 28.6304,
        longitude: 77.2177,
      });
    });

    it("returns full response contract with a matching candidate (mocked Redis)", async () => {
      redisMock.setGeoEntries([
        ["crew_alpha", "0.320", ["77.2195", "28.6328"]],
      ]);
      redisMock.setHeartbeats({ crew_alpha: "online" });

      const res = await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, radiusKm: 5 })
        .expect(200);

      expect(res.body).toMatchObject({
        status: "success",
        origin: { latitude: 28.6304, longitude: 77.2177 },
        radiusKm: 5,
        totalFound: 1,
        candidates: [
          {
            crewId: "crew_alpha",
            distanceKm: 0.32,
            coordinates: { latitude: 28.6328, longitude: 77.2195 },
          },
        ],
      });
    });

    it("applies default radiusKm=5 and limit=10 when not provided (mocked Redis)", async () => {
      redisMock.setGeoEntries([]);
      redisMock.setHeartbeats({});

      const res = await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177 })
        .expect(200);

      expect(res.body.radiusKm).toBe(5);
    });
  });

  // ─── Heartbeat Exclusion & Stale Cleanup ─────────────────────────────────────

  describe("Heartbeat exclusion and stale-member cleanup", () => {
    it("excludes crew member with missing heartbeat from response (mocked Redis)", async () => {
      redisMock.setGeoEntries([
        ["crew_active", "0.800", ["77.2185", "28.6315"]],
        ["crew_stale", "1.500", ["77.2200", "28.6340"]],
      ]);
      redisMock.setHeartbeats({ crew_active: "online", crew_stale: null });

      const res = await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, radiusKm: 5 })
        .expect(200);

      expect(res.body.totalFound).toBe(1);
      expect(res.body.candidates[0].crewId).toBe("crew_active");
      const staleInResponse = res.body.candidates.find(
        (c: any) => c.crewId === "crew_stale",
      );
      expect(staleInResponse).toBeUndefined();
    });

    it("triggers async ZREM for stale crew member (mocked Redis)", async () => {
      redisMock.setGeoEntries([
        ["crew_expired", "2.000", ["77.2210", "28.6350"]],
      ]);
      redisMock.setHeartbeats({ crew_expired: null });

      await request
        .post("/dispatch/nearby")
        .set("Authorization", `Bearer ${validToken()}`)
        .send({ latitude: 28.6304, longitude: 77.2177, radiusKm: 5 })
        .expect(200);

      // Allow async fire-and-forget ZREM to run
      await new Promise((r) => setImmediate(r));
      expect(redisMock.clientMock.zrem).toHaveBeenCalledWith(
        "crew:geo:locations",
        "crew_expired",
      );
    });
  });
});
