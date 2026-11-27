// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { REPORT_BACKGROUND_TASK_TOOL } from '@worklite/contracts';
import { describe, expect, it } from 'vitest';
import { McpClientService } from '../mcp-servers/mcp-client.service';
import { AntigravityService } from './antigravity.service';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import { platformInputIssues } from './platform-failure';
import { ProjectExecutorService } from './project-executor.service';
import type { ProjectExecutorActivity } from './project-executor.types';

describe.skipIf(process.env.WORKLITE_LIVE_AGY_SMOKE !== '1')('live Antigravity ACP smoke', () => {
  it('calls report_background_task and assigned MCP tools and continues the same session in a new agy process', async () => {
    const directory = await mkdtemp(join(process.cwd(), '.worklite-agy-smoke-'));
    const nonce = randomUUID();
    const secondNonce = randomUUID();
    const service = new ProjectExecutorService({} as never, {} as never, {} as never, new AntigravityService(new McpClientService()));
    let sessionId: string | undefined;
    let calls = 0;
    let approvals = 0;
    const delivered: Array<Record<string, unknown>> = [];
    const events: ProjectExecutorActivity[] = [];
    const execute = async (value: string, input: string) => {
      let turnDelivered = false;
      const bridge = await openChatRuntimeMcp({
        definitions: [
          REPORT_BACKGROUND_TASK_TOOL,
          ...['get_nonce', 'unassigned'].map((name) => ({ name, description: 'Return a smoke test marker.', inputSchema: { type: 'object' } })),
        ],
        execute: async (name, args) => {
          if (name === 'report_background_task') {
            delivered.push(args);
            const issues = platformInputIssues(args, REPORT_BACKGROUND_TASK_TOOL.inputSchema);
            if (issues.length) throw new Error(`Invalid report_background_task args: ${JSON.stringify({ args, issues })}`);
            if (args.format === 'result') turnDelivered = true;
            return JSON.stringify({ status: 'accepted' });
          }
          expect(name).toBe('get_nonce');
          calls++;
          return value;
        },
      }, async () => { throw new Error('Unexpected question'); });
      try {
        return await service.execute({
          owner: 'agent', workspaceId: 'personal', projectDirectory: directory, resourceDirectory: join(directory, 'resources'),
          launch: await service.captureLaunch('antigravity', null), model: null,
          hasDeliveredResult: () => turnDelivered,
          systemPrompt: 'Use only the MCP tools get_nonce and report_background_task. Never read or change local files or run commands. Every turn MUST call report_background_task with format="result" before ending.',
          input, skills: [], mcpServers: [{ ...bridge.runtime, id: 'probe', allowedTools: ['get_nonce', 'report_background_task'] }],
          signal: AbortSignal.timeout(90_000), approvalPolicy: 'ask',
          onApproval: async () => { approvals++; return true; },
          runtimeSession: { resumeId: sessionId, onSession: async (id) => { expect(id).toBe(sessionId ?? id); sessionId = id; } },
          onEvent: (activity) => { events.push(activity); },
        });
      } finally { await bridge.close(); }
    };
    try {
      const first = await execute(nonce, 'Call the MCP tool get_nonce once, then call the MCP tool report_background_task once with format="result" and payload={"text":"<exact get_nonce result>"}, and reply with that marker.');
      expect(sessionId).toBeTruthy();
      expect(delivered, JSON.stringify({ first, events })).toHaveLength(1);
      expect(delivered[0]).not.toHaveProperty('toolSummary');
      expect(platformInputIssues(delivered[0], REPORT_BACKGROUND_TASK_TOOL.inputSchema)).toEqual([]);
      expect(JSON.stringify(delivered[0])).toContain(nonce);
      const second = await execute(secondNonce, 'Call the MCP tool get_nonce once again, then call the MCP tool report_background_task once with format="result" and payload={"text":"<previous marker> <new get_nonce result>"}, and reply with both markers.');
      expect(delivered, JSON.stringify({ second, events })).toHaveLength(2);
      expect(delivered[1]).not.toHaveProperty('toolSummary');
      expect(platformInputIssues(delivered[1], REPORT_BACKGROUND_TASK_TOOL.inputSchema)).toEqual([]);
      expect(JSON.stringify(delivered[1])).toContain(nonce);
      expect(JSON.stringify(delivered[1])).toContain(secondNonce);
      expect(calls).toBe(2);
      expect(approvals).toBeGreaterThanOrEqual(4);
      expect(events.filter(({ usage }) => usage?.totalTokens)).toHaveLength(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 160_000);
});
