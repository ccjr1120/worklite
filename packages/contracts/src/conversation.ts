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

export type BgTaskStep = {
  kind: 'tool';
  tool: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  at: string;
  input?: string;
  output?: string;
};

export type BgTaskActivity = BgTaskStep | { kind: 'message'; text: string; at: string };

export type BgTaskDetailMessage = {
  type: 'bg-task-detail';
  payload: { id: string; activity: BgTaskActivity[]; result?: string; error?: string };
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
  /** 结果正文，可附完成情况、结论摘要和附件。 */
  result: { taskId: string; /** Display name of the executing Agent. */ agent: string; title: string; status: 'completed' | 'failed'; text: string; attachments: string[] };
  /** 产物标识或文件路径，可附说明。 */
  artifact: { path: string; description?: string };
};

export const conversationMessageKinds = ['input', 'tool', 'note', 'result', 'artifact'] as const satisfies readonly (keyof ConversationPayloads)[];
export type ConversationMessageKind = (typeof conversationMessageKinds)[number];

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
};

export type SendConversationMessageRequest = { text: string };

/** Server-sent stream of a conversation, resumable by sequence. */
export type ConversationStreamEvent =
  | { type: 'message'; message: ConversationMessage }
  | { type: 'delta'; text: string }
  | { type: 'busy'; busy: boolean }
  | { type: 'queue'; queuedMessages: QueuedConversationMessage[] }
  | { type: 'tool'; call: ConversationToolCall };
