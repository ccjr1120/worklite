// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { CHAT_AGENT_ID } from '@worklite/contracts';
import { agents, agentExecutions, auditLogs, chatSubmissions, externalChats, createDb, initializeDatabase, type Database } from '@worklite/db';
import { AgentExecutionsService } from './agent-executions.service';
import { ChatDispatchService } from './chat-dispatch.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { WechatService } from '../connections/wechat/wechat.service';
import { WorkspaceService } from '../teams/teams.service';

const gateway = vi.hoisted(() => ({ generateAgentStep: vi.fn() }));
vi.mock('@worklite/model-gateway', async (original) => ({
  ...(await original<typeof import('@worklite/model-gateway')>()), createModelGateway: () => gateway,
}));
const request = {} as never;
const workspaceId = 'workspace_personal';
const reply = (text: string) => ({ text, toolCalls: [], responseMessages: [{ role: 'assistant', content: [{ type: 'text', text }] }], contextDropped: 0 });
let db: Database;
let executions: AgentExecutionsService;
let dispatch: ChatDispatchService;
let release: (() => void) | undefined;

beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  gateway.generateAgentStep.mockReset();
  db.update(agents).set({ providerId: 'provider', model: 'model' }).where(eq(agents.id, CHAT_AGENT_ID)).run();
  const workspace = new WorkspaceService(db);
  const resources = { reconcileWorkspaceSkills: async () => {}, providerRuntime: async () => ({ provider: { id: 'provider', adapter: 'openai' }, model: 'model', protocol: 'openai/responses' }) };
  const unused = {} as never;
  executions = new AgentExecutionsService(db, workspace, resources as never, unused, { discover: async () => [] } as never, unused, unused, unused,
    { list: () => [], activeForExecution: () => [], subscriptionsFor: () => [] } as never, { describe: () => undefined, load: () => undefined } as never, unused,
    { notify: () => {} } as never, unused);
  dispatch = new ChatDispatchService(db, workspace, executions);
});
afterEach(async () => {
  release?.(); release = undefined;
  await vi.waitFor(() => expect((executions as unknown as { scheduledExecutions: Map<string, unknown> }).scheduledExecutions.size).toBe(0));
  db.$client.close(); vi.restoreAllMocks();
});

async function runningTurn() {
  let aborted = false;
  gateway.generateAgentStep.mockImplementationOnce(({ abortSignal }: { abortSignal: AbortSignal }) => new Promise((_, reject) => {
    release = () => reject(new Error('Interrupted model request'));
    abortSignal.addEventListener('abort', () => { aborted = true; }, { once: true });
  })).mockResolvedValue(reply('新的回复'));
  const result = await dispatch.registerChannel('wechat').dispatch(request, { submissionId: 'first', message: '原始要求', target: { kind: 'conversation' } });
  if (result.reference.kind !== 'conversation') throw new Error('Expected conversation');
  const executionId = result.reference.executionId;
  db.insert(externalChats).values({ id: 'wx', workspaceId, channel: 'wechat', externalId: 'user', userId: 'user', contextToken: 'ctx', executionId }).run();
  db.update(chatSubmissions).set({ chatId: 'wx' }).where(eq(chatSubmissions.id, 'first')).run();
  await vi.waitFor(() => expect(gateway.generateAgentStep).toHaveBeenCalledOnce());
  return { executionId, aborted: () => aborted };
}
const submission = (id: string) => db.select().from(chatSubmissions).where(eq(chatSubmissions.id, id)).get()!;
function wechat() {
  const texts: string[] = [];
  const service = new WechatService(db, {} as never, {} as never, executions, {} as never, {} as never, {} as never);
  Object.assign(service, { baseUrl: 'https://ilink.example', token: 'fake', fetchImpl: async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.includes('sendmessage')) texts.push(body.msg.item_list[0].text_item.text);
    return { ok: true, status: 200, text: async () => '{"ret":0}' };
  } });
  return { deliver: (row: typeof chatSubmissions.$inferSelect) => (service as unknown as { deliver(row: typeof chatSubmissions.$inferSelect): Promise<void> }).deliver(row), texts };
}

describe('Chat interruption delivery', () => {
  it('retires superseded windows before cleanup, survives stale reads and restart, and delivers the new reply', async () => {
    const { executionId, aborted } = await runningTurn();
    const stale = submission('first');
    const channel = new ChatMessageChannelService(db);
    await channel.send({ workspaceId, executionId }, { format: 'note', payload: { text: '已保存的进展' } });
    const note = db.select().from(chatSubmissions).all().find((row) => row.reference?.kind === 'conversation' && row.reference.agentMessageId)!;
    db.insert(chatSubmissions).values({ id: 'notice', workspaceId, chatId: 'wx', executionId, message: '', target: { kind: 'conversation' },
      reference: { kind: 'conversation', executionId, afterMessageId: null, afterSequence: 0, completionStatus: 'completed', dispatchNotice: '已派 @coder：正在执行' } }).run();
    db.insert(chatSubmissions).values({ id: 'report', workspaceId, chatId: 'wx', executionId, message: '', target: { kind: 'conversation' }, reference: stale.reference }).run();
    const adapter = wechat();
    const originalGet = executions.get.bind(executions);
    let reading = false;
    let resumeRead!: () => void;
    const pausedRead = new Promise<void>((resolve) => { resumeRead = resolve; });
    vi.spyOn(executions, 'get').mockImplementationOnce(async (...args) => {
      reading = true; await pausedRead; return originalGet(...args);
    });
    // Pass deliveryOpen before the interruption, then read the cancelled execution.
    const inFlightDelivery = adapter.deliver(stale);
    await vi.waitFor(() => expect(reading).toBe(true));
    const continuing = dispatch.registerChannel('wechat').dispatch(request, { submissionId: 'second', executionId, message: '？', target: { kind: 'conversation' } });
    await vi.waitFor(() => expect(aborted()).toBe(true));
    try {
      // The old request is still cleaning up: no next-turn acceptance callback has run.
      expect(db.select().from(agentExecutions).where(eq(agentExecutions.id, executionId)).get()!.status).toBe('cancelled');
      expect(submission('first')).toMatchObject({ settled: true, reference: { completionStatus: 'cancelled' } });
      expect(submission('report').settled).toBe(true);
      expect(submission(note.id).settled).toBe(false);
      expect(submission('notice').settled).toBe(false);
      resumeRead(); await inFlightDelivery;
      await adapter.deliver(stale);
      expect(adapter.texts).toEqual([]);
      await adapter.deliver(submission(note.id));
      await adapter.deliver(submission('notice'));
      expect(adapter.texts.join('\n')).toContain('已保存的进展');
      expect(adapter.texts.join('\n')).toContain('已派 @coder');
    } finally { resumeRead(); await inFlightDelivery; release!(); }
    await continuing;
    await vi.waitFor(async () => expect((await executions.get(request, 'personal', CHAT_AGENT_ID, executionId)).status).toBe('completed'));
    expect(submission('first').settled).toBe(true); // Acceptance must not reopen it.
    db.update(chatSubmissions).set({ chatId: 'wx' }).where(eq(chatSubmissions.id, 'second')).run();
    const restarted = wechat();
    await restarted.deliver(stale);
    await restarted.deliver(submission('report'));
    await restarted.deliver(submission('second'));
    expect(restarted.texts).toEqual(['新的回复']);
    expect(db.select().from(auditLogs).all().find((row) => row.action === 'agent_execution.cancelled')!.metadata).toMatchObject({ interrupt: true });
  });

  it('still sends a cancellation for an explicit stop', async () => {
    const { executionId, aborted } = await runningTurn();
    const stopping = executions.cancel(request, 'personal', CHAT_AGENT_ID, executionId);
    await vi.waitFor(() => expect(aborted()).toBe(true));
    release!(); await stopping;
    expect(submission('first').settled).toBe(false);
    const adapter = wechat();
    await adapter.deliver(submission('first'));
    expect(adapter.texts).toEqual(['本轮对话已取消。']);
    expect(db.select().from(auditLogs).all().find((row) => row.action === 'agent_execution.cancelled')!.metadata).toMatchObject({ interrupt: false });
  });
});
