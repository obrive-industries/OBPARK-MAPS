import {
  IsString,
  IsNotEmpty,
  IsNumber,
  Min,
  Max,
  IsOptional,
  MaxLength,
  Matches,
} from "class-validator";
import { Type } from "class-transformer";

/**
 * DTO for the `crew:location_ping` WebSocket event.
 *
 * Validated by ValidationPipe applied inline on the @SubscribeMessage handler.
 * class-transformer (@Type(() => Number)) coerces JSON number strings to actual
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
  @Type(() => Number)
  latitude: number;

  /** WGS-84 longitude. Redis GEOADD expects longitude BEFORE latitude. */
  @IsNumber()
  @Min(-180)
  @Max(180)
  @Type(() => Number)
  longitude: number;

  /** Compass bearing in degrees. 0 = North, 90 = East, 180 = South, 270 = West. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(360)
  @Type(() => Number)
  heading?: number;

  /** Ground speed in km/h or m/s (unit is caller-defined). Must be non-negative. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  speed?: number;

  /**
   * Optional — the active job the crew member is currently executing.
   * When present, the gateway emits a `job.location_update` internal event
   * so TrackingGateway can forward the position to customers watching that job room.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    { message: "jobId must be a valid booking UUID" },
  )
  jobId?: string;

  /** Optional timestamp passed from mobile telemetry / simulator */
  @IsOptional()
  @IsString()
  timestamp?: string;
}
