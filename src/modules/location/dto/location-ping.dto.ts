import { IsString, IsNotEmpty, IsNumber, Min, Max, IsOptional } from 'class-validator';

/**
 * DTO for the `crew:location_ping` WebSocket event.
 *
 * Validated by ValidationPipe applied inline on the @SubscribeMessage handler.
 * class-transformer (transform: true) will coerce JSON number strings to actual
 * numbers before the @IsNumber constraints run.
 */
export class LocationPingDto {
  /** The crew member's unique identifier — must match the socket session identity. */
  @IsString()
  @IsNotEmpty()
  crewId: string;

  /** WGS-84 latitude. Redis GEO stores this with ~0.6m precision. */
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  /** WGS-84 longitude. Redis GEOADD expects longitude BEFORE latitude. */
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  /** Compass bearing in degrees. 0 = North, 90 = East, 180 = South, 270 = West. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  heading?: number;

  /** Ground speed in km/h or m/s (unit is caller-defined). Must be non-negative. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  speed?: number;
}

