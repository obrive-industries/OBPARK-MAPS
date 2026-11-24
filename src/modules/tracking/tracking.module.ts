import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { TrackingGateway } from "./tracking.gateway";
import { TrackingService } from "./tracking.service";
import { TrackingController } from "./tracking.controller";
import { RedisModule } from "../../redis/redis.module";
import { AdminSurveillanceBridgeService } from "./admin-surveillance-bridge.service";

@Module({
  imports: [ConfigModule, RedisModule],
  controllers: [TrackingController],
  providers: [TrackingGateway, TrackingService, AdminSurveillanceBridgeService],
  exports: [TrackingService, AdminSurveillanceBridgeService],
})
export class TrackingModule {}
