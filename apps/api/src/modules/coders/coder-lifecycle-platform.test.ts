import { describe, expect, it } from 'vitest';
import { platformSkillPackageFiles } from '@worklite/db';

describe('Coder lifecycle platform integration', () => {
  it('exposes Agent management through the platform tools', () => {
    const files = new Map(platformSkillPackageFiles().map((file) => [file.path, file.content]));
    const tools = JSON.parse(files.get('scripts/tools.json')!) as Record<string, { name: string }>;
    expect(tools['scripts/create-agent.mjs']?.name).toBe('create_agent');
    const agentRules = files.get('references/chat-rules/agents.md')!;
    for (const operation of ['create_agent', 'update_agent', 'delete_agent', 'query_agents', 'report_background_task']) expect(agentRules).toContain(operation);
    expect(agentRules).toContain('offer to create one through Chat');
    expect(agentRules).toContain('without a user request');
  });
});
