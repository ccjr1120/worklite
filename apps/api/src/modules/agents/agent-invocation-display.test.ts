import { describe, expect, it } from 'vitest';
import { agentInvocationDisplays } from './agent-invocation-display';

const receipt = { agentId: 'agent', agentName: 'Coder', executionId: 'task', runId: 'run', backgroundTaskId: 'task', status: 'running' as const, background: true as const };
const call = { id: 'call', input: { task: 'Fix login' }, dispatchReceipt: receipt };
describe('Agent dispatch rows', () => {
  it('requires an accepted platform receipt and never infers task status from tool completion', () => {
    expect(agentInvocationDisplays([{ ...call, dispatchReceipt: null }], [], []).size).toBe(0);
    expect(agentInvocationDisplays([call], [], []).get('call')).toEqual({ agentId: 'agent', agentName: 'Coder', runId: 'run', executionId: 'task', task: 'Fix login' });
  });

  it.each(['running', 'waiting_for_input', 'completed', 'failed', 'cancelled'] as const)('reads %s and current progress from the task', (status) => {
    const row = agentInvocationDisplays([call], [], [{ id: 'task', status, phase: 'skill', progress: 'Testing' }]).get('call');
    expect(row?.status).toBe(status);
    expect(row?.progress).toBe(status === 'running' ? 'Testing' : undefined);
  });
});
