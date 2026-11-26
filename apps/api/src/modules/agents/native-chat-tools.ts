import { CHAT_RULES } from '@worklite/db';
import { parseSkillFrontmatter } from '../skills/local-skill-source';
import { platformInputIssues } from './platform-failure';
import type { GatewayToolDefinition } from '@worklite/model-gateway';

const RUN_AGENT_DISPATCH_RULE = 'Distinguish tasks by their delivery goal. Use mode=new for a new independent deliverable, even if it concerns the same project or topic or references prior results. Use mode=continue with the original executionId only when the user asks to continue, correct, or supplement that task.';

// Metadata is independent of function schemas; executable contracts stay in the captured catalog.
const AGENT_OPERATION_SKILLS: Record<string, string> = {
  query_agents: 'Read Agent configuration, private children and authorization state via bounded read-only /agents and /agent-actions routes. Execution records, history and token usage go through investigate_chat.',
  inspect_agents: 'List available top-level Agents and responsibilities to select a stable agentId; private children are excluded.',
  run_agent: `Delegate the original request using agentId, task and mode=new/continue/message. ${RUN_AGENT_DISPATCH_RULE} Continue/message target the original executionId; continue needs continuationReason. Questions go directly to the user unless they explicitly ask Chat to handle them (questionMode=chat). Results arrive automatically; a launch is not completion.`,
  cancel_agent_execution: 'Stop an entire execution using exact agentId and executionId. Child controls go to the owning Agent via run_agent mode=message.',
  create_agent: 'Create a user-requested Agent with name, responsibility and systemPrompt; optionally configure runtime, models and resources.',
  update_agent: 'Update Agent metadata, models or execution settings by agentId; preserve omitted fields. Private children also require parentAgentId. Private abilities are edited in package files.',
  delete_agent: 'Delete the requested Agent by agentId, cascading to descendants; private children also require parentAgentId.',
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
  return skills.length ? `Agent operation Skills (name and description only):\n${JSON.stringify(skills)}` : '';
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

export const CHAT_PLATFORM_TOOL: GatewayToolDefinition = {
  name: 'platform_tool',
  description: 'Execute a named WorkLite platform operation with its original argument object. Use {} for operations with no arguments. Invalid input returns the contract for that operation.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['name', 'input'], properties: {
    name: { type: 'string', minLength: 1 },
    input: { type: 'object', additionalProperties: true },
  } },
};

export function chatPlatformToolsPrompt(tools: readonly GatewayToolDefinition[]): string {
  if (!tools.length) return '';
  const operations = tools.map(({ name, description, inputSchema }) => {
    const required = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
    const parameters = Object.keys(inputSchema.properties ?? {}).map((key) => required.has(key) ? key : key + '?');
    const summary = description.split('. ', 1)[0].slice(0, 112);
    return `${name}(${parameters.join(', ')}): ${summary}`;
  });
  return 'Platform operations for platform_tool (? marks optional arguments):\n' + operations.join('\n');
}

export const CHAT_TOOL_PROMPT = 'Use agent_skill for Agent operations. Use platform_tool for the listed platform operations and run_host_command for non-repository terminal work. Include a returned attachment markdown reference verbatim when sending files or images. Delegate repository inspection, Git, cleanup, editing and build/test to an Agent. Read task state via read_background_progress. If no update was pushed, report the recorded status alone. For execution records, token usage or logs call investigate_chat and include exact IDs. Continue the original instance for requested further work. Check actual effects before retrying an applied or uncertain write.';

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
    return { id, name, description: description.length > 240 ? description.slice(0, 239) + '…' : description };
  });
  return 'Assigned workspace Skills:\n' + JSON.stringify(summaries) + '\nUse read_skill with an exact skillId before following the relevant instructions.';
}
