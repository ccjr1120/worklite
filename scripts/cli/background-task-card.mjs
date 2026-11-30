import { stripVTControlCharacters } from 'node:util';
import { agentStatusText, executionAgents } from './agents.mjs';

const icons = { running: '◐', waiting_for_input: '?', waiting_for_recovery: '!', paused: '‖', completed: '✓', succeeded: '✓', failed: '✗', cancelled: '⊘' };
const maxValue = 240;
// A question must stay answerable, so it gets a much larger budget than the summary fields.
const maxQuestion = 2000;
// terminal.mjs imports this module, so control characters are stripped here instead of importing terminalText.
const oneLine = (value) => stripVTControlCharacters(String(value ?? '')).replace(/[\p{Cc}\s]+/gu, ' ').trim();
const clip = (value, max = maxValue) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** The channel decides which task fields to show. Agent messages and prompts never see this view. */
export function backgroundTaskCard(task) {
  const options = (task.question?.options ?? []).map(oneLine).filter(Boolean).map((option, index) => `${index + 1}. ${option}`).join('  ');
  const rows = [['Task', clip(oneLine(task.task))], ['Status', clip(oneLine(agentStatusText(task.status)))], ['Progress', clip(oneLine(task.progress))],
    ['Error', clip(oneLine(task.error))], ['Question', clip(oneLine(task.question?.question), maxQuestion)], ['Options', clip(options, maxQuestion)]]
    .filter(([, value]) => value);
  return { id: task.id, status: task.status, icon: icons[task.status] ?? '•', title: clip(oneLine(task.name) || oneLine(task.id)), rows };
}

/** Line-oriented card with a left rail only, so wide characters and wrapping need no width math. */
export function backgroundTaskCardText(task) {
  const card = backgroundTaskCard(task);
  return [`╭─ ${card.icon} Background task · ${card.title}`, ...card.rows.map(([label, value]) => `│ ${label.padEnd(8)} ${value}`), '╰─'].join('\n');
}

const questionKey = (question) => question ? JSON.stringify([oneLine(question.question), (question.options ?? []).map(oneLine)]) : '';

/**
 * Side channel from observed state to terminal cards. Nothing is written back to the conversation.
 * Sources: the conversation view (task membership and status) and the workspace coder list (pending
 * questions, keyed by execution ID). A card is emitted when
 *  - a task appears or its status changes after the first snapshot of a conversation, or
 *  - a pending question first appears or its text/options change.
 * Progress-only updates never emit. A task entering waiting_for_input holds its card until the coder list
 * has been read once, so the status and its question arrive as one card; settle() releases it without one.
 */
export class BackgroundTaskWatcher {
  constructor(show, { wantQuestions = () => {} } = {}) { this.show = show; this.wantQuestions = wantQuestions; this.questions = new Map(); this.reset(); }
  reset() { this.conversationId = undefined; this.tasks = []; this.seen = new Map(); }
  update(view) {
    if (!view) { this.reset(); return; }
    const seeding = this.conversationId !== view.id;
    if (seeding) { this.reset(); this.conversationId = view.id; }
    this.tasks = executionAgents(view);
    this.sync({ seeding });
  }
  setCoders(items) {
    this.questions = new Map(items.filter((item) => item.status === 'waiting_for_input' && item.pendingQuestion).map((item) => [item.id, item.pendingQuestion]));
    this.sync();
  }
  /** The coder list was read after a held status change; show tasks that still have no question. */
  settle() { this.sync({ settle: true }); }
  sync({ seeding = false, settle = false } = {}) {
    for (const task of this.tasks) {
      const prior = this.seen.get(task.id);
      const question = task.status === 'waiting_for_input' ? this.questions.get(task.executionId ?? task.id) : undefined;
      const key = questionKey(question);
      const changed = prior ? prior.status !== task.status : !seeding;
      const state = { status: task.status, question: key, holding: false };
      this.seen.set(task.id, state);
      let emit = changed || (key && key !== prior?.question);
      if (task.status === 'waiting_for_input' && !key && (changed || prior?.holding)) {
        emit = settle;
        state.holding = !settle;
        if (state.holding && changed) this.wantQuestions();
      }
      if (emit) this.show({ ...task, ...(question ? { question } : {}) });
    }
  }
}
