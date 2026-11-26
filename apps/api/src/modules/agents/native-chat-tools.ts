import type { StoredAgentModelMessage } from '@worklite/db';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import { parseSkillFrontmatter } from '../skills/local-skill-source';

const TOOL_SUMMARIES: Record<string, string> = {
  run_host_command: 'Run local commands outside repositories. Delegate repository work to an Agent.',
  investigate_chat: 'Investigate execution records, failures, token usage and Gateway logs.',
  query_agents: 'Read Agent settings, private children and authorization status.',
  inspect_agents: 'List top-level Agents and responsibilities.',
  run_agent: 'Delegate the original request. Use mode=new for a new deliverable, even on the same project. Continue or message the original execution only when requested.',
  cancel_agent_execution: 'Stop an entire Agent execution. For child controls use run_agent mode=message.',
  create_agent: 'Create an Agent with its settings.',
  update_agent: 'Change Agent settings and preserve omitted fields.',
  delete_agent: 'Delete an Agent and its descendants.',
};

export const LOAD_CHAT_TOOL: GatewayToolDefinition = {
  name: 'load_tool',
  description: 'Load one listed tool’s parameters by exact name. Call the selected tool in the next step. Load independent tools together with separate calls.',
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

export function chatToolLoader(tools: readonly GatewayToolDefinition[], skills: readonly ChatSkill[]): GatewayToolDefinition {
  const options = tools.map(({ name, description }) => {
    const summary = TOOL_SUMMARIES[name] ?? description.split('. ', 1)[0];
    if (summary.length <= 85) return `${name}: ${summary}`;
    const prefix = summary.slice(0, 84);
    const wordEnd = prefix.lastIndexOf(' ');
    return `${name}: ${wordEnd > 0 ? prefix.slice(0, wordEnd) : prefix}…`;
  });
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

/** The selected schemas and their receipts last for one model step. */
export function chatToolHistory(messages: readonly StoredAgentModelMessage[], settled = false) {
  const latestResult = messages.at(-1);
  const latestAssistant = messages.at(-2);
  const latestCalls = !settled && latestResult?.role === 'tool' && latestAssistant?.role === 'assistant'
    ? latestAssistant.content.filter(isToolCall) : [];
  const latestLoads = latestCalls.every((call) => call.toolName === LOAD_CHAT_TOOL.name) ? latestCalls : [];
  const keep = new Set(latestLoads.map((call) => call.toolCallId));
  const succeeded = new Set(latestResult?.role === 'tool'
    ? latestResult.content.filter((part) => part.output.type === 'text').map((part) => part.toolCallId) : []);
  const loaded = new Set(latestLoads.flatMap((call) => {
    const name = succeeded.has(call.toolCallId) ? chatToolLoadName(call.input) : undefined;
    return name ? [name] : [];
  }));
  const remove = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (isToolCall(part) && part.toolName === LOAD_CHAT_TOOL.name && !keep.has(part.toolCallId)) remove.add(part.toolCallId);
    }
  }
  const history = messages.flatMap((message): StoredAgentModelMessage[] => {
    if (message.role === 'user') return [message];
    if (message.role === 'tool') {
      const content = message.content.filter((part) => !remove.has(part.toolCallId));
      return content.length ? [{ ...message, content }] : [];
    }
    const content = message.content.filter((part) => !isToolCall(part) || !remove.has(part.toolCallId));
    if (content.length === message.content.length) return [message];
    const visible = content.some(isToolCall) ? content : content.filter((part) => part.type !== 'reasoning');
    return visible.length ? [{ ...message, content: visible }] : [];
  });
  return { history, loaded };
}
