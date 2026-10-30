import {
  Controller,
  Get,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RedisService } from './redis/redis.service';

@Controller('health')
export class HealthController {
  constructor(private readonly redisService: RedisService) {}

  /** Liveness probe: the process is running. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness probe: Redis is available for dispatch and live location writes. */
  @Get('ready')
  async ready() {
    try {
      await this.redisService.getClient().ping();
      return { status: 'ok', dependencies: { redis: 'ok' } };
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        dependencies: { redis: 'unavailable' },
      });
    }
  }
}
