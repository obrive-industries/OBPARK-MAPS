import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { TrackingService } from "./tracking.service";
import { BindJobDto } from "./dto/bind-job.dto";
import { ReleaseJobDto } from "./dto/release-job.dto";
import { InternalAuthGuard } from "../dispatch/guards/internal-auth.guard";
import { JobStatusDto } from "./dto/job-status.dto";

@ApiTags("Tracking")
@ApiSecurity("internal-api-key")
@Controller("tracking")
@UseGuards(InternalAuthGuard)
export class TrackingController {
  constructor(private readonly trackingService: TrackingService) {}

  @Post("bind-job")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Bind crew to active job",
    description: "Associates a crew member with an active job in Redis for live location streaming.",
  })
  @ApiResponse({ status: 200, description: "Crew successfully bound to job" })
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
  @ApiOperation({
    summary: "Release crew from active job",
    description: "Unbinds a crew member from their active job upon completion or cancellation.",
  })
  @ApiResponse({ status: 200, description: "Crew successfully released from job" })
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
  @ApiOperation({
    summary: "Publish booking status update",
    description: "Notifies tracking subscribers of booking status transitions (ACCEPTED, ARRIVED, etc.).",
  })
  @ApiResponse({ status: 200, description: "Status update published" })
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
