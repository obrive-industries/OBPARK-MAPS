import {
  Controller,
  Get,
  Query,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';

import { RoutingService } from './routing.service';
import { GetDirectionsDto } from './dto/get-directions.dto';
import { RouteResponseDto } from './dto/route-response.dto';

@Controller('routing')
export class RoutingController {
  constructor(
    private readonly routingService: RoutingService,
  ) {}

  @Get('directions')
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