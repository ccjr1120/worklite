// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { McpClientService } from '../mcp-servers/mcp-client.service';
import { AntigravityService } from './antigravity.service';
import { openChatRuntimeMcp } from './chat-runtime-mcp';
import { ProjectExecutorService } from './project-executor.service';
import type { ProjectExecutorActivity } from './project-executor.types';

describe.skipIf(process.env.WORKLITE_LIVE_AGY_SMOKE !== '1')('live Antigravity ACP smoke', () => {
  it('calls the assigned MCP tool and continues the same session in a new agy process', async () => {
    const directory = await mkdtemp(join(process.cwd(), '.worklite-agy-smoke-'));
    const nonce = randomUUID();
    const secondNonce = randomUUID();
    const service = new ProjectExecutorService({} as never, {} as never, {} as never, new AntigravityService(new McpClientService()));
    let sessionId: string | undefined;
    let calls = 0;
    let approvals = 0;
    const events: ProjectExecutorActivity[] = [];
    const execute = async (value: string, input: string) => {
      const bridge = await openChatRuntimeMcp({
        definitions: ['get_nonce', 'unassigned'].map((name) => ({ name, description: 'Return a smoke test marker.', inputSchema: { type: 'object' } })),
        execute: async (name) => {
          expect(name).toBe('get_nonce');
          calls++;
          return value;
        },
      }, async () => { throw new Error('Unexpected question'); });
      try {
        return await service.execute({
          owner: 'agent', workspaceId: 'personal', projectDirectory: directory, resourceDirectory: join(directory, 'resources'),
          launch: await service.captureLaunch('antigravity', null), model: null,
          systemPrompt: 'Use only the MCP tool named get_nonce or respond directly. Do not read or change local files or run commands.',
          input, skills: [], mcpServers: [{ ...bridge.runtime, id: 'probe', allowedTools: ['get_nonce'] }],
          signal: AbortSignal.timeout(60_000), approvalPolicy: 'ask',
          onApproval: async () => { approvals++; return true; },
          runtimeSession: { resumeId: sessionId, onSession: async (id) => { expect(id).toBe(sessionId ?? id); sessionId = id; } },
          onEvent: (activity) => { events.push(activity); },
        });
      } finally { await bridge.close(); }
    };
    try {
      const first = await execute(nonce, 'Call the get_nonce MCP tool once and reply with its exact result.');
      expect(first).toContain(nonce);
      expect(sessionId).toBeTruthy();
      const second = await execute(secondNonce, 'Call the get_nonce MCP tool once again. Reply with both its new result and the previous marker from our conversation.');
      expect(second).toContain(nonce);
      expect(second).toContain(secondNonce);
      expect(calls).toBe(2);
      expect(approvals).toBe(2);
      expect(events.filter(({ usage }) => usage?.totalTokens)).toHaveLength(2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 130_000);
});
