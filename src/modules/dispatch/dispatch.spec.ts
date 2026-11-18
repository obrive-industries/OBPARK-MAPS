/**
 * dispatch.spec.ts
 *
 * Unit tests for the Proximity Dispatch Engine (DispatchEngine).
 * Covers:
 *  - Coordinate validation and default values (DTO)
 *  - Geo-radius filtering (1.2 km included, 5.5 km excluded for 5 km search)
 *  - Heartbeat verification (missing heartbeat → excluded + stale ZREM)
 *  - Single-pipeline heartbeat check for up to 50 candidates
 *  - Authentication guard: missing, malformed, invalid, expired, and valid tokens
 */

import { validate } from "class-validator";
import { ServiceUnavailableException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { FindNearbyCrewDto, NearbyCrewDto } from "./dto/find-nearby-crew.dto";
import { DispatchService } from "./dispatch.service";
import { DevAuthController } from "./dev-auth.controller";
import { DispatchController } from "./dispatch.controller";
import { InternalAuthGuard } from "./guards/internal-auth.guard";
import * as jwt from "jsonwebtoken";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeDto(overrides: Partial<FindNearbyCrewDto> = {}) {
  const base = { latitude: 28.6304, longitude: 77.2177, ...overrides };
  return plainToInstance(FindNearbyCrewDto, base);
}

/**
 * Builds a mock Redis client that simulates GEOSEARCH results and pipeline.
 *
 * @param geoEntries  Each entry is [crewId, distanceKm, [lon, lat]]
 * @param heartbeats  Map of crewId → heartbeat value ('online' | null)
 */
function buildMockRedisClient(
  geoEntries: [string, string, [string, string]][],
  heartbeats: Record<string, string | null>,
) {
  // Pipeline mock
  const pipelineExecResults = (ids: string[]) =>
    ids.map((id) => [null, heartbeats[id] ?? null]);

  const pipelineCommands: string[] = [];
  const pipelineMock = {
    get: jest.fn((key: string) => {
      const crewId = key.replace("crew:heartbeat:", "");
      pipelineCommands.push(crewId);
      return pipelineMock;
    }),
    exec: jest.fn(async () => pipelineExecResults(pipelineCommands)),
  };

  const clientMock = {
    call: jest.fn(async (..._args: unknown[]) => geoEntries),
    pipeline: jest.fn(() => {
      pipelineCommands.length = 0;
      return pipelineMock;
    }),
    zrem: jest.fn().mockResolvedValue(1),
  };

  return { clientMock, pipelineMock };
}

/** Returns a mock RedisService wrapping the given client mock. */
function buildMockRedisService(
  clientMock: ReturnType<typeof buildMockRedisClient>["clientMock"],
) {
  return { getClient: () => clientMock };
}

// ─── 1. DTO Validation & Defaults ────────────────────────────────────────────

describe("NearbyCrewDto — validation and defaults", () => {
  it("passes with valid latitude and longitude", async () => {
    const dto = makeDto();
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
  });

  it("defaults radiusKm to 5.0 when omitted", () => {
    const dto = makeDto();
    expect(dto.radiusKm).toBe(5.0);
  });

  it("defaults limit to 10 when omitted", () => {
    const dto = makeDto();
    expect(dto.limit).toBe(10);
  });

  it("accepts custom radiusKm within range", async () => {
    const dto = makeDto({ radiusKm: 15 });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
    expect(dto.radiusKm).toBe(15);
  });

  it("accepts custom limit within range", async () => {
    const dto = makeDto({ limit: 25 });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
    expect(dto.limit).toBe(25);
  });

  it("rejects latitude < -90", async () => {
    const dto = makeDto({ latitude: -91 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "latitude")).toBe(true);
  });

  it("rejects latitude > 90", async () => {
    const dto = makeDto({ latitude: 91 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "latitude")).toBe(true);
  });

  it("rejects longitude < -180", async () => {
    const dto = makeDto({ longitude: -181 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "longitude")).toBe(true);
  });

  it("rejects longitude > 180", async () => {
    const dto = makeDto({ longitude: 181 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "longitude")).toBe(true);
  });

  it("rejects radiusKm < 0.5", async () => {
    const dto = makeDto({ radiusKm: 0.4 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "radiusKm")).toBe(true);
  });

  it("rejects radiusKm > 50", async () => {
    const dto = makeDto({ radiusKm: 51 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "radiusKm")).toBe(true);
  });

  it("rejects limit < 1", async () => {
    const dto = makeDto({ limit: 0 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "limit")).toBe(true);
  });

  it("rejects limit > 50", async () => {
    const dto = makeDto({ limit: 51 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "limit")).toBe(true);
  });

  it("rejects missing latitude", async () => {
    const dto = plainToInstance(NearbyCrewDto, { longitude: 77.2177 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "latitude")).toBe(true);
  });

  it("rejects missing longitude", async () => {
    const dto = plainToInstance(NearbyCrewDto, { latitude: 28.6304 });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === "longitude")).toBe(true);
  });
});

// ─── 2. Geo-Radius Filtering ──────────────────────────────────────────────────

describe("DispatchService — geo-radius filtering", () => {
  /**
   * EXACT BOUNDARY SCENARIO (spec acceptance criterion)
   *
   * Origin: 28.6304, 77.2177 (Connaught Place, Delhi NCR)
   * Crew A "crew_near" → 28.6328, 77.2195 ≈ 1.2 km away  → MUST be included
   * Crew B "crew_far"  → 28.6768, 77.2177 ≈ 5.5 km away  → MUST be excluded
   * Search radius: 5 km
   *
   * Redis GEOSEARCH enforces the radius boundary; our service passes radiusKm=5
   * to Redis which returns only crew_near. This test verifies:
   *   1. GEOSEARCH is called with '5' as the radius value
   *   2. Longitude (77.2177) is passed BEFORE latitude (28.6304) to Redis
   *   3. Only crew_near appears in the response (crew_far is absent)
   *   4. Distances and coordinates are parsed correctly
   *
   * Note: The mock simulates what Redis returns after applying BYRADIUS 5 KM —
   * only crew_near, because crew_far (5.5 km) falls outside the boundary.
   */
  it("EXACT BOUNDARY: includes crew_near at 1.2 km and excludes crew_far at 5.5 km (5 km radius)", async () => {
    // Realistic Delhi NCR coordinates matching the spec's origin point.
    // crew_near: 28.6328, 77.2195 → haversine distance ≈ 1.18 km from origin
    // crew_far:  28.6768, 77.2177 → haversine distance ≈ 5.15 km from origin (outside 5 km)
    // Redis returns only crew_near after applying BYRADIUS 5 KM — we simulate that.
    const ORIGIN_LAT = 28.6304;
    const ORIGIN_LNG = 77.2177;

    const geoEntries: [string, string, [string, string]][] = [
      // Only crew_near is returned by Redis (crew_far is filtered by BYRADIUS 5 KM)
      ["crew_near", "1.182", ["77.2195", "28.6328"]],
    ];
    const heartbeats: Record<string, string | null> = { crew_near: "online" };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(ORIGIN_LAT, ORIGIN_LNG, 5, 10);

    // ── Verify GEOSEARCH was called with the correct arguments ────────────────
    const [cmd, key, fromLonLat, lon, lat, byRadius, radius, km] =
      clientMock.call.mock.calls[0];
    expect(cmd).toBe("GEOSEARCH");
    expect(key).toBe("crew:geo:locations");
    expect(fromLonLat).toBe("FROMLONLAT");
    // Longitude must be passed BEFORE latitude (Redis convention)
    expect(lon).toBe(ORIGIN_LNG.toString()); // '77.2177'
    expect(lat).toBe(ORIGIN_LAT.toString()); // '28.6304'
    expect(byRadius).toBe("BYRADIUS");
    expect(radius).toBe("5"); // radiusKm=5
    expect(km).toBe("KM");

    // ── Verify result contains only crew_near ─────────────────────────────────
    expect(result.status).toBe("success");
    expect(result.origin).toEqual({
      latitude: ORIGIN_LAT,
      longitude: ORIGIN_LNG,
    });
    expect(result.radiusKm).toBe(5);
    expect(result.totalFound).toBe(1);
    expect(result.candidates).toHaveLength(1);

    const near = result.candidates[0];
    expect(near.crewId).toBe("crew_near");
    expect(near.distanceKm).toBeCloseTo(1.182, 2);
    expect(near.coordinates.latitude).toBeCloseTo(28.6328, 4);
    expect(near.coordinates.longitude).toBeCloseTo(77.2195, 4);

    // ── Verify crew_far is absent (excluded by GEOSEARCH radius boundary) ─────
    expect(
      result.candidates.find((c) => c.crewId === "crew_far"),
    ).toBeUndefined();
  });

  it("includes a crew member at 1.2 km and excludes one at 5.5 km for a 5 km search", async () => {
    // Redis GEOSEARCH is simulated: return only the 1.2 km member
    // (5.5 km member would be excluded by Redis COUNT+BYRADIUS — we simulate that)
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_near", "1.200", ["77.2195", "28.6328"]],
    ];
    const heartbeats: Record<string, string | null> = { crew_near: "online" };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result.status).toBe("success");
    expect(result.totalFound).toBe(1);
    expect(result.candidates[0].crewId).toBe("crew_near");
    expect(result.candidates[0].distanceKm).toBeCloseTo(1.2);
    // Verify the 5.5 km crew is NOT present
    expect(
      result.candidates.find((c) => c.crewId === "crew_far"),
    ).toBeUndefined();
  });

  it("excludes a crew member at 5.5 km (simulated as not returned by GEOSEARCH)", async () => {
    // When 5.5 km member is beyond radius, Redis returns nothing for it.
    // Here we verify an empty result for a scenario where only far crew exist.
    const geoEntries: [string, string, [string, string]][] = [];
    const heartbeats: Record<string, string | null> = {};
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result.totalFound).toBe(0);
    expect(result.candidates).toHaveLength(0);
  });

  it("returns candidates sorted ascending by distance", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_a", "0.500", ["77.2180", "28.6310"]],
      ["crew_b", "1.200", ["77.2195", "28.6328"]],
      ["crew_c", "3.800", ["77.2400", "28.6600"]],
    ];
    const heartbeats: Record<string, string | null> = {
      crew_a: "online",
      crew_b: "online",
      crew_c: "online",
    };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result.candidates.map((c) => c.crewId)).toEqual([
      "crew_a",
      "crew_b",
      "crew_c",
    ]);
  });

  it("filters heartbeats before sorting and applying the result limit", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_stale_nearest", "0.100", ["77.2180", "28.6310"]],
      ["crew_active_near", "1.500", ["77.2190", "28.6320"]],
      ["crew_stale_next", "2.000", ["77.2200", "28.6330"]],
      ["crew_active_far", "2.500", ["77.2210", "28.6340"]],
      ["crew_active_farthest", "3.500", ["77.2220", "28.6350"]],
    ];
    const heartbeats: Record<string, string | null> = {
      crew_stale_nearest: null,
      crew_active_near: "online",
      crew_stale_next: null,
      crew_active_far: "online",
      crew_active_farthest: "online",
    };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const service = new DispatchService(
      buildMockRedisService(clientMock) as any,
    );

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 2);

    expect(result.candidates.map((candidate) => candidate.crewId)).toEqual([
      "crew_active_near",
      "crew_active_far",
    ]);
    expect(result.totalFound).toBe(2);
    expect(clientMock.call.mock.calls[0]).not.toContain("COUNT");
  });
});

// ─── 3. Heartbeat Verification ───────────────────────────────────────────────

describe("DispatchService — heartbeat verification", () => {
  it("excludes crew members whose heartbeat key is missing", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_alive", "0.800", ["77.2185", "28.6315"]],
      ["crew_dead", "1.500", ["77.2200", "28.6340"]],
    ];
    const heartbeats: Record<string, string | null> = {
      crew_alive: "online",
      crew_dead: null, // heartbeat missing
    };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result.totalFound).toBe(1);
    expect(result.candidates[0].crewId).toBe("crew_alive");
    expect(
      result.candidates.find((c) => c.crewId === "crew_dead"),
    ).toBeUndefined();
  });

  it("calls ZREM to remove stale crew ID from crew:geo:locations", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_stale", "2.000", ["77.2210", "28.6350"]],
    ];
    const heartbeats: Record<string, string | null> = { crew_stale: null };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    // Allow async ZREM to be called
    await new Promise((r) => setImmediate(r));
    expect(clientMock.zrem).toHaveBeenCalledWith(
      "crew:geo:locations",
      "crew_stale",
    );
  });

  it("does not remove possible live crew when a heartbeat pipeline command fails", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_unknown_state", "0.500", ["77.2195", "28.6328"]],
    ];
    const { clientMock, pipelineMock } = buildMockRedisClient(geoEntries, {});
    pipelineMock.exec.mockRejectedValueOnce(
      new Error("Redis pipeline connection reset"),
    );
    const service = new DispatchService(
      buildMockRedisService(clientMock) as any,
    );

    await expect(
      service.findNearbyCrew(28.6304, 77.2177, 5, 10),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(clientMock.zrem).not.toHaveBeenCalled();
  });

  it("returns service unavailable instead of an empty success result when GEOSEARCH fails", async () => {
    const { clientMock } = buildMockRedisClient([], {});
    clientMock.call.mockRejectedValueOnce(new Error("Redis unavailable"));
    const service = new DispatchService(
      buildMockRedisService(clientMock) as any,
    );

    await expect(
      service.findNearbyCrew(28.6304, 77.2177, 5, 10),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("returns service unavailable when GEOSEARCH returns an invalid response", async () => {
    const { clientMock } = buildMockRedisClient([], {});
    clientMock.call.mockResolvedValueOnce(null);
    const service = new DispatchService(
      buildMockRedisService(clientMock) as any,
    );

    await expect(
      service.findNearbyCrew(28.6304, 77.2177, 5, 10),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("uses a single Redis pipeline for heartbeat checks (not sequential GETs)", async () => {
    const geoEntries: [string, string, [string, string]][] = Array.from(
      { length: 50 },
      (_, i) =>
        [`crew_${i}`, `${(i * 0.1).toFixed(3)}`, ["77.2177", "28.6304"]] as [
          string,
          string,
          [string, string],
        ],
    );

    const heartbeats: Record<string, string | null> = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`crew_${i}`, "online"]),
    );
    const { clientMock, pipelineMock } = buildMockRedisClient(
      geoEntries,
      heartbeats,
    );
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    await service.findNearbyCrew(28.6304, 77.2177, 5, 50);

    // pipeline() created exactly once, exec() called exactly once
    expect(clientMock.pipeline).toHaveBeenCalledTimes(1);
    expect(pipelineMock.exec).toHaveBeenCalledTimes(1);
    // pipeline.get() called once per candidate
    expect(pipelineMock.get).toHaveBeenCalledTimes(50);
    // client.call (sequential GET) should NOT have been called directly for heartbeats
    // client.call is only used for GEOSEARCH
    expect(clientMock.call).toHaveBeenCalledTimes(1);
  });
});

// ─── 4. Response Contract ────────────────────────────────────────────────────

describe("DispatchService — response contract", () => {
  it("returns correct response shape", async () => {
    const geoEntries: [string, string, [string, string]][] = [
      ["crew_example", "0.320", ["77.2195", "28.6328"]],
    ];
    const heartbeats: Record<string, string | null> = {
      crew_example: "online",
    };
    const { clientMock } = buildMockRedisClient(geoEntries, heartbeats);
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result).toMatchObject({
      status: "success",
      origin: { latitude: 28.6304, longitude: 77.2177 },
      radiusKm: 5,
      totalFound: 1,
      candidates: [
        {
          crewId: "crew_example",
          distanceKm: 0.32,
          coordinates: { latitude: 28.6328, longitude: 77.2195 },
        },
      ],
    });
  });

  it("returns empty candidates array when no crew found", async () => {
    const { clientMock } = buildMockRedisClient([], {});
    const redisService = buildMockRedisService(clientMock);
    const service = new DispatchService(redisService as any);

    const result = await service.findNearbyCrew(28.6304, 77.2177, 5, 10);

    expect(result.status).toBe("success");
    expect(result.totalFound).toBe(0);
    expect(result.candidates).toEqual([]);
  });
});

// ─── Module 9: Active Drivers (admin radar) ───────────────────────────────────

/** Mock Redis client for SCAN (in pages) + GEOPOS. */
function buildActiveDriversClient(
  scanPages: string[][],
  positions: Record<string, [string, string] | null>,
) {
  let page = 0;
  return {
    scan: jest.fn(async () => {
      const keys = scanPages[page] ?? [];
      page++;
      const nextCursor = page < scanPages.length ? String(page) : "0";
      return [nextCursor, keys];
    }),
    geopos: jest.fn(async (_key: string, ...ids: string[]) =>
      ids.map((id) => positions[id] ?? null),
    ),
    keys: jest.fn(),
  };
}

describe("DispatchService — getOnlineCrewLocations (Module 9)", () => {
  it("returns online crew with latitude/longitude in the right order", async () => {
    const client = buildActiveDriversClient(
      [["crew:heartbeat:crew_a"]],
      { crew_a: ["77.2195", "28.6328"] }, // Redis order: [lon, lat]
    );
    const service = new DispatchService({ getClient: () => client } as any);

    const drivers = await service.getOnlineCrewLocations();

    expect(drivers).toEqual([
      { crewId: "crew_a", latitude: 28.6328, longitude: 77.2195 },
    ]);
  });

  it("reads all SCAN pages and never uses the blocking KEYS command", async () => {
    const client = buildActiveDriversClient(
      [["crew:heartbeat:crew_a"], ["crew:heartbeat:crew_b"]],
      { crew_a: ["77.21", "28.63"], crew_b: ["77.22", "28.64"] },
    );
    const service = new DispatchService({ getClient: () => client } as any);

    const drivers = await service.getOnlineCrewLocations();

    expect(client.scan).toHaveBeenCalledTimes(2);
    expect(client.keys).not.toHaveBeenCalled();
    expect(drivers.map((d) => d.crewId)).toEqual(["crew_a", "crew_b"]);
  });

  it("skips crew that have a heartbeat but no GPS position", async () => {
    const client = buildActiveDriversClient(
      [["crew:heartbeat:crew_a", "crew:heartbeat:crew_no_gps"]],
      { crew_a: ["77.21", "28.63"], crew_no_gps: null },
    );
    const service = new DispatchService({ getClient: () => client } as any);

    const drivers = await service.getOnlineCrewLocations();

    expect(drivers.map((d) => d.crewId)).toEqual(["crew_a"]);
  });

  it("returns an empty list without calling GEOPOS when nobody is online", async () => {
    const client = buildActiveDriversClient([[]], {});
    const service = new DispatchService({ getClient: () => client } as any);

    expect(await service.getOnlineCrewLocations()).toEqual([]);
    expect(client.geopos).not.toHaveBeenCalled();
  });

  it("returns 503 (not an empty list) when Redis fails", async () => {
    const client = buildActiveDriversClient([["crew:heartbeat:crew_a"]], {});
    client.scan.mockRejectedValueOnce(new Error("Redis unavailable"));
    const service = new DispatchService({ getClient: () => client } as any);

    await expect(service.getOnlineCrewLocations()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe("DispatchController — GET /dispatch/active-drivers (Module 9)", () => {
  it("wraps the drivers list with status and totalOnline", async () => {
    const drivers = [{ crewId: "crew_a", latitude: 28.63, longitude: 77.21 }];
    const dispatchService = {
      getOnlineCrewLocations: jest.fn().mockResolvedValue(drivers),
    };
    const controller = new DispatchController(dispatchService as any);

    expect(await controller.getActiveDrivers()).toEqual({
      status: "success",
      totalOnline: 1,
      drivers,
    });
  });
});

// ─── Module 9: Single crew location (admin single-crew view) ─────────────────

/** Mock Redis client whose pipeline returns [PTTL result, GEOPOS result]. */
function buildCrewLocationClient(
  ttlMs: number,
  position: [string, string] | null,
) {
  const pipeline = {
    pttl: jest.fn().mockReturnThis(),
    geopos: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([
      [null, ttlMs],
      [null, [position]],
    ]),
  };
  return { pipeline: jest.fn(() => pipeline), pipelineMock: pipeline };
}

describe("DispatchService — getCrewLocation (Module 9)", () => {
  it("returns position and last ping time worked out from the heartbeat lifetime", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-02T10:00:00.000Z"));
    try {
      // 12 s of the 15 s heartbeat left -> last ping was 3 s ago
      const client = buildCrewLocationClient(12_000, ["77.2195", "28.6328"]);
      const service = new DispatchService({ getClient: () => client } as any);

      const result = await service.getCrewLocation("user-1");

      expect(result).toEqual({
        crewId: "user-1",
        online: true,
        latitude: 28.6328,
        longitude: 77.2195,
        lastPing: "2026-11-02T09:59:57.000Z",
      });
      expect(client.pipelineMock.pttl).toHaveBeenCalledWith(
        "crew:heartbeat:user-1",
      );
      expect(client.pipelineMock.geopos).toHaveBeenCalledWith(
        "crew:geo:locations",
        "user-1",
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("returns online: false when the heartbeat has expired", async () => {
    const client = buildCrewLocationClient(-2, ["77.2195", "28.6328"]);
    const service = new DispatchService({ getClient: () => client } as any);

    expect(await service.getCrewLocation("user-1")).toEqual({
      crewId: "user-1",
      online: false,
    });
  });

  it("returns online: false when there is a heartbeat but no GPS position", async () => {
    const client = buildCrewLocationClient(10_000, null);
    const service = new DispatchService({ getClient: () => client } as any);

    expect(await service.getCrewLocation("user-1")).toEqual({
      crewId: "user-1",
      online: false,
    });
  });

  it("returns 503 when Redis fails", async () => {
    const client = buildCrewLocationClient(10_000, null);
    client.pipelineMock.exec.mockRejectedValueOnce(
      new Error("Redis unavailable"),
    );
    const service = new DispatchService({ getClient: () => client } as any);

    await expect(service.getCrewLocation("user-1")).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe("DispatchService — getCrewLocation partial Redis failure (Module 9)", () => {
  it("returns 503 when one command inside the Redis pipeline fails", async () => {
    const client = buildCrewLocationClient(10_000, null);
    // exec() succeeds, but the PTTL command inside it reports an error
    client.pipelineMock.exec.mockResolvedValueOnce([
      [new Error("WRONGTYPE"), null],
      [null, [null]],
    ]);
    const service = new DispatchService({ getClient: () => client } as any);

    await expect(service.getCrewLocation("user-1")).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe("DispatchController — GET /dispatch/crew/:crewId/location (Module 9)", () => {
  it("rejects an invalid crewId", async () => {
    const dispatchService = { getCrewLocation: jest.fn() };
    const controller = new DispatchController(dispatchService as any);

    await expect(controller.getCrewLocation("bad id!")).rejects.toThrow(
      "Invalid crewId",
    );
    expect(dispatchService.getCrewLocation).not.toHaveBeenCalled();
  });

  it("wraps the result with status success", async () => {
    const dispatchService = {
      getCrewLocation: jest
        .fn()
        .mockResolvedValue({ crewId: "user-1", online: false }),
    };
    const controller = new DispatchController(dispatchService as any);

    expect(await controller.getCrewLocation("user-1")).toEqual({
      status: "success",
      crewId: "user-1",
      online: false,
    });
  });
});

// ─── 5. Authentication Guard ──────────────────────────────────────────────────

describe("InternalAuthGuard — authentication", () => {
  const TEST_SECRET = "test-super-secret-key-for-unit-tests";

  function buildGuard(secret?: string) {
    const configService = {
      get: jest.fn((key: string) =>
        key === "JWT_ACCESS_SECRET" ? (secret ?? TEST_SECRET) : undefined,
      ),
    };
    return new InternalAuthGuard(configService as any);
  }

  function buildContext(authHeader?: string) {
    const request = {
      headers: authHeader ? { authorization: authHeader } : {},
    };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
    } as any;
  }

  it("allows a valid, non-expired token", () => {
    const token = jwt.sign(
      { sub: "simulator-unit", role: "INTERNAL" },
      TEST_SECRET,
      {
        expiresIn: "1h",
      },
    );
    const guard = buildGuard();
    expect(guard.canActivate(buildContext(`Bearer ${token}`))).toBe(true);
  });

  it("issues a development INTERNAL JWT accepted by the Dispatch guard", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const controller = new DevAuthController({
        get: jest.fn().mockReturnValue(TEST_SECRET),
      } as any);
      const { accessToken } = controller.generateDevToken();
      const guard = buildGuard();

      expect(guard.canActivate(buildContext(`Bearer ${accessToken}`))).toBe(
        true,
      );
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  it("rejects application user JWTs for internal nearby-coordinate search", () => {
    const token = jwt.sign(
      { sub: "customer-123", role: "CUSTOMER" },
      TEST_SECRET,
      {
        expiresIn: "1h",
      },
    );
    const guard = buildGuard();
    expect(() => guard.canActivate(buildContext(`Bearer ${token}`))).toThrow(
      "Only the local INTERNAL simulator token may call dispatch",
    );
  });

  it("requires the dedicated high-entropy service key outside local environments", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const apiKey = "service-to-service-key-0123456789-abcdef";
    try {
      const configService = {
        get: jest.fn((key: string) =>
          key === "MAPS_INTERNAL_API_KEY" ? apiKey : undefined,
        ),
      };
      const guard = new InternalAuthGuard(configService as any);
      expect(guard.canActivate(buildContext(`Bearer ${apiKey}`))).toBe(true);
      expect(() => guard.canActivate(buildContext("Bearer invalid"))).toThrow(
        "Invalid service credential",
      );
      const localJwt = jwt.sign(
        { sub: "simulator-unit", role: "INTERNAL" },
        TEST_SECRET,
        { expiresIn: "1h" },
      );
      expect(() =>
        guard.canActivate(buildContext(`Bearer ${localJwt}`)),
      ).toThrow("Invalid service credential");
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  it("accepts the configured internal API key in development", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    const apiKey = "local-internal-api-key-at-least-32-chars";
    try {
      const configService = {
        get: jest.fn((key: string) =>
          key === "MAPS_INTERNAL_API_KEY" ? apiKey : undefined,
        ),
      };
      const guard = new InternalAuthGuard(configService as any);
      expect(guard.canActivate(buildContext(`Bearer ${apiKey}`))).toBe(true);
      expect(() =>
        guard.canActivate(buildContext("Bearer invalid-key")),
      ).toThrow("Invalid service credential");
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  it("accepts the local INTERNAL JWT fallback when the shared API key is configured", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    const apiKey = "local-internal-api-key-at-least-32-chars";
    try {
      const configService = {
        get: jest.fn((key: string) => {
          if (key === "MAPS_INTERNAL_API_KEY") return apiKey;
          if (key === "JWT_ACCESS_SECRET") return TEST_SECRET;
          return undefined;
        }),
      };
      const guard = new InternalAuthGuard(configService as any);
      const token = jwt.sign(
        { sub: "simulator-unit", role: "INTERNAL" },
        TEST_SECRET,
        { expiresIn: "1h" },
      );

      expect(guard.canActivate(buildContext(`Bearer ${token}`))).toBe(true);
      expect(() =>
        guard.canActivate(buildContext("Bearer wrong-api-key")),
      ).toThrow("Invalid service credential");
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  // Module 9: backend's MAPS_INTERNAL_API_KEY must work in development too.
  it("accepts the service key in local development so obpark-backend can call maps", () => {
    const apiKey = "service-to-service-key-0123456789-abcdef";
    const configService = {
      get: jest.fn((key: string) =>
        key === "MAPS_INTERNAL_API_KEY" ? apiKey : TEST_SECRET,
      ),
    };
    const guard = new InternalAuthGuard(configService as any);
    expect(guard.canActivate(buildContext(`Bearer ${apiKey}`))).toBe(true);
  });

  // Module 9: a key shorter than 32 characters is never trusted.
  it("ignores a service key shorter than 32 characters", () => {
    const shortKey = "too-short-key";
    const configService = {
      get: jest.fn((key: string) =>
        key === "MAPS_INTERNAL_API_KEY" ? shortKey : TEST_SECRET,
      ),
    };
    const guard = new InternalAuthGuard(configService as any);
    expect(() => guard.canActivate(buildContext(`Bearer ${shortKey}`))).toThrow(
      "Invalid token",
    );
  });

  // Module 9: production without a configured key must fail closed (503), not let calls through.
  it("returns 503 outside local environments when the service key is not configured", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const configService = { get: jest.fn().mockReturnValue(undefined) };
      const guard = new InternalAuthGuard(configService as any);
      expect(() => guard.canActivate(buildContext("Bearer any-token"))).toThrow(
        "Internal dispatch authentication is not configured",
      );
    } finally {
      process.env.NODE_ENV = originalEnv;
    }
  });

  it("throws UnauthorizedException for missing Authorization header", () => {
    const guard = buildGuard();
    expect(() => guard.canActivate(buildContext())).toThrow(
      "Missing Authorization header",
    );
  });

  it("throws UnauthorizedException for malformed Authorization header (no Bearer prefix)", () => {
    const guard = buildGuard();
    expect(() =>
      guard.canActivate(buildContext("invalid-token-without-bearer")),
    ).toThrow("Malformed Authorization header");
  });

  it("throws UnauthorizedException for malformed Authorization header (extra spaces)", () => {
    const guard = buildGuard();
    expect(() => guard.canActivate(buildContext("Bearer "))).toThrow();
  });

  it("throws UnauthorizedException for an invalid (garbage) token", () => {
    const guard = buildGuard();
    expect(() =>
      guard.canActivate(buildContext("Bearer this.is.garbage")),
    ).toThrow("Invalid token");
  });

  it("throws UnauthorizedException for a token signed with the wrong secret", () => {
    const token = jwt.sign({ sub: "attacker" }, "wrong-secret", {
      expiresIn: "1h",
    });
    const guard = buildGuard();
    expect(() => guard.canActivate(buildContext(`Bearer ${token}`))).toThrow(
      "Invalid token",
    );
  });

  it("throws UnauthorizedException for an expired token", () => {
    // Sign with expiresIn of -1s so it's already expired
    const token = jwt.sign({ sub: "internal-service" }, TEST_SECRET, {
      expiresIn: -1,
    });
    const guard = buildGuard();
    expect(() => guard.canActivate(buildContext(`Bearer ${token}`))).toThrow(
      "Token has expired",
    );
  });

  it("throws UnauthorizedException when JWT_ACCESS_SECRET is not configured", () => {
    const configService = { get: jest.fn().mockReturnValue(undefined) };
    const guard = new InternalAuthGuard(configService as any);
    const token = jwt.sign({ sub: "internal-service" }, TEST_SECRET, {
      expiresIn: "1h",
    });
    expect(() => guard.canActivate(buildContext(`Bearer ${token}`))).toThrow(
      "Simulator authentication is not configured",
    );
  });
});
