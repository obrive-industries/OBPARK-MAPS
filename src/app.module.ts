import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { RedisModule } from "./redis/redis.module";
import { LocationModule } from "./modules/location/location.module";
import { DispatchModule } from "./modules/dispatch/dispatch.module";
import { TrackingModule } from "./modules/tracking/tracking.module";
import { RoutingModule } from "./modules/routing/routing.module";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { HealthController } from "./health.controller";
import { SimulatorController } from "./simulator.controller";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ".env",
    }),
    EventEmitterModule.forRoot(),
    RedisModule,
    LocationModule,
    DispatchModule,
    TrackingModule,
    RoutingModule,
  ],
  controllers: [HealthController, SimulatorController],
})
export class AppModule {}
