import { CHAT_RULES } from '@worklite/db';
import { parseSkillFrontmatter } from '../skills/local-skill-source';
import { platformInputIssues } from './platform-failure';
import type { GatewayToolDefinition } from '@worklite/model-gateway';

const RUN_AGENT_DISPATCH_RULE = 'Distinguish tasks by their delivery goal. Use mode=new for a new independent deliverable, even if it concerns the same project or topic or references prior results. Use mode=continue with the original executionId only when the user asks to continue, correct, or supplement that task.';

// Metadata is independent of function schemas; executable contracts stay in the captured catalog.
const AGENT_OPERATION_SKILLS: Record<string, string> = {
  query_agents: 'Read Agent settings, private children and authorization status.',
  inspect_agents: 'List top-level Agents and responsibilities.',
  run_agent: 'Delegate the original request. Use mode=new for a new deliverable, even on the same project. Continue or message the original execution only when requested.',
  cancel_agent_execution: 'Stop an entire Agent execution. For child controls use run_agent mode=message.',
  create_agent: 'Create an Agent with its settings.',
  update_agent: 'Change Agent settings and preserve omitted fields.',
  delete_agent: 'Delete an Agent and its descendants.',
};

export function isChatAgentSkill(name: string): boolean {
  return Object.hasOwn(AGENT_OPERATION_SKILLS, name);
}

export const CHAT_AGENT_SKILL_TOOL: GatewayToolDefinition = {
  name: 'agent_skill',
  description: 'Use an Agent operation Skill by name. Include input to execute immediately using its original arguments; no discovery is required. Omit input only when you need its full instructions and JSON contract. Invalid arguments return the contract without executing. A Skill result is evidence, not permission to retry uncertain writes.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: {
    name: { type: 'string', minLength: 1 },
    input: { type: 'object', additionalProperties: true },
  } },
};

export function chatAgentSkillCatalog(catalog: readonly GatewayToolDefinition[]) {
  return Object.entries(AGENT_OPERATION_SKILLS).filter(([name]) => catalog.some((tool) => tool.name === name))
    .map(([name, description]) => ({ name, description }));
}

export function chatAgentSkillsPrompt(catalog: readonly GatewayToolDefinition[]): string {
  const skills = chatAgentSkillCatalog(catalog);
  return skills.length ? 'Agent operation Skills (agent_skill):\n' + skills.map(({ name, description }) => `${name}: ${description}`).join('\n') : '';
}

export function resolveChatAgentSkill(catalog: readonly GatewayToolDefinition[], input: unknown, ruleContents?: Readonly<Record<string, string>>) {
  if (platformInputIssues(input, CHAT_AGENT_SKILL_TOOL.inputSchema).length) throw new Error('Use agent_skill with {name, input?}; input is the original operation argument object.');
  const value = input as { name: string; input?: Record<string, unknown> };
  const definition = catalog.find((tool) => tool.name === value.name && isChatAgentSkill(tool.name));
  if (!definition) throw new Error('Select an available Agent operation Skill from the supplied catalog.');
  const topics: Array<keyof typeof CHAT_RULES> = definition.name === 'run_agent' ? ['agents', 'terminal', 'tooling'] : ['agents', 'tooling'];
  const instructions = topics.map((topic) => ruleContents?.[topic] ?? CHAT_RULES[topic].content);
  if (definition.name === 'run_agent') {
    instructions.unshift(`${RUN_AGENT_DISPATCH_RULE} Implementing a new component using a previous architecture investigation as context is a new task.`);
  }
  const skill = {
    name: definition.name, description: definition.description, inputSchema: definition.inputSchema,
    instructions: instructions.join('\n\n'),
  };
  return { definition, skill, input: value.input, readOnly: !Object.hasOwn(value, 'input'), fields: platformInputIssues(value.input, definition.inputSchema) };
}

export const CHAT_PLATFORM_SKILL: GatewayToolDefinition = {
  name: 'platform_skill',
  description: 'Use one WorkLite platform Skill by exact name. Include its original arguments in input to execute it (use {} for a Skill without arguments). Omit input to read that Skill’s full description and input contract without executing it.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: {
    name: { type: 'string', minLength: 1 },
    input: { type: 'object', additionalProperties: true },
  } },
};

export function chatPlatformSkillsPrompt(definitions: readonly GatewayToolDefinition[]): string {
  if (!definitions.length) return '';
  const skills = definitions.map(({ name, description }) => {
    const summary = description.split('. ', 1)[0];
    if (summary.length <= 72) return `${name}: ${summary}`;
    const prefix = summary.slice(0, 71);
    const wordEnd = prefix.lastIndexOf(' ');
    return `${name}: ${wordEnd > 0 ? prefix.slice(0, wordEnd) : prefix}…`;
  });
  return 'Platform Skills (platform_skill):\n' + skills.join('\n');
}

export const CHAT_TOOL_PROMPT = 'Delegate repository inspection, Git, cleanup, editing and build/test to an Agent. Use run_host_command for non-repository terminal work. Read task progress via read_background_progress. Report recorded status if no update exists. For execution records, token usage or logs use investigate_chat with exact IDs. Check actual effects before retrying a write with applied or uncertain effects.';

export const READ_CHAT_SKILL: GatewayToolDefinition = {
  name: 'read_skill',
  description: 'Read the instructions of one assigned workspace Skill by its exact id.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['skillId'], properties: {
    skillId: { type: 'string', minLength: 1 },
  } },
};

export function capturedChatRuleContents(files: readonly { path: string; content: string }[]): Record<string, string> {
  return Object.fromEntries(files.filter((file) => file.path.startsWith('references/chat-rules/') && file.path.endsWith('.md'))
    .map((file) => [file.path.slice('references/chat-rules/'.length, -3), file.content]));
}

type ChatSkill = { id: string; name: string; instructions: string };

export function chatSkillsPrompt(skills: readonly ChatSkill[]): string {
  if (!skills.length) return '';
  const summaries = skills.map(({ id, name, instructions }) => {
    let description = '';
    try { description = parseSkillFrontmatter(instructions).description?.trim() ?? ''; }
    catch { /* Skills without valid frontmatter remain readable by id. */ }
    return [id, name, description.length > 240 ? description.slice(0, 239) + '…' : description];
  });
  return 'Workspace Skills [id, name, description]:\n' + JSON.stringify(summaries) + '\nRead the relevant Skill with read_skill before use.';
}
