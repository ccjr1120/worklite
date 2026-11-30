import { agentStatusText, executionAgents } from './agents.mjs';
import { stripVTControlCharacters } from 'node:util';

const icons = { running: '◐', waiting_for_input: '?', waiting_for_recovery: '!', paused: '‖', completed: '✓', succeeded: '✓', failed: '✗', cancelled: '⊘' };
const maxValue = 240;
// terminal.mjs imports this module, so control characters are stripped here instead of importing terminalText.
const oneLine = (value) => stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\s]+/gu, ' ').trim();
const clip = (value) => value.length > maxValue ? `${value.slice(0, maxValue - 1)}…` : value;

/** The channel decides which task fields to show. Agent messages and prompts never see this view. */
export function backgroundTaskCard(task) {
  const rows = [['Task', task.task], ['Status', agentStatusText(task.status)], ['Progress', task.progress], ['Error', task.error]]
    .map(([label, value]) => [label, clip(oneLine(value))]).filter(([, value]) => value);
  return { id: task.id, status: task.status, icon: icons[task.status] ?? '•', title: clip(oneLine(task.name) || oneLine(task.id)), rows };
}

/** Line-oriented card with a left rail only, so wide characters and wrapping need no width math. */
export function backgroundTaskCardText(task) {
  const card = backgroundTaskCard(task);
  return [`╭─ ${card.icon} Background task · ${card.title}`, ...card.rows.map(([label, value]) => `│ ${label.padEnd(8)} ${value}`), '╰─'].join('\n');
}

/**
 * Side channel from observed execution state to terminal cards. A card is emitted when a task first
 * appears or its status changes after the first snapshot of a conversation. Nothing is written back.
 */
export class BackgroundTaskWatcher {
  constructor(show) { this.show = show; this.reset(); }
  reset() { this.conversationId = undefined; this.statuses = new Map(); }
  update(view) {
    if (!view) { this.reset(); return; }
    const seeding = this.conversationId !== view.id;
    if (seeding) { this.reset(); this.conversationId = view.id; }
    for (const task of executionAgents(view)) {
      if (this.statuses.get(task.id) === task.status) continue;
      this.statuses.set(task.id, task.status);
      if (!seeding) this.show(task);
    }
  }
}
