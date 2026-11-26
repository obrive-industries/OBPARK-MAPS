import {
  Controller,
  Get,
  Query,
  UsePipes,
  ValidationPipe,
} from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";

import { RoutingService } from "./routing.service";
import { GetDirectionsDto } from "./dto/get-directions.dto";
import { RouteResponseDto } from "./dto/route-response.dto";

@ApiTags("Routing")
@Controller("routing")
export class RoutingController {
  constructor(private readonly routingService: RoutingService) {}

  @Get("directions")
  @ApiOperation({
    summary: "Calculate directions and route",
    description: "Calculates turn-by-turn route, distance, and duration between origin and destination coordinates using OSRM.",
  })
  @ApiResponse({ status: 200, description: "Route calculated successfully" })
  @UsePipes(
    new ValidationPipe({
      transform: true,
    }),
  )
  async getDirections(
    @Query() dto: GetDirectionsDto,
  ): Promise<RouteResponseDto> {
    return this.routingService.calculateRoute(dto);
  }
}
