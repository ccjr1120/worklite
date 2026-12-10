import type { AgentRunStatus, AgentRunStepKind, GroupAgentId, GroupMemberId } from '@worklite/contracts';
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' }).notNull().default(sql`(unixepoch() * 1000)`);

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(), slug: text('slug').notNull().unique(), name: text('name').notNull(), createdAt: timestamp('created_at'), updatedAt: timestamp('updated_at'),
});

export const workspaceSettings = sqliteTable('workspace_settings', {
  workspaceId: text('workspace_id').primaryKey().references(() => workspaces.id, { onDelete: 'cascade' }),
  appearance: text('appearance').$type<'system' | 'light' | 'dark'>().notNull().default('system'),
  updatedAt: timestamp('updated_at'),
});

// External channels belong to Chat, independently of the execution runtimes.
export const chatChannels = sqliteTable('chat_channels', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  wechatBotId: text('wechat_bot_id').notNull().default(''),
  wechatBotToken: text('wechat_bot_token'),
  wechatBaseUrl: text('wechat_base_url').notNull().default(''),
  wechatAllowedUserId: text('wechat_allowed_user_id').notNull().default(''),
  wechatEnabled: integer('wechat_enabled', { mode: 'boolean' }).notNull().default(false),
  wechatStatus: text('wechat_status').$type<'disconnected' | 'connecting' | 'connected' | 'error'>().notNull().default('disconnected'),
  wechatLastError: text('wechat_last_error'),
  wechatSyncBuf: text('wechat_sync_buf').notNull().default(''),
  wechatContextToken: text('wechat_context_token').notNull().default(''),
  wechatConversationId: text('wechat_conversation_id').notNull().default(''),
  wechatDeliveredSequence: integer('wechat_delivered_sequence').notNull().default(0),
  wechatDeliveredFragment: integer('wechat_delivered_fragment').notNull().default(0),
  updatedAt: timestamp('updated_at'),
});

export const commandExecutions = sqliteTable('command_executions', {
  id: text('id').primaryKey(),
  command: text('command').notNull(),
  cwd: text('cwd').notNull(),
  status: text('status').$type<'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled'>().notNull().default('queued'),
  pid: integer('pid'),
  exitCode: integer('exit_code'),
  signal: text('signal'),
  createdAt: timestamp('created_at'),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }),
  finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
}, (table) => [index('command_executions_status_created_idx').on(table.status, table.createdAt)]);

export const commandExecutionEvents = sqliteTable('command_execution_events', {
  sequence: integer('sequence').primaryKey({ autoIncrement: true }),
  commandId: text('command_id').notNull().references(() => commandExecutions.id, { onDelete: 'cascade' }),
  type: text('type').$type<'stdout' | 'stderr' | 'lifecycle'>().notNull(),
  data: text('data').notNull(),
  createdAt: timestamp('created_at'),
}, (table) => [index('command_execution_events_command_sequence_idx').on(table.commandId, table.sequence), index('command_execution_events_type_created_idx').on(table.type, table.createdAt)]);

export const apiRequestLogs = sqliteTable('api_request_logs', {
  id: text('id').primaryKey(),
  method: text('method').notNull(),
  route: text('route').notNull(),
  path: text('path').notNull(),
  status: integer('status').notNull(),
  durationMs: integer('duration_ms').notNull(),
  responseBytes: integer('response_bytes'),
  streaming: integer('streaming', { mode: 'boolean' }).notNull().default(false),
  createdAt: timestamp('created_at'),
}, (table) => [
  index('api_request_logs_created_idx').on(table.createdAt),
  index('api_request_logs_route_created_idx').on(table.route, table.createdAt),
  index('api_request_logs_duration_idx').on(table.durationMs),
]);

export type StoredChannel = 'web' | 'wechat';
export type StoredMessageKind = 'input' | 'note' | 'handoff' | 'artifact';
export type StoredAuthor = 'user' | GroupMemberId;

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  channel: text('channel').$type<StoredChannel>().notNull(),
  title: text('title').notNull().default(''),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
}, (table) => [index('conversations_updated_idx').on(table.updatedAt)]);

/** Everything a channel shows: the group's messages from the user and each member, in one ordered stream. */
export const conversationMessages = sqliteTable('conversation_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  author: text('author').$type<StoredAuthor>().notNull().default('chat'),
  kind: text('kind').$type<StoredMessageKind>().notNull(),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at'),
}, (table) => [uniqueIndex('conversation_messages_sequence_idx').on(table.conversationId, table.sequence)]);

/** A member's own Agent Loop context: the group messages it received, its steps and replies. */
export const conversationModelMessages = sqliteTable('conversation_model_messages', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  agent: text('agent').$type<GroupAgentId>().notNull(),
  sequence: integer('sequence').notNull(),
  message: text('message', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
}, (table) => [primaryKey({ columns: [table.conversationId, table.agent, table.sequence] })]);

/** Per member and conversation: the last group message the member has been given and its working directory. */
export const conversationAgentCursors = sqliteTable('conversation_agent_cursors', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  agent: text('agent').$type<GroupAgentId>().notNull(),
  lastSequence: integer('last_sequence').notNull().default(0),
  workingDirectory: text('working_directory').notNull().default(''),
}, (table) => [primaryKey({ columns: [table.conversationId, table.agent] })]);

/** One member turn. Its id is the `runId` carried by the member's messages. */
export const agentRuns = sqliteTable('agent_runs', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  agent: text('agent').$type<GroupAgentId>().notNull(),
  triggerMessageId: text('trigger_message_id').notNull().references(() => conversationMessages.id, { onDelete: 'cascade' }),
  status: text('status').$type<AgentRunStatus>().notNull(),
  startedAt: timestamp('started_at'),
  finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  error: text('error'),
}, (table) => [index('agent_runs_conversation_idx').on(table.conversationId, table.startedAt), index('agent_runs_status_idx').on(table.status)]);

/** What a run did, in order. A sub-Agent's steps point at the step that launched it through `parentStepId`. */
export const agentRunSteps = sqliteTable('agent_run_steps', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  parentStepId: text('parent_step_id'),
  kind: text('kind').$type<AgentRunStepKind>().notNull(),
  name: text('name').notNull(),
  status: text('status').$type<AgentRunStatus>().notNull(),
  input: text('input'),
  output: text('output'),
  at: timestamp('at'),
}, (table) => [uniqueIndex('agent_run_steps_sequence_idx').on(table.runId, table.sequence)]);
