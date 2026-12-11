import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Tool } from '@worklite/agent-runtime';
import { summarize } from '../../infrastructure/run-recorder';
import { readMcpConfig } from '../agent-packages/agent-packages';
import { connectMcpServers } from '../chat/chat-mcp';

const execute = promisify(execFile);
const port = z.number().int().min(1).max(65535);
const url = z.url({ protocol: /^https?$/ }).refine(value => {
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
});
const command = z.string().trim().min(1);
const serverSchema = z.strictObject({
  id: z.string().min(1),
  host: z.string().regex(/^[a-zA-Z0-9:][a-zA-Z0-9.:-]*$/),
  ssh: z.strictObject({
    user: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
    port: port.default(22),
    keyPath: z.string().refine(isAbsolute).optional(),
    keyPathEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  }).refine(s => !(s.keyPath && s.keyPathEnv)).optional(),
  health: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('port'), port }),
    z.strictObject({ type: z.literal('http'), url }),
    z.strictObject({ type: z.literal('command'), command }),
  ]),
  managementUrl: url.optional(),
  services: z.record(z.string().min(1), z.strictObject({ restart: command.optional(), deploy: command.optional() })),
});
type Server = z.infer<typeof serverSchema>;
type Context = Parameters<Tool['execute']>[1];
const inventory = z.strictObject({ servers: z.array(serverSchema) }).refine(
  ({ servers }) => new Set(servers.map(s => s.id)).size === servers.length, '服务器 ID 重复',
);

async function browserStatus(directory: string, server: Server, context: Context) {
  if (!server.managementUrl) return '未配置 managementUrl，无法核对。';
  const configs = await readMcpConfig(directory);
  const browser = configs.find(config => config.name === 'browser');
  if (!browser) return '未启用浏览器核对，请在成员 mcps.json 配置 browser。';
  const connection = await connectMcpServers([browser]);
  try {
    const navigate = connection.tools.find(tool => tool.name === 'browser__browser_navigate');
    if (!navigate) return '浏览器 MCP 未连接或缺少 browser_navigate。';
    const result = await navigate.execute({ url: server.managementUrl }, context);
    return '管理页面核对结果：' + summarize(result, 2000);
  } finally {
    await connection.close();
  }
}

async function ssh(server: Server, preset: string, directory: string, context: Context) {
  const config = server.ssh;
  if (!config) throw new Error('缺少 SSH 配置。');
  const key = config.keyPathEnv ? process.env[config.keyPathEnv] : config.keyPath;
  if (config.keyPathEnv && (!key || !isAbsolute(key))) throw new Error('密钥路径环境变量缺失或不是绝对路径。');
  const args = ['-F', '/dev/null', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=8',
    '-p', String(config.port), '-l', config.user, ...(key ? ['-oIdentitiesOnly=yes', '-i', key] : []), '--', server.host, preset];
  try {
    const result = await execute('/usr/bin/ssh', args, { signal: context.signal, timeout: 60000, maxBuffer: 1024 * 1024 });
    return summarize([result.stdout, result.stderr].join('\n'), 2000) || '命令成功';
  } catch (error) {
    const failure = error as Error & { code?: number; stderr?: string; stdout?: string; killed?: boolean };
    const detail = summarize([failure.stderr, failure.stdout].filter(Boolean).join('\n'), 2000) || '无输出';
    const connectionFailed = /connection (?:refused|timed out|reset)|could not (?:resolve host|connect to server)|failed to connect to|no route to host/i.test(detail);
    if (connectionFailed || failure.code === 255 || failure.killed || context.signal.aborted || typeof failure.code !== 'number') {
      const status = context.signal.aborted ? '任务中断。' : await browserStatus(directory, server, context)
        .catch((e: Error) => '浏览器核对失败：' + e.message);
      throw new Error(`SSH 连接失败或执行中断，先查状态再决定，勿重复执行。 ${status} SSH 输出：${detail}`);
    }
    throw new Error(`命令退出码 ${failure.code}：${detail}`);
  }
}

async function health(server: Server, directory: string, context: Context) {
  const check = server.health;
  if (check.type === 'command') return ssh(server, check.command, directory, context);
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10000)]);
  if (check.type === 'http') {
    const response = await fetch(check.url, { signal, redirect: 'manual' });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return `HTTP ${response.status}`;
  }
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: server.host, port: check.port, signal });
    socket.once('error', reject);
    socket.once('connect', () => { socket.destroy(); resolve(); });
  });
  return `端口 ${check.port} 可连接`;
}

export function makeOpsTools(directory: string): Tool[] {
  const tool = (name: string, description: string, required: string[],
    run: (servers: Server[], input: Record<string, unknown>, context: Context) => Promise<unknown> | unknown): Tool => ({
    name, description, inputSchema: { type: 'object', additionalProperties: false, required,
      properties: Object.fromEntries(required.map(field => [field, { type: 'string', minLength: 1 }])) },
    async execute(input, context) {
      const { servers } = inventory.parse(JSON.parse(await readFile(join(directory, 'servers.json'), 'utf8')));
      return run(servers, input, context);
    },
  });
  function lookup(servers: Server[], id: unknown) {
    const server = servers.find(s => s.id === id);
    if (!server) throw new Error(`未知服务器：${id}`);
    return server;
  }
  const write = (action: 'restart' | 'deploy', label: string) => tool(action === 'restart' ? 'restart_service' : 'deploy',
    `执行登记的${label}命令`, ['server', 'service'], async (servers, input, context) => {
      const server = lookup(servers, input.server);
      const service = String(input.service);
      const preset = Object.hasOwn(server.services, service) && server.services[service][action];
      if (!preset) throw new Error(`缺少该服务器/服务的${label}命令配置（${server.id}/${service}）`);
      const audit = (status: string, output: string) => appendFile(join(directory, 'audit.jsonl'),
        JSON.stringify({ time: new Date().toISOString(), callId: context.callId, action, server: server.id, service,
          command: preset, status, output: summarize(output, 2000) }) + '\n', { mode: 0o600 });
      await audit('started', '');
      let output: string;
      try {
        output = await ssh(server, preset, directory, context);
      } catch (error) {
        await audit('failed', error instanceof Error ? error.message : String(error));
        throw error;
      }
      await audit('completed', output);
      return output;
    });
  return [
    tool('list_servers', '列出登记的服务器 ID', [], servers => servers.map(s => s.id)),
    tool('get_server', '查看登记的主机、服务和巡检方式', ['server'], (servers, input) => {
      const s = lookup(servers, input.server);
      return { id: s.id, host: s.host, health: s.health.type, managementUrl: s.managementUrl, services: Object.keys(s.services) };
    }),
    tool('check_server', '执行登记的健康检查', ['server'], (servers, input, ctx) => health(lookup(servers, input.server), directory, ctx)),
    write('restart', '重启'), write('deploy', '部署'),
  ];
}
