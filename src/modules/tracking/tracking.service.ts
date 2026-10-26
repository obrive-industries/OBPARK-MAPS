import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { WsException } from '@nestjs/websockets';
import { Socket } from 'socket.io';
import { JoinJobDto, roomForJob } from './dto/join-job.dto';
import { CrewLocationBroadcastDto, JobStatusBroadcastDto } from './dto/crew-location-broadcast.dto';

@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);
  private warnedNoAuth = false;

  constructor(private readonly jwtService: JwtService) {}

  /**
   * Check 1: who is connecting. Verifies the login token locally with JWT_ACCESS_SECRET
   * and stores the user on the socket. Returns false if the token is missing or invalid.
   * The app sends the token as io(url, { auth: { token } }) or an "Authorization: Bearer <token>" header.
   */
  async authenticate(client: Socket): Promise<boolean> {
    const header = client.handshake.headers.authorization;
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (header?.startsWith('Bearer ') ? header.slice(7) : undefined);
    if (!token) return false;

    try {
      const payload = await this.jwtService.verifyAsync<Record<string, unknown>>(token);
      // TODO(confirm): which claim holds the user ID in obpark-backend tokens. Accepting sub, userId or id for now.
      const userId = payload.sub ?? payload.userId ?? payload.id;
      if (userId === undefined || userId === null || userId === '') return false;

      client.data.userId = String(userId);
      client.data.role = typeof payload.role === 'string' ? payload.role : undefined;
      return true;
    } catch {
      return false; // bad signature, expired, or malformed
    }
  }

  async joinJob(client: Socket, dto: JoinJobDto) {
    if (!(await this.canAccessJob(client, dto.jobId))) {
      throw new WsException({ message: 'Not authorized to track this job' });
    }

    const room = roomForJob(dto.jobId);
    await client.join(room);
    this.logger.log(`Socket ${client.id} joined ${room}`);

    return { jobId: dto.jobId, room, status: 'subscribed' as const, timestamp: new Date().toISOString() };
  }

  async leaveJob(client: Socket, jobId: string) {
    const room = roomForJob(jobId);
    const wasMember = client.rooms.has(room);
    await client.leave(room);
    this.logger.log(`Socket ${client.id} left ${room} (wasMember=${wasMember})`);

    return { jobId, room, status: 'unsubscribed' as const, wasMember, timestamp: new Date().toISOString() };
  }

  /** Copies only the allowed fields, so extra properties on the internal event never reach customers. */
  toBroadcast(e: CrewLocationBroadcastDto): CrewLocationBroadcastDto {
    return {
      jobId: e.jobId,
      crewId: e.crewId,
      latitude: e.latitude,
      longitude: e.longitude,
      heading: e.heading,
      speed: e.speed,
      timestamp: e.timestamp,
    };
  }

  /** Copies only the spec fields for `tracking:job_status`. */
  toStatusBroadcast(e: JobStatusBroadcastDto): JobStatusBroadcastDto {
    return { jobId: e.jobId, status: e.status, timestamp: e.timestamp };
  }

  /**
   * Check 2: may this user track this job?
   * TODO(auth): job ownership is NOT checked yet. Add the core-backend ownership call here once agreed.
   */
  private async canAccessJob(client: Socket, _jobId: string): Promise<boolean> {
    // Defensive: Check 1 in the gateway middleware should already guarantee this.
    if (!client.data.userId) return false;

    // Check 2 (job ownership) is not built yet: every logged-in user may join any job.
    if (!this.warnedNoAuth) {
      this.logger.warn('Job ownership is NOT checked yet: any logged-in user can join any job (TrackingService.canAccessJob)');
      this.warnedNoAuth = true;
    }
    return true;
  }
}