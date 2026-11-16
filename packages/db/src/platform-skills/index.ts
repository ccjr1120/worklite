import { WORKLITE_PLATFORM_SKILL_NAME } from '@worklite/contracts';
import { CHAT_RULES } from '../chat-rules';
import { WORKLITE_PLATFORM_LIB_MJS } from './shared';
import type { PlatformSkillModule, SkillPackageFile } from './types';
import { agentsSkill } from './agents';
import { artifactsSkill } from './artifacts';
import { workspaceSkill } from './workspace';
import { skillsSkill } from './skills';
import { mcpServersSkill } from './mcp-servers';
import { providersSkill } from './providers';
import { chatSkill } from './chat';
import { projectsSkill } from './projects';
import { tasksSkill } from './tasks';
import { diagnosticsSkill } from './diagnostics';
import { publishingSkill } from './publishing';
import { deploymentSkill } from './deployment';
import { settingsSkill } from './settings';
import { memorySkill } from './memory';
import { terminalSkill } from './terminal';

const modules: PlatformSkillModule[] = [agentsSkill, artifactsSkill, workspaceSkill, skillsSkill, mcpServersSkill, providersSkill, chatSkill, projectsSkill, tasksSkill, diagnosticsSkill, publishingSkill, deploymentSkill, settingsSkill, memorySkill, terminalSkill];

function moduleFiles(module: PlatformSkillModule): SkillPackageFile[] {
  const tools = Object.fromEntries([
    ...module.tools.map(([path, description, inputSchema]) => [path, {
      name: path.slice('scripts/'.length, -'.mjs'.length).replaceAll('-', '_'),
      description: path === 'scripts/inspect-workspace.mjs' ? 'Read configured Providers, Skills, MCP servers, Agents, sub-Agent assignments, capability tools.' : description.replaceAll('Workflow Run', 'Agent execution'),
      inputSchema,
    }]),
    ...module.runtimeTools.map(([key, name, description, inputSchema]) => [key, { name, description, inputSchema }]),
  ]);
  return [
    { path: 'SKILL.md', content: ['---', 'name: ' + module.name, 'description: ' + module.description, '---', '', '# ' + module.name, '', 'Use agent_skill with name and original input for Agent operations; omit input to read their contract. Use discover_tools for other tools and rules. Contracts are in scripts/tools.json; references/chat-rules/*.md are loaded on demand.'].join('\n') },
    ...module.ruleTopics.map((topic) => ({ path: 'references/chat-rules/' + topic + '.md', content: CHAT_RULES[topic].content })),
    { path: 'scripts/lib.mjs', content: WORKLITE_PLATFORM_LIB_MJS },
    ...module.files.map(([path, content]) => ({ path, content })),
    { path: 'scripts/tools.json', content: JSON.stringify(tools, null, 2) },
  ];
}

/** Packages written by workspace reconciliation; each module owns its contracts and scripts. */
export function platformSkillPackages(): Array<{ name: string; files: SkillPackageFile[] }> {
  return modules.map((module) => ({ name: module.name, files: moduleFiles(module) }));
}

/** Keeps old assignments/aliases valid without retaining any aggregate operations on disk. */
export function legacyPlatformSkillPackageFiles(): SkillPackageFile[] {
  return [{ path: 'SKILL.md', content: '# ' + WORKLITE_PLATFORM_SKILL_NAME + '\n\nCompatibility marker. Platform operations are provided by the protected module Skills. Use agent_skill for Agent operations and discover_tools for other tools and rules.' }];
}

/** Compatibility export for consumers of the former aggregate; never installed on disk. */
export function platformSkillPackageFiles(): SkillPackageFile[] {
  const files = new Map<string, SkillPackageFile>();
  const tools: Record<string, unknown> = {};
  for (const pkg of platformSkillPackages()) for (const file of pkg.files) {
    if (file.path === 'SKILL.md') continue;
    if (file.path === 'scripts/tools.json') Object.assign(tools, JSON.parse(file.content));
    else files.set(file.path, file);
  }
  return [...legacyPlatformSkillPackageFiles(), ...files.values(), { path: 'scripts/tools.json', content: JSON.stringify(tools, null, 2) }];
}
