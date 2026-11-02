import {
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { FindNearbyCrewDto, NearbyCrewDto } from './dto/find-nearby-crew.dto';
import {
  ActiveDriversResponseDto,
  DispatchResponseDto,
  NearbyCrewResult,
} from './dto/dispatch-response.dto';
import { InternalAuthGuard } from './guards/internal-auth.guard';

@Controller('dispatch')
@UseGuards(InternalAuthGuard)
export class DispatchController {
  constructor(private readonly dispatchService: DispatchService) {}

  /**
   * POST /dispatch/nearby
   *
   * Returns active crew members within `radiusKm` of the supplied coordinates,
   * sorted by ascending distance. Requires the dedicated server-to-server Bearer API key.
   */
  @Post('nearby')
  @HttpCode(HttpStatus.OK)
  findNearby(@Body() dto: FindNearbyCrewDto): Promise<DispatchResponseDto> {
    const radiusKm = dto.radiusKm ?? 5.0;
    const limit = dto.limit ?? 10;

    return this.dispatchService.findNearbyCrew(
      dto.latitude,
      dto.longitude,
      radiusKm,
      limit,
    );
  }

  /**
   * GET /dispatch/active-drivers  (Module 9)
   *
   * All online crew with their latest GPS position, for the admin radar.
   * Protected by the same InternalAuthGuard as the rest of this controller.
   */
  @Get('active-drivers')
  async getActiveDrivers(): Promise<ActiveDriversResponseDto> {
    const drivers = await this.dispatchService.getOnlineCrewLocations();
    return {
      status: 'success',
      totalOnline: drivers.length,
      drivers,
    };
  }
}
