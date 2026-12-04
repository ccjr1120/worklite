import { Module } from '@nestjs/common';
import { EnginesModule } from '../engines/engines.module';
import { SubAgentsModule } from '../sub-agents/sub-agents.module';
import { CoderService } from './coder.service';

@Module({ imports: [EnginesModule, SubAgentsModule], providers: [CoderService], exports: [CoderService] })
export class CoderModule {}
