import {
  Controller,
  Post,
  Body,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { FindNearbyCrewDto, NearbyCrewDto } from './dto/find-nearby-crew.dto';
import { DispatchResponseDto, NearbyCrewResult } from './dto/dispatch-response.dto';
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
}
