import { BadRequestException, Body, Controller, Get, Inject, Patch } from '@nestjs/common';
import type { UpdateWorkspaceSettingsRequest, WorkspaceSettingsView } from '@worklite/contracts';
import { workspaceSettings, type Database } from '@worklite/db';
import { eq } from 'drizzle-orm';
import { DATABASE } from '../infrastructure/database.module';

const personalWorkspace = eq(workspaceSettings.workspaceId, 'workspace_personal');

@Controller('settings')
export class SettingsController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  @Get()
  get(): WorkspaceSettingsView {
    const row = this.db.select().from(workspaceSettings).where(personalWorkspace).get()!;
    return { appearance: row.appearance, updatedAt: row.updatedAt.toISOString() };
  }

  @Patch()
  set(@Body() body: UpdateWorkspaceSettingsRequest): WorkspaceSettingsView {
    const appearance = body?.appearance;
    if (appearance !== 'system' && appearance !== 'light' && appearance !== 'dark') {
      throw new BadRequestException('Invalid appearance.');
    }
    this.db.update(workspaceSettings).set({ appearance, updatedAt: new Date() }).where(personalWorkspace).run();
    return this.get();
  }
}
