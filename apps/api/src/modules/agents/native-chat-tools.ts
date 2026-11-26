import { CHAT_RULES } from '@worklite/db';
import { parseSkillFrontmatter } from '../skills/local-skill-source';
import { createHash } from 'node:crypto';
import { platformInputIssues } from './platform-failure';
import type { GatewayToolDefinition } from '@worklite/model-gateway';

const REMOVED_TOOLS = new Set(['web_fetch', 'update_plan', 'ask_user', 'control_agent_instance', 'refresh_agent_action']);
const TOOL_RULE_TOPICS: Record<string, Array<keyof typeof CHAT_RULES>> = {
  discover_tools: [],
  inspect_agents: ['agents'], run_agent: ['agents', 'terminal'], cancel_agent_execution: ['agents'],
  run_host_command: ['terminal', 'agents'], query_platform: ['platform'], search_local_projects: ['terminal'],
  inspect_agent_run: ['agents', 'usage'], read_history_archive: ['chat'],
};
const GROUP_RULE_TOPICS: Record<string, Array<keyof typeof CHAT_RULES>> = {
  terminal: ['terminal'], history: ['chat'],
  files: ['files'], agents: ['agents'], platform: ['platform'], chat: ['chat', 'platform'],
  providers: ['platform'], projects: ['terminal'], tasks: ['chat'], diagnostics: ['usage', 'recovery'],
  publishing: ['files', 'delivery'], deployment: ['deployment'], settings: ['navigation'], memory: ['memory'], waiting: ['chat'],
};

function toolRuleTopics(name: string): Array<keyof typeof CHAT_RULES> {
  if (Object.hasOwn(AGENT_OPERATION_SKILLS, name)) return TOOL_RULE_TOPICS[name] ?? ['agents'];
  return TOOL_RULE_TOPICS[name] ?? [...new Set(Object.entries(TOOL_GROUPS).flatMap(([key, group]) =>
    (group.names as readonly string[]).includes(name) ? GROUP_RULE_TOPICS[key] ?? [] : []))];
}

const CORE_TOOLS = new Set(['discover_tools', 'agent_skill', 'send_chat_message', 'read_background_progress', 'investigate_chat']);
const TOOL_GROUPS = {
  terminal: { description: '本机命令和项目查找 / terminal and project lookup', names: ['run_host_command', 'search_local_projects'] },
  history: { description: '读取归档的对话历史 / archived conversation history', names: ['read_history_archive'] },
  files: { description: '发送本地文件和图片 / send local files and images', names: ['upload_local_files', 'upload_local_images'] },
  platform: { description: '平台资源汇总、共享 Skill 和 MCP 配置 / resource catalog, shared Skills and MCP configuration', names: ['query_platform', 'inspect_workspace', 'create_skill', 'create_mcp_server', 'delete_mcp_server'] },
  chat: { description: 'Chat 模型配置、通知和其他对话管理 / Chat settings and other conversations', names: ['inspect_chat', 'update_chat', 'inspect_chat_conversations', 'inspect_chat_conversation', 'start_chat_conversation', 'message_chat_conversation'] },
  providers: { description: '模型 Provider 配置与模型发现 / model providers and model discovery', names: ['create_provider', 'discover_provider_models', 'update_provider_models'] },
  projects: { description: '维护本地项目别名 / local project aliases', names: ['list_local_project_aliases', 'set_local_project_alias', 'remove_local_project_alias'] },
  tasks: { description: '历史项目任务及订阅 / legacy project tasks and subscriptions', names: ['inspect_project_task', 'list_project_tasks', 'subscribe_project_task'] },
  diagnostics: { description: 'Gateway 请求统计和日志诊断 / gateway usage and request logs', names: ['inspect_gateway_stats', 'inspect_gateway_request_logs', 'inspect_gateway_request_log'] },
  publishing: { description: '微信公众号草稿修改与配图 / WeChat article drafts and illustrations', names: ['inspect_wechat_draft', 'render_article_image', 'revise_wechat_draft', 'resolve_wechat_draft_revision'] },
  deployment: { description: 'WorkLite 升级部署 / upgrades and deployment', names: ['propose_upgrade', 'redeploy', 'inspect_upgrade'] },
  settings: { description: '外观设置和页面导航 / appearance and navigation', names: ['update_settings', 'navigate'] },
  memory: { description: '长期记忆的查询和增删改 / long-term memory', names: ['search_memories', 'list_memories', 'save_memory', 'update_memory', 'delete_memory'] },
  waiting: { description: '显式等待其他对话或历史任务；后台结果通常自动通知 / explicit waits, normally prefer automatic notifications', names: ['wait_chat_conversation', 'wait_project_task'] },
} as const;

const RUN_AGENT_DISPATCH_RULE = 'Distinguish tasks by their delivery goal. Use mode=new for a new independent deliverable, even if it concerns the same project or topic or references prior results. Use mode=continue with the original executionId only when the user asks to continue, correct, or supplement that task.';

// Metadata is independent of function schemas; executable contracts stay in the captured catalog.
const AGENT_OPERATION_SKILLS: Record<string, string> = {
  query_agents: 'Read Agent configuration, private children, history, execution detail and authorization state via bounded read-only /agents and /agent-actions routes.',
  inspect_agents: 'List available top-level Agents and responsibilities to select a stable agentId; private children are excluded.',
  run_agent: `Delegate the original request using agentId, task and mode=new/continue/message. ${RUN_AGENT_DISPATCH_RULE} Continue/message target the original executionId; continue needs continuationReason. Questions go directly to the user unless they explicitly ask Chat to handle them (questionMode=chat). Results arrive automatically; a launch is not completion.`,
  cancel_agent_execution: 'Stop an entire execution using exact agentId and executionId. Child controls go to the owning Agent via run_agent mode=message.',
  create_agent: 'Create a user-requested Agent with name, responsibility and systemPrompt; optionally configure runtime, models and resources.',
  update_agent: 'Update Agent metadata, models or execution settings by agentId; preserve omitted fields. Private children also require parentAgentId. Private abilities are edited in package files.',
  delete_agent: 'Delete the requested Agent by agentId, cascading to descendants; private children also require parentAgentId.',
  inspect_agent_run: 'Read saved invocation-tree token usage by air_ runId or aex_ executionId in runId. Runtime and Gateway usage overlap; never sum them.',
};

export function isChatAgentSkill(name: string): boolean {
  return Object.hasOwn(AGENT_OPERATION_SKILLS, name) && !REMOVED_TOOLS.has(name);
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
  const topics = [...new Set([...toolRuleTopics(definition.name), 'tooling' as const])];
  const instructions = topics.map((topic) => nativeChatInstructions(ruleContents?.[topic] ?? CHAT_RULES[topic].content));
  if (definition.name === 'run_agent') {
    instructions.unshift(`${RUN_AGENT_DISPATCH_RULE} Implementing a new component using a previous architecture investigation as context is a new task.`);
  }
  const skill = {
    name: definition.name, description: definition.description, inputSchema: definition.inputSchema,
    instructions: instructions.join('\n\n'),
  };
  return { definition, skill, input: value.input, readOnly: !Object.hasOwn(value, 'input'), fields: platformInputIssues(value.input, definition.inputSchema) };
}

// Operational contracts are read on demand, never attached to every model request.
export const CHAT_TOOL_DISCOVERY_PROMPT = 'Use agent_skill for Agent operations and discover_tools to load other tools or rules. Delegate repository inspection, Git, cleanup, editing and build/test to an Agent. Do not use run_host_command for that work. Use only read_background_progress for routine status. If no update was pushed, report the recorded status alone. Use investigate_chat for logs, inventory or failures; include exact IDs when available. Continue the original instance for requested further work. Handle platform configuration and other terminal work directly. Verify actual results after dispatch.';

export const DISCOVER_CHAT_TOOLS: GatewayToolDefinition = {
  name: 'discover_tools', executionMode: 'parallel',
  description: 'Load other platform tools, task rules or workspace Skill instructions. Agent operations use agent_skill. Use groups or exact toolNames; {} lists catalogs. Loaded tools last for this user turn. Discovery executes no action.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    skillIds: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1 }, description: 'Exact captured Skill ids; returns full instructions.' },
    ruleTopics: { type: 'array', maxItems: 4, items: { type: 'string', enum: Object.keys(CHAT_RULES) }, description: 'Additional rules; tool rules load automatically.' },
    groups: { type: 'array', maxItems: 4, items: { type: 'string', enum: Object.keys(TOOL_GROUPS) }, description: 'Task tool groups; {} returns descriptions and names.' },
    toolNames: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 128 }, description: 'Exact tool names from the catalog or task instructions.' },
  } },
};

export function nativeChatTurnKey(execution: { displayMessages: readonly { id: string; role: string }[]; modelMessages: readonly { role: string; content: unknown }[] }): string {
  const displayed = execution.displayMessages.filter((message) => message.role === 'user').at(-1);
  if (displayed) return displayed.id;
  const latest = execution.modelMessages.filter((message) => message.role === 'user').at(-1);
  return createHash('sha256').update(JSON.stringify(latest?.content ?? '')).digest('hex');
}

export function loadedChatToolNames(turnKey: string, outputs: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const output of outputs) {
    try {
      const result = JSON.parse(output);
      if (result?.kind === 'native-tool-discovery' && result.turnKey === turnKey && Array.isArray(result.toolNames)) {
        for (const name of result.toolNames) if (typeof name === 'string') names.add(name);
      }
    } catch { /* Old or failed results do not grant tool availability. */ }
  }
  return names;
}

export function visibleChatTools(catalog: readonly GatewayToolDefinition[], loaded: ReadonlySet<string>): GatewayToolDefinition[] {
  return catalog.filter((tool) => !REMOVED_TOOLS.has(tool.name) && !isChatAgentSkill(tool.name) && (CORE_TOOLS.has(tool.name) || loaded.has(tool.name)));
}

export function capturedChatRuleContents(files: readonly { path: string; content: string }[]): Record<string, string> {
  return Object.fromEntries(files.filter((file) => file.path.startsWith('references/chat-rules/') && file.path.endsWith('.md'))
    .map((file) => [file.path.slice('references/chat-rules/'.length, -3), file.content]));
}

type ChatSkill = { id: string; name: string; instructions: string };

function chatSkillCatalog(skills: readonly ChatSkill[]) {
  return skills.map(({ id, name, instructions }) => {
    let description = '';
    try { description = parseSkillFrontmatter(instructions).description?.trim() ?? ''; }
    catch { /* Legacy Skills without valid frontmatter remain readable by id. */ }
    return { id, name, description };
  });
}

export function chatSkillsPrompt(skills: readonly ChatSkill[]): string {
  if (!skills.length) return '';
  const summaries = chatSkillCatalog(skills).map((skill) => ({
    ...skill,
    description: skill.description.length > 240 ? `${skill.description.slice(0, 239)}…` : skill.description,
  }));
  return `Available Skills (short descriptions; discover_tools {} returns full metadata):\n${JSON.stringify(summaries)}\nRead relevant instructions with discover_tools skillIds before use.`;
}

export function discoverChatTools(catalog: readonly GatewayToolDefinition[], input: unknown, turnKey: string, ruleContents?: Readonly<Record<string, string>>, skills: readonly ChatSkill[] = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected an object with groups, toolNames, ruleTopics or skillIds.');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'groups' && key !== 'toolNames' && key !== 'ruleTopics' && key !== 'skillIds')) throw new Error('Only groups, toolNames, ruleTopics and skillIds are accepted.');
  const skillIds = value.skillIds === undefined ? [] : value.skillIds;
  if (!Array.isArray(skillIds) || skillIds.length > 4 || skillIds.some((id) => typeof id !== 'string' || !skills.some((skill) => skill.id === id))) throw new Error('Select at most four available Skill ids from the captured turn.');
  const selectedSkills = [...new Set(skillIds as string[])].map((id) => {
    const skill = skills.find((entry) => entry.id === id)!;
    return { id: skill.id, name: skill.name, instructions: nativeChatInstructions(skill.instructions) };
  });
  const ruleTopics = value.ruleTopics === undefined ? [] : value.ruleTopics;
  if (!Array.isArray(ruleTopics) || ruleTopics.length > 4 || ruleTopics.some((topic) => typeof topic !== 'string' || !Object.hasOwn(CHAT_RULES, topic))) throw new Error('Select at most four valid rule topics.');
  const groups = value.groups === undefined ? [] : value.groups;
  const requested = value.toolNames === undefined ? [] : value.toolNames;
  if (!Array.isArray(groups) || groups.length > 4 || groups.some((group) => typeof group !== 'string' || !Object.hasOwn(TOOL_GROUPS, group))) throw new Error('Select at most four valid tool groups.');
  if (!Array.isArray(requested) || requested.length > 12 || requested.some((name) => typeof name !== 'string' || !name.length || name.length > 128)) throw new Error('Select at most twelve exact tool names.');
  const agentSkills = chatAgentSkillCatalog(catalog);
  if (requested.some((name) => typeof name === 'string' && isChatAgentSkill(name))) throw new Error('Agent operations are Skills. Use agent_skill with name and input to execute, or omit input to read its contract.');
  catalog = catalog.filter((tool) => !REMOVED_TOOLS.has(tool.name) && !isChatAgentSkill(tool.name));
  const byName = new Map(catalog.map((tool) => [tool.name, tool]));
  const unknown = requested.filter((name) => !byName.has(name));
  if (unknown.length) throw new Error(`Tools are unavailable in this captured turn: ${unknown.join(', ')}. Call discover_tools with {} to inspect the catalog.`);
  const names = new Set<string>(requested);
  for (const key of groups as Array<keyof typeof TOOL_GROUPS>) for (const name of TOOL_GROUPS[key].names) if (byName.has(name)) names.add(name);
  const topics = new Set<keyof typeof CHAT_RULES>(ruleTopics);
  for (const name of names) for (const topic of toolRuleTopics(name)) topics.add(topic);
  if (topics.size) topics.add('tooling');
  const rules = [...topics].map((topic) => ({ topic, content: nativeChatInstructions(ruleContents?.[topic] ?? CHAT_RULES[topic].content) }));
  const tools = catalog.filter((tool) => names.has(tool.name)).map((tool) => ({ name: tool.name, description: tool.description.slice(0, 180) }));
  return {
    kind: 'native-tool-discovery', turnKey, rules, skills: selectedSkills, toolNames: tools.map((tool) => tool.name), tools,
    ...(groups.length || requested.length || ruleTopics.length || skillIds.length ? { note: 'Requested rules and Skill instructions are returned above; requested tool definitions are available in the next model step. No action has been executed.' } : {
      availableSkills: chatSkillCatalog(skills), agentSkills,
      ruleTopics: Object.entries(CHAT_RULES).map(([topic, rule]) => ({ topic, description: rule.description })),
      groups: Object.entries(TOOL_GROUPS).map(([name, group]) => ({ name, description: group.description, tools: group.names.filter((name) => byName.has(name)) })).filter((group) => group.tools.length),
      // Include future catalog additions even before they have a named group.
      otherTools: catalog.filter((tool) => !CORE_TOOLS.has(tool.name) && !Object.values(TOOL_GROUPS).some((group) => (group.names as readonly string[]).includes(tool.name))).map((tool) => tool.name),
    }),
  };
}

/** Remove obsolete built-in instructions from captured platform prompts as well as new ones. */
export function nativeChatInstructions(text: string): string {
  return text
    .replaceAll('For status, progress or failure explanations, read saved records and answer without waking an Agent.', 'For routine status and progress, call read_background_progress. For explicit failure investigation, call investigate_chat. Both leave the background Agent running independently.')
    .replaceAll('When asked what an Agent is doing, read its current run detail on demand: query_agents GET /agents/:agentId/history/:runId includes currentActivity, invocation states and partial output. Distinguish current tool work, model generation and waiting for input using recorded evidence, and do not invent progress or claim partial output is final.', 'When asked what a background Agent is doing, read its latest pushed progress block. State when it has not reported details.')
    .replaceAll('Read configuration, history and execution evidence with query_agents rather than waking an Agent for a status query.', 'Use read_background_progress for status and investigate_chat for diagnostic evidence.')
    .replaceAll('Use inspect_gateway_stats, inspect_gateway_request_logs and inspect_gateway_request_log with an explicit absolute time range.', 'Use investigate_chat for log investigation, with the requested scope and timeframe.')
    .replaceAll('Use the tools currently supplied. For other abilities call discover_tools with a group or exact toolNames, then use the loaded tool in the next model step.', 'Use agent_skill for Agent operations, including input to act or omitting input to read the contract. Use discover_tools only for other platform tools.')
    .replaceAll('Agent operation tools are directly available when listed, without discover_tools. Their rules follow; other tools and Skill instructions remain available through discover_tools.', 'Agent operations are Skills invoked via agent_skill, without discovery. Other tools and workspace Skill instructions use discover_tools.')
    .replaceAll('For stop/cancel requests, use cancel_agent_execution with the exact agentId and executionId; include runId only to stop one child invocation and its descendants. Never dispatch work to stop it.', 'For requests to stop an entire Agent execution, use cancel_agent_execution with the exact agentId and executionId. For requests to pause, resume or cancel a child invocation, tell the corresponding owning Agent to control its own children: use run_agent mode=message with the original executionId and the user request. Never control a child directly from Chat or cancel the lead to stop a child.')
    .replaceAll('For a requested pause or resume of one active execution sub-Agent, read the lead history to find its exact child runId and use control_agent_instance with the owning Agent id, executionId and that runId. Do not cancel the lead, dispatch replacement work or affect sibling instances. Controls require a saved engine session and a live owning execution; they do not survive an API restart.', 'For a requested child pause, resume or cancellation, tell the corresponding Agent using run_agent mode=message with its exact original executionId. The Agent identifies its directly owned child and uses pause_sub_agent, resume_sub_agent or cancel_sub_agent itself. Message mode queues instructions without interrupting the lead or siblings, starting replacement work or resuming a cancelled task. A queued receipt is not proof the control succeeded; report the Agent’s actual result. Child controls require a live owning execution; pause/resume also require a saved engine session. If unavailable, explain the limitation rather than restarting work.')
    .replaceAll('Chat can honor a requested individual pause/resume through control_agent_instance using the owning Agent id, executionId and exact child runId from the lead history.', 'Chat must tell the corresponding Agent to control its own children using run_agent mode=message with the original executionId and the user request. The owning Agent uses pause_sub_agent, resume_sub_agent or cancel_sub_agent with its directly owned child runId. Chat never directly pauses, resumes or cancels a child; message acceptance does not prove the control completed.')
    .replaceAll('To stop user Agent work, use cancel_agent_execution with its exact owning agentId and executionId; optional runId stops only that child subtree. Never use run_agent for a stop request.', 'To stop an entire user Agent execution, use cancel_agent_execution with its exact owning agentId and executionId. For child-instance pause, resume or cancellation, tell the corresponding Agent using run_agent mode=message with the original executionId; that Agent controls its own children. Never directly control a child from Chat.')
    .replaceAll('Rules and preferences are injected; read relevant project-category memories on demand before project work.', 'Memory contents are never automatically injected. Use search_memories with relevant keywords before relying on earlier facts; do not list all memories at turn start.')
    .replaceAll('Read public page URLs with web_fetch.', 'Delegate webpage reading and research to an appropriate Agent.')
    .replaceAll('web_fetch reads public page URLs directly.', 'Delegate webpage reading and research to an appropriate Agent.')
    .replaceAll('Ask questions with ask_user; users answer in text.', 'Ask necessary clarification questions in your ordinary reply; users answer in text.')
    .replaceAll('Use ask_user only when a material user choice or missing information blocks the current request, with relevant options when helpful; a plan is not required.', 'Ask a question in your ordinary reply only when a material user choice or missing information blocks the current request; a plan is not required.')
    .replaceAll('Use ask_user only for a blocking question or meaningful user choice. For a requested new conversation, call ask_user alone with action new_conversation; the channel supplies the supported control.', 'Ask blocking questions in your ordinary reply. To start a fresh user conversation, explain the /new command.');
}
