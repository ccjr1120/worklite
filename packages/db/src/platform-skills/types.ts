import type { CHAT_RULES } from '../chat-rules';
import type { WORKLITE_MODULE_SKILL_NAMES } from '@worklite/contracts';

export type SkillPackageFile = { path: string; content: string };
export type PlatformSkillModule = {
  name: typeof WORKLITE_MODULE_SKILL_NAMES[number];
  description: string;
  ruleTopics: Array<keyof typeof CHAT_RULES>;
  tools: Array<[path: string, description: string, inputSchema: Record<string, unknown>]>;
  runtimeTools: Array<[key: string, name: string, description: string, inputSchema: Record<string, unknown>]>;
  files: Array<[path: string, content: string]>;
};
