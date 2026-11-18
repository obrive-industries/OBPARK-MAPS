import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
  UseFilters,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayInit,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from "@nestjs/websockets";
import { OnEvent } from "@nestjs/event-emitter";
import { Namespace, Server, Socket } from "socket.io";
import { TrackingService } from "./tracking.service";
import { corsOrigin } from "../../cors.config";
import { JoinJobDto, roomForJob } from "./dto/join-job.dto";
import {
  CrewLocationBroadcastDto,
  JOB_LOCATION_UPDATE_EVENT,
  JOB_STATUS_UPDATE_EVENT,
  JobStatusBroadcastDto,
} from "./dto/crew-location-broadcast.dto";

/** Turns validation/auth errors into a `tracking:error` event instead of Nest's generic "Internal server error". */
@Catch()
class TrackingWsExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger("TrackingWsExceptionFilter");

  catch(exception: unknown, host: ArgumentsHost) {
    const client = host.switchToWs().getClient<Socket>();
    let payload: unknown;

    if (exception instanceof WsException) {
      const err = exception.getError();
      payload = typeof err === "string" ? { message: err } : err;
    } else if (exception instanceof HttpException) {
      // e.g. BadRequestException from the global ValidationPipe in main.ts
      const res = exception.getResponse();
      payload = typeof res === "string" ? { message: res } : res;
    } else {
      this.logger.error(exception);
      payload = { message: "Internal server error" };
    }

    client.emit("tracking:error", payload);
  }
}

@UseFilters(new TrackingWsExceptionFilter())
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    exceptionFactory: (errors) =>
      new WsException({
        message: errors
          .flatMap((e) => Object.values(e.constraints ?? {}))
          .join("; "),
      }),
  }),
)
@WebSocketGateway({
  namespace: "/tracking",
  cors: { origin: corsOrigin, credentials: true },
  maxHttpBufferSize: 1_000_000,
  pingInterval: 25_000,
  pingTimeout: 20_000,
})
export class TrackingGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TrackingGateway.name);

  constructor(private readonly trackingService: TrackingService) {}

  /**
   * Check 1 (who is connecting) runs as Socket.IO middleware, BEFORE the connection is accepted.
   * A missing or invalid token never connects: the client gets `connect_error` with message "Unauthorized".
   */
  afterInit(namespace: Namespace) {
    namespace.use(async (client, next) => {
      if (await this.trackingService.authenticate(client)) return next();
      this.logger.warn(
        `Rejected /tracking connection ${client.id}: missing or invalid token`,
      );
      next(new Error("Unauthorized"));
    });
  }

  handleConnection(client: Socket) {
    this.logger.log(
      `Client connected to /tracking: ${client.id} (user ${client.data.userId})`,
    );
  }

  handleDisconnect(client: Socket) {
    // Socket.IO removes the socket from all of its rooms automatically; nothing to clean up here.
    this.logger.log(`Client disconnected from /tracking: ${client.id}`);
  }

  @SubscribeMessage("tracking:join_job")
  async handleJoinJob(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: JoinJobDto,
  ) {
    const ack = await this.trackingService.joinJob(client, dto);
    client.emit("tracking:joined", ack);
  }

  @SubscribeMessage("tracking:leave_job")
  async handleLeaveJob(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { jobId?: unknown },
  ) {
    // Module 2 spec: a leave without a jobId is ignored silently (no error event).
    if (typeof payload?.jobId !== "string" || !payload.jobId) return;

    const ack = await this.trackingService.leaveJob(client, payload.jobId);
    client.emit("tracking:left", ack);
  }

  /** Internal event from LocationGateway (in-process EventEmitter2). Not reachable by any client. */
  @OnEvent(JOB_LOCATION_UPDATE_EVENT)
  handleJobLocationUpdate(event: CrewLocationBroadcastDto) {
    this.server
      .to(roomForJob(event.jobId))
      .emit("tracking:crew_location", this.trackingService.toBroadcast(event));
  }

  /** Internal event carrying a job status change (source: core backend, wiring TBD). Not reachable by any client. */
  @OnEvent(JOB_STATUS_UPDATE_EVENT)
  handleJobStatusUpdate(event: JobStatusBroadcastDto) {
    this.server
      .to(roomForJob(event.jobId))
      .emit(
        "tracking:job_status",
        this.trackingService.toStatusBroadcast(event),
      );
  }
}
