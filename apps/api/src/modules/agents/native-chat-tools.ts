import { recentChatHistory } from './chat-history-window';
import type { ChatBackgroundProgressResponse } from '@worklite/contracts';
import type { StoredAgentModelMessage } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { parseSkillFrontmatter } from '../skills/local-skill-source';

const chatToolGroups = {
  tasks: ['run_bg_task', 'read_background_progress', 'list_agent_executions', 'read_agent_execution', 'answer_background_question', 'set_background_reporting', 'cancel_agent_execution', 'search_local_projects', 'ask_question'],
  schedules: ['run_bg_task', 'prepare_bg_task_directory', 'manage_agent_schedule', 'ask_question'],
  agent_settings: ['query_agents', 'get_agent_model', 'update_agent'],
  local: ['read_skill', 'exec_command', 'upload_local_images', 'upload_local_files', 'search_local_projects'],
  evidence: ['list_agent_executions', 'read_agent_execution', 'investigate_chat', 'read_history_archive'],
} as const;

export const CHAT_MEMORY_TOOLS = ['search_memories', 'list_memories', 'save_memory', 'update_memory', 'delete_memory'] as const;

export const LOAD_CHAT_TOOLS: GatewayToolDefinition = {
  name: 'load_chat_tools',
  description: 'Enable tools for this turn: agent_settings (read or change an Agent or sub-Agent model and runtime, resolve a saved provider/model), tasks (delegate, continue, progress), schedules (recurring work), local (commands, projects, attachments), evidence (Agent run records and failures, usage, archived output).',
  inputSchema: { type: 'object', additionalProperties: false, required: ['group'], properties: { group: { type: 'string', enum: Object.keys(chatToolGroups) } } },
};

export function visibleChatTools(messages: readonly StoredAgentModelMessage[], turnStart: number): Set<string> {
  const visible = new Set(['load_chat_tools', 'inspect_agents', 'run_bg_task', 'list_agent_executions', 'read_background_progress', 'search_local_projects', 'ask_question', 'read_skill', ...CHAT_MEMORY_TOOLS]);
  for (const message of messages.slice(turnStart)) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) {
      if (part.output.type !== 'text') continue;
      if (part.toolName === 'list_agent_executions') visible.add('read_agent_execution');
      if (part.toolName === 'read_skill') chatToolGroups.local.forEach((name) => visible.add(name));
      if (part.toolName === 'load_chat_tools') {
        const group = part.output.value.split('\n\n')[1];
        if (group && Object.hasOwn(chatToolGroups, group)) {
          chatToolGroups[group as keyof typeof chatToolGroups].forEach((name) => visible.add(name));
        }
      }
    }
  }
  return visible;
}

export function chatAgentSettingsTool(tool: GatewayToolDefinition): GatewayToolDefinition {
  if (tool.name !== 'update_agent') return tool;
  const fields = ['agentId', 'parentAgentId', 'providerId', 'model', 'runtime'];
  const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([name]) => fields.includes(name)));
  properties.providerId = { type: ['string', 'null'], description: 'Saved providerId returned by get_agent_model. Use null to clear the selection.' };
  properties.runtime = { type: 'object', description: 'Read the target runtime and preserve its applicable settings when switching kind (codex = Codex App Server, claude = Claude Code).' };
  return { ...tool, description: 'Save only settings requested for this target. Resolve each named Agent and its own changes independently. For a private child include parentAgentId. For a saved model use the providerId and model from get_agent_model. Omitted fields are preserved. Report the saved values or a concrete blocker. Keep routine lookups in the tool record.',
    inputSchema: { ...tool.inputSchema, properties } };
}

export function chatDispatchTool(tool: GatewayToolDefinition, canForward: boolean): GatewayToolDefinition {
  const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) =>
    ['agentId', 'task', 'mode', 'executionId', 'continuationReason', 'refreshCapabilities', 'resumeCancelled', 'projectDirectory', 'onCompletion'].includes(key)));
  if (canForward) properties.task = { description: 'Omit to forward the user message verbatim for a single new or continued task. Supply the instruction for a subtask, child control, or additional required context.' };
  return { ...tool, description: 'Use new for independent work, continue with the original executionId for changes to that task, or message for child controls. Default to follow_up for investigations, capability repairs or any multi-step request. Use deliver for a standalone deliverable.',
    inputSchema: { ...tool.inputSchema, required: canForward ? ['agentId', 'mode'] : ['agentId', 'task', 'mode'], properties } };
}

export const READ_CHAT_SKILL: GatewayToolDefinition = {
  name: 'read_skill',
  description: 'Read the instructions of an assigned workspace Skill by exact id.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['skillId'], properties: { skillId: { type: 'string', minLength: 1 } } },
};

type ChatSkill = { id: string; name: string; instructions: string };

function workspaceSkillSummaries(skills: readonly ChatSkill[]) {
  return skills.map(({ id, name, instructions }) => {
    let description = '';
    try { description = parseSkillFrontmatter(instructions).description?.trim() ?? ''; }
    catch { /* Skills without valid frontmatter remain readable by id. */ }
    return { id, name, description: description.length > 240 ? description.slice(0, 239) + '…' : description };
  });
}

export function chatWorkspaceSkillTool(skills: readonly ChatSkill[]): GatewayToolDefinition {
  const choices = workspaceSkillSummaries(skills).map(({ id, name, description }) => [id, name, description]);
  return { ...READ_CHAT_SKILL, inputSchema: { ...READ_CHAT_SKILL.inputSchema, properties: {
    skillId: { type: 'string', minLength: 1, description: '[id, name, description]: ' + JSON.stringify(choices) },
  } } };
}

type ToolResult = Extract<StoredAgentModelMessage, { role: 'tool' }>['content'][number];

function compactPastReport(part: ToolResult): ToolResult {
  if (part.toolName !== 'read_background_progress' || part.output.type !== 'text' || part.output.value.length <= 1200) return part;
  const text = part.output.value;
  const boundary = text.indexOf('\n\n');
  if (boundary < 0) return part;
  try {
    const progress: ChatBackgroundProgressResponse & { conversationId?: string } = JSON.parse(text.slice(boundary + 2));
    if ('schedules' in progress || 'statusMonitors' in progress) return part;
    const task = progress.items.length === 1 && progress.items[0];
    if (!task || task.status !== 'completed' || !task.taskId || task.pendingQuestion) return part;
    const report = task.reports?.filter((entry) => entry.format === 'result').at(-1);
    const conclusion = task.finalReply || report?.summary || report?.content;
    if (!conclusion || report?.outcome === 'partial' || report?.outcome === 'blocked') return part;
    const summary = conclusion.length > 600 ? conclusion.slice(0, 599) + '…' : conclusion;
    const value = text.slice(0, boundary + 2) + JSON.stringify({ conversationId: progress.conversationId, taskId: task.taskId, status: task.status, summary, detailTool: 'read_background_progress' });
    return { ...part, output: { type: 'text', value } };
  } catch { return part; }
}

/**
 * Project persisted evidence into a request. Finished turns are replayed as sent; they are only
 * compacted when the history window trims, so the provider prompt cache keeps matching.
 */
export function chatToolHistory(messages: readonly StoredAgentModelMessage[], turnUserMessageId?: string | null) {
  let latestUser = 0;
  let activeStart: number | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') {
      if (!message.steering) latestUser = index;
      if (turnUserMessageId && message.displayMessageId === turnUserMessageId) activeStart = index;
    }
  }
  return recentChatHistory(messages, activeStart ?? latestUser, (message, compacted): StoredAgentModelMessage[] => {
    if (!compacted || message.role !== 'tool') return [message];
    return [{ ...message, content: message.content.map(compactPastReport) }];
  });
}
