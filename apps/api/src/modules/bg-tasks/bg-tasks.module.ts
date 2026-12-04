import { Module } from '@nestjs/common';
import { CoderModule } from '../coder/coder.module';
import { BgTasksController } from './bg-tasks.controller';
import { BgTasksService } from './bg-tasks.service';

@Module({ imports: [CoderModule], controllers: [BgTasksController], providers: [BgTasksService], exports: [BgTasksService] })
export class BgTasksModule {}
