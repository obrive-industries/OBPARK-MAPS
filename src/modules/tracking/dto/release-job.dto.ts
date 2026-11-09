import { IsNotEmpty, IsString } from 'class-validator';

export class ReleaseJobDto {
  @IsString()
  @IsNotEmpty()
  crewId: string;
}

