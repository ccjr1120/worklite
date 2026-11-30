import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { SubscriptionTool } from './request.ts';
import type { JsonObject } from './rpc.ts';

export async function subscriptionMcp(tools: SubscriptionTool[], call: (name: string, input: JsonObject) => Promise<string>) {
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    const mcp = new Server({ name: 'worklite', version: '1' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: { ...inputSchema, type: 'object' } })),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (!tools.some(({ name }) => name === params.name)) return { isError: true, content: [{ type: 'text', text: 'Unknown WorkLite tool.' }] };
      try { return { content: [{ type: 'text', text: await call(params.name, params.arguments ?? {}) }] }; }
      catch { return { isError: true, content: [{ type: 'text', text: 'The WorkLite tool call was cancelled.' }] }; }
    });
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    } finally {
      await mcp.close().catch(() => undefined);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not start the subscription tool bridge.');
  return {
    config: { name: 'worklite', type: 'http', url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }] },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
