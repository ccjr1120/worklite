import { describe, expect, it } from 'vitest';
import type { EngineRequest } from '../engines/engine.types';
import type { EnginesService } from '../engines/engines.service';
import { INVESTIGATE_REPORT_LIMIT, investigate } from './investigate';

const run = async (reply: string, uses: string[] = []) => {
  const verdicts: Array<string | undefined> = [];
  const engines = {
    run: async (request: EngineRequest) => {
      for (const tool of uses) verdicts.push(await request.checkToolUse({ tool, paths: [], input: {} }));
      return reply;
    },
  } as EnginesService;
  const result = await investigate(engines, { question: 'q', workingDirectory: '/tmp', model: 'm', conversationId: 'c', signal: new AbortController().signal });
  return { result, verdicts };
};

describe('investigate', () => {
  it('allows only read tools', async () => {
    const { verdicts } = await run('ok', ['Read', 'Grep', 'Bash', 'Edit']);
    expect(verdicts.map(Boolean)).toEqual([false, false, true, true]);
  });

  it('caps the conclusion', async () => {
    const { result } = await run('x'.repeat(INVESTIGATE_REPORT_LIMIT + 500));
    expect(result.conclusion.length).toBeLessThan(INVESTIGATE_REPORT_LIMIT + 20);
  });
});
