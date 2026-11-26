import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString } from "class-validator";

export class ReleaseJobDto {
  @ApiProperty({ description: "Crew identifier or UUID", example: "crew_101" })
  @IsString()
  @IsNotEmpty()
  crewId: string;
}
