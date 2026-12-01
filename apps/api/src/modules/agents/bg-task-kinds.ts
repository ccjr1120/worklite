import { BadRequestException } from '@nestjs/common';

import type { StatusPanelsService } from '../status-panels/status-panels.service';

const BG_TASK_KINDS = ['agent', 'status', 'noop'] as const;
type BgTaskKind = (typeof BG_TASK_KINDS)[number];

export function resolveBgTaskKind(input: Record<string, unknown> | undefined): BgTaskKind {
  const kind = input?.kind ?? 'agent';
  if (typeof kind !== 'string' || !(BG_TASK_KINDS as readonly string[]).includes(kind)) throw new BadRequestException(`kind must be one of: ${BG_TASK_KINDS.join(', ')}.`);
  return kind as BgTaskKind;
}

export async function runNonAgentBgTask(kind: Exclude<BgTaskKind, 'agent'>, input: Record<string, unknown>, panels?: StatusPanelsService): Promise<string> {
  if (kind === 'status') {
    if (input.mode !== 'new' || Object.keys(input).some(key => !['kind', 'mode', 'panel', 'intervalSeconds'].includes(key))) {
      throw new BadRequestException('Use kind=status with mode=new, panel and optional intervalSeconds (30–86400).');
    }
    if (!panels) throw new Error('Status panel scheduler is unavailable.');
    return JSON.stringify(await panels.scheduleFromChat(input.panel, input.intervalSeconds));
  }
  if (['intervalSeconds', 'cron', 'dailyAt', 'weekdays', 'timezone'].some(key => input[key] !== undefined)) throw new BadRequestException(`kind=${kind} cannot be scheduled.`);
  return JSON.stringify({ kind, status: 'completed', background: false, ...(typeof input.task === 'string' ? { task: input.task } : {}) });
}
