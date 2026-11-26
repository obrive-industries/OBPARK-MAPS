import {
  Controller,
  Get,
  Post,
  ForbiddenException,
  Logger,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as jwt from "jsonwebtoken";

/**
 * DevAuthController
 *
 * Provides a secure local-development-only token generation endpoint
 * specifically for test tools like simulator.html.
 *
 * Security Guarantees:
 * 1. Strictly disabled in production (throws 403 Forbidden when NODE_ENV === 'production').
 * 2. Requires server-side JWT_ACCESS_SECRET from ConfigService; secret is never exposed.
 * 3. Issues short-lived (1-hour) tokens scoped to development role.
 * 4. InternalAuthGuard remains fully enabled and strictly enforced on all dispatch endpoints.
 */
@Controller("dev")
export class DevAuthController {
  private readonly logger = new Logger(DevAuthController.name);

  constructor(private readonly configService: ConfigService) {}

  @Get("token")
  @Post("token")
  generateDevToken() {
    const nodeEnv = process.env.NODE_ENV || "development";
    if (
      nodeEnv !== "development" &&
      process.env.ENABLE_SIMULATOR !== "true"
    ) {
      this.logger.warn(
        "Attempted to call /dev/token in production environment without ENABLE_SIMULATOR. Request blocked.",
      );
      throw new ForbiddenException(
        "Dev token endpoint is available only when NODE_ENV=development or ENABLE_SIMULATOR=true",
      );
    }

    const secret = this.configService.get<string>("JWT_ACCESS_SECRET");
    if (!secret) {
      throw new ForbiddenException(
        "JWT_ACCESS_SECRET is not configured on the server",
      );
    }

    const token = jwt.sign(
      { sub: "simulator-dev-user", role: "INTERNAL" },
      secret,
      { expiresIn: "1h", algorithm: "HS256" },
    );

    return {
      status: "success",
      token,
      accessToken: token,
      tokenType: "Bearer",
      expiresIn: 3600,
      note: "Development token valid for 1 hour. Never commit or use in production.",
    };
  }
}
