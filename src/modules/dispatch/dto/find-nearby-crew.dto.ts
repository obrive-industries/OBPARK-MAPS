import { IsNumber, IsOptional, Max, Min } from 'class-validator';

export class FindNearbyCrewDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude!: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude!: number;

  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(50)
  radiusKm: number = 5;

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
