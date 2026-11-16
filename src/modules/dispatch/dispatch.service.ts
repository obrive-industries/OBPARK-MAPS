import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { RedisService } from "../../redis/redis.service";
import {
  GeoSearchEntry,
  NearbyCrewResult,
  DispatchCandidate,
  DispatchResponseDto,
  OnlineCrewLocation,
  CrewLocationResult,
} from "./dto/dispatch-response.dto";

// Re-export for backward compatibility with existing internal callers
export {
  GeoSearchEntry,
  NearbyCrewResult,
  DispatchCandidate,
  DispatchResponseDto,
};

const GEO_KEY = "crew:geo:locations";
const HEARTBEAT_PREFIX = "crew:heartbeat:";
// Keys read per SCAN step and members per GEOPOS call (keeps each Redis call small).
const SCAN_BATCH = 500;
// Heartbeat lifetime set on every ping (must match RedisService.updateDriverLocation: EX 15).
const HEARTBEAT_TTL_MS = 15_000;

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(private readonly redisService: RedisService) {}

  /**
   * Finds nearby active crew members within radiusKm of the given coordinates.
   *
   * Algorithm:
   * 1. Call Redis GEOSEARCH with FROMLONLAT, BYRADIUS, WITHDIST, WITHCOORD, ASC
   * 2. Collect all candidates in range so stale crew do not consume the result limit
   * 3. Verify heartbeats for all candidates in a single pipeline (one round-trip)
   * 4. Exclude candidates whose heartbeat key is missing
   * 5. Sort and limit active candidates, then asynchronously ZREM stale crew IDs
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
    // shortcut: unbounded GEOSEARCH collects all candidates in range so stale crew do not consume limit; if active crew exceeds 1000 in radius, add chunked COUNT pagination.
    let rawResults: unknown;
    try {
      rawResults = (await client.call(
        "GEOSEARCH",
        GEO_KEY,
        "FROMLONLAT",
        longitude.toString(),
        latitude.toString(),
        "BYRADIUS",
        radiusKm.toString(),
        "KM",
        "WITHDIST",
        "WITHCOORD",
        "ASC",
      )) as unknown[];
    } catch (err) {
      this.logger.error(`GEOSEARCH failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException(
        "Dispatch search is temporarily unavailable",
      );
    }

    if (!Array.isArray(rawResults)) {
      this.logger.error("GEOSEARCH returned an unexpected result.");
      throw new ServiceUnavailableException(
        "Dispatch search is temporarily unavailable",
      );
    }

    // ─── Step 2: Parse GEOSEARCH result ──────────────────────────────────────
    // Each element: [ crewId, distanceStr, [ lonStr, latStr ] ]
    const rawLen = rawResults.length;
    if (rawLen === 0) {
      return this.buildResult(latitude, longitude, radiusKm, []);
    }

    const candidates: GeoSearchEntry[] = [];
    for (let i = 0; i < rawLen; i++) {
      const entry = rawResults[i];
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [crewId, distValue, coordArr] = entry;
      if (
        typeof crewId !== "string" ||
        !crewId ||
        !Array.isArray(coordArr) ||
        coordArr.length < 2
      ) {
        continue;
      }
      const distanceKm = Number(distValue);
      const longitude = Number(coordArr[0]);
      const latitude = Number(coordArr[1]);
      if (![distanceKm, longitude, latitude].every(Number.isFinite)) continue;
      candidates.push({
        crewId,
        distanceKm,
        coordinates: {
          longitude,
          latitude,
        },
      });
    }

    const candLen = candidates.length;
    if (candLen === 0) {
      return this.buildResult(latitude, longitude, radiusKm, []);
    }

    // ─── Step 3: Pipeline heartbeat check (one network round-trip) ───────────
    let heartbeatResults: Awaited<
      ReturnType<ReturnType<typeof client.pipeline>["exec"]>
    >;
    try {
      const pipeline = client.pipeline();
      for (let i = 0; i < candLen; i++) {
        pipeline.get(`crew:heartbeat:${candidates[i].crewId}`);
      }
      heartbeatResults = await pipeline.exec();
    } catch (err) {
      this.logger.error(
        `Heartbeat verification failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        "Dispatch presence verification is temporarily unavailable",
      );
    }

    if (!heartbeatResults || heartbeatResults.length !== candLen) {
      this.logger.error(
        "Heartbeat verification returned an incomplete pipeline result.",
      );
      throw new ServiceUnavailableException(
        "Dispatch presence verification is temporarily unavailable",
      );
    }

    // ─── Step 4: Filter active candidates; collect stale IDs ─────────────────
    const active: GeoSearchEntry[] = [];
    const staleIds: string[] = [];

    for (let i = 0; i < candLen; i++) {
      const hb = heartbeatResults?.[i];
      const pipeErr = hb ? hb[0] : null;
      const value = hb ? hb[1] : null;

      if (pipeErr) {
        this.logger.error(
          `Heartbeat pipeline error for ${candidates[i].crewId}: ${pipeErr.message}`,
        );
        // A failed GET is unknown state, not proof that the crew member is stale.
        // Do not ZREM a possibly active crew member during Redis degradation.
        throw new ServiceUnavailableException(
          "Dispatch presence verification is temporarily unavailable",
        );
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
        this.logger.warn(
          `Failed to remove stale crew from geo index: ${err.message}`,
        );
      });
    }

    active.sort((a, b) => a.distanceKm - b.distanceKm);
    return this.buildResult(
      latitude,
      longitude,
      radiusKm,
      active.slice(0, limit),
    );
  }

  /**
   * Module 9: all crew who are online right now, with their latest GPS position.
   * Used by the admin surveillance radar in obpark-backend.
   *
   * 1. SCAN for heartbeat keys (SCAN does not block Redis like KEYS does)
   * 2. GEOPOS the found crew IDs in batches
   * 3. Skip crew whose heartbeat exists but who have no position
   * Redis errors return 503, so "0 drivers online" never hides "Redis is down".
   *
   * shortcut: scans crew:heartbeat:* keyspace; upgrade to a dedicated Redis SET (crew:online_set) if radar polling exceeds 20 req/s or total keyspace exceeds 100k keys.
   */
  async getOnlineCrewLocations(): Promise<OnlineCrewLocation[]> {
    const client = this.redisService.getClient();

    try {
      // Step 1: collect crew IDs that have a live heartbeat (Set removes SCAN duplicates)
      const crewIds = new Set<string>();
      let cursor = "0";
      do {
        const [nextCursor, keys] = await client.scan(
          cursor,
          "MATCH",
          `${HEARTBEAT_PREFIX}*`,
          "COUNT",
          SCAN_BATCH,
        );
        cursor = nextCursor;
        for (const key of keys) {
          crewIds.add(key.slice(HEARTBEAT_PREFIX.length));
        }
      } while (cursor !== "0");

      if (crewIds.size === 0) {
        return [];
      }

      // Step 2 + 3: look up positions in batches; skip crew with no position
      const ids = [...crewIds];
      const drivers: OnlineCrewLocation[] = [];
      for (let i = 0; i < ids.length; i += SCAN_BATCH) {
        const batch = ids.slice(i, i + SCAN_BATCH);
        const positions = await client.geopos(GEO_KEY, ...batch);
        batch.forEach((crewId, index) => {
          const pos = positions[index];
          if (!pos) return;
          // Redis returns [longitude, latitude] as strings
          drivers.push({
            crewId,
            latitude: Number(pos[1]),
            longitude: Number(pos[0]),
          });
        });
      }

      return drivers;
    } catch (err) {
      this.logger.error(
        `Active driver lookup failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        "Active driver lookup is temporarily unavailable",
      );
    }
  }

  /**
   * Module 9: live position of one crew member, for the admin single-crew view.
   * The last ping time is worked out from the heartbeat's remaining lifetime:
   * every ping resets it to 15 s, so 12 s left means the last ping was 3 s ago.
   */
  async getCrewLocation(crewId: string): Promise<CrewLocationResult> {
    const client = this.redisService.getClient();

    let results: Awaited<
      ReturnType<ReturnType<typeof client.pipeline>["exec"]>
    >;
    try {
      // One round-trip: remaining heartbeat time + GPS position
      results = await client
        .pipeline()
        .pttl(`${HEARTBEAT_PREFIX}${crewId}`)
        .geopos(GEO_KEY, crewId)
        .exec();
    } catch (err) {
      this.logger.error(
        `Crew location lookup failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(
        "Crew location lookup is temporarily unavailable",
      );
    }
    if (!results || results.length !== 2 || results[0][0] || results[1][0]) {
      this.logger.error(
        "Crew location lookup returned an incomplete pipeline result.",
      );
      throw new ServiceUnavailableException(
        "Crew location lookup is temporarily unavailable",
      );
    }

    const ttlMs = results[0][1] as number; // -2 = no heartbeat (offline)
    const position = (results[1][1] as Array<[string, string] | null>)?.[0];
    if (ttlMs <= 0 || !position) {
      return { crewId, online: false };
    }

    const sinceLastPingMs = Math.max(0, HEARTBEAT_TTL_MS - ttlMs);
    return {
      crewId,
      online: true,
      // Redis returns [longitude, latitude] as strings
      latitude: Number(position[1]),
      longitude: Number(position[0]),
      lastPing: new Date(Date.now() - sinceLastPingMs).toISOString(),
    };
  }

  private buildResult(
    latitude: number,
    longitude: number,
    radiusKm: number,
    candidates: GeoSearchEntry[],
  ): NearbyCrewResult {
    return {
      status: "success",
      origin: { latitude, longitude },
      radiusKm,
      totalFound: candidates.length,
      candidates,
    };
  }
}
