import {
  BadRequestException,
  Controller,
  Get,
  Param,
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
  CrewLocationResult,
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

  /**
   * GET /dispatch/crew/:crewId/location  (Module 9)
   *
   * Live position and last ping time of one crew member, for the admin single-crew view.
   */
  @Get('crew/:crewId/location')
  async getCrewLocation(
    @Param('crewId') crewId: string,
  ): Promise<{ status: 'success' } & CrewLocationResult> {
    // Real crew IDs are user UUIDs; test IDs like crew_delhi_99 also pass
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(crewId)) {
      throw new BadRequestException('Invalid crewId');
    }
    const result = await this.dispatchService.getCrewLocation(crewId);
    return { status: 'success', ...result };
  }
}
