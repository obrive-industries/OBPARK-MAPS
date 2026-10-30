# Production deployment guide

## Required environment

Set these values in the deployment platform's secret/environment settings. Do not commit real credentials.

| Variable | Production requirement |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | Listening port supplied by the platform |
| `CORS_ORIGINS` | Comma-separated, exact HTTPS browser origins; no wildcard, path, or trailing slash |
| `JWT_ACCESS_SECRET` | Same HS256 access-token signing secret as `obpark-backend`; at least 32 characters; never use a placeholder |
| `CORE_API_BASE_URL` | HTTPS origin only for `obpark-backend`, e.g. `https://api.example.com`; no path or `/api` suffix |
| `CORE_API_TIMEOUT_MS` | Default 3000ms; accepted range 500–10000ms |
| `MAPS_INTERNAL_API_KEY` | Independent random secret, at least 32 characters; shared only with trusted server-side callers of `POST /dispatch/nearby` |
| `REDIS_URL` or `REDIS_HOST` | Dedicated production Redis instance; prefer TLS `rediss://` and managed secret storage |
| `LOCATION_MIN_PING_INTERVAL_MS` | Default 250ms; configured value must be 100–5000ms |
| `OSRM_BASE_URL` | Trusted routing endpoint; public OSRM demo endpoint is the development default |

Production and staging startup fail if required secrets, exact HTTPS CORS origins, the core API origin, or Redis configuration are missing or use placeholder values.

## Service-to-service dispatch protection

`POST /dispatch/nearby` returns precise coordinates for multiple crew members. It is a server-to-server capability. Production and staging accept only:

```http
Authorization: Bearer <MAPS_INTERNAL_API_KEY>
```

Customer, driver, and mechanic access JWTs are not accepted by this endpoint. The local simulator can use the short-lived `INTERNAL` development token from `GET /dev/token`; that endpoint exists only when `NODE_ENV=development`.

The core backend repository currently does not contain a caller for `/dispatch/nearby`. Before enabling production dispatch, configure the trusted server-side caller to send `MAPS_INTERNAL_API_KEY` and validate the full flow. Never place this key in a browser, mobile app, simulator bundle, or frontend environment variable.

## Tracking and location authentication

- Socket.IO namespaces are `/location` and `/tracking`.
- Send access JWTs in Socket.IO `auth.token` or the Authorization header; never put JWTs in query strings.
- Access tokens must be HS256 and contain the backend's `sub` and uppercase `role` claims.
- `/location` accepts DRIVER and MECHANIC roles. Customer tokens and invalid tokens are rejected.
- Query-parameter `crewId` fallback is development/test-only and is disabled in staging and production.
- `/tracking` accepts CUSTOMER, DRIVER, and MECHANIC access tokens. Before joining a booking room, maps calls core-backend `GET /bookings/:id` with the caller's token. The core backend must authorize the user as the booking customer or assigned crew.
- Crew GPS updates are broadcast into a booking room only after core backend confirms that the caller is assigned crew. Redis GPS persistence can succeed while the tracking broadcast is denied.

## Operational behavior

- GPS and heartbeat updates are persisted together in a Redis transaction. Heartbeats expire after 15 seconds; keep mobile update cadence comfortably below that interval (the simulator sends every 3 seconds).
- Per-socket GPS messages are rate-limited by `LOCATION_MIN_PING_INTERVAL_MS`.
- Dispatch returns HTTP 503 if GEOSEARCH or heartbeat verification is unavailable. It does not delete GEO members when Redis heartbeat checks fail.
- `GET /health/live` reports process liveness.
- `GET /health/ready` checks Redis connectivity and returns HTTP 503 while Redis is unavailable.
- Run behind a TLS-terminating ingress/proxy. Keep Redis and the core API private to trusted network paths wherever possible.

## Deployment verification checklist

1. Set production values using the platform's secret manager. Verify the JWT secret matches the core backend's deployed HS256 access-token secret.
2. Configure exact deployed frontend origins in `CORS_ORIGINS`; all other browser origins are rejected.
3. Configure the server-side dispatch caller with `MAPS_INTERNAL_API_KEY`. Do not enable dispatch access from untrusted clients.
4. Verify maps can reach `CORE_API_BASE_URL` using a valid CUSTOMER token and an assigned DRIVER/MECHANIC token; verify unrelated users receive a denial.
5. Verify Redis TLS connectivity, health probes, Socket.IO reconnects, heartbeat expiry, and stale-GEO cleanup in staging.
6. Run GitHub Actions build, unit, e2e, and Redis integration tests. Review the dependency audit; production dependencies with high/critical advisories block CI.
7. Validate with real mobile/customer clients in staging before production promotion.
