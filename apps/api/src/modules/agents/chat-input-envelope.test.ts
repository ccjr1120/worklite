// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, initializeDatabase, auditLogs, chatConversationSessions, type Database } from '@worklite/db';
import { ChatDispatchService } from './chat-dispatch.service';
import { AgentExecutionsService } from './agent-executions.service';

let db: Database;
let dispatch: ChatDispatchService;
let executions: AgentExecutionsService;
const request = {} as never;
beforeEach(async () => {
  db = createDb(':memory:'); await initializeDatabase(db);
  const workspace = { getWorkspace: async () => ({ id: 'workspace_personal' }) } as never;
  const unused = {} as never;
  executions = new AgentExecutionsService(db, workspace, unused, unused, unused, unused, unused, unused, { list: () => [], subscriptionsFor: () => [], activeForExecution: () => [] } as never, unused, unused, unused, unused);
  dispatch = new ChatDispatchService(db, workspace, executions);
});
afterEach(() => { vi.restoreAllMocks(); db.$client.close(); });

describe('Chat-owned input and channel instance ports', () => {
  it('registers independent channel sessions without terminating existing sessions', async () => {
    const web = dispatch.registerChannel('web');
    const wechat = dispatch.registerChannel('wechat');
    const first = await web.create(request);
    const second = await wechat.create(request);
    expect(first.id).not.toBe(second.id);
    expect(db.select().from(chatConversationSessions).all()).toMatchObject([{ instanceId: 'web', state: 'active' }, { instanceId: 'wechat', state: 'active' }]);
    await expect(web.dispatch(request, { executionId: second.id, submissionId: 'cross-instance', target: { kind: 'conversation' }, message: 'Hello' })).rejects.toThrow('another Chat instance');
  });

  it('normalizes attachment references in Chat and persists the original envelope', async () => {
    const send = vi.spyOn(dispatch, 'dispatch').mockResolvedValue({ submissionId: 'input', reference: { kind: 'conversation', executionId: 'chat', afterMessageId: null, afterSequence: 0 } });
    const envelope = { id: 'input', kind: 'message' as const, text: 'Inspect', attachments: [{ id: 'image', kind: 'image' as const, name: 'Image', url: '/api/chat/attachments/image/content' }] };
    await dispatch.receive(request, 'chat', envelope);
    expect(send).toHaveBeenCalledWith(request, expect.objectContaining({ message: 'Inspect\n\n![Image](/api/chat/attachments/image/content)', executionId: 'chat' }), 'web');
    expect(db.select().from(auditLogs).all().find((row) => row.action === 'chat.input')!.metadata.envelope).toEqual(envelope);
  });

  it.each(['answer', 'authorization_result', 'reconnect_result'] as const)('routes %s by the original question id without inferring intent', async (kind) => {
    const send = vi.spyOn(dispatch, 'dispatch').mockResolvedValue({ submissionId: kind, reference: { kind: 'conversation', executionId: 'chat', afterMessageId: null, afterSequence: 0 } });
    await dispatch.receive(request, 'chat', { id: kind, kind, questionId: 'question', text: 'exact answer' });
    expect(send).toHaveBeenCalledWith(request, expect.objectContaining({ questionId: 'question', message: 'exact answer', executionId: 'chat' }), 'web');
  });

  it('rejects malformed recovery events before dispatch', async () => {
    const send = vi.spyOn(dispatch, 'dispatch');
    await expect(dispatch.receive(request, 'chat', { id: 'input', kind: 'answer', text: 'yes' } as never)).rejects.toThrow('questionId');
    expect(send).not.toHaveBeenCalled();
  });
});
