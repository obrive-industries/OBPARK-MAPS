/**
 * dispatch.benchmark.ts
 *
 * Latency Benchmark Suite for Proximity Dispatch Engine.
 *
 * Exercises:
 *   - Real HTTP server via NestJS Application on localhost
 *   - Real JWT Bearer authentication guard
 *   - ValidationPipe request parsing
 *   - DispatchService execution
 *   - Real Redis server (127.0.0.1:6379) executing GEOSEARCH and pipelined heartbeats
 *
 * Measures:
 *   1. Sequential Baseline (Concurrency = 1, 1,000 requests)
 *   2. Concurrent Run (Concurrency = 5, 1,000 requests)
 *   3. Service/Redis Direct Execution Latency (1,000 invocations)
 *
 * Target:
 *   p95 end-to-end latency below 10 ms.
 */

import "reflect-metadata";
import * as http from "http";
import * as os from "os";
import * as jwt from "jsonwebtoken";
import Redis from "ioredis";
import { NestFactory } from "@nestjs/core";
import { ValidationPipe, INestApplication } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { DispatchController } from "./dispatch.controller";
import { DispatchService } from "./dispatch.service";
import { InternalAuthGuard } from "./guards/internal-auth.guard";
import { RedisService } from "../../redis/redis.service";

const BENCH_SECRET = "benchmark-jwt-secret-testing-only-12345";
const GEO_KEY = "crew:geo:locations";
const REDIS_HOST = process.env.REDIS_HOST || "127.0.0.1";
const REDIS_PORT = Number(process.env.REDIS_PORT) || 6379;

const DATASET_SIZE = 100;
const WARMUP_COUNT = 150;
const BENCHMARK_COUNT = 1000;

interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  avg: number;
  totalRequests: number;
  errorCount: number;
  concurrency: number;
}

function calculateStats(
  latencies: number[],
  concurrency: number,
  errorCount = 0,
): LatencyStats {
  const sorted = [...latencies].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, val) => acc + val, 0);

  return {
    p50: Number(sorted[Math.floor(count * 0.5)].toFixed(3)),
    p95: Number(sorted[Math.floor(count * 0.95)].toFixed(3)),
    p99: Number(sorted[Math.floor(count * 0.99)].toFixed(3)),
    min: Number(sorted[0].toFixed(3)),
    max: Number(sorted[count - 1].toFixed(3)),
    avg: Number((sum / count).toFixed(3)),
    totalRequests: count,
    errorCount,
    concurrency,
  };
}

async function runBenchmark() {
  console.log(
    "================================================================",
  );
  console.log(
    "   PROXIMITY DISPATCH ENGINE — LATENCY BENCHMARK SUITE          ",
  );
  console.log(
    "================================================================",
  );
  console.log(`OS:           ${os.type()} ${os.release()} (${os.arch()})`);
  console.log(
    `CPU:          ${os.cpus()[0]?.model || "Unknown"} (${os.cpus().length} cores)`,
  );
  console.log(`Node.js:      ${process.version}`);
  console.log(`Redis Host:   ${REDIS_HOST}:${REDIS_PORT}`);
  console.log(
    "----------------------------------------------------------------",
  );

  // 1. Connect real Redis client for test data seeding and cleanup
  const redisClient = new Redis({
    host: REDIS_HOST,
    port: REDIS_PORT,
    lazyConnect: false,
    maxRetriesPerRequest: 3,
  });

  const redisInfo = await redisClient.info("server");
  const redisVersion = redisInfo
    .split("\n")
    .find((l) => l.startsWith("redis_version"))
    ?.trim();
  console.log(`Redis Engine: ${redisVersion || "Unknown"}`);

  // 2. Seed a controlled dataset of active crew members
  const originLat = 28.6304;
  const originLng = 77.2177;
  const createdCrewIds: string[] = [];

  let app: INestApplication | undefined;
  let httpAgent: http.Agent | undefined;

  try {
    console.log(
      `\nSeeding ${DATASET_SIZE} active crew members across Delhi NCR...`,
    );
    const seedStart = performance.now();
    for (let i = 0; i < DATASET_SIZE; i++) {
      const crewId = `bench_crew_${i}_${Date.now()}`;
      createdCrewIds.push(crewId);

      // Spread coordinates around Connaught Place within 0.1 to 4.5 km
      const angle = (i / DATASET_SIZE) * 2 * Math.PI;
      const distKm = 0.1 + (i / DATASET_SIZE) * 4.0;
      const lat = originLat + (distKm / 111.0) * Math.cos(angle);
      const lng =
        originLng +
        (distKm / (111.0 * Math.cos((originLat * Math.PI) / 180))) *
          Math.sin(angle);

      await redisClient.geoadd(GEO_KEY, lng, lat, crewId);
      await redisClient.set(`crew:heartbeat:${crewId}`, "online", "EX", 600);
    }
    console.log(
      `Seeding completed in ${(performance.now() - seedStart).toFixed(1)} ms.`,
    );

    // 3. Boot up the real NestJS application with HTTP listener
    console.log("\nBooting NestJS Application with HTTP listener...");
    const moduleFixture = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ JWT_ACCESS_SECRET: BENCH_SECRET })],
        }),
      ],
      controllers: [DispatchController],
      providers: [
        DispatchService,
        InternalAuthGuard,
        {
          provide: RedisService,
          useValue: { getClient: () => redisClient },
        },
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

    // Listen on ephemeral port on 127.0.0.1
    const server = app.getHttpServer() as http.Server;
    server.on("connection", (socket) => {
      socket.setNoDelay(true);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (server.address() as any).port;
    console.log(`Application listening on http://127.0.0.1:${port}`);

    const dispatchService = moduleFixture.get<DispatchService>(DispatchService);

    // Generate valid test JWT
    const testToken = jwt.sign(
      { sub: "benchmark-runner", role: "internal" },
      BENCH_SECRET,
      { expiresIn: "2h" },
    );

    // Setup HTTP Agent with keep-alive for persistent connections
    httpAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 50,
    });

    const requestPayload = JSON.stringify({
      latitude: originLat,
      longitude: originLng,
      radiusKm: 5,
      limit: 25,
    });

    const requestOptions: http.RequestOptions = {
      hostname: "127.0.0.1",
      port,
      path: "/dispatch/nearby",
      method: "POST",
      agent: httpAgent,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(requestPayload),
        Authorization: `Bearer ${testToken}`,
        Connection: "keep-alive",
      },
    };

    function executeHttpRequest(): Promise<{
      durationMs: number;
      status: number;
      candidateCount: number;
    }> {
      return new Promise((resolve, reject) => {
        const start = performance.now();
        const req = http.request(requestOptions, (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => {
            const durationMs = performance.now() - start;
            try {
              const json = JSON.parse(body);
              resolve({
                durationMs,
                status: res.statusCode || 500,
                candidateCount: json.candidates ? json.candidates.length : 0,
              });
            } catch {
              resolve({
                durationMs,
                status: res.statusCode || 500,
                candidateCount: 0,
              });
            }
          });
        });
        req.setNoDelay(true);
        req.on("error", reject);
        req.write(requestPayload);
        req.end();
      });
    }

    // 4. Warm-up Phase
    console.log(
      `\nWarming up JIT and connection pool with ${WARMUP_COUNT} requests...`,
    );
    for (let i = 0; i < WARMUP_COUNT; i++) {
      await executeHttpRequest();
    }
    console.log("Warm-up completed.");

    // 5. Benchmark Run 1: Sequential Baseline (concurrency = 1)
    console.log(
      `\nExecuting Benchmark Run 1: Sequential (${BENCHMARK_COUNT} requests, concurrency = 1)...`,
    );
    const seqLatencies: number[] = [];
    let seqErrors = 0;

    for (let i = 0; i < BENCHMARK_COUNT; i++) {
      try {
        const res = await executeHttpRequest();
        if (res.status !== 200 || res.candidateCount === 0) {
          seqErrors++;
        }
        seqLatencies.push(res.durationMs);
      } catch {
        seqErrors++;
      }
    }

    const seqStats = calculateStats(seqLatencies, 1, seqErrors);

    // Helper to run a concurrent trial (concurrency = 5, persistent worker pool)
    async function runConcurrentTrial(
      trialNumber: number,
    ): Promise<LatencyStats> {
      console.log(
        `Executing Concurrent Run (Trial ${trialNumber}): Concurrency = 5, ${BENCHMARK_COUNT} requests...`,
      );
      const latencies: number[] = [];
      let errors = 0;
      const CONCURRENCY = 5;
      let completedCount = 0;

      async function worker() {
        while (completedCount < BENCHMARK_COUNT) {
          completedCount++;
          try {
            const res = await executeHttpRequest();
            if (res.status !== 200 || res.candidateCount === 0) {
              errors++;
            }
            latencies.push(res.durationMs);
          } catch {
            errors++;
          }
        }
      }

      await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
      return calculateStats(latencies, CONCURRENCY, errors);
    }

    // 6. Benchmark Run 2: 3 Trials of Concurrent Worker Pool (Concurrency = 5)
    console.log(
      "\n--- Running 3 Trials of Concurrent Worker Pool (Concurrency = 5) ---",
    );
    const trial1Stats = await runConcurrentTrial(1);
    const trial2Stats = await runConcurrentTrial(2);
    const trial3Stats = await runConcurrentTrial(3);

    // 7. Benchmark Run 3: Direct Service / Redis Execution Latency
    console.log(
      `\nExecuting Benchmark Run 3: Service/Redis Direct Execution (${BENCHMARK_COUNT} calls)...`,
    );
    const serviceLatencies: number[] = [];
    let serviceErrors = 0;

    for (let i = 0; i < BENCHMARK_COUNT; i++) {
      const sStart = performance.now();
      try {
        const result = await dispatchService.findNearbyCrew(
          originLat,
          originLng,
          5,
          25,
        );
        const sDuration = performance.now() - sStart;
        if (result.status !== "success" || result.candidates.length === 0) {
          serviceErrors++;
        }
        serviceLatencies.push(sDuration);
      } catch {
        serviceErrors++;
      }
    }

    const serviceStats = calculateStats(serviceLatencies, 1, serviceErrors);

    // 8. Output Benchmark Results Table
    console.log(
      "\n================================================================================================================",
    );
    console.log(
      "                                     BENCHMARK MEASUREMENT RESULTS (3 TRIALS)                                    ",
    );
    console.log(
      "================================================================================================================",
    );
    console.log(
      "Metric            | Run 1 (Seq HTTP)   | Trial 1 (Conc-5)   | Trial 2 (Conc-5)   | Trial 3 (Conc-5)   | Run 3 (Service/Redis)",
    );
    console.log(
      "------------------+--------------------+--------------------+--------------------+--------------------+----------------------",
    );
    console.log(
      `Requests Measured | ${seqStats.totalRequests.toString().padEnd(18)} | ${trial1Stats.totalRequests.toString().padEnd(18)} | ${trial2Stats.totalRequests.toString().padEnd(18)} | ${trial3Stats.totalRequests.toString().padEnd(18)} | ${serviceStats.totalRequests.toString().padEnd(20)}`,
    );
    console.log(
      `Error Count       | ${seqStats.errorCount.toString().padEnd(18)} | ${trial1Stats.errorCount.toString().padEnd(18)} | ${trial2Stats.errorCount.toString().padEnd(18)} | ${trial3Stats.errorCount.toString().padEnd(18)} | ${serviceStats.errorCount.toString().padEnd(20)}`,
    );
    console.log(
      `Min Latency       | ${(seqStats.min + " ms").padEnd(18)} | ${(trial1Stats.min + " ms").padEnd(18)} | ${(trial2Stats.min + " ms").padEnd(18)} | ${(trial3Stats.min + " ms").padEnd(18)} | ${(serviceStats.min + " ms").padEnd(20)}`,
    );
    console.log(
      `Average Latency   | ${(seqStats.avg + " ms").padEnd(18)} | ${(trial1Stats.avg + " ms").padEnd(18)} | ${(trial2Stats.avg + " ms").padEnd(18)} | ${(trial3Stats.avg + " ms").padEnd(18)} | ${(serviceStats.avg + " ms").padEnd(20)}`,
    );
    console.log(
      `p50 (Median)      | ${(seqStats.p50 + " ms").padEnd(18)} | ${(trial1Stats.p50 + " ms").padEnd(18)} | ${(trial2Stats.p50 + " ms").padEnd(18)} | ${(trial3Stats.p50 + " ms").padEnd(18)} | ${(serviceStats.p50 + " ms").padEnd(20)}`,
    );
    console.log(
      `p95 Latency       | ${(seqStats.p95 + " ms").padEnd(18)} | ${(trial1Stats.p95 + " ms").padEnd(18)} | ${(trial2Stats.p95 + " ms").padEnd(18)} | ${(trial3Stats.p95 + " ms").padEnd(18)} | ${(serviceStats.p95 + " ms").padEnd(20)}`,
    );
    console.log(
      `p99 Latency       | ${(seqStats.p99 + " ms").padEnd(18)} | ${(trial1Stats.p99 + " ms").padEnd(18)} | ${(trial2Stats.p99 + " ms").padEnd(18)} | ${(trial3Stats.p99 + " ms").padEnd(18)} | ${(serviceStats.p99 + " ms").padEnd(20)}`,
    );
    console.log(
      `Max Latency       | ${(seqStats.max + " ms").padEnd(18)} | ${(trial1Stats.max + " ms").padEnd(18)} | ${(trial2Stats.max + " ms").padEnd(18)} | ${(trial3Stats.max + " ms").padEnd(18)} | ${(serviceStats.max + " ms").padEnd(20)}`,
    );
    console.log(
      "================================================================================================================",
    );

    console.log(
      `\nSequential p95 Target (< 10.0 ms):          ${seqStats.p95 < 10.0 ? "PASSED ✅" : "FAILED ❌"} (${seqStats.p95} ms)`,
    );
    console.log(
      `Concurrent Trial 1 p95 Target (< 10.0 ms):  ${trial1Stats.p95 < 10.0 ? "PASSED ✅" : "FAILED ❌"} (${trial1Stats.p95} ms)`,
    );
    console.log(
      `Concurrent Trial 2 p95 Target (< 10.0 ms):  ${trial2Stats.p95 < 10.0 ? "PASSED ✅" : "FAILED ❌"} (${trial2Stats.p95} ms)`,
    );
    console.log(
      `Concurrent Trial 3 p95 Target (< 10.0 ms):  ${trial3Stats.p95 < 10.0 ? "PASSED ✅" : "FAILED ❌"} (${trial3Stats.p95} ms)`,
    );
  } finally {
    // 9. Surgical Cleanup
    console.log("\nCleaning up benchmark dataset from Redis...");
    if (createdCrewIds.length > 0) {
      await redisClient.zrem(GEO_KEY, ...createdCrewIds);
      const hbKeys = createdCrewIds.map((id) => `crew:heartbeat:${id}`);
      await redisClient.del(...hbKeys);
    }
    console.log("Cleanup finished.");

    httpAgent.destroy();
    await app.close();
    await redisClient.quit();
  }
}

runBenchmark().catch((err) => {
  console.error("Benchmark execution error:", err);
  process.exit(1);
});
