/**
 * Exact-origin CORS policy shared by HTTP and Socket.IO namespaces.
 * Native clients without an Origin header are allowed; browser origins must match exactly.
 */
export function corsOrigin(
  origin: string | undefined,
  callback: (error: Error | null, allow?: boolean) => void,
): void {
  if (!origin) {
    callback(null, true);
    return;
  }

  const configured = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const allowed = new Set(configured);

  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000');
    allowed.add('http://localhost:3001');
    allowed.add('http://localhost:3002');
    allowed.add('http://localhost:5173');
    allowed.add('http://localhost:4173');
    allowed.add('http://127.0.0.1:3000');
    allowed.add('http://127.0.0.1:5173');
  }

  callback(null, allowed.has(origin));
}

/** Fail fast on missing or unsafe production-only settings. */
export function assertProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;

  const secret = process.env.JWT_ACCESS_SECRET ?? '';
  if (secret.length < 32) {
    throw new Error('JWT_ACCESS_SECRET must contain at least 32 characters in production.');
  }

  const origins = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error('CORS_ORIGINS must contain exact HTTPS browser origins in production.');
  }

  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error('CORS_ORIGINS contains an invalid URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
      throw new Error('Every production CORS_ORIGINS entry must be an exact HTTPS origin (scheme + host + optional port only).');
    }
  }

  const internalApiKey = process.env.MAPS_INTERNAL_API_KEY ?? '';
  if (internalApiKey.length < 32) {
    throw new Error('MAPS_INTERNAL_API_KEY must contain at least 32 characters in production.');
  }

  const coreApiBaseUrl = process.env.CORE_API_BASE_URL;
  if (!coreApiBaseUrl) {
    throw new Error('CORE_API_BASE_URL is required in production for booking ownership checks.');
  }
  let coreApiUrl: URL;
  try {
    coreApiUrl = new URL(coreApiBaseUrl);
  } catch {
    throw new Error('CORE_API_BASE_URL must be a valid absolute URL.');
  }
  if (coreApiUrl.protocol !== 'https:') {
    throw new Error('CORE_API_BASE_URL must use HTTPS in production.');
  }

  if (!process.env.REDIS_URL && !process.env.REDIS_HOST) {
    throw new Error('Configure REDIS_URL or REDIS_HOST in production.');
  }
}
