import { describe, expect, it } from 'vitest';
import { chatTurnNotificationBody, platformRuntimeTool, toolCallRejection, type ToolCallAdmission } from './agent-executions.service';

const admission = (overrides: Partial<ToolCallAdmission> = {}): ToolCallAdmission => ({
  index: 0,
  total: 1,
  toolName: 'skill_script',
  chatOnly: true,
  hasBuiltinTool: false,
  hasSkill: true,
  hasScript: true,
  hasMcpTool: false,
  ...overrides,
});

describe('toolCallRejection', () => {
  it('admits a batch of independent platform calls instead of failing the turn', () => {
    expect(toolCallRejection(admission({ index: 0, total: 8 }))).toBeNull();
    expect(toolCallRejection(admission({ index: 7, total: 8 }))).toBeNull();
  });

  it('defers calls beyond the per-step ceiling with an actionable reason', () => {
    expect(toolCallRejection(admission({ index: 16, total: 20 }))).toContain('Reissue this call in a later step');
    expect(toolCallRejection(admission({ index: 15, total: 20 }))).toBeNull();
  });

  it('rejects only the offending call, not the whole response', () => {
    expect(toolCallRejection(admission({ toolName: 'bash', chatOnly: true }))).toBe('Chat may only dispatch tasks and use protected platform operations.');
    expect(toolCallRejection(admission({ hasSkill: false }))).toBe('The model requested a Skill script that is not assigned or executable.');
    expect(toolCallRejection(admission({ toolName: 'mcp_x', chatOnly: false, total: 2, hasMcpTool: false }))).toBe('The model requested an MCP tool that is not assigned or available.');
  });

});

describe('platform runtime tool', () => {
  it('resolves only a non-script runtime declaration from the protected manifest', () => {
    const files = [{
      path: 'scripts/tools.json',
      content: JSON.stringify({
        '__runtime__/run-example': { name: 'run_example', description: 'runtime tool', inputSchema: { type: 'object', required: ['command'] } },
        'scripts/run-example.mjs': { name: 'run_example', description: 'executable script', inputSchema: { type: 'object' } },
      }),
    }];

    expect(platformRuntimeTool(files, 'run_example')?.description).toBe('runtime tool');
    expect(platformRuntimeTool(files, 'missing')).toBeUndefined();
  });
});

describe('chatTurnNotificationBody', () => {
  const message = (role: 'user' | 'assistant', content: string) => ({ id: `msg_${content}`, role, content, createdAt: '2026-01-01T00:00:00.000Z' });

  it('reports the pending question for a turn waiting on the user', () => {
    expect(chatTurnNotificationBody({ messages: [message('user', '继续')], pendingQuestion: { id: 'q1', question: '要用哪个目录？', options: [], createdAt: '' }, error: null, errorCode: null }, 'waiting_for_input')).toBe('要用哪个目录？');
  });

  it('reports the failure reason for a failed turn, falling back to its code', () => {
    expect(chatTurnNotificationBody({ messages: [], pendingQuestion: null, error: 'Provider 请求失败', errorCode: 'provider' }, 'failed')).toBe('Provider 请求失败');
    expect(chatTurnNotificationBody({ messages: [], pendingQuestion: null, error: null, errorCode: 'provider' }, 'failed')).toBe('provider');
  });

  it('reports the latest spoken reply for a completed turn', () => {
    expect(chatTurnNotificationBody({ messages: [message('user', '改一下首页'), message('assistant', '已经改好了')], pendingQuestion: null, error: null, errorCode: null }, 'completed')).toBe('已经改好了');
  });

  it('falls back to the request when the completed turn spoke no reply', () => {
    expect(chatTurnNotificationBody({ messages: [message('user', '改一下首页')], pendingQuestion: null, error: null, errorCode: null }, 'completed')).toBe('改一下首页');
  });
});
