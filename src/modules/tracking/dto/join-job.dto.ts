import { IsNotEmpty, IsString, Matches } from 'class-validator';

const BOOKING_UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class JoinJobDto {
  @IsString()
  @IsNotEmpty()
  @Matches(BOOKING_UUID_V4, { message: 'jobId must be a valid booking UUID' })
  jobId: string;
}

/** The only place that builds a room name. Module 2 spec: job_${jobId}. */
export const roomForJob = (jobId: string): string => `job_${jobId}`;
