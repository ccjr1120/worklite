import { describe, expect, it } from 'vitest';
import { agentInvocationDisplays } from './agent-invocation-display';

describe('Chat Agent invocation mentions', () => {
  it.each(['running', 'waiting_for_input', 'completed', 'failed', 'cancelled'] as const)('reads the actual %s background execution independently of the launch receipt', (status) => {
    const calls = [{ id: 'dispatch', mcpToolName: 'run_agent', input: { agentId: 'agent', __agentName: 'qcoder', __backgroundExecutionId: 'background', __agentInvocationId: 'air_run' }, createdAt: new Date() }];
    expect(agentInvocationDisplays(calls, [], [], [{ id: 'background', status, phase: 'model' }]).get('dispatch')?.status).toBe(status);
  });

  it.each(['paused', 'waiting_for_input', 'completed', 'failed', 'cancelled'] as const)('retains the recorded %s state of historical inline invocations', (status) => {
    const calls = [{ id: 'dispatch', mcpToolName: 'run_agent', input: { agentId: 'agent', __agentInvocationId: 'air_old' }, createdAt: new Date() }];
    const rows = [{ id: 'air_old', metadata: { agentId: 'agent', agentName: 'qcoder', status } }];
    expect(agentInvocationDisplays(calls, rows, []).get('dispatch')?.status).toBe(status);
  });

  it.each(['failed', 'cancelled'] as const)('settles stale historical invocations when their owning execution is %s', (status) => {
    const calls = [{ id: 'dispatch', mcpToolName: 'run_agent', input: { agentId: 'agent', __agentInvocationId: 'air_old' }, createdAt: new Date() }];
    const rows = [{ id: 'air_old', metadata: { agentId: 'agent', agentName: 'qcoder', status: 'running' } }];
    expect(agentInvocationDisplays(calls, rows, [], [], status).get('dispatch')?.status).toBe(status);
  });

  it('uses the background execution state instead of the completed launch tool state', () => {
    const calls = [{ id: 'dispatch', mcpToolName: 'run_agent', input: { agentId: 'agent', task: '修复任务卡片', __agentName: 'qcoder', __backgroundExecutionId: 'background', __agentInvocationId: 'air_run' }, createdAt: new Date() }];
    const backgrounds = [{ id: 'background', status: 'running' as const, phase: 'skill' as const }];
    expect(agentInvocationDisplays(calls, [], [], backgrounds).get('dispatch')).toMatchObject({ task: '修复任务卡片', status: 'running', phase: 'skill' });
    expect(agentInvocationDisplays(calls, [], [], [{ ...backgrounds[0]!, status: 'completed' }]).get('dispatch')?.status).toBe('completed');
  });

  it('links a background launch to its independent run before a result is available', () => {
    const calls = [{ id: 'dispatch', mcpToolName: 'run_agent', input: { agentId: 'agent', __agentName: 'qcoder', __backgroundExecutionId: 'aex_background', __agentInvocationId: 'air_background' }, createdAt: new Date() }];
    expect(agentInvocationDisplays(calls, [], []).get('dispatch')).toEqual({ agentId: 'agent', agentName: 'qcoder', runId: 'air_background', executionId: 'aex_background', task: '' });
  });

  const call = { id: 'call', mcpToolName: 'run_agent', input: { agentId: 'agent' }, createdAt: new Date('2026-11-04T00:00:00Z') };
  it('prefers the explicit binding and keeps the original Agent name after rename', () => {
    const rows = [{ id: 'bound', metadata: { agentId: 'agent', agentName: 'Original' } }];
    const result = agentInvocationDisplays([{ ...call, input: { agentId: 'agent', __agentInvocationId: 'bound' } }], rows, [{ id: 'agent', name: 'Renamed' }]);
    expect(result.get('call')).toEqual({ agentId: 'agent', agentName: 'Original', runId: 'bound', task: '' });
  });
});


it('exposes recorded tool activity and finish time while background state remains authoritative', () => {
  const call = { id: 'call', mcpToolName: 'run_agent', input: { agentId: 'agent', __agentInvocationId: 'run', __agentName: 'Coder', __backgroundExecutionId: 'background' }, createdAt: new Date() };
  const rows = [{ id: 'run', metadata: { agentId: 'agent', currentActivity: { phase: 'tool', toolName: 'read src/main.ts' }, finishedAt: '2026-11-17T00:00:00Z' } }];
  const backgrounds = [{ id: 'background', status: 'running' as const, phase: 'skill' as const }];
  expect(agentInvocationDisplays([call], rows, [], backgrounds).get('call')).toMatchObject({ currentActivity: { phase: 'tool', toolName: 'read src/main.ts' }, finishedAt: '2026-11-17T00:00:00Z' });
  expect(agentInvocationDisplays([call], rows, [], [{ ...backgrounds[0]!, currentActivity: { phase: 'tool', toolName: 'exec_command' } }]).get('call')?.currentActivity?.toolName).toBe('exec_command');
});
