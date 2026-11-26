import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { RedisService } from "./redis/redis.service";

@ApiTags("Health")
@Controller("health")
export class HealthController {
  constructor(private readonly redisService: RedisService) {}

  /** Liveness probe: the process is running. */
  @Get("live")
  @ApiOperation({ summary: "Liveness probe: verifies process is alive" })
  @ApiResponse({ status: 200, description: "Process is running" })
  live() {
    return { status: "ok" };
  }

  /** Readiness probe: Redis is available for dispatch and live location writes, and memory headroom is sufficient. */
  @Get("ready")
  @ApiOperation({
    summary: "Readiness probe: verifies Redis connection and memory headroom",
  })
  @ApiResponse({
    status: 200,
    description: "Service and dependencies are ready",
  })
  @ApiResponse({
    status: 503,
    description: "Redis unavailable or memory exhausted",
  })
  async ready() {
    const mem = process.memoryUsage();
    // Guard against severe memory saturation: heapUsed > 95% of heapTotal when heapTotal > 512MB
    const memoryOk = !(
      mem.heapUsed / mem.heapTotal > 0.95 && mem.heapTotal > 512 * 1024 * 1024
    );

    let redisOk = true;
    try {
      await this.redisService.getClient().ping();
    } catch {
      redisOk = false;
    }

    const dependencies = {
      redis: redisOk ? "ok" : "unavailable",
      memory: memoryOk ? "ok" : "exhausted",
    };

    if (!redisOk || !memoryOk) {
      throw new ServiceUnavailableException({
        status: "error",
        dependencies,
      });
    }

    return {
      status: "ok",
      dependencies,
      system: {
        uptimeSeconds: Math.floor(process.uptime()),
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
        heapTotalMb: Math.round(mem.heapTotal / (1024 * 1024)),
        rssMb: Math.round(mem.rss / (1024 * 1024)),
      },
    };
  }
}
