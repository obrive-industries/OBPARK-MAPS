# Final Consolidation and Production Hardening Review

## Candidate branches

- `integration/all-modules-rahul`
- `integration/location-service`
- `integration/integration-tejsh`

The final branch uses the Tejsh implementation as its baseline and selectively incorporates compatible differences. Shared dispatch, routing, tracking gateway, internal-auth, and Redis code was compared across the three candidates.

## Consolidation

- Retains JWT-based location ingestion, multi-socket lifecycle handling, Redis GEO/heartbeat persistence, DTO validation, and the tracking event bridge.
- Incorporates the location-service branch's socket-bound offline action and a spoofing regression test.
- Incorporates Rahul's richer simulator, including dispatch candidate rendering, customer token input, and connection error reporting.
- Retains dispatch Redis GEOSEARCH, heartbeat filtering, stale-member cleanup, routing cache/OSRM/Haversine fallback, and tracking room handling.
- Keeps a single npm lockfile; the separate pnpm lockfile is not mixed into the npm project.

## Production hardening added

- Exact-origin CORS for HTTP and both Socket.IO namespaces. Localhost origins and query-identity fallback are development/test-only.
- Production/staging startup validation for non-placeholder JWT and dispatch secrets, exact HTTPS CORS origins, a root-only HTTPS core API origin, and Redis configuration.
- Dedicated server-to-server `MAPS_INTERNAL_API_KEY` for `POST /dispatch/nearby`. Application user JWTs are rejected because the response includes precise coordinates for multiple crew members.
- HS256 role-aware socket authentication based on the current core-backend access-token contract.
- Booking ownership checked against core-backend `GET /bookings/:id` before room join or assigned-crew location broadcast.
- Socket-bound crew identity on every location ping and offline event; invalid supplied JWT cannot fall back to query-string identity.
- GPS rate limiting, bounded WebSocket payload/heartbeat settings, Redis command timeouts/retries, atomic coordinate+heartbeat persistence, and fail-closed dispatch behavior during Redis errors.
- HTTP security headers and Redis liveness/readiness endpoints.
- `DEPLOYMENT.md` runbook with environment, network, security, and staging requirements.
- GitHub Actions CI with a disposable Redis 7 service and a production dependency audit gate.

## CI verification

A previous run completed with TypeScript build passed and 6 Jest suites / 95 tests passed, including live Redis integration tests against a disposable CI Redis service. Further changes were made after that run to isolate dispatch to a service credential, prevent GEO cleanup on Redis pipeline failures, and update tests. The latest CI run must be green before treating this branch as validated.

The full dependency install previously reported 11 advisories (8 low, 3 high). The current workflow gates production dependencies on high-severity advisories and prints a full dependency summary. Review this result before production promotion.

## Remaining rollout requirements

1. Set real production values for `JWT_ACCESS_SECRET`, `MAPS_INTERNAL_API_KEY`, `CORE_API_BASE_URL`, `REDIS_URL`, and exact `CORS_ORIGINS`.
2. Configure the core backend's trusted server-side dispatch caller with `MAPS_INTERNAL_API_KEY`. The core backend source currently does not contain a caller for `/dispatch/nearby`.
3. Verify JWT secret equality, role claims, booking authorization, CORS, Redis TLS, mobile GPS cadence, and real Socket.IO behavior in staging.
4. Review and resolve dependency audit advisories, especially any production dependency finding.
5. Promote only after the staging checklist in `DEPLOYMENT.md` passes.

The original three integration branches remain unchanged. The maps branch has substantial production hardening, but configuration, cross-service wiring, dependency review, and staging verification remain deployment gates.
