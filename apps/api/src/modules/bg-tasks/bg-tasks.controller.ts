import { Controller, Get, Header } from '@nestjs/common';
import type { BgTaskList } from '@worklite/contracts';
import { BgTasksService } from './bg-tasks.service';

@Controller('bg-tasks')
export class BgTasksController {
  constructor(private readonly tasks: BgTasksService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  overview(): BgTaskList {
    return this.tasks.overview();
  }
}
