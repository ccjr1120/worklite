import type { AgentTeamRoleId } from './agent-team.ts';
import type { AgentExecutionEvent, AgentExecutionStatus, AgentExecutionView } from './agent.ts';

export type ChatChannelConfigurationView = {
  id: 'wechat';
  updatedAt: string;
  wechat?: WechatConnectionView;
};

export type WechatOfficialAccountStatus = 'disconnected' | 'qr_pending' | 'connected' | 'error';

export type WechatOfficialAccountView = {
  id: string;
  displayName: string;
  status: WechatOfficialAccountStatus;
  qrCode: string | null;
  qrExpiresAt: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  updatedAt: string;
};

export type WechatLoginView = {
  id: string;
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrCodeUrl: string | null;
  error: string | null;
};

export type WechatConnectionView = {
  botId: string;
  hasToken: boolean;
  allowedUserId: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  lastError: string | null;
  login: WechatLoginView | null;
};

export type UpdateChatChannelRequest = {
  wechat?: { allowedUserId: string };
};

export type ChatTarget =
  | { kind: 'conversation' }
  | { kind: 'coder'; coderId: string; projectDirectory: string; role?: AgentTeamRoleId }
  | { kind: 'workflow'; workflowId: string };

export type ChatTaskReference =
  | { kind: 'conversation'; executionId: string; backgroundTaskId?: string; afterMessageId: string | null; afterSequence: number; untilMessageId?: string | null; completionStatus?: string; completionError?: string | null; dispatchNotice?: string; deliverAfter?: string; agentMessageSeq?: number; agentMessageId?: string }
  | { kind: 'coder'; coderId: string; runId: string; groupId?: string }
  | { kind: 'workflow'; runId: string; workflowVersionId: string }
  | { kind: 'upgrade'; jobId: string };

/** Canonical input is owned by Chat. Channels translate native events without inferring intent. */
export type ChatInboundEnvelope = {
  id: string;
  metadata?: { externalMessageId?: string; receivedAt?: string };
} & (
  | { kind: 'message'; text: string; attachments?: Array<{ id: string; name: string; url: string; kind: 'image' | 'file' }> }
  | { kind: 'answer'; questionId: string; text: string }
  | { kind: 'authorization_result' | 'reconnect_result'; questionId: string; text: string; recoveryDecision?: 'adopt_command' | 'mark_failed' }
);

export type DispatchChatRequest = {
  submissionId: string;
  message: string;
  target: ChatTarget;
  executionId?: string | null;
  questionId?: string;
  newConversation?: boolean;
  recoveryDecision?: 'adopt_command' | 'mark_failed';
};

export type DispatchChatResponse = {
  submissionId: string;
  reference: ChatTaskReference;
};

export const CHAT_AGENT_ID = 'agt_system_helper_chat';

export type ChatChannelView = {
  id: string;
  name: string;
  builtIn: boolean;
  presentation: string[];
};

/** An external transport route, independent of conversation content and Agent output. */
export type ChatChannelBinding = {
  id: string;
  workspaceId: string;
  conversationId: string;
  channel: 'wechat';
  externalId: string;
};

export type ChatConversationState = 'active' | 'terminating' | 'terminated';

export type TerminateChatConversationResponse = { conversationId: string; state: 'terminated' };

export type ChatConversation = {
  state?: ChatConversationState;
  id: string;
  executionId: string | null;
  title: string;
  status: AgentExecutionStatus | 'queued' | 'task';
  createdAt: string;
  updatedAt: string;
};

export type ChatConversationList = {
  items: ChatConversation[];
  nextCursor: string | null;
};

export type ChatConversationView = {
  conversation: ChatConversation;
  execution: AgentExecutionView | null;
  pendingReceipts: Array<{ id: string; text: string; status: 'queued' | 'failed'; error: string | null; createdAt: string }>;
  submissions: ChatSubmissionView[];
};

export type ChatSubmissionView = {
  id: string;
  origin: string;
  executionId: string | null;
  message: string;
  reference: ChatTaskReference | null;
  outputMessageId: string | null;
  settled: boolean;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatConversationRecords = {
  conversation: ChatConversation;
  execution: AgentExecutionView | null;
  events: AgentExecutionEvent[];
  /** The newest 500 events across the independent channel routes, oldest first. */
  receipts: Array<{ id: string; payload: Record<string, unknown>; status: 'queued' | 'done' | 'failed'; error: string | null; createdAt: string }>;
  /** Total events across the independent channel routes; may exceed receipts.length. */
  receiptsTotal: number;
  submissions: ChatSubmissionView[];
  deliveries: Array<{ id: string; messageId: string | null }>;
};

export type ChatConversationRecordSection = 'events' | 'receipts' | 'submissions' | 'deliveries';

export type ChatConversationRecordPage<K extends ChatConversationRecordSection = ChatConversationRecordSection> = {
  items: ChatConversationRecords[K];
  nextCursor: string | null;
};

export type SummarizeChatConversationResponse = AgentExecutionView;

// Single source for Chat memory categories and their prompt-injection behavior;
// the API, platform tools and Web management surface all derive from this declaration.
export const CHAT_MEMORY_CATEGORIES = ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'] as const;

export type ChatMemoryCategory = (typeof CHAT_MEMORY_CATEGORIES)[number];

export const CHAT_MEMORY_CATEGORY_META: Record<ChatMemoryCategory, { injection: 'always' | 'on_demand' }> = {
  rule: { injection: 'on_demand' },
  preference: { injection: 'on_demand' },
  project: { injection: 'on_demand' },
  project_state: { injection: 'on_demand' },
  workflow: { injection: 'on_demand' },
  other: { injection: 'on_demand' },
};

export const CHAT_MEMORY_DEFAULT_CATEGORY: ChatMemoryCategory = 'preference';

// macOS system sounds the Chat turn notification may use; the API accepts only these names, and an
// empty selection delivers the notification silently. The Web settings surface offers the same list.
export const CHAT_TURN_NOTIFICATION_SOUNDS: readonly string[] = ['Glass', 'Ping', 'Hero', 'Submarine', 'Blow', 'Bottle', 'Frog', 'Funk', 'Morse', 'Pop', 'Purr', 'Sosumi', 'Tink'];

export const CHAT_TURN_NOTIFICATION_DEFAULT_SOUND = 'Glass';

export type ChatMemoryView = {
  id: string;
  content: string;
  category: ChatMemoryCategory;
  sourceConversationId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatMemoryList = {
  items: ChatMemoryView[];
};

export type SaveChatMemoryRequest = {
  content: string;
  category?: ChatMemoryCategory;
  sourceConversationId?: string;
};

export type UpdateChatMemoryRequest = {
  content?: string;
  category?: ChatMemoryCategory;
};

/** Live workspace coder ownership; historical launch messages remain in the original Chat. */
export interface ChatCoder {
  id: string;
  kind: 'execution' | 'project_task';
  agentId: string | null;
  name: string;
  task: string;
  status: AgentExecutionStatus | 'waiting_for_recovery' | 'succeeded';
  stage?: string;
  progress?: string;
  error?: string | null;
  /** Captured engine launch model or actual native round model; absent when unknown. */
  model?: string;
  totalTokens?: number;
  currentActivity?: { phase: 'model' | 'tool'; toolName?: string };
  conversationId: string | null;
  conversationTitle: string;
  /** Creation time of the execution or project task. Older servers may omit it. */
  createdAt?: string;
  updatedAt: string;
}

export interface TransferChatCoderRequest {
  kind: ChatCoder['kind'];
  conversationId: string;
  expectedConversationId: string | null;
}
