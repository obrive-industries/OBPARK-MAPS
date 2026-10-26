import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { createHash } from 'crypto';

import { RedisService } from '../../redis/redis.service';
import { GetDirectionsDto } from './dto/get-directions.dto';
import { RouteResponseDto } from './dto/route-response.dto';

type OsrmRoute = {
  distance: number;
  duration: number;
  geometry?: {
    type: 'LineString';
    coordinates: Array<[number, number]>;
  };
};

type OsrmResponse = {
  code?: string;
  routes?: OsrmRoute[];
};

@Injectable()
export class RoutingService {
  private readonly logger = new Logger(RoutingService.name);

  private readonly osrmBaseUrl =
    process.env.OSRM_BASE_URL ??
    'https://router.project-osrm.org/route/v1/driving';

  private readonly cacheTtlSeconds = 3600;
  private readonly upstreamTimeoutMs = 4000;

  constructor(private readonly redisService: RedisService) {}

  async calculateRoute(
    dto: GetDirectionsDto,
  ): Promise<RouteResponseDto> {
    const { originLat, originLng, destLat, destLng } = dto;

    // 1. Normalize coordinates for cache reuse.
    const normalizedOrigin =
      `${originLat.toFixed(4)},${originLng.toFixed(4)}`;

    const normalizedDestination =
      `${destLat.toFixed(4)},${destLng.toFixed(4)}`;

    // 2. Generate a SHA-256 cache key.
    const cacheHash = createHash('sha256')
      .update(`${normalizedOrigin}->${normalizedDestination}`)
      .digest('hex');

    const cacheKey = `route:cache:${cacheHash}`;

    const redisClient = this.redisService.getClient();

    // 3. Try the Redis cache.
    try {
      const cachedData = await redisClient.get(cacheKey);

      if (cachedData) {
        try {
          const parsed =
            JSON.parse(cachedData) as RouteResponseDto;

          return {
            ...parsed,
            cached: true,
          };
        } catch (error) {
          this.logger.warn(
            `Invalid route cache entry: ${this.errorMessage(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        `Route cache lookup failed: ${this.errorMessage(error)}`,
      );
    }

    // 4. OSRM requires longitude first, then latitude.
    const osrmUrl =
      `${this.osrmBaseUrl}/` +
      `${originLng},${originLat};${destLng},${destLat}` +
      '?overview=full&geometries=geojson';

    try {
      const response = await axios.get<OsrmResponse>(
        osrmUrl,
        {
          timeout: this.upstreamTimeoutMs,
        },
      );

      const route = response.data?.routes?.[0];

      // 5. If OSRM has no usable route, use fallback.
      if (
        !route ||
        !Number.isFinite(route.distance) ||
        !Number.isFinite(route.duration) ||
        !route.geometry ||
        route.geometry.type !== 'LineString' ||
        !Array.isArray(route.geometry.coordinates) ||
        route.geometry.coordinates.length < 2
      ) {
        this.logger.warn(
          'OSRM returned no usable route. Using fallback.',
        );

        return this.generateHaversineFallback(
          originLat,
          originLng,
          destLat,
          destLng,
        );
      }

      const distanceMeters =
        Math.round(route.distance * 10) / 10;

      const durationSeconds =
        Math.round(route.duration);

      const result: RouteResponseDto = {
        status: 'success',
        cached: false,
        isFallback: false,
        distanceMeters,
        distanceKm:
          Math.round((distanceMeters / 1000) * 100) / 100,
        durationSeconds,
        durationMinutes: Math.ceil(durationSeconds / 60),
        geometry: {
          type: 'LineString',
          coordinates: route.geometry.coordinates,
        },
      };

      // 6. Cache a successful OSRM result for one hour.
      try {
        await redisClient.set(
          cacheKey,
          JSON.stringify(result),
          'EX',
          this.cacheTtlSeconds,
        );
      } catch (error) {
        this.logger.warn(
          `Route cache write failed: ${this.errorMessage(error)}`,
        );
      }

      return result;
    } catch (error) {
      // 7. Upstream errors must not produce an unhandled failure.
      this.logger.error(
        `OSRM request failed. Using fallback. ${
          this.errorMessage(error)
        }`,
      );

      return this.generateHaversineFallback(
        originLat,
        originLng,
        destLat,
        destLng,
      );
    }
  }

  /**
   * Fallback: Haversine straight-line distance multiplied
   * by 1.35 to approximate an urban road distance.
   *
   * Assumed average speed: 25 km/h.
   * This is an estimate, not a real road route.
   */
  private generateHaversineFallback(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
  ): RouteResponseDto {
    const earthRadiusMeters = 6371e3;

    const phi1 = (lat1 * Math.PI) / 180;
    const phi2 = (lat2 * Math.PI) / 180;

    const deltaPhi =
      ((lat2 - lat1) * Math.PI) / 180;

    const deltaLambda =
      ((lng2 - lng1) * Math.PI) / 180;

    const sinHalfDeltaPhi =
      Math.sin(deltaPhi / 2);

    const sinHalfDeltaLambda =
      Math.sin(deltaLambda / 2);

    const haversineA =
      sinHalfDeltaPhi * sinHalfDeltaPhi +
      Math.cos(phi1) *
        Math.cos(phi2) *
        sinHalfDeltaLambda *
        sinHalfDeltaLambda;

    // Protect against floating-point rounding errors.
    const a = Math.min(1, Math.max(0, haversineA));

    const centralAngle =
      2 * Math.atan2(
        Math.sqrt(a),
        Math.sqrt(1 - a),
      );

    const distanceMeters = Math.round(
      earthRadiusMeters * centralAngle * 1.35,
    );

    const distanceKm =
      Math.round((distanceMeters / 1000) * 100) / 100;

    // 25 km/h is approximately 6.94 metres per second.
    const durationSeconds = Math.round(
      distanceMeters / 6.94,
    );

    return {
      status: 'success',
      cached: false,
      isFallback: true,
      distanceMeters,
      distanceKm,
      durationSeconds,
      durationMinutes: Math.ceil(
        durationSeconds / 60,
      ),
      geometry: {
        type: 'LineString',
        coordinates: [
          [lng1, lat1],
          [lng2, lat2],
        ],
      },
    };
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error
      ? error.message
      : String(error);
  }
}