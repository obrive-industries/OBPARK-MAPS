import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { Request } from 'express';

/**
 * InternalAuthGuard
 *
 * Enforces internal HTTP authentication by verifying a Bearer JWT token
 * using the shared JWT_ACCESS_SECRET configured in the environment.
 *
 * Reuses the same secret that the Core Backend signs tokens with, so that
 * this microservice can verify them without an inter-service call.
 * No secrets are hardcoded; all values come from ConfigService.
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  private readonly logger = new Logger(InternalAuthGuard.name);
  private cachedSecret: string | undefined;

  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const authHeader = request.headers['authorization'];

    if (!authHeader) {
      throw new UnauthorizedException('Missing Authorization header');
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
      throw new UnauthorizedException('Malformed Authorization header — expected: Bearer <token>');
    }

    const token = parts[1];
    const secret = this.cachedSecret ?? this.configService.get<string>('JWT_ACCESS_SECRET');
    if (secret && !this.cachedSecret) {
      this.cachedSecret = secret;
    }

    if (!secret) {
      this.logger.error('JWT_ACCESS_SECRET is not configured. Cannot verify tokens.');
      throw new UnauthorizedException('Server misconfiguration: JWT secret not set');
    }

    try {
      jwt.verify(token, secret, { algorithms: ['HS256'] });
      return true;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new UnauthorizedException('Token has expired');
      }
      if (err instanceof jwt.JsonWebTokenError) {
        throw new UnauthorizedException('Invalid token');
      }
      throw new UnauthorizedException('Token verification failed');
    }
  }
}
