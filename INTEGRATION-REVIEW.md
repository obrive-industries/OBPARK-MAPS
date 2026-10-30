# Final Consolidation Review

## Candidate branches

- `integration/all-modules-rahul`
- `integration/location-service`
- `integration/integration-tejsh`

The branches share a common base but are not identical. The final branch retains the Tejsh implementation as its base and selectively incorporates useful differences identified during the file-by-file review.

## Consolidation decisions

- **Location gateway:** retain Tejsh's JWT verification, development-only query fallback, socket identity binding, multi-socket lifecycle tracking, Redis GEO persistence, and tracking EventEmitter bridge. The location-service branch's stricter offline identity rule was also incorporated: `crew:go_offline` now uses only the identity attached to the socket and ignores a caller-supplied `crewId`.
- **Location DTO:** retain Tejsh's stricter validation for heading, speed, and jobId format/length.
- **Simulator:** replace the Tejsh simulator with Rahul's superset version. It preserves the driver telemetry, live tracking, dispatch, and OSRM tabs, and adds a customer JWT field plus clearer Socket.IO connection/tracking error reporting and dev-token reuse.
- **Dispatch:** retain Redis GEOSEARCH, heartbeat filtering, stale-member cleanup, controller/guard, and the associated unit, integration, and e2e test sources.
- **Routing:** retain OSRM routing, Redis caching, and the Haversine fallback.
- **Tracking:** retain JWT-authenticated tracking gateway, room join/leave flow, and location event bridge.
- **Dependencies:** retain the Tejsh package manifest and npm lockfile. The `@nestjs/event-emitter@12.0.1` lock entry is a published package version; the separate pnpm lockfile from location-service is not added.

## Differences intentionally not copied

- The location-service gateway's query-only authentication was not used because it would discard JWT authentication and the location-to-tracking event bridge.
- Rahul's older gateway was not copied wholesale because Tejsh has stronger DTO validation and rejects unauthenticated connections while retaining a development-only simulator fallback.
- The alternate lockfiles were not combined. The final branch keeps one npm lockfile/package-manager path.

## Verification status

GitHub branch comparisons and source-level file review were performed. The location gateway now rejects an offline request whose identity is supplied only in the event payload, and a regression test was added for that case.

A local dependency install, TypeScript build, Jest run, Redis-backed integration run, and live Socket.IO end-to-end run have **not** been executed in this environment. Do not treat this review as a passing CI report.

## Release blockers / follow-up

1. Implement real job-ownership authorization in `TrackingService.canAccessJob`. The current implementation allows any authenticated user to join any job room.
2. Confirm the exact JWT claim contract used by the core backend for crew and customer identities.
3. Restrict CORS origins to configured trusted clients for production.
4. Confirm that all services share the same JWT signing secret and algorithm configuration.
5. Run install, build, unit, integration, and live WebSocket tests with a disposable Redis instance before production deployment.
6. Confirm that the 15-second heartbeat TTL and mobile GPS update cadence are compatible with expected network conditions.

## Source branches

The three original integration branches are preserved unchanged.
