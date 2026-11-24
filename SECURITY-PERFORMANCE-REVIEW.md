# OBPARK Maps Security and Performance Review

**Review date:** 2026-10-29  
**Repository:** `shivansh-006/obpark-maps`  
**Scope:** NestJS HTTP/WebSocket service, Redis geospatial storage, JWT authentication, Socket.IO tracking, OSRM routing, configuration, tests, and dependencies.

## Executive summary

The service has a reasonable foundation:

- JWT algorithms are pinned to `HS256`.
- DTO validation exists for coordinates, radius, limits, and job IDs.
- Redis heartbeat TTLs prevent permanently stale location records.
- Dispatch heartbeat checks use a Redis pipeline.
- OSRM requests have a timeout and response-shape validation.
- Route-cache keys use SHA-256 rather than raw user input.

The current implementation should not be exposed to untrusted clients or production-like environments without addressing these issues:

1. Any authenticated user can subscribe to any job tracking room.
2. Crew location updates can be attributed to arbitrary jobs.
3. The dispatch guard does not enforce internal roles or scopes.
4. Development authentication bypasses can activate in staging or misconfigured environments.
5. There is no meaningful rate limiting or WebSocket backpressure.
6. Redis update operations use multiple sequential network round trips per telemetry message.
7. Production dependency audit reports three high-severity vulnerabilities.
8. Redis failures are sometimes converted into empty, success-shaped results.

## Review evidence and validation

### Build

```text
npm run build
PASS
```

### Tests

```text
npm test -- --runInBand
70 passed
11 failed
```

The failures were concentrated in Redis integration tests and reported `MaxRetriesPerRequestError`, indicating that the expected Redis instance was unavailable or unreachable in the review environment.

Affected suites:

- `src/modules/location/location.integration-spec.ts`
- `src/modules/dispatch/dispatch.integration-spec.ts`

The test suite also reported that Jest did not exit cleanly because asynchronous Redis operations remained open.

### Dependency audit

`npm audit --omit=dev` reported three high-severity production dependency findings:

- `body-parser`, affected by a denial-of-service vulnerability involving compressed request bodies.
- `multer`, affected by a denial-of-service vulnerability involving pending asynchronous file filters.
- `@nestjs/platform-express`, affected through its dependency tree.

The available automatic fix requires a major NestJS upgrade and should be evaluated for compatibility before applying.

---

# 1. Security findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| 1 | HIGH | `src/modules/tracking/tracking.service.ts` | 81-93 | Any authenticated JWT holder can join any job tracking room because `canAccessJob()` only checks that a user is logged in and then returns `true`. This exposes live crew locations and job-status updates across customers. | 10/10 |
| 2 | HIGH | `src/modules/location/location.gateway.ts` | 172-225 | A crew socket can submit an arbitrary valid `jobId`. The service verifies the crew ID but not whether that crew member is assigned to the job, allowing fabricated location updates to be broadcast into another job's room. | 9/10 |
| 3 | HIGH | `src/modules/dispatch/dev-auth.controller.ts` | 26-40 | `/dev/token` is disabled only when `NODE_ENV === 'production'`. Values such as `staging`, `prod`, or an unset environment enable unauthenticated JWT minting. | 9/10 |
| 4 | HIGH | `src/modules/location/location.gateway.ts` | 102-113 | Any environment other than exactly `production` accepts `?crewId=...` as an authentication identity. An attacker can impersonate another crew member and overwrite their Redis location and heartbeat. | 9/10 |
| 5 | HIGH | `src/modules/dispatch/guards/internal-auth.guard.ts` | 42-55 | The dispatch guard checks only the JWT signature and algorithm. It does not enforce role, issuer, audience, or service scope. Any valid application token signed with the shared secret may access `/dispatch/nearby`. | 8/10 |
| 6 | HIGH | `package.json`, `package-lock.json` | Dependency tree | Production dependency audit reports high-severity vulnerabilities in `body-parser` and `multer`, inherited through `@nestjs/platform-express`. | 9/10 |

## Security-positive controls

- `internal-auth.guard.ts` restricts JWT verification to `HS256`.
- `location.gateway.ts` validates JWTs before accepting authenticated location activity.
- `tracking.gateway.ts` rejects unauthenticated tracking sockets before connection acceptance.
- DTOs restrict latitude and longitude ranges.
- Job IDs are length-limited and restricted to `[A-Za-z0-9_-]`.
- Route-cache keys are SHA-256 hashes.
- OSRM calls have a four-second timeout.
- Redis heartbeat keys expire automatically after 15 seconds.

## Security remediation details

### P0: Enforce authorization before room access

Implement an authoritative authorization check in `src/modules/tracking/tracking.service.ts`:

- Verify that the authenticated user is the customer, assigned crew member, or authorized operator for the requested job.
- Deny access if the authorization service is unavailable.
- Do not use "authenticated user exists" as an authorization decision.
- Consider a short-lived authorization cache keyed by `userId:jobId`.

Apply the same assignment validation in `src/modules/location/location.gateway.ts` before emitting job-scoped location events.

### P0: Remove implicit development authentication

Replace environment-name checks with explicit feature flags:

```text
ENABLE_DEV_AUTH=false
ENABLE_QUERY_CREW_AUTH=false
```

Recommended behavior:

- Default both flags to `false`.
- Permit them only in a local development profile.
- Never enable them in staging or production-like deployments.
- Bind simulator-only endpoints to loopback or require a separate local development secret.
- Do not use real or shared production JWT secrets for simulator-issued tokens.

### P0: Enforce dispatch token claims

The guard in `src/modules/dispatch/guards/internal-auth.guard.ts` should verify:

- Required role or scope, such as `dispatch:read`.
- Expected issuer (`iss`).
- Expected audience (`aud`).
- Token subject or service identity.
- Short token lifetime.
- Preferably a separate service-to-service signing key rather than the shared user JWT secret.

### P1: Upgrade vulnerable dependencies

Recommended process:

1. Upgrade to the latest compatible NestJS patch or minor version first.
2. Re-run `npm audit --omit=dev`.
3. If a major upgrade is required, test the HTTP adapter and middleware behavior.
4. Add dependency auditing to CI.
5. Pin or constrain production dependencies through a lockfile review process.

### P1: Add security controls at the edge

Add:

- HTTP rate limiting.
- WebSocket connection limits.
- Per-socket message quotas.
- Maximum payload-size policy.
- Maximum rooms per socket.
- Origin allowlist.
- Redis TLS and ACL configuration.
- Structured security audit logging.

---

# 2. Performance findings

## 2.1 Telemetry writes require two sequential Redis commands

`src/redis/redis.service.ts` performs `GEOADD` and then `SET heartbeat`, awaiting each command sequentially for every location ping.

### Impact

- Higher latency per location update.
- More Redis command traffic.
- Greater sensitivity to transient Redis latency.
- Lower throughput as connected crew count grows.

### Recommendation

Use a Redis pipeline:

```ts
const pipeline = client.pipeline();
pipeline.geoadd(geoKey, longitude, latitude, crewId);
pipeline.set(`crew:heartbeat:${crewId}`, 'online', 'EX', 15);
await pipeline.exec();
```

If strict atomicity is required, use a small Lua script. If strict atomicity is not required, pipelining is sufficient and cheaper.

## 2.2 `RedisService.findNearbyCrew()` performs sequential N+1 reads

`src/redis/redis.service.ts` performs one heartbeat `GET` per result and awaits each one inside a loop.

### Impact

Latency grows with the number of candidates, and Redis calls are serialized unnecessarily.

### Recommendation

- Replace sequential reads with a pipeline.
- Remove stale members in a second batched operation.
- Remove or consolidate duplicate nearby-search implementations so callers cannot accidentally use the slower path.

The newer `src/modules/dispatch/dispatch.service.ts` implementation already uses a pipeline and should become the single shared implementation.

## 2.3 No telemetry backpressure or rate limiting

`src/modules/location/location.gateway.ts` accepts location pings without:

- Per-socket rate limits.
- Minimum interval enforcement.
- Queue bounds.
- Coalescing of newer updates.
- Maximum number of concurrent Redis writes.

A malicious or malfunctioning client can send thousands of messages per second and consume event-loop, Redis, and broadcast capacity.

### Recommendation

- Enforce a telemetry rate such as one update per 1-3 seconds.
- Reject or drop updates arriving too quickly.
- Maintain at most one pending write per crew ID.
- Coalesce pending updates so only the newest coordinate is retained.
- Add global and per-socket concurrency limits.
- Apply payload-size limits at Socket.IO and HTTP layers.

## 2.4 Every accepted ping can trigger a broadcast

Every job-scoped location update is emitted internally and forwarded to tracking-room subscribers.

### Impact

The approximate work factor is:

```text
crew count x telemetry frequency x subscribers per job
```

### Recommendation

- Broadcast at a controlled frequency, such as 1-2 Hz.
- Drop updates below a movement threshold.
- Coalesce multiple updates per job into the newest one.
- Avoid broadcasting unchanged or nearly unchanged coordinates.
- Measure room fan-out and event-loop lag.

## 2.5 Route-cache stampede risk

`src/modules/routing/routing.service.ts` checks Redis and then calls OSRM if the cache is missing. Concurrent identical requests can all miss the cache and independently call OSRM.

### Impact

- Duplicate upstream requests.
- Increased OSRM latency and throttling risk.
- Unnecessary CPU and network load.

### Recommendation

Use request coalescing:

- Keep an in-process map of pending route promises, or
- Use a Redis lock with a short TTL.
- Recheck Redis after acquiring the lock.
- Cache negative or fallback responses briefly where appropriate.

## 2.6 Full route geometry can create large response and cache payloads

`src/modules/routing/routing.service.ts` requests `overview=full&geometries=geojson`, which may return a large coordinate array.

### Recommendation

- Allow clients to request `overview=simplified` by default.
- Set a maximum geometry size.
- Use polyline encoding where supported.
- Add response compression at the HTTP layer.
- Cache route metadata separately from geometry if clients do not always need geometry.

## 2.7 Broad CORS configuration

`src/main.ts` and the gateways allow `origin: '*'`, while also setting `credentials: true`.

### Recommendation

- Configure an explicit allowlist from environment configuration.
- Use separate origin policies for the local simulator, dashboard, and production clients.
- Avoid enabling credentials unless cookies or credentialed browser requests are required.

## 2.8 No visible HTTP body-size, timeout, or rate policies

`src/main.ts` configures validation but does not visibly configure:

- JSON body-size limits.
- Request timeout.
- Keep-alive policy.
- HTTP rate limiting.
- Compression policy.
- Proxy trust behavior.

### Recommendation

Add explicit limits appropriate to this API to reduce memory abuse and make resource behavior predictable.

## 2.9 Redis failure handling can hide outages

`src/modules/dispatch/dispatch.service.ts` converts a failed `GEOSEARCH` into an empty result. `src/redis/redis.service.ts` catches all errors and returns an empty array.

### Impact

A Redis outage can look like "no nearby crew" instead of a dependency failure, causing incorrect dispatch behavior and making incidents difficult to detect.

### Recommendation

- Return a service-unavailable error for Redis failures.
- Distinguish "no candidates" from "search failed."
- Track Redis error rate and latency.
- Add health and readiness endpoints.
- Only use fallback behavior when explicitly documented and observable.

## 2.10 Redis connectivity configuration needs hardening

`src/redis/redis.service.ts` supports host/password configuration but does not visibly configure:

- TLS.
- Redis ACL username.
- Connection and command timeouts.
- `maxRetriesPerRequest`.
- Bounded retry behavior.
- Readiness failure behavior.

`.env.example` also contains inconsistent examples, including an HTTP-style host and a nested `REDIS_URL=REDIS_URL=...` value.

### Recommendation

- Prefer a single validated `REDIS_URL`.
- Require TLS for hosted Redis.
- Use Redis ACL credentials.
- Configure command and connection timeouts.
- Fail readiness when Redis is unavailable.
- Correct and sanitize the example configuration.

---

# 3. Reliability and correctness concerns

## 3.1 Location authentication uses inconsistent JWT implementations

The location gateway uses `jsonwebtoken` directly, while tracking uses Nest's `JwtService`.

This increases the chance of inconsistent behavior around:

- Issuer validation.
- Audience validation.
- Clock tolerance.
- Claim interpretation.
- Secret rotation.

### Recommendation

Centralize token verification into a shared authentication service with one policy.

## 3.2 Token claim selection is permissive

The location and tracking paths accept multiple possible identity claims such as `crewId`, `sub`, `userId`, and `id`.

### Recommendation

Use a documented claim contract and reject tokens lacking the expected claim. Do not silently select whichever claim happens to be present.

## 3.3 Timestamp input is not validated

`src/modules/location/dto/location-ping.dto.ts` accepts any string as `timestamp`.

### Recommendation

Add:

- ISO 8601 validation.
- Maximum clock skew.
- Server-side authoritative timestamps for ordering.
- Optional sequence numbers to reject out-of-order telemetry.

## 3.4 Offline handling can remove another active socket's location

`src/modules/location/location.gateway.ts` removes the crew's Redis location and deletes all socket mappings when one socket sends `crew:go_offline`.

If the same crew has multiple active sockets, one socket can remove the shared location even though another socket remains active.

### Recommendation

Use per-socket ownership checks and only remove the Redis record when no authenticated sockets remain, or require an explicit device/session identifier.

---

# 4. Testing improvements

Recommended test changes:

- Mark Redis integration tests explicitly and skip them when Redis is unavailable.
- Use a disposable Redis test instance in CI.
- Ensure all Redis clients are closed in `afterAll`.
- Add failure-path tests for Redis outage behavior.
- Add authorization tests proving unrelated customers cannot join a job.
- Add tests for staging-like `NODE_ENV` values such as `staging` and `prod`.
- Add rate-limit and backpressure tests for location sockets.
- Add tests for invalid, future, and stale telemetry timestamps.
- Add tests for multiple sockets belonging to the same crew.
- Add load tests using realistic crew counts and subscriber fan-out.
- Add chaos tests for Redis and OSRM outages.

---

# 5. Prioritized improvement roadmap

## Immediate: P0

1. Implement job ownership checks for tracking subscriptions.
2. Verify crew-to-job assignment before broadcasting location updates.
3. Disable `/dev/token` unless an explicit local-only feature flag is enabled.
4. Remove query-parameter crew authentication from all shared environments.
5. Enforce dispatch roles/scopes, issuer, and audience.
6. Replace wildcard CORS with an explicit allowlist.
7. Upgrade or mitigate the vulnerable production dependency chain.

## Near term: P1

8. Pipeline `GEOADD` and heartbeat writes.
9. Remove or refactor the sequential N+1 heartbeat implementation.
10. Add per-socket telemetry rate limits and update coalescing.
11. Add HTTP and WebSocket payload limits.
12. Add route-request coalescing to prevent cache stampedes.
13. Return explicit dependency failures instead of empty success-shaped results.
14. Configure Redis TLS, ACLs, timeouts, and readiness checks.
15. Centralize JWT verification and claim policy.
16. Validate telemetry timestamps and enforce clock-skew rules.
17. Fix multi-socket offline cleanup behavior.

## Longer term: P2

18. Add observability:
    - Redis latency and error rate.
    - OSRM latency and fallback rate.
    - WebSocket connection count.
    - Messages per second.
    - Broadcast fan-out.
    - Event-loop lag.
    - Route-cache hit rate.
19. Add load tests using realistic crew counts and subscriber fan-out.
20. Add chaos tests for Redis and OSRM outages.
21. Introduce a dedicated authorization service or signed job-access grants.
22. Define retention and privacy controls for location data.
23. Add dependency auditing to CI.
24. Establish a production configuration validation step that rejects unsafe defaults.

## Overall assessment

**Security posture:** Needs remediation before production exposure. The job-room authorization flaw and development authentication bypasses directly affect the confidentiality and integrity of location data.

**Performance posture:** Suitable for small-scale testing, but not yet protected against burst traffic, high fan-out, Redis latency, or upstream route-request amplification.

**Build health:** The build passes. Integration tests require a reachable Redis instance and better lifecycle isolation.
