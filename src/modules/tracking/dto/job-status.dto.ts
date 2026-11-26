import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsUUID } from "class-validator";

export const JOB_STATUSES = [
  "ACCEPTED",
  "ARRIVED",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
] as const;

export class JobStatusDto {
  @ApiProperty({ description: "Booking Job UUID v4", example: "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab" })
  @IsUUID(4, { message: "jobId must be a valid UUID v4" })
  jobId: string;

  @ApiProperty({
    description: "New status of the booking job",
    enum: JOB_STATUSES,
    example: "ARRIVED",
  })
  @IsIn(JOB_STATUSES)
  status: (typeof JOB_STATUSES)[number];
}
