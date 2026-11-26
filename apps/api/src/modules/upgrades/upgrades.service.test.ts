import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { UpgradesService } from './upgrades.service';

const JOB_ID = 'upgrade_abc123';

function stateDirectory(phase: string): string {
  const base = join(process.cwd(), '.data');
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, 'worklite-upgrades-test-'));
  writeFileSync(join(directory, 'current.json'), JSON.stringify({ projectRoot: '/tmp/worklite' }));
  mkdirSync(join(directory, 'upgrades'));
  writeFileSync(join(directory, 'upgrades', `${JOB_ID}.json`), JSON.stringify({
    id: JOB_ID, phase, releaseHash: 'abc123', releaseDirectory: '/tmp/worklite-release', summary: 'test',
    workspaceId: 'workspace_personal', submissionId: 'sub', executionId: 'exec', token: 'tok',
    pausedTeams: [], pausedWorkflows: [], updatedAt: new Date().toISOString(),
  }));
  return directory;
}

describe('UpgradesService.complete', () => {
  let directory = '';

  afterEach(() => {
    delete process.env.WORKLITE_RUNTIME_STATE_DIR;
    delete process.env.WORKLITE_RELEASE_ROOT;
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = '';
  });

  function setup(phase: string, transports: Record<string, unknown>): UpgradesService {
    directory = stateDirectory(phase);
    process.env.WORKLITE_RUNTIME_STATE_DIR = directory;
    process.env.WORKLITE_RELEASE_ROOT = '/tmp/worklite';
    const modules = { get: vi.fn((token: string) => transports[token]) };
    const service = new UpgradesService({} as never, modules as never);
    vi.spyOn(service as unknown as { refreshCli(): Promise<void> }, 'refreshCli').mockResolvedValue();
    return service;
  }

  it('reconnects WeChat after a succeeded upgrade', async () => {
    const wechat = { connect: vi.fn(async () => undefined) };
    const service = setup('succeeded', { WECHAT_UPGRADE_TRANSPORT: wechat });
    await expect(service.complete(JOB_ID)).resolves.toEqual({ connected: true });
    expect(wechat.connect).toHaveBeenCalledOnce();
    expect((service as unknown as { refreshCli(): Promise<void> }).refreshCli).toHaveBeenCalledOnce();
  });

  it('isolates a WeChat reconnect failure from upgrade completion', async () => {
    const wechat = { connect: vi.fn(async () => { throw new Error('ilink unreachable'); }) };
    const service = setup('succeeded', { WECHAT_UPGRADE_TRANSPORT: wechat });
    await expect(service.complete(JOB_ID)).resolves.toEqual({ connected: true });
    expect(wechat.connect).toHaveBeenCalledOnce();
  });
  it('reports CLI failure while preserving the successful deployment and reconnecting channels', async () => {
    const wechat = { connect: vi.fn(async () => undefined) };
    const service = setup('succeeded', { WECHAT_UPGRADE_TRANSPORT: wechat });
    vi.mocked((service as unknown as { refreshCli(): Promise<void> }).refreshCli).mockRejectedValue(new Error('build failed'));
    await expect(service.complete(JOB_ID)).resolves.toEqual({ connected: true });
    expect(service.view(JOB_ID)).toMatchObject({ phase: 'succeeded', error: expect.stringContaining('build failed') });
    expect(wechat.connect).toHaveBeenCalledOnce();
  });

  it.each(['worklite-deployment', 'worklite-platform', 'worklite-agents'])('checks the redeploy owner for %s without launching a deployment', async (skillName) => {
    directory = stateDirectory('succeeded');
    process.env.WORKLITE_RUNTIME_STATE_DIR = directory;
    process.env.WORKLITE_RELEASE_ROOT = '/tmp/worklite';
    const rows = [
      { id: 'execution', status: 'running', displayMessages: [{ id: 'user', role: 'user' }], modelMessages: [{ role: 'user', content: 'redeploy' }, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call' }] }] },
      { id: 'submission', toolCallId: 'call', status: 'running', skillName, scriptPath: 'scripts/redeploy.mjs' },
    ];
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [rows.shift()] }) }) }) };
    const service = new UpgradesService(db as never, {} as never);
    const requireIdle = vi.spyOn(service as unknown as { requireIdle(): void }, 'requireIdle').mockImplementation(() => { throw new Error('Authorized; test stops before deployment'); });
    await expect(service.redeploy({ summary: 'Requested deployment', executionId: 'execution', submissionId: 'submission', userMessageId: 'user' })).rejects.toThrow(skillName === 'worklite-deployment' ? 'Authorized; test stops before deployment' : 'server-bound Chat user request');
    expect(requireIdle).toHaveBeenCalledTimes(skillName === 'worklite-deployment' ? 1 : 0);
  });

});
