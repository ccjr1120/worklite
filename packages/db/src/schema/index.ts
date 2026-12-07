import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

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

export type StoredChannel = 'web' | 'cli' | 'wechat';
export type StoredMessageKind = 'input' | 'note' | 'result' | 'artifact' | 'tool';
export type StoredBgTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  channel: text('channel').$type<StoredChannel>().notNull(),
  title: text('title').notNull().default(''),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
}, (table) => [index('conversations_updated_idx').on(table.updatedAt)]);

/** Everything a channel shows: user input and the Agent's typed replies, in one ordered stream. */
export const conversationMessages = sqliteTable('conversation_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  kind: text('kind').$type<StoredMessageKind>().notNull(),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at'),
}, (table) => [uniqueIndex('conversation_messages_sequence_idx').on(table.conversationId, table.sequence)]);

/** The Chat Agent Loop's model context: user input, assistant steps and tool results. */
export const conversationModelMessages = sqliteTable('conversation_model_messages', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  message: text('message', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
}, (table) => [primaryKey({ columns: [table.conversationId, table.sequence] })]);

export const bgTasks = sqliteTable('bg_tasks', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  agent: text('agent').$type<'coder'>().notNull(),
  title: text('title').notNull(),
  requirement: text('requirement').notNull(),
  constraints: text('constraints').notNull().default(''),
  workingDirectory: text('working_directory').notNull(),
  directory: text('directory').notNull(),
  status: text('status').$type<StoredBgTaskStatus>().notNull().default('pending'),
  mode: text('mode', { enum: ['call_back', 'silent'] }).notNull().default('silent'),
  progress: text('progress').notNull().default(''),
  result: text('result', { mode: 'json' }).$type<{ summary: string; artifacts: string[] }>(),
  error: text('error'),
  engine: text('engine').$type<'codex' | 'claude'>(),
  engineSessionId: text('engine_session_id'),
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
}, (table) => [
  index('bg_tasks_conversation_idx').on(table.conversationId),
  check('bg_tasks_mode_check', sql`${table.mode} in ('call_back', 'silent')`),
]);
