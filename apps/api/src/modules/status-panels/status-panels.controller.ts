import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import type { StatusPanelListView, StatusPanelSnapshot } from '@worklite/contracts';
import { StatusPanelsService } from './status-panels.service';

// Read-only: panels are configured by files, never through the API.
@Controller('status-panels')
export class StatusPanelsController {
  constructor(private readonly panels: StatusPanelsService) {}

  @Get()
  list(): StatusPanelListView { return this.panels.list(); }

  @Get(':id')
  get(@Param('id') id: string): StatusPanelSnapshot {
    const panel = this.panels.get(id);
    if (!panel) throw new NotFoundException('Status panel not found');
    return panel;
  }
}
