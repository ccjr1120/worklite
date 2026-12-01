// @vitest-environment node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, it } from 'vitest';
import { REPORT_BACKGROUND_TASK_TOOL } from '@worklite/contracts';
import { agentExecutions, agentExecutionColumns, agents, createDb, initializeDatabase } from '@worklite/db';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { openChatRuntimeMcp } from './chat-runtime-mcp';

it('exposes a valid MCP contract and binds engine deliveries to the server execution', async () => {
  const db = createDb(':memory:');
  await initializeDatabase(db);
  db.insert(agents).values({ id: 'agent', workspaceId: 'workspace_personal', name: 'Agent', responsibility: '', model: '' }).run();
  db.insert(agentExecutions).values({ id: 'bound', workspaceId: 'workspace_personal', agentId: 'agent', status: 'running' }).run();
  const service = new ChatMessageChannelService(db);
  const controller = new AbortController();
  const bridge = await openChatRuntimeMcp({ definitions: [REPORT_BACKGROUND_TASK_TOOL], execute: (_name, input) => service.execute({ workspaceId: 'workspace_personal', executionId: 'bound' }, input, controller.signal) }, async () => 'Use question format.');
  const client = new Client({ name: 'delivery-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.runtime.endpoint), { requestInit: { headers: { authorization: `Bearer ${bridge.runtime.authToken}` } } }));
    expect((await client.listTools()).tools[0]).toMatchObject({ name: 'report_background_task', inputSchema: { type: 'object' } });
    const call = async (input: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'report_background_task', arguments: input });
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      return JSON.parse(text);
    };
    const input = { format: 'note', payload: { text: 'engine delivery' }, dedupeKey: 'one' };
    expect(await call(input)).toMatchObject({ status: 'accepted', seq: 1 });
    expect(await call(input)).toMatchObject({ status: 'accepted', seq: 1 });
    expect(await call({ ...input, conversationId: 'other' })).toMatchObject({ status: 'rejected', reason: 'invalid_schema' });
    const row = db.select(agentExecutionColumns).from(agentExecutions).get()!;
    expect(row.status).toBe('running'); expect(row.modelMessages).toEqual([]); expect(row.displayMessages).toHaveLength(1);
  } finally { await client.close(); await bridge.close(); db.$client.close(); }
});
