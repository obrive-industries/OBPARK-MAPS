import { IsNumber, IsOptional, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * FindNearbyCrewDto
 *
 * Request payload for finding nearby available crew via Redis GEOSEARCH.
 * Validates coordinate bounds, radius limits, and candidate count constraints.
 */
export class FindNearbyCrewDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  @Type(() => Number)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  @Type(() => Number)
  longitude: number;

  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(50)
  @Type(() => Number)
  radiusKm?: number = 5.0;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50)
  @Type(() => Number)
  limit?: number = 10;
}

/**
 * Backward-compatible alias for existing consumers.
 */
export class NearbyCrewDto extends FindNearbyCrewDto {}
