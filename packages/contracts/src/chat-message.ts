export type ChatProgressReport = {
  // stage/progress/updatedAt are presentation fields for the collapsible Web card; the reminder
  // text and its dedupe signature do not depend on them.
  items: Array<{ kind: 'task' | 'coder' | 'workflow' | 'agent'; id: string; title: string; status: string; agentId?: string; runId?: string; task?: string; stage?: string; progress?: string; updatedAt?: string }>;
};

export type ChatMessageInput = { dedupeKey?: string; replyTo?: string } & (
  | { format: 'note'; payload: { text: string } }
  | { format: 'progress'; payload: ChatProgressReport & { text?: string } }
  | { format: 'question'; payload: { question: string; options?: string[]; recovery?: { operationKey: string; commandExecutionId?: string } } }
  | { format: 'result'; payload: { text: string; attachments?: string[] } }
  | { format: 'artifact'; payload: { artifactId?: string; path?: string; caption?: string } }
);
export type ChatAgentMessage = ChatMessageInput & {
  agentName: string; executionId: string; backgroundTaskId?: string; seq: number; late: boolean; merged?: boolean;
};
// Resource budget for a canonical message, independent of transport fragment sizes.
export const CHAT_MESSAGE_MAX_BYTES = 65_536;
const text = { type: 'string', minLength: 1, maxLength: CHAT_MESSAGE_MAX_BYTES };
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required });
const item = object({ kind: { enum: ['task', 'coder', 'workflow', 'agent'] }, id: text, title: text, status: text,
  agentId: text, runId: text, task: text, stage: text, progress: text, updatedAt: text }, ['kind', 'id', 'title', 'status']);
const messagePayloads = {
  note: object({ text }, ['text']),
  progress: object({ items: { type: 'array', minItems: 1, maxItems: 100, items: item }, text }, ['items']),
  question: object({ question: text, options: { type: 'array', maxItems: 20, items: text }, recovery: object({ operationKey: text, commandExecutionId: text }, ['operationKey']) }, ['question']),
  result: object({ text, attachments: { type: 'array', maxItems: 8, items: text } }, ['text']),
  artifact: { anyOf: [object({ artifactId: text, caption: text }, ['artifactId']), object({ path: text, caption: text }, ['path'])] },
};

function sendChatMessageTool(formats: ChatMessageInput['format'][], purpose: string) {
  return {
    name: 'send_chat_message',
    description: purpose + ' A question atomically waits for user input. Status belongs to the platform. No conversationId/executionId arguments. Text must fit 65536 UTF-8 bytes; channel adapters handle presentation and transport splitting. dedupeKey retries are idempotent.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['format', 'payload'], properties: { format: { type: 'string', enum: formats }, payload: { type: 'object' }, dedupeKey: text, replyTo: text }, anyOf: formats.map((format) =>
      object({ format: { enum: [format] }, payload: messagePayloads[format], dedupeKey: text, replyTo: text }, ['format', 'payload'])) },
  };
}

export const SEND_CHAT_MESSAGE_TOOL = sendChatMessageTool(
  ['note', 'progress', 'question', 'result', 'artifact'],
  'Deliver to your bound Chat without starting a turn. Choose note, structured progress, question, result or artifact.',
);

/** Chat's only delivery tool: a blocking question whose tool result is the user's answer. */
export const ASK_QUESTION_TOOL = {
  name: 'ask_question',
  description: 'Ask the user a blocking question and wait for the answer, which is returned as this tool result. Use only when a material choice or missing information blocks the request; supply options for discrete choices. Write the final reply directly in Chat.',
  inputSchema: object({ question: text, options: { type: 'array', maxItems: 20, items: text } }, ['question']),
};
const status: Record<string, string> = { running: '执行中', waiting_for_input: '等待输入', completed: '已完成', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
/** Full text projection of structured progress; transport budgets belong to adapters. */
export function chatProgressText(report: ChatProgressReport, createdAt: string): string {
  const header = `进展 · ${new Date(createdAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' })}`;
  const lines = report.items.map((entry, i) => `${i + 1}. ${entry.kind === 'agent' && !entry.title.startsWith('@') ? `@${entry.title}` : entry.title} ${status[entry.status] ?? entry.status}${entry.stage ? ` — 阶段 ${entry.stage}` : ''}${entry.progress ? ` — ${entry.progress}` : ''}`);
  return [header, ...lines, `（共 ${report.items.filter((item) => ['running', 'waiting_for_input'].includes(item.status)).length} 项进行中）`].join('\n');
}

/** Partition oversized platform reports without changing their literal contents. */
export function splitChatMessageText(text: string): string[] {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let part = '', size = 0;
  for (const char of text) {
    const bytes = encoder.encode(char).length;
    if (size + bytes > CHAT_MESSAGE_MAX_BYTES) { parts.push(part); part = ''; size = 0; }
    part += char; size += bytes;
  }
  if (part) parts.push(part);
  return parts;
}
export function chatTerminalSummary(state: string, errorCode?: string | null): string {
  return state === 'failed' ? `失败：${errorCode || 'internal'}` : state === 'cancelled' ? '已取消' : '完成（无结果输出）';
}
