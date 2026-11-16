import { Module } from "@nestjs/common";
import { LocationGateway } from "./location.gateway";
import { TrackingModule } from "../tracking/tracking.module";

@Module({
  imports: [TrackingModule],
  providers: [LocationGateway],
  exports: [LocationGateway],
})
export class LocationModule {}
