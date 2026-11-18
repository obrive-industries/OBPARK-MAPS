import { IsIn, IsUUID } from "class-validator";

export const JOB_STATUSES = [
  "ACCEPTED",
  "ARRIVED",
  "IN_PROGRESS",
  "COMPLETED",
  "CANCELLED",
] as const;

export class JobStatusDto {
  @IsUUID(4, { message: "jobId must be a valid UUID v4" })
  jobId: string;

  @IsIn(JOB_STATUSES)
  status: (typeof JOB_STATUSES)[number];
}
