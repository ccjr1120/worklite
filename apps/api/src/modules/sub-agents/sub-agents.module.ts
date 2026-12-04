import { Module } from '@nestjs/common';
import { EnginesModule } from '../engines/engines.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { SubAgentsService } from './sub-agents.service';

@Module({
  imports: [EnginesModule, ModelProvidersModule],
  providers: [SubAgentsService],
  exports: [SubAgentsService],
})
export class SubAgentsModule {}
