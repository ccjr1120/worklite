import { Module } from '@nestjs/common';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { SubAgentsService } from './sub-agents.service';

@Module({
  imports: [ModelProvidersModule],
  providers: [SubAgentsService],
  exports: [SubAgentsService],
})
export class SubAgentsModule {}
