import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class JoinJobDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'jobId contains invalid characters' })
  jobId: string;

}

/** The only place that builds a room name. Module 2 spec: job_${jobId}. */
export const roomForJob = (jobId: string): string => `job_${jobId}`;