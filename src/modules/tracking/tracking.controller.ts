import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from "@nestjs/common";
import { TrackingService } from "./tracking.service";
import { BindJobDto } from "./dto/bind-job.dto";
import { ReleaseJobDto } from "./dto/release-job.dto";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import { JobStatusDto } from "./dto/job-status.dto";

@Controller("tracking")
@UseGuards(InternalAuthGuard)
export class TrackingController {
  constructor(private readonly trackingService: TrackingService) {}

  @Post("bind-job")
  @HttpCode(HttpStatus.OK)
  async bindJob(@Body() dto: BindJobDto) {
    await this.trackingService.bindActiveJob(dto.crewId, dto.jobId);
    return {
      status: "success",
      message: `Crew ${dto.crewId} bound to job ${dto.jobId}`,
      timestamp: new Date().toISOString(),
    };
  }

  @Post("release-job")
  @HttpCode(HttpStatus.OK)
  async releaseJob(@Body() dto: ReleaseJobDto) {
    await this.trackingService.releaseActiveJob(dto.crewId);
    return {
      status: "success",
      message: `Active job released for crew ${dto.crewId}`,
      timestamp: new Date().toISOString(),
    };
  }
  // [AUDIT-FIX-MAPS-02] Internal route (service key) for obpark-backend to push booking status.
  @Post("job-status")
  @HttpCode(HttpStatus.OK)
  jobStatus(@Body() dto: JobStatusDto) {
    this.trackingService.publishJobStatus(dto.jobId, dto.status);
    return {
      status: "success",
      jobId: dto.jobId,
      jobStatus: dto.status,
      timestamp: new Date().toISOString(),
    };
  }
}
