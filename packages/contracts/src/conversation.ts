import { GROUP_MEMBERS, type GroupAgentId, type GroupMemberId } from './architecture.ts';

/** The channels a conversation can be bound to. */
export type ConversationChannel = 'web' | 'wechat';

/** Who wrote a conversation message. */
export type ConversationAuthor = 'user' | GroupMemberId;

/** A message waiting for a member's turn. */
export type QueuedConversationMessage = { id: string; agent: GroupAgentId; text: string };

export type VoiceMetadata = { audioId: string; durationMs: number; peaks: number[] };

export type MentionPosition = { agent: GroupAgentId; start: number };

export type ConversationNoteOption = SendConversationMessageRequest & { label: string };

/** Ordered conversation records and their channel-specific payloads. */
export type ConversationPayloads = {
  /** The user's own input. An empty `mentions` means Fast Router dispatches it (WeChat: Chat). */
  input: { text: string; quote?: ConversationQuote; voice?: VoiceMetadata; mentionPositions?: MentionPosition[]; mentions: GroupAgentId[] };
  /** 说明正文，可含 Markdown。作者见 `author`。 */
  note: { text: string; options?: ConversationNoteOption[]; replyDurationMs?: number; /** Absent on Fast Router's notes: it has no run. */ runId?: string };
  /** Chat 或 Fast Router 在群里 @ 成员。Fast Router 的 `text` 为空，没有 `runId`，带 `confidence`。 */
  handoff: { text: string; target: GroupAgentId; runId?: string; /** Fast Router only: how sure the deciding judgment was, 0 to 1. */ confidence?: number };
  /** 产物标识或文件路径，可附说明。 */
  artifact: { path: string; description?: string; runId: string };
};

export const conversationMessageKinds = ['input', 'note', 'handoff', 'artifact'] as const satisfies readonly (keyof ConversationPayloads)[];
export type ConversationMessageKind = (typeof conversationMessageKinds)[number];

export type ConversationMessage = {
  [K in ConversationMessageKind]: {
    id: string; conversationId: string; sequence: number; createdAt: string; author: ConversationAuthor; kind: K; payload: ConversationPayloads[K];
  }
}[ConversationMessageKind];

export type ConversationQuote = { messageId: string; author: string; text: string };

/** Shared by the local preview and the server, which always reads its own message. */
export function conversationQuote(message: ConversationMessage): ConversationQuote | undefined {
  if (message.kind === 'input') {
    if (message.author !== 'user' || message.payload.voice) return;
  } else if (message.kind !== 'note' || message.author === 'user') return;
  const text = message.payload.text.trim().match(/^.{1,2000}/su)?.[0];
  if (!text) return;
  const author = message.author === 'user' ? '用户' : GROUP_MEMBERS[message.author];
  return { messageId: message.id, author, text };
}

export type ConversationSummary = {
  id: string;
  channel: ConversationChannel;
  title: string;
  /** Members with a turn running. */
  busyAgents: GroupAgentId[];
  /** The newest message in the group, for the list preview. */
  lastMessage: { author: ConversationMessage['author']; text: string; createdAt: string } | null;
  createdAt: string;
  updatedAt: string;
};

export type ConversationDetail = {
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  queuedMessages: QueuedConversationMessage[];
};

export type SendConversationMessageRequest = {
  /** Stable UUID for retrying an ordinary Web message. */
  clientMessageId?: string;
  quote?: { messageId: string };
  voice?: VoiceMetadata;
  taskId?: string;
  stop?: boolean;
  text: string;
  mentions: GroupAgentId[];
  mentionPositions?: MentionPosition[];
};

export type InterruptConversationRequest = { agent: GroupAgentId; queuedMessageId?: string };

export type CancelConversationRequest = { runId?: string; agent: GroupAgentId; clearQueue?: boolean };

export type AgentRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** One turn of a member: from the message that woke it until it replied, failed or was stopped. Its id is the `runId` on the member's messages. */
export type AgentRun = {
  id: string;
  conversationId: string;
  agent: GroupAgentId;
  /** The group message that started the run: the user's input or Chat's handoff. */
  triggerMessageId: string;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};

/** `sub_agent` is a launched sub-Agent (or Chat's investigate); the steps it performed point back at it through `parentStepId`. */
export type AgentRunStepKind = 'message' | 'model' | 'tool' | 'sub_agent';

export type AgentRunStep = {
  id: string;
  runId: string;
  /** Order inside the run. */
  sequence: number;
  parentStepId: string | null;
  totalTokens: number | null;
  kind: AgentRunStepKind;
  name: string;
  status: AgentRunStatus;
  /** Summaries of at most 240 characters, never the full content. */
  input: string | null;
  output: string | null;
  at: string;
};

export type AgentRunDetail = { run: AgentRun; steps: AgentRunStep[] };

/** Server-sent stream of a conversation, resumable by sequence. Runs and steps are not replayed: fetch them from the runs endpoints. */
export type ConversationStreamEvent =
  | { type: 'message'; message: ConversationMessage }
  | { type: 'run'; run: AgentRun }
  | { type: 'run-step'; runId: string; step: AgentRunStep }
  | { type: 'delta'; runId: string; agent: GroupAgentId; text: string }
  | { type: 'busy'; agent: GroupAgentId; busy: boolean }
  | { type: 'queue'; queuedMessages: QueuedConversationMessage[] };
