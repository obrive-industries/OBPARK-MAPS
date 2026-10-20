import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: Redis;
  private readonly logger = new Logger(RedisService.name);

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    const redisUrl = this.configService.get<string>('REDIS_URL');
    const host = this.configService.get<string>('REDIS_HOST', 'localhost');
    const port = this.configService.get<number>('REDIS_PORT', 6379);
    const password = this.configService.get<string>('REDIS_PASSWORD');

    if (redisUrl) {
      this.client = new Redis(redisUrl, {
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
      this.logger.log(` Connecting to Redis via REDIS_URL configuration`);
    } else {
      this.client = new Redis({
        host,
        port,
        password: password || undefined,
        lazyConnect: false,
        retryStrategy: (times) => Math.min(times * 100, 3000),
      });
      this.logger.log(` Connected to Redis In-Memory Engine at ${host}:${port}`);
    }

    this.client.on('connect', () => {
      this.logger.log(` Redis connection established successfully.`);
    });

    this.client.on('error', (err) => {
      this.logger.error(` Redis Connection Error: ${err.message}`);
    });
  }

  onModuleDestroy() {
    this.client?.disconnect();
  }

  getClient(): Redis {
    return this.client;
  }

  // =========================================================================
  // GEOSPATIAL REDIS COMMANDS
  // =========================================================================

  /**
   * Adds or updates a driver/mechanic GPS coordinate in Redis GEO
   * Redis expects longitude first, then latitude!
   */
  async updateDriverLocation(crewId: string, latitude: number, longitude: number): Promise<void> {
    const geoKey = 'crew:geo:locations';
    // GEOADD key longitude latitude member
    await this.client.geoadd(geoKey, longitude, latitude, crewId);

    // Set a 15-second heartbeat key with TTL (auto-cleans if driver turns off phone)
    await this.client.set(`crew:heartbeat:${crewId}`, 'online', 'EX', 15);
  }

  /**
   * Searches for online crew within a radius (e.g. 5 KM) of customer's pickup coordinate
   */
  async findNearbyCrew(
    latitude: number,
    longitude: number,
    radiusKm: number = 5,
  ): Promise<string[]> {
    const geoKey = 'crew:geo:locations';

    try {
      // Redis GEOSEARCH command:
      // GEOSEARCH crew:geo:locations FROMLONLAT lng lat BYRADIUS 5 KM WITHDIST ASC
      const rawResults = (await this.client.call(
        'GEOSEARCH',
        geoKey,
        'FROMLONLAT',
        longitude.toString(),
        latitude.toString(),
        'BYRADIUS',
        radiusKm.toString(),
        'KM',
        'ASC',
      )) as string[];

      // Filter results to ensure only drivers with active heartbeat are returned
      const activeCrew: string[] = [];
      if (Array.isArray(rawResults)) {
        for (const crewId of rawResults) {
          const isAlive = await this.client.get(`crew:heartbeat:${crewId}`);
          if (isAlive) {
            activeCrew.push(crewId);
          } else {
            // Remove stale driver from GEO index
            await this.client.zrem(geoKey, crewId);
          }
        }
      }

      return activeCrew;
    } catch {
      // Fallback if Redis GEOSEARCH command syntax differs
      return [];
    }
  }

  /**
   * Removes an offline driver from the Redis GEO index immediately
   */
  async removeDriverLocation(crewId: string): Promise<void> {
    await this.client.zrem('crew:geo:locations', crewId);
    await this.client.del(`crew:heartbeat:${crewId}`);
  }
}
