import { Module } from '@nestjs/common';
import { EnginesModule } from '../engines/engines.module';
import { CoderService } from './coder.service';

@Module({ imports: [EnginesModule], providers: [CoderService], exports: [CoderService] })
export class CoderModule {}
