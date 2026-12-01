import { recentChatHistory } from './chat-history-window';
import type { ChatBackgroundProgressResponse } from '@worklite/contracts';
import type { StoredAgentModelMessage } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { parseSkillFrontmatter } from '../skills/local-skill-source';

const TOOL_SUMMARIES: Record<string, string> = {
  investigate_chat: 'Investigate execution records, displayed tool failures, token usage and Gateway logs. Use first for background task diagnostics.',
  query_agents: 'Read Agent settings. Request collaboration and skills to verify installed tools.',
  inspect_agents: 'List top-level Agents and responsibilities.',
  run_bg_task: 'Delegate the original request or schedule native GitHub Actions monitoring with kind=status. For script monitoring, dispatch authoring and a one-shot test only with explicit agreement. Chat owns scheduling and reporting. Schedule repeated Agent runs only when each run needs an Agent.',
  cancel_agent_execution: 'Stop an entire Agent execution. For child controls use run_bg_task mode=message.',
  create_agent: 'Create an Agent with its settings.',
  update_agent: 'Patch prompt, model, runtime or existing assignments. Preserve omitted settings.',
  delete_agent: 'Delete an Agent and its descendants.',
};

const CHAT_PLATFORM_MODULES = [
  { name: 'workspace', description: 'Inspect workspace resources and manage shared Skills and MCP servers.', packages: ['worklite-workspace', 'worklite-skills', 'worklite-mcp-servers'] },
  { name: 'providers', description: 'Configure model providers, discover models and manage the local Claude Code proxy.', packages: ['worklite-providers'] },
  { name: 'chat', description: 'Read or change Chat settings and manage conversations.', packages: ['worklite-chat'] },
  { name: 'projects', description: 'Find local projects and manage aliases.', packages: ['worklite-projects'] },
  { name: 'artifacts', description: 'Register existing local files and images.', packages: ['worklite-artifacts'] },
  { name: 'memory', description: 'Search and manage durable workspace memories.', packages: ['worklite-memory'] },
  { name: 'publishing', description: 'Read and revise WeChat drafts and illustrations.', packages: ['worklite-publishing'] },
  { name: 'deployment', description: 'Propose, deploy and inspect WorkLite releases.', packages: ['worklite-deployment'] },
  { name: 'settings', description: 'Change appearance or open WorkLite pages.', packages: ['worklite-settings'] },
];

type ChatToolSummary = Pick<GatewayToolDefinition, 'name' | 'description'>;

export function chatPlatformToolModules(operations: readonly { skillName: string; tool: GatewayToolDefinition }[]) {
  return CHAT_PLATFORM_MODULES.flatMap(({ name, description, packages }) => {
    const tools = operations.filter(({ skillName }) => packages.includes(skillName)).map(({ tool }) => tool);
    return tools.length ? [{ name, description, tools }] : [];
  });
}

export function isChatPlatformToolModule(name: string | undefined): boolean {
  return CHAT_PLATFORM_MODULES.some((module) => module.name === name);
}

export const LOAD_CHAT_TOOL: GatewayToolDefinition = {
  name: 'load_tool',
  description: 'Open a listed module to see its operations, or load a tool by exact name to use it for the rest of this conversation. Load independent tools in parallel.',
  executionMode: 'parallel',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', minLength: 1 } } },
};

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

export function chatToolLoader(
  tools: readonly GatewayToolDefinition[], skills: readonly ChatSkill[], modules: readonly ChatToolSummary[] = [],
): GatewayToolDefinition {
  const options = tools.map(({ name, description }) => {
    const summary = TOOL_SUMMARIES[name] ?? description.split('. ', 1)[0];
    if (summary.length <= 85) return `${name}: ${summary}`;
    const prefix = summary.slice(0, 84);
    const wordEnd = prefix.lastIndexOf(' ');
    return `${name}: ${wordEnd > 0 ? prefix.slice(0, wordEnd) : prefix}…`;
  });
  if (modules.length) options.unshift('Platform modules:\n' + modules.map(({ name, description }) => `${name}: ${description}`).join('\n'));
  if (skills.length) {
    const summaries = workspaceSkillSummaries(skills).map(({ name, description }) => [name, description]);
    options.push('Assigned Skills accessible with read_skill [name, description]: ' + JSON.stringify(summaries));
  }
  return { ...LOAD_CHAT_TOOL, inputSchema: { ...LOAD_CHAT_TOOL.inputSchema, properties: { name: { type: 'string', minLength: 1, description: options.join('\n') } } } };
}

export function chatWorkspaceSkillTool(skills: readonly ChatSkill[]): GatewayToolDefinition {
  const choices = workspaceSkillSummaries(skills).map(({ id, name, description }) => [id, name, description]);
  return { ...READ_CHAT_SKILL, inputSchema: { ...READ_CHAT_SKILL.inputSchema, properties: {
    skillId: { type: 'string', minLength: 1, description: '[id, name, description]: ' + JSON.stringify(choices) },
  } } };
}

type ToolCall = Extract<Extract<StoredAgentModelMessage, { role: 'assistant' }>['content'][number], { type: 'tool-call' }>;

function isToolCall(part: Extract<StoredAgentModelMessage, { role: 'assistant' }>['content'][number]): part is ToolCall {
  return part.type === 'tool-call';
}

export function chatToolLoadName(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const name = (input as Record<string, unknown>).name;
  return Object.keys(input).length === 1 && typeof name === 'string' && name.length ? name : undefined;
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
    if (!conclusion) return part;
    const summary = conclusion.length > 600 ? conclusion.slice(0, 599) + '…' : conclusion;
    const value = text.slice(0, boundary + 2) + JSON.stringify({ conversationId: progress.conversationId, taskId: task.taskId, status: task.status, summary, detailTool: 'read_background_progress' });
    return { ...part, output: { type: 'text', value } };
  } catch { return part; }
}

/** Project persisted evidence into a request while keeping active-turn tool results intact. */
export function chatToolHistory(messages: readonly StoredAgentModelMessage[], turnUserMessageId?: string | null) {
  const latestResult = messages.at(-1);
  const keep = new Set(latestResult?.role === 'tool' ? latestResult.content.map((part) => part.toolCallId) : []);
  const loadCalls = new Map<string, string | undefined>();
  const loaded = new Set<string>();
  let latestUser = 0;
  let activeStart: number | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') {
      if (!message.steering) latestUser = index;
      if (turnUserMessageId && message.displayMessageId === turnUserMessageId) activeStart = index;
    }
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (isToolCall(part) && part.toolName === LOAD_CHAT_TOOL.name) loadCalls.set(part.toolCallId, chatToolLoadName(part.input));
      }
    } else if (message.role === 'tool') {
      for (const part of message.content) {
        const name = loadCalls.get(part.toolCallId);
        if (name && part.toolName === LOAD_CHAT_TOOL.name && part.output.type === 'text') loaded.add(name);
      }
    }
  }
  const remove = new Set([...loadCalls.keys()].filter((id) => !keep.has(id)));
  const history = recentChatHistory(messages, activeStart ?? latestUser, (message, historical): StoredAgentModelMessage[] => {
    if (message.role === 'user') return [message];
    if (message.role === 'tool') {
      const content = message.content.filter((part) => !remove.has(part.toolCallId));
      return content.length ? [{ ...message, content: historical ? content.map(compactPastReport) : content }] : [];
    }
    const content = message.content.filter((part) => !isToolCall(part) || !remove.has(part.toolCallId));
    if (content.length === message.content.length) return [message];
    const visible = content.some(isToolCall) ? content : content.filter((part) => part.type !== 'reasoning');
    return visible.length ? [{ ...message, content: visible }] : [];
  });
  return { history, loaded };
}
