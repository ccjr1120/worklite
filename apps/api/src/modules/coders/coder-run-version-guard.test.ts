import { describe, expect, it, vi } from 'vitest';
import { AgentTeamRuntimeService } from './coder-runtime.service';

function runtimeFor(targetRole = 'router') {
  return Object.assign(Object.create(AgentTeamRuntimeService.prototype), {
    getRun: vi.fn().mockResolvedValue({ id: 'run', groupContext: { targetRole } }),
  }) as AgentTeamRuntimeService;
}

describe('Router Run guard', () => {
  it('allows controls only on Router-coordinated Runs', async () => {
    await expect(runtimeFor().assertRouterRun('run')).resolves.toBeUndefined();
    await expect(runtimeFor('planner').assertRouterRun('run')).rejects.toThrow('available only for Router-coordinated Runs');
  });

  it('rejects answers and operation recovery for non-Router Runs before touching inputs', async () => {
    const runtime = runtimeFor('planner');
    await expect(runtime.answer('run', {} as never)).rejects.toThrow('available only for Router-coordinated Runs');
    await expect(runtime.recover('run', {} as never)).rejects.toThrow('available only for Router-coordinated Runs');
  });
});
