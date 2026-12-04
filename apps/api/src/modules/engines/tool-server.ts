import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ToolDefinition } from '@worklite/agent-runtime';
import type { EngineMcpServer } from './engine.types';

export type ToolServerHandler = (name: string, input: Record<string, unknown>) => Promise<{ content: string; isError: boolean }>;

/**
 * Serves WorkLite tools to an engine for one turn: loopback only, one bearer token, calls in order.
 * The engine reaches them as an ordinary MCP server.
 */
export async function openToolServer(key: string, tools: readonly ToolDefinition[], handle: ToolServerHandler) {
  const token = randomBytes(32).toString('hex');
  const connections = new Set<Server>();
  let queue: Promise<unknown> = Promise.resolve();
  let closing = false;
  const http = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    const server = new Server({ name: `worklite-${key}`, version: '1.0.0' }, { capabilities: { tools: {} } });
    connections.add(server);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: { ...tool.inputSchema, type: 'object' as const } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const result = queue.then(() => {
        if (closing) throw new Error('This turn has ended.');
        return handle(params.name, params.arguments ?? {});
      });
      queue = result.catch(() => undefined);
      try {
        const output = await result;
        return { isError: output.isError, content: [{ type: 'text', text: output.content }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Tool failed.' }] };
      }
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw new Error('MCP request is too large.');
        chunks.push(Buffer.from(chunk));
      }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch {
      if (!response.headersSent) response.writeHead(400).end();
      else response.end();
    } finally {
      connections.delete(server);
      await server.close().catch(() => undefined);
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', resolve);
  });
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Tool server could not bind a loopback port.');
  return {
    server: { key, endpoint: `http://127.0.0.1:${address.port}/mcp`, authToken: token, tools: tools.map((tool) => tool.name) } satisfies EngineMcpServer,
    close: async () => {
      closing = true;
      await queue;
      await Promise.all([...connections].map((server) => server.close().catch(() => undefined)));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
