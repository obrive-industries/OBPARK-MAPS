import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsNumber, IsOptional, Max, Min } from "class-validator";

export class FindNearbyCrewDto {
  @ApiProperty({ description: "Latitude coordinate", example: 28.6139 })
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude!: number;

  @ApiProperty({ description: "Longitude coordinate", example: 77.2090 })
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude!: number;

  @ApiPropertyOptional({
    description: "Search radius in kilometers",
    example: 5,
    default: 5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(50)
  radiusKm: number = 5;

  @ApiPropertyOptional({
    description: "Maximum number of crew members to return",
    example: 10,
    default: 10,
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50)
  limit: number = 10;
}

/**
 * Backward-compatible alias for existing consumers.
 */
export class NearbyCrewDto extends FindNearbyCrewDto {}
