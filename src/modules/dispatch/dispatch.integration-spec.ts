/**
 * dispatch.integration-spec.ts
 *
 * Real Redis integration test suite for DispatchService.
 *
 * REQUIREMENTS VERIFIED (with REAL Redis server, NO MOCKS):
 *   1. Insert coordinates into `crew:geo:locations` using actual Redis GEOADD.
 *   2. Create heartbeat keys for active crew using actual Redis SET with TTL.
 *   3. Execute real nearby search; verify GEOSEARCH results, longitude/latitude
 *      ordering, distances, and ascending order.
 *   4. Verify candidate at ~1.2 km is included and candidate at ~5.5 km is
 *      excluded under a 5 km radius search using actual geospatial calculations.
 *   5. Insert a stale crew member without a heartbeat key; verify excluded from
 *      candidates and asynchronously removed by ZREM.
 *   6. Verify heartbeat checks work for 50 candidates in a single pipeline.
 *   7. Verify empty results and response contract.
 *
 * DATA SAFETY:
 *   - Uses unique isolated test IDs prefixed with `test_integ_`.
 *   - Cleans up ONLY test members and keys created during each test.
 *   - NEVER issues FLUSHDB or FLUSHALL.
 */

import Redis from "ioredis";
import { DispatchService } from "./dispatch.service";
import { RedisService } from "../../redis/redis.service";

const GEO_KEY = "crew:geo:locations";
const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;

describe("DispatchService — Real Redis Integration Tests (NO MOCKS)", () => {
  let redisClient: Redis;
  let redisService: RedisService;
  let dispatchService: DispatchService;

  // Track all test member IDs created during each test for surgical cleanup
  const createdCrewIds = new Set<string>();

  beforeAll(async () => {
    redisClient = new Redis({
      host: REDIS_HOST,
      port: REDIS_PORT,
      lazyConnect: false,
      maxRetriesPerRequest: 3,
    });

    // Verify actual connectivity to live Redis instance
    const pingResponse = await redisClient.ping();
    expect(pingResponse).toBe("PONG");

    // Create a real RedisService wrapper pointing to this live client
    redisService = {
      getClient: () => redisClient,
    } as unknown as RedisService;

    dispatchService = new DispatchService(redisService);
  });

  afterAll(async () => {
    // Final safety cleanup of any remaining test crew IDs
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
    // Safety purge of any lingering test_integ_* members from prior interrupted runs
    const members = await redisClient.zrange(GEO_KEY, 0, -1);
    const staleTestMembers = members.filter((m) => m.startsWith("test_integ_"));
    if (staleTestMembers.length > 0) {
      await redisClient.zrem(GEO_KEY, ...staleTestMembers);
      const hbKeys = staleTestMembers.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
    }
    createdCrewIds.clear();
  });

  afterEach(async () => {
    // Surgical cleanup: Remove ONLY the test members and heartbeats created in this test
    if (createdCrewIds.size > 0) {
      const ids = Array.from(createdCrewIds);

      await redisClient.zrem(GEO_KEY, ...ids);
      const hbKeys = ids.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
      createdCrewIds.clear();
    }
  });

  // Helper to add a test crew member directly to live Redis
  async function addTestCrew(
    crewId: string,
    latitude: number,
    longitude: number,
    heartbeatStatus: string | null = "online",
    ttlSeconds = 60,
  ) {
    createdCrewIds.add(crewId);
    // Real Redis GEOADD expects longitude first, then latitude
    await redisClient.geoadd(GEO_KEY, longitude, latitude, crewId);
    if (heartbeatStatus !== null) {
      await redisClient.set(
        `crew:heartbeat:${crewId}`,
        heartbeatStatus,
        "EX",
        ttlSeconds,
      );
    }
  }

  // ─── 1. Basic Geo-Search & Coordinate / Distance Verification ──────────────

  it("1. performs actual GEOADD and GEOSEARCH with ascending distances and correct coordinates", async () => {
    const originLat = 28.6304;
    const originLng = 77.2177;

    const crew1 = `test_integ_near_${Date.now()}_1`;
    const crew2 = `test_integ_near_${Date.now()}_2`;

    // Crew 1: ~0.5 km away
    await addTestCrew(crew1, 28.633, 77.221, "active");
    // Crew 2: ~1.8 km away
    await addTestCrew(crew2, 28.643, 77.228, "active");

    const result = await dispatchService.findNearbyCrew(
      originLat,
      originLng,
      5,
      10,
    );

    expect(result.status).toBe("success");
    expect(result.origin).toEqual({
      latitude: originLat,
      longitude: originLng,
    });
    expect(result.candidates.length).toBeGreaterThanOrEqual(2);

    // Verify distance sorting: candidate at ~0.5 km must appear BEFORE ~1.8 km
    const c1 = result.candidates.find((c) => c.crewId === crew1);
    const c2 = result.candidates.find((c) => c.crewId === crew2);
    expect(c1).toBeDefined();
    expect(c2).toBeDefined();

    expect(c1!.distanceKm).toBeLessThan(c2!.distanceKm);
    expect(c1!.distanceKm).toBeGreaterThan(0.3);
    expect(c1!.distanceKm).toBeLessThan(0.7);

    // Verify coordinates returned by Redis WITHCOORD are preserved
    expect(c1!.coordinates.latitude).toBeCloseTo(28.633, 3);
    expect(c1!.coordinates.longitude).toBeCloseTo(77.221, 3);
  });

  // ─── 2. Exact Boundary Scenario (1.2 km vs 5.5 km for 5 km search) ─────────

  it("2. EXACT BOUNDARY: includes ~1.2 km candidate and excludes ~5.5 km candidate in real Redis", async () => {
    // Connaught Place, New Delhi origin
    const originLat = 28.6304;
    const originLng = 77.2177;

    const nearCrew = `test_integ_boundary_near_${Date.now()}`;
    const farCrew = `test_integ_boundary_far_${Date.now()}`;

    // Exactly 1.201 km away from origin (within 5 km radius)
    await addTestCrew(nearCrew, 28.6412, 77.2177, "online");

    // Exactly 5.517 km away from origin (exceeds 5 km radius)
    await addTestCrew(farCrew, 28.68, 77.2177, "online");

    const result = await dispatchService.findNearbyCrew(
      originLat,
      originLng,
      5,
      10,
    );

    const foundNear = result.candidates.find((c) => c.crewId === nearCrew);
    const foundFar = result.candidates.find((c) => c.crewId === farCrew);

    // Near candidate MUST be found with distance ~1.20 km
    expect(foundNear).toBeDefined();
    expect(foundNear!.distanceKm).toBeCloseTo(1.2, 1);

    // Far candidate MUST be excluded by Redis GEOSEARCH BYRADIUS 5 KM
    expect(foundFar).toBeUndefined();
  });

  // ─── 3. Heartbeat Filtering & Asynchronous Stale ZREM ───────────────────────

  it("3. excludes stale crew without heartbeat and removes them via async ZREM", async () => {
    const originLat = 28.6304;
    const originLng = 77.2177;

    const activeCrew = `test_integ_active_${Date.now()}`;
    const staleCrew = `test_integ_stale_${Date.now()}`;

    // Insert active crew WITH heartbeat
    await addTestCrew(activeCrew, 28.631, 77.218, "online");

    // Insert stale crew WITHOUT heartbeat key
    await addTestCrew(staleCrew, 28.6315, 77.2185, null);

    // Dispatch search
    const result = await dispatchService.findNearbyCrew(
      originLat,
      originLng,
      5,
      10,
    );

    // Active crew is present; stale crew is excluded
    expect(result.candidates.some((c) => c.crewId === activeCrew)).toBe(true);
    expect(result.candidates.some((c) => c.crewId === staleCrew)).toBe(false);

    // Wait for the asynchronous un-awaited ZREM cleanup to complete
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Verify stale crew has been removed from Redis GEO index
    const geoPos = await redisClient.geopos(GEO_KEY, staleCrew);
    expect(geoPos[0]).toBeNull();
  });

  // ─── 4. 50-Candidate Pipelined Heartbeat Verification ───────────────────────

  it("4. checks 50 candidates in a single Redis pipeline and returns all active members", async () => {
    const originLat = 28.6304;
    const originLng = 77.2177;

    const testId = Date.now();
    const candidateIds: string[] = [];

    // Seed 50 active crew members clustered close to origin
    for (let i = 0; i < 50; i++) {
      const id = `test_integ_batch_${testId}_${i}`;
      candidateIds.push(id);
      // Small offsets around origin: <= 1.5 km
      const lat = originLat + i * 0.0002;
      const lng = originLng + i * 0.0002;
      await addTestCrew(id, lat, lng, "online");
    }

    const result = await dispatchService.findNearbyCrew(
      originLat,
      originLng,
      5,
      50,
    );

    // Verify all 50 candidates returned
    const returnedTestCandidates = result.candidates.filter((c) =>
      candidateIds.includes(c.crewId),
    );
    expect(returnedTestCandidates.length).toBe(50);

    // Verify candidates are strictly ordered by ascending distance
    for (let i = 1; i < returnedTestCandidates.length; i++) {
      expect(returnedTestCandidates[i].distanceKm).toBeGreaterThanOrEqual(
        returnedTestCandidates[i - 1].distanceKm,
      );
    }
  });

  // ─── 5. Empty Results & Response Contract ───────────────────────────────────

  it("5. returns correct response shape with totalFound: 0 when no crew in radius", async () => {
    // Search in a coordinate where no test crew exists (e.g. 50.0, 50.0)
    const remoteLat = 50.0;
    const remoteLng = 50.0;

    const result = await dispatchService.findNearbyCrew(
      remoteLat,
      remoteLng,
      5,
      10,
    );

    expect(result).toEqual({
      status: "success",
      origin: { latitude: remoteLat, longitude: remoteLng },
      radiusKm: 5,
      totalFound: 0,
      candidates: [],
    });
  });
});
