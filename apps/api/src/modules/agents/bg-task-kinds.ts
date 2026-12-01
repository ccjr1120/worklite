import { BadRequestException } from '@nestjs/common';

/**
 * run_bg_task kinds. `agent` (the default) delegates work to an Agent and is handled by
 * AgentExecutionsService. Every other kind registers a handler here that runs without an Agent.
 * To add a kind: register a handler, add its name to the tool schema enum, and document its input.
 * File-backed handlers must use prepareBgTaskDirectory with the chosen category and task name.
 */
type BgTaskKindHandler = {
  /** Runs the task and returns the JSON-serializable tool result. */
  run(input: Record<string, unknown>): Record<string, unknown>;
};

const BG_TASK_KINDS = ['agent', 'noop'] as const;
type BgTaskKind = (typeof BG_TASK_KINDS)[number];

const handlers: Record<Exclude<BgTaskKind, 'agent'>, BgTaskKindHandler> = {
  // Completes immediately without side effects; useful to verify dispatch wiring.
  noop: { run: (input) => ({ kind: 'noop', status: 'completed', background: false, ...(typeof input.task === 'string' ? { task: input.task } : {}) }) },
};

export function resolveBgTaskKind(input: Record<string, unknown> | undefined): BgTaskKind {
  const kind = input?.kind ?? 'agent';
  if (typeof kind !== 'string' || !(BG_TASK_KINDS as readonly string[]).includes(kind)) throw new BadRequestException(`kind must be one of: ${BG_TASK_KINDS.join(', ')}.`);
  return kind as BgTaskKind;
}

/** Runs a non-Agent kind. Non-Agent kinds are one-time and cannot be scheduled. */
export function runNonAgentBgTask(kind: Exclude<BgTaskKind, 'agent'>, input: Record<string, unknown>): string {
  if (['intervalSeconds', 'cron', 'dailyAt', 'weekdays', 'timezone'].some((key) => input[key] !== undefined)) throw new BadRequestException(`kind=${kind} cannot be scheduled.`);
  return JSON.stringify(handlers[kind].run(input));
}
