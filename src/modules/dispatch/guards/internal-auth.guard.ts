import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as jwt from "jsonwebtoken";
import { timingSafeEqual } from "node:crypto";
import { Request } from "express";

/**
 * Candidate-coordinate search, job binding, and surveillance are service-to-service capabilities.
 * Production/staging use a dedicated API key; end-user access tokens are not accepted.
 * Local development/tests may use the short-lived INTERNAL simulator JWT or the service key.
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  private readonly logger = new Logger(InternalAuthGuard.name);

  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const header: string | undefined =
      request.headers?.authorization ||
      (request.headers as any)?.["Authorization"];
    if (typeof header !== "string") {
      throw new UnauthorizedException("Missing Authorization header");
    }

    const match = header.match(/^Bearer\s+(\S+)$/i);
    if (!match) {
      throw new UnauthorizedException(
        "Malformed Authorization header — expected: Bearer <token>",
      );
    }
    const token = match[1];

    const environment = process.env.NODE_ENV || "development";
    const isLocal = environment === "development" || environment === "test";

    // 1. Service key: accepted in every environment if configured (>= 32 chars).
    const key = this.configService.get<string>("MAPS_INTERNAL_API_KEY");
    const keyConfigured = typeof key === "string" && key.length >= 32;

    if (keyConfigured && this.matchesServiceKey(token, key)) {
      return true;
    }

    // 2. Outside local environments, only the service key is allowed.
    if (!isLocal) {
      if (!keyConfigured) {
        this.logger.error("MAPS_INTERNAL_API_KEY is missing or too short.");
        throw new ServiceUnavailableException(
          "Internal dispatch authentication is not configured",
        );
      }
      throw new UnauthorizedException("Invalid service credential");
    }

    // 3. Local development/tests only: the INTERNAL simulator JWT.
    const secret = this.configService.get<string>("JWT_ACCESS_SECRET");
    if (!secret) {
      if (keyConfigured) {
        throw new UnauthorizedException("Invalid service credential");
      }
      this.logger.error(
        "JWT_ACCESS_SECRET is not configured for local simulator authentication.",
      );
      throw new ServiceUnavailableException(
        "Simulator authentication is not configured",
      );
    }

    try {
      const payload = jwt.verify(token, secret, {
        algorithms: ["HS256"],
      }) as jwt.JwtPayload;
      const role =
        typeof payload.role === "string" ? payload.role.toUpperCase() : "";
      if (!payload.sub || role !== "INTERNAL") {
        throw new UnauthorizedException(
          "Only the local INTERNAL simulator token may call dispatch",
        );
      }
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      if (keyConfigured) {
        throw new UnauthorizedException("Invalid service credential");
      }
      if (error instanceof jwt.TokenExpiredError) {
        throw new UnauthorizedException("Token has expired");
      }
      if (error instanceof jwt.JsonWebTokenError) {
        throw new UnauthorizedException("Invalid token");
      }
      throw new UnauthorizedException("Token verification failed");
    }
  }

  /** Constant-time comparison so response timing does not leak the key. */
  private matchesServiceKey(token: string, key: string): boolean {
    const expected = Buffer.from(key, "utf8");
    const supplied = Buffer.from(token, "utf8");
    return (
      expected.length === supplied.length && timingSafeEqual(expected, supplied)
    );
  }
}
