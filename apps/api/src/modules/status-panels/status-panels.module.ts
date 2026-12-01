import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { StatusPanelsController } from './status-panels.controller';
import { StatusPanelsService } from './status-panels.service';

@Module({
  imports: [NotificationsModule],
  controllers: [StatusPanelsController],
  providers: [StatusPanelsService],
  exports: [StatusPanelsService],
})
export class StatusPanelsModule {}
