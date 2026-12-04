import { Module } from '@nestjs/common';
import { CoderModule } from '../coder/coder.module';
import { BgTasksService } from './bg-tasks.service';

@Module({ imports: [CoderModule], providers: [BgTasksService], exports: [BgTasksService] })
export class BgTasksModule {}
