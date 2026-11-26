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

  const configured = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const allowed = new Set(configured);

  if (
    process.env.NODE_ENV === "development" ||
    process.env.NODE_ENV === "test"
  ) {
    allowed.add("http://localhost:3000");
    allowed.add("http://localhost:3001");
    allowed.add("http://localhost:3002");
    allowed.add("http://localhost:5173");
    allowed.add("http://localhost:4173");
    allowed.add("http://127.0.0.1:3000");
    allowed.add("http://127.0.0.1:5173");
  }

  callback(null, allowed.has(origin));
}

/** Fail fast on missing or unsafe production-only settings. */
export function assertProductionConfig(): void {
  const environment = process.env.NODE_ENV || "development";
  if (environment === "development" || environment === "test") return;

  const secret = process.env.JWT_ACCESS_SECRET ?? "";
  if (
    secret.length < 32 ||
    /(replace|change|placeholder|your_|example|xxxx)/i.test(secret)
  ) {
    throw new Error(
      "JWT_ACCESS_SECRET must be a real, non-placeholder secret of at least 32 characters outside local development.",
    );
  }

  const origins = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error(
      "CORS_ORIGINS must contain exact HTTPS browser origins in production.",
    );
  }

  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error("CORS_ORIGINS contains an invalid URL.");
    }
    const isLocalhost =
      parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (
      (!isLocalhost && parsed.protocol !== "https:") ||
      parsed.origin !== origin
    ) {
      throw new Error(
        "Every production CORS_ORIGINS entry must be an exact HTTPS origin (or http://localhost / http://127.0.0.1 with port).",
      );
    }
  }

  const internalApiKey = process.env.MAPS_INTERNAL_API_KEY ?? "";
  if (
    internalApiKey.length < 32 ||
    /(replace|change|placeholder|your_|example|xxxx)/i.test(internalApiKey)
  ) {
    throw new Error(
      "MAPS_INTERNAL_API_KEY must be a real, non-placeholder secret of at least 32 characters outside local development.",
    );
  }

  const coreApiBaseUrl = process.env.CORE_API_BASE_URL;
  if (!coreApiBaseUrl) {
    throw new Error(
      "CORE_API_BASE_URL is required in production for booking ownership checks.",
    );
  }
  let coreApiUrl: URL;
  try {
    coreApiUrl = new URL(coreApiBaseUrl);
  } catch {
    throw new Error("CORE_API_BASE_URL must be a valid absolute URL.");
  }
  if (
    coreApiUrl.protocol !== "https:" ||
    coreApiUrl.pathname !== "/" ||
    coreApiUrl.search ||
    coreApiUrl.hash
  ) {
    throw new Error(
      "CORE_API_BASE_URL must be an HTTPS origin only (no path, query, or fragment) outside local development.",
    );
  }

  if (!process.env.REDIS_URL && !process.env.REDIS_HOST) {
    throw new Error("Configure REDIS_URL or REDIS_HOST in production.");
  }
}
