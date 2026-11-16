import { Module } from "@nestjs/common";
import { DispatchController } from "./dispatch.controller";
import { DispatchService } from "./dispatch.service";
import { DevAuthController } from "./dev-auth.controller";
import { InternalAuthGuard } from "./guards/internal-auth.guard";

@Module({
  controllers: [DispatchController, DevAuthController],
  providers: [DispatchService, InternalAuthGuard],
  exports: [DispatchService],
})
export class DispatchModule {}
