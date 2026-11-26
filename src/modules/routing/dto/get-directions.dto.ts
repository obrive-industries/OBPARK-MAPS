import { ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsNumber, Max, Min } from "class-validator";

export class GetDirectionsDto {
  @ApiProperty({ description: "Origin latitude", example: 28.6139 })
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  originLat!: number;

  @ApiProperty({ description: "Origin longitude", example: 77.2090 })
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  originLng!: number;

  @ApiProperty({ description: "Destination latitude", example: 28.7041 })
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  destLat!: number;

  @ApiProperty({ description: "Destination longitude", example: 77.1025 })
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  destLng!: number;
}
