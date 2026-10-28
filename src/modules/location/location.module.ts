import { Module } from '@nestjs/common';
import { LocationGateway } from './location.gateway';

/**
 * LocationModule — Module 4: Location Ingestion Gateway
 *
 * Registers LocationGateway as a provider. RedisService is available for
 * injection here without an explicit import because RedisModule is @Global().
 */
@Module({
  providers: [LocationGateway],
  exports: [LocationGateway],
})
export class LocationModule {}
