import { Module } from '@nestjs/common';
import { EnginesModule } from '../engines/engines.module';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { CoderService } from './coder.service';

@Module({ imports: [EnginesModule, ModelProvidersModule], providers: [CoderService], exports: [CoderService] })
export class CoderModule {}
