import { toolInput, toolString, toolStrings } from './shared';
import type { PlatformSkillModule } from './types';
import { SEND_CHAT_MESSAGE_TOOL } from '@worklite/contracts';

export const chatSkill: PlatformSkillModule = {
  name: 'worklite-chat',
  description: 'Chat configuration, conversations and message delivery',
  ruleTopics: ["tooling","delivery","chat"],
  tools: [
    ['scripts/inspect-chat.mjs', 'Read the protected Chat configuration: revision, runtime, Chat system prompt, conversation-completion host notification settings, Provider/model and Skill ids. Chat Skill ids are captured by value per turn; user MCP cannot be called directly by Chat. Its revision is the expectedConfigurationRevision for update_chat.', toolInput()],
    ['scripts/update-chat.mjs', 'Save a new Chat configuration revision. Chat uses the native model loop. Skills and prompts apply from the next turn. Omitted fields keep their current value. turnNotificationsEnabled and turnNotificationSound control the macOS host notification posted when a conversation turn settles, and apply immediately rather than from the next turn. skillIds replaces the full Chat Skill id list: every id must exist in this workspace\'s Skill registry and be valid, or the call fails with no partial write; omit it to keep the current list. This tool still does not edit Chat-facing user MCP selection; Chat cannot call user MCP directly.', toolInput({
    expectedConfigurationRevision: { type: 'integer', minimum: 1, description: 'The revision returned by inspect_chat.' },
    runtime: { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { type: 'string', enum: ['native'] } }, description: 'Chat only supports the native runtime.' },
    systemPrompt: toolString('The single Chat system prompt; replaces the current prompt.'),
    turnNotificationsEnabled: { type: 'boolean', description: 'Post a macOS system notification on the WorkLite host when a Chat conversation turn completes, fails or waits for user input. Enabled by default; it has no effect on a non-macOS host.' },
    turnNotificationSound: { type: 'string', description: 'System sound name for that notification (Glass, Ping, Hero, Submarine, Blow, Bottle, Frog, Funk, Morse, Pop, Purr, Sosumi, Tink); an empty string notifies silently.' },
    providerId: { type: ['string', 'null'], description: 'Provider id from inspect_workspace, or null for the default.' },
    model: toolString('Model id offered by the selected Provider.'),
    skillIds: toolStrings('Full replacement list of Skill ids for Chat; every id must exist in this workspace and be valid. Omit to keep the current list.'),
  }, ['expectedConfigurationRevision'])],
    ['scripts/inspect-chat-conversations.mjs', 'List persisted Chat conversations, newest first.', toolInput({
    cursor: toolString('nextCursor from a previous page.'),
    search: toolString('Text to match in conversation content.'),
  })],
    ['scripts/inspect-chat-conversation.mjs', 'Read one Chat conversation. records: true adds status events and channel receipt diagnostics (the newest 500 channel events, with receiptsTotal counting all of them); successful snapshot outputs are replaced by references, and toolCallId returns one full retained tool call. fullRecordsRoute names the complete raw records.', toolInput({
    conversationId: toolString('Conversation (execution) id.'),
    records: { type: 'boolean', description: 'Include diagnostic status and receipt records.' },
    toolCallId: toolString('Return only this tool call with its full output.'),
  }, ['conversationId'])],
    ['scripts/start-chat-conversation.mjs', 'Start a separate background Chat conversation that runs the message as its first request without user activation, and return its conversationId. The message is shown as that conversation\'s first user message with a note naming this conversation as its origin; it runs on the current Chat configuration and appears in Chat history. A conversation started this way cannot start another one. Follow it with wait_chat_conversation and answer its questions with message_chat_conversation.', toolInput({
    message: toolString('Complete self-contained request for the background conversation, including goal, workspace directory (which may contain multiple projects), executor and constraints; it does not see this conversation.'),
  }, ['message'])],
    ['scripts/wait-chat-conversation.mjs', 'Monitor a Chat conversation. Returns early whenever its visible progress changes (a plan step advances, a new message arrives, or the active tool call changes), reporting what it is doing now: status, plan step states, the active tool call with its name and elapsed seconds, and the latest messages. Also returns when it completes, fails or waits for input, and at the timeout. Call it again to keep watching; read details with inspect_chat_conversation.', toolInput({
    conversationId: toolString('Conversation (execution) id.'),
    timeoutSeconds: { type: 'integer', minimum: 5, maximum: 1800, description: 'Maximum wait; defaults to 600.' },
  }, ['conversationId'])],
    ['scripts/message-chat-conversation.mjs', 'Send a message into a background conversation started from this conversation: it answers the pending question when the conversation waits for input, otherwise it continues the conversation as the next user message. It fails while that conversation is running and for interrupted-operation recovery questions, which stay with the user.', toolInput({
    conversationId: toolString('Background conversation id returned by start_chat_conversation.'),
    message: toolString('Answer or next request.'),
  }, ['conversationId', 'message'])]
  ],
  runtimeTools: [
    ['@runtime/send-chat-message', SEND_CHAT_MESSAGE_TOOL.name, SEND_CHAT_MESSAGE_TOOL.description, SEND_CHAT_MESSAGE_TOOL.inputSchema]
  ],
  files: [
    ['scripts/inspect-chat.mjs', `#!/usr/bin/env node
import { call, noInput, print } from './lib.mjs';
noInput();
const data = await call('/agents/agt_system_helper_chat');
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/inspect-chat-conversations.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print } from './lib.mjs';
const raw = input(); exactKeys(raw, ['cursor', 'search']);
const query = new URLSearchParams();
for (const key of ['cursor', 'search']) if (typeof raw[key] === 'string' && raw[key]) query.set(key, raw[key]);
const data = await call('/chat/conversations' + (query.size ? '?' + query.toString() : ''));
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/inspect-chat-conversation.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['conversationId', 'records', 'toolCallId']);
const id = requiredString(raw.conversationId, 'conversationId');
const route = '/chat/conversations/' + encodeURIComponent(id);
const records = await call(route + (raw.records === true ? '/records' : ''));
let data;
if (raw.toolCallId !== undefined) {
  const toolCallId = requiredString(raw.toolCallId, 'toolCallId');
  const toolCall = records.execution?.toolCalls.find((item) => item.id === toolCallId);
  if (!toolCall) throw new Error('Tool call not found in this conversation.');
  data = { conversation: records.conversation, toolCall };
} else {
  const execution = records.execution ? { ...records.execution, toolCalls: records.execution.toolCalls.map((item) => {
    if (item.status !== 'completed' || item.result?.type !== 'snapshot') return item;
    const { output, ...reference } = item;
    return { ...reference, outputReference: { tool: 'inspect_chat_conversation', input: { conversationId: id, toolCallId: item.id }, characters: output.length } };
  }) } : null;
  data = {
    conversation: records.conversation, execution,
    pendingReceipts: records.pendingReceipts,
    submissions: records.submissions,
    ...(raw.records === true ? {
      events: records.events.filter((item) => item.data.kind === 'status'),
      receipts: records.receipts.map(({ payload, ...item }) => ({ ...item, text: payload.text, action: payload.action, direction: payload.direction })),
      receiptsTotal: records.receiptsTotal,
      deliveries: records.deliveries,
    } : {}),
    recordSelection: { events: 'status only; current messages and tool calls are above', submissions: 'saved requests and task bindings', receipts: 'metadata, text and action only', snapshotToolOutputs: 'references; select toolCallId for full output', fullRecordsRoute: route + '/records' },
  };
}
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/start-chat-conversation.mjs', `#!/usr/bin/env node
import { backgroundOrigin, backgroundOriginNote, call, chatExecution, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['message']);
const message = requiredString(raw.message, 'message', 100000);
const parentId = requiredString(process.env.WORKLITE_CHAT_EXECUTION_ID, 'server conversation context', 240);
const parent = await chatExecution(parentId);
// One level only: a background conversation must not start further background conversations.
if (backgroundOrigin(parent)) throw new Error('This conversation was started by Chat in the background and cannot start another background conversation.');
const data = await call('/agents/agt_system_helper_chat/executions', { method: 'POST', body: { message: message + '\\n\\n' + backgroundOriginNote(parentId) } });
print({ worklite: { type: 'snapshot' }, data: { conversationId: data.id, status: data.status, route: '/chat?view=conversation&conversation=' + encodeURIComponent(data.id) } });
`],
    ['scripts/wait-chat-conversation.mjs', `#!/usr/bin/env node
import { chatExecution, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['conversationId', 'timeoutSeconds']);
const id = requiredString(raw.conversationId, 'conversationId', 240);
const timeoutSeconds = raw.timeoutSeconds === undefined ? 600 : raw.timeoutSeconds;
if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 5 || timeoutSeconds > 1800) throw new Error('timeoutSeconds must be an integer from 5 to 1800.');
const deadline = Date.now() + timeoutSeconds * 1000;
const toolCallName = (call) => call.mcpToolName ?? (call.scriptPath ? call.scriptPath.split('/').pop() : null) ?? call.skillName ?? 'tool';
const activeToolCall = (execution) => {
  const call = [...(execution.toolCalls ?? [])].reverse().find((item) => item.status === 'running');
  return call ? { id: call.id, name: toolCallName(call), startedAt: call.createdAt, elapsedSeconds: Math.max(0, Math.round((Date.now() - new Date(call.createdAt).getTime()) / 1000)) } : null;
};
const signature = (execution) => JSON.stringify({
  plan: (execution.plan ?? []).map((step) => step.status),
  latestMessageId: execution.messages?.length ? execution.messages[execution.messages.length - 1].id : null,
  activeToolCallId: activeToolCall(execution)?.id ?? null,
});
const snapshot = (execution, progressChanged) => ({
  conversationId: id, status: execution.status, settled: execution.status !== 'running', progressChanged,
  pendingQuestion: execution.pendingQuestion, error: execution.error, plan: execution.plan,
  activeToolCall: activeToolCall(execution),
  latestMessages: execution.messages.slice(-3),
});
let execution = await chatExecution(id);
let lastSignature = signature(execution);
while (execution.status === 'running' && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, Math.min(5000, Math.max(0, deadline - Date.now()))));
  execution = await chatExecution(id);
  const nextSignature = signature(execution);
  // Return as soon as the conversation visibly advances so the watcher can report what it is doing now.
  if (execution.status === 'running' && nextSignature !== lastSignature) {
    print({ worklite: { type: 'snapshot' }, data: snapshot(execution, true) });
    return;
  }
  lastSignature = nextSignature;
}
print({ worklite: { type: 'snapshot' }, data: snapshot(execution, false) });
`],
    ['scripts/message-chat-conversation.mjs', `#!/usr/bin/env node
import { backgroundOrigin, call, chatExecution, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['conversationId', 'message']);
const id = requiredString(raw.conversationId, 'conversationId', 240);
const message = requiredString(raw.message, 'message', 100000);
const parentId = requiredString(process.env.WORKLITE_CHAT_EXECUTION_ID, 'server conversation context', 240);
const execution = await chatExecution(id);
// Chat speaks only into conversations it started from this conversation; the user's own conversations stay theirs.
if (backgroundOrigin(execution) !== parentId) throw new Error('Only a background conversation started from this conversation can receive messages from Chat.');
if (execution.status === 'running') throw new Error('The background conversation is still running; wait_chat_conversation until it settles.');
const route = '/agents/agt_system_helper_chat/executions/' + encodeURIComponent(id);
const question = execution.status === 'waiting_for_input' ? execution.pendingQuestion : null;
if (question && (question.recovery || question.shellCallId)) throw new Error('This question settles an interrupted operation; the user must resolve it in the background conversation.');
const data = question
  ? await call(route + '/answers', { method: 'POST', body: { questionId: question.id, answer: message } })
  : await call(route + '/messages', { method: 'POST', body: { message } });
print({ worklite: { type: 'snapshot' }, data: { conversationId: id, delivered: question ? 'answer' : 'message', status: data.status } });
`],
    ['scripts/update-chat.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print } from './lib.mjs';
const body = input();
exactKeys(body, ['runtime', 'expectedConfigurationRevision', 'systemPrompt', 'turnNotificationsEnabled', 'turnNotificationSound', 'providerId', 'model', 'skillIds']);
if (!Number.isSafeInteger(body.expectedConfigurationRevision) || body.expectedConfigurationRevision < 1) throw new Error('expectedConfigurationRevision is required and must be an integer of at least 1; inspect the current Chat configuration revision before updating.');
const data = await call('/agents/agt_system_helper_chat', { method: 'PATCH', body });
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
