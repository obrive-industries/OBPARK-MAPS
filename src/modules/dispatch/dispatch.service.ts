import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';
import {
  GeoSearchEntry,
  NearbyCrewResult,
  DispatchCandidate,
  DispatchResponseDto,
} from './dto/dispatch-response.dto';

// Re-export for backward compatibility with existing internal callers
export {
  GeoSearchEntry,
  NearbyCrewResult,
  DispatchCandidate,
  DispatchResponseDto,
};

const GEO_KEY = 'crew:geo:locations';

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(private readonly redisService: RedisService) {}

  /**
   * Finds nearby active crew members within radiusKm of the given coordinates.
   *
   * Algorithm:
   * 1. Call Redis GEOSEARCH with FROMLONLAT, BYRADIUS, WITHDIST, WITHCOORD, ASC, COUNT
   * 2. Collect up to `limit` candidates sorted by ascending distance
   * 3. Verify heartbeats for all candidates in a single pipeline (one round-trip)
   * 4. Exclude candidates whose heartbeat key is missing
   * 5. Asynchronously ZREM stale crew IDs from the geo index
   */
  async findNearbyCrew(
    latitude: number,
    longitude: number,
    radiusKm: number,
    limit: number,
  ): Promise<NearbyCrewResult> {
    const client = this.redisService.getClient();

    // ─── Step 1: GEOSEARCH ────────────────────────────────────────────────────
    // Redis longitude-first convention is always enforced here.
    let rawResults: unknown[];
    try {
      rawResults = (await client.call(
        'GEOSEARCH',
        GEO_KEY,
        'FROMLONLAT',
        longitude.toString(),
        latitude.toString(),
        'BYRADIUS',
        radiusKm.toString(),
        'KM',
        'WITHDIST',
        'WITHCOORD',
        'ASC',
        'COUNT',
        limit.toString(),
      )) as unknown[];
    } catch (err) {
      this.logger.error(`GEOSEARCH failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Dispatch search is temporarily unavailable');
    }

    // ─── Step 2: Parse GEOSEARCH result ──────────────────────────────────────
    // Each element: [ crewId, distanceStr, [ lonStr, latStr ] ]
    const rawLen = rawResults ? rawResults.length : 0;
    if (rawLen === 0) {
      return this.buildResult(latitude, longitude, radiusKm, []);
    }

    const candidates: GeoSearchEntry[] = [];
    for (let i = 0; i < rawLen; i++) {
      const entry = rawResults[i];
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [crewId, distStr, coordArr] = entry as [string, string, [string, string]];
      if (!Array.isArray(coordArr) || coordArr.length < 2) continue;
      candidates.push({
        crewId,
        distanceKm: +distStr,
        coordinates: {
          longitude: +coordArr[0],
          latitude: +coordArr[1],
        },
      });
    }

    const candLen = candidates.length;
    if (candLen === 0) {
      return this.buildResult(latitude, longitude, radiusKm, []);
    }

    // ─── Step 3: Pipeline heartbeat check (one network round-trip) ───────────
    const pipeline = client.pipeline();
    for (let i = 0; i < candLen; i++) {
      pipeline.get(`crew:heartbeat:${candidates[i].crewId}`);
    }
    let heartbeatResults: Awaited<ReturnType<typeof pipeline.exec>>;
    try {
      heartbeatResults = await pipeline.exec();
    } catch (err) {
      this.logger.error(`Heartbeat verification failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('Dispatch presence verification is temporarily unavailable');
    }

    if (!heartbeatResults || heartbeatResults.length !== candLen) {
      this.logger.error('Heartbeat verification returned an incomplete pipeline result.');
      throw new ServiceUnavailableException('Dispatch presence verification is temporarily unavailable');
    }

    // ─── Step 4: Filter active candidates; collect stale IDs ─────────────────
    const active: GeoSearchEntry[] = [];
    const staleIds: string[] = [];

    for (let i = 0; i < candLen; i++) {
      const hb = heartbeatResults?.[i];
      const pipeErr = hb ? hb[0] : null;
      const value = hb ? hb[1] : null;

      if (pipeErr) {
        this.logger.error(`Heartbeat pipeline error for ${candidates[i].crewId}: ${pipeErr.message}`);
        // A failed GET is unknown state, not proof that the crew member is stale.
        // Do not ZREM a possibly active crew member during Redis degradation.
        throw new ServiceUnavailableException('Dispatch presence verification is temporarily unavailable');
      }
      if (value) {
        active.push(candidates[i]);
      } else {
        staleIds.push(candidates[i].crewId);
      }
    }

    // ─── Step 5: Async ZREM for stale members (fire and forget) ──────────────
    if (staleIds.length > 0) {
      client.zrem(GEO_KEY, ...staleIds).catch((err: Error) => {
        this.logger.warn(`Failed to remove stale crew from geo index: ${err.message}`);
      });
    }

    return this.buildResult(latitude, longitude, radiusKm, active);
  }

  private buildResult(
    latitude: number,
    longitude: number,
    radiusKm: number,
    candidates: GeoSearchEntry[],
  ): NearbyCrewResult {
    return {
      status: 'success',
      origin: { latitude, longitude },
      radiusKm,
      totalFound: candidates.length,
      candidates,
    };
  }
}
