import Redis from "ioredis";
import { ConfigService } from "@nestjs/config";
import { TrackingService } from "./tracking.service";
import { RedisService } from "../../redis/redis.service";

describe("TrackingService — Live Redis Active Job Integration Tests", () => {
  let redisClient: Redis;
  let redisService: RedisService;
  let trackingService: TrackingService;
  let configService: ConfigService;

  const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
  const REDIS_PORT = Number(process.env.REDIS_PORT || 6379);

  const TEST_CREW_ID = `test_crew_${Date.now()}`;
  const TEST_JOB_ID = "b2c3d4e5-f6a7-4b8c-9d0e-1234567890cd";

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
        if (key === "REDIS_HOST") return REDIS_HOST;
        if (key === "REDIS_PORT") return REDIS_PORT;
        return null;
      }),
    } as unknown as ConfigService;

    redisService = new RedisService(configService);
    (redisService as any).client = redisClient;

    trackingService = new TrackingService(configService, redisService);
  });

  afterAll(async () => {
    // Cleanup any lingering keys
    await redisClient.del(`crew:active_job:${TEST_CREW_ID}`);
    await redisClient.quit();
  });

  it("1. binds active job in Redis with 86400s (24h) TTL", async () => {
    await trackingService.bindActiveJob(TEST_CREW_ID, TEST_JOB_ID);

    // Verify raw key in Redis
    const storedJobId = await redisClient.get(
      `crew:active_job:${TEST_CREW_ID}`,
    );
    expect(storedJobId).toBe(TEST_JOB_ID);

    // Verify 86400s TTL (within 10s leeway for test execution)
    const ttl = await redisClient.ttl(`crew:active_job:${TEST_CREW_ID}`);
    expect(ttl).toBeGreaterThan(86390);
    expect(ttl).toBeLessThanOrEqual(86400);
  });

  it("2. retrieves active job ID accurately from Redis via getActiveJobForCrew", async () => {
    const activeJob = await trackingService.getActiveJobForCrew(TEST_CREW_ID);
    expect(activeJob).toBe(TEST_JOB_ID);
  });

  it("3. releases active job and deletes key from Redis", async () => {
    await trackingService.releaseActiveJob(TEST_CREW_ID);

    // Raw Redis check: key must not exist
    const rawVal = await redisClient.get(`crew:active_job:${TEST_CREW_ID}`);
    expect(rawVal).toBeNull();

    const ttl = await redisClient.ttl(`crew:active_job:${TEST_CREW_ID}`);
    expect(ttl).toBe(-2); // -2 in Redis indicates key does not exist

    // Service method check: returns null
    const activeJob = await trackingService.getActiveJobForCrew(TEST_CREW_ID);
    expect(activeJob).toBeNull();
  });
});
