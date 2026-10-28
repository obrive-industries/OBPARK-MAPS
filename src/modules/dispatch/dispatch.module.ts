import { Module } from '@nestjs/common';
import { DispatchController } from './dispatch.controller';
import { DispatchService } from './dispatch.service';
import { DevAuthController } from './dev-auth.controller';

@Module({
  controllers: [DispatchController, DevAuthController],
  providers: [DispatchService],
  exports: [DispatchService],
})
export class DispatchModule {}
