import { Module } from '@nestjs/common';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { SubAgentsModule } from '../sub-agents/sub-agents.module';
import { CoderService } from './coder.service';

@Module({ imports: [ModelProvidersModule, SubAgentsModule], providers: [CoderService], exports: [CoderService] })
export class CoderModule {}
