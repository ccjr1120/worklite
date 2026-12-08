import { describe, expect, it } from 'vitest';
import { checkConfigModels, configModelIds } from './config-models';

const available = ['cc-hub/claude/claude-sonnet-5-5', 'pp-sub-cc/claude-sonnet-5-5', 'pp-sub-cc/deepseek-v4.1-flash'];

describe('config model checks', () => {
  it('reads model ids from model.json and AGENT.md front matter', () => {
    expect(configModelIds('/a/chat-agent/model.json', '{"model": ["x/y", " z/w "]}')).toEqual(['x/y', 'z/w']);
    expect(configModelIds('/a/sub/AGENT.md', '---\nengine: claude\nmodel: "cc-hub/claude/claude-sonnet-5-5"\n---\nbody model: no')).toEqual(['cc-hub/claude/claude-sonnet-5-5']);
    expect(configModelIds('/a/sub/AGENT.md', '---\nengine: codex\n---\n')).toEqual([]);
    expect(configModelIds('/a/prompts/00-identity.md', 'model: x/y')).toEqual([]);
  });

  it('rejects unknown ids and suggests full public ids', () => {
    expect(() => checkConfigModels(['pp-sub-cc/deepseek-v4.1-flash'], available)).not.toThrow();
    expect(() => checkConfigModels(['cc-hub/claude-sonnet-5-5'], available))
      .toThrow('cc-hub/claude/claude-sonnet-5-5、pp-sub-cc/claude-sonnet-5-5');
  });
});
