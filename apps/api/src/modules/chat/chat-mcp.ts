import { Logger } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@worklite/agent-runtime';
import type { McpServerConfig } from '../agent-packages/agent-packages';

const logger = new Logger('ChatMcp');

export type McpConnections = { tools: Tool[]; close(): Promise<void> };

/**
 * Connects every configured server, asks each for its tools and registers them as
 * `<server>__<tool>`; a call is routed to the server that owns it. A server that cannot
 * connect is skipped and logged so Chat still starts.
 */
export async function connectMcpServers(servers: readonly McpServerConfig[]): Promise<McpConnections> {
  const clients: Client[] = [];
  const tools: Tool[] = [];
  for (const server of servers) {
    const client = new Client({ name: 'worklite-chat', version: '1.0.0' });
    try {
      await client.connect(server.transport === 'http'
        ? new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } })
        : new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env as Record<string, string>, ...server.env } }));
      const listed = await client.listTools();
      clients.push(client);
      for (const tool of listed.tools) {
        tools.push({
          name: `${server.name}__${tool.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64),
          description: tool.description ?? `${server.name} 的 ${tool.name} 工具。`,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          async execute(input, { signal }) {
            const result = await client.callTool({ name: tool.name, arguments: input }, undefined, { signal });
            const text = Array.isArray(result.content)
              ? result.content.map((part: { type: string; text?: string }) => part.type === 'text' ? part.text ?? '' : `[${part.type}]`).join('\n')
              : JSON.stringify(result);
            if (result.isError) throw new Error(text || 'MCP 工具调用失败。');
            return text;
          },
        });
      }
    } catch (error) {
      logger.warn(`MCP server ${server.name} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
      await client.close().catch(() => undefined);
    }
  }
  return { tools, close: async () => { await Promise.all(clients.map((client) => client.close().catch(() => undefined))); } };
}
