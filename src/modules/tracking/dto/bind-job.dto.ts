import { IsNotEmpty, IsString, IsUUID } from 'class-validator';

export class BindJobDto {
  @IsString()
  @IsNotEmpty()
  crewId: string;

  @IsUUID(4, { message: 'jobId must be a valid UUID v4' })
  @IsNotEmpty()
  jobId: string;
}

