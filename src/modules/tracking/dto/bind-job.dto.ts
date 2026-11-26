import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, IsUUID } from "class-validator";

export class BindJobDto {
  @ApiProperty({ description: "Crew identifier or UUID", example: "crew_101" })
  @IsString()
  @IsNotEmpty()
  crewId: string;

  @ApiProperty({ description: "Booking Job UUID v4", example: "a1b2c3d4-e5f6-4a1b-8c2d-1234567890ab" })
  @IsUUID(4, { message: "jobId must be a valid UUID v4" })
  @IsNotEmpty()
  jobId: string;
}
