import type { GatewayStats } from './gateway.ts';

/** The channels a conversation can be bound to. */
export type ConversationChannel = 'web' | 'cli' | 'wechat';

export type BgTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export type BgTaskSummary = { id: string; title: string; status: BgTaskStatus; progress?: string; elapsedMs?: number };

export type BgTaskList = {
  running: BgTaskSummary[];
  completed: BgTaskSummary[];
};

export type BgTaskListMessage = {
  type: 'bg-task-list';
  payload: BgTaskList;
};

export type ChatUsageMessage = {
  type: 'chat-usage';
  payload: GatewayStats;
};

export type QueuedConversationMessage = { id: string; text: string };
export type ConversationToolCall = { id: string; name: string; summary?: string };

/** Ordered conversation records and their channel-specific payloads. */
export type ConversationPayloads = {
  /** The user's own input. */
  input: { text: string };
  /** Terminal status of a Chat tool invocation in a CLI conversation. */
  tool: ConversationToolCall & { status: 'completed' | 'failed' | 'cancelled'; durationMs: number };
  /** 说明正文，可含 Markdown。 */
  note: { text: string; replyDurationMs?: number };
  /** 任务条目清单，含标识、标题、状态，可附进展。 */
  progress: { items: BgTaskSummary[] };
  /** 问题正文，可附选项和恢复操作信息。 */
  question: { questionId: string; text: string; options?: string[]; taskId?: string };
  /** 结果正文，可附完成情况、结论摘要和附件。 */
  result: { taskId: string; title: string; status: 'completed' | 'failed' | 'cancelled'; text: string; attachments: string[] };
  /** 产物标识或文件路径，可附说明。 */
  artifact: { path: string; description?: string };
};

export type ConversationMessageKind = keyof ConversationPayloads;

export type ConversationMessage = {
  [K in ConversationMessageKind]: { id: string; conversationId: string; sequence: number; createdAt: string; kind: K; payload: ConversationPayloads[K] }
}[ConversationMessageKind];

export type ConversationSummary = {
  id: string;
  channel: ConversationChannel;
  title: string;
  /** True while a Chat turn is running. */
  busy: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ConversationDetail = {
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  queuedMessages: QueuedConversationMessage[];
  /** Questions still waiting for an answer. */
  openQuestions: string[];
};

export type SendConversationMessageRequest = { text: string };
/** Answers an open question; `questionId` comes from a question message. */
export type AnswerConversationQuestionRequest = { questionId: string; text: string };

/** Server-sent stream of a conversation, resumable by sequence. */
export type ConversationStreamEvent =
  | { type: 'message'; message: ConversationMessage }
  | { type: 'delta'; text: string }
  | { type: 'busy'; busy: boolean }
  | { type: 'queue'; queuedMessages: QueuedConversationMessage[] }
  | { type: 'tool'; call: ConversationToolCall }
  | { type: 'questions'; openQuestions: string[] };
