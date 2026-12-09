import { describe, expect, it, vi } from 'vitest';
import type { RunTrace } from '../../infrastructure/run-recorder';
import type { EngineRequest } from '../engines/engine.types';
import type { EnginesService } from '../engines/engines.service';
import { INVESTIGATE_REPORT_LIMIT, investigate } from './investigate';

const run = async (reply: string, uses: string[] = []) => {
  const engineActivity = vi.fn();
  const verdicts: Array<string | undefined> = [];
  const engines = {
    run: async (request: EngineRequest) => {
      for (const tool of uses) verdicts.push(await request.checkToolUse({ tool, paths: [], input: {} }));
      await request.onActivity?.({ phase: 'message', text: 'looking' });
      return reply;
    },
  } as EnginesService;
  const result = await investigate(engines, { question: 'q', workingDirectory: '/tmp', model: 'm', conversationId: 'c', signal: new AbortController().signal, trace: { engineActivity } as unknown as RunTrace });
  return { result, verdicts, engineActivity };
};

describe('investigate', () => {
  it('allows only read tools', async () => {
    const { verdicts } = await run('ok', ['Read', 'Grep', 'Bash', 'Edit']);
    expect(verdicts.map(Boolean)).toEqual([false, false, true, true]);
  });

  it('records what the investigator does through the trace', async () => {
    const { engineActivity } = await run('ok');
    expect(engineActivity).toHaveBeenCalledWith({ phase: 'message', text: 'looking' });
  });

  it('caps the conclusion', async () => {
    const { result } = await run('x'.repeat(INVESTIGATE_REPORT_LIMIT + 500));
    expect(result.conclusion.length).toBeLessThan(INVESTIGATE_REPORT_LIMIT + 20);
  });
});
