import { describe, expect, it, vi } from 'vitest';
import { addTool, agentLoop, registerAgent, type AgentDefinition, type ModelAdapter, type ModelStep, type Tool } from './index.ts';

const reply = (text: string): ModelStep => ({ message: { role: 'assistant', content: [{ type: 'text', text }] }, toolCalls: [] });
const calls = (...items: Array<[string, string, unknown]>): ModelStep => ({
  message: { role: 'assistant', content: items.map(([id, name, input]) => ({ type: 'tool-call' as const, toolCallId: id, toolName: name, input })) },
  toolCalls: items.map(([id, name, input]) => ({ id, name, input })),
});
const scripted = (...steps: ModelStep[]): ModelAdapter & { step: ReturnType<typeof vi.fn> } => ({
  step: vi.fn(async () => {
    const step = steps.shift();
    if (!step) throw new Error('Unexpected model step.');
    return step;
  }),
});
const add: Tool = {
  name: 'add', description: 'Add.', inputSchema: { type: 'object' },
  execute: vi.fn(async (input) => Number(input.a) + Number(input.b)),
};

function definition(model: ModelAdapter, overrides: Partial<AgentDefinition<{ seen: string[] }, string>['hooks']> = {}): AgentDefinition<{ seen: string[] }, string> {
  return {
    name: 'test',
    state: () => ({ seen: [] }),
    loop: agentLoop(model, { maxSteps: 3 }),
    hooks: {
      onAgentRegister: [{ name: 'prompt', run: ({ assembly }) => { assembly.instructions.push('Base.'); addTool(assembly, add); } }],
      onTurnStart: [{ name: 'messages', run: (ctx) => { ctx.instructions += '\nDynamic.'; ctx.messages.push({ role: 'user', content: ctx.input }); } }],
      beforeToolCall: [],
      afterToolCall: [],
      onTurnEnd: [{ name: 'record', run: ({ assembly, outcome }) => { assembly.state.seen.push(outcome.reply); } }],
      ...overrides,
    },
  };
}

describe('shared Agent Runtime', () => {
  it('assembles on register and runs onTurnStart → loop → onTurnEnd', async () => {
    const model = scripted(calls(['c1', 'add', { a: 2, b: 3 }]), reply('5'));
    const agent = await registerAgent(definition(model));
    expect(agent.assembly.instructions).toEqual(['Base.']);
    const outcome = await agent.turn('Add 2 and 3.');
    expect(outcome.reply).toBe('5');
    expect(agent.assembly.state.seen).toEqual(['5']);
    const first = model.step.mock.calls[0][0];
    expect(first.instructions).toBe('Base.\nDynamic.');
    expect(first.tools).toEqual([{ name: 'add', description: 'Add.', inputSchema: { type: 'object' } }]);
    expect(outcome.messages[1]).toEqual({ role: 'tool', toolCallId: 'c1', toolName: 'add', content: '5', isError: false });
  });

  it('returns beforeToolCall rejections and unknown tools to the model instead of executing', async () => {
    vi.mocked(add.execute).mockClear();
    const model = scripted(calls(['c1', 'add', {}], ['c2', 'nope', {}]), reply('ok'));
    const agent = await registerAgent(definition(model, {
      beforeToolCall: [{ name: 'check', run: (ctx) => { if (!('a' in (ctx.call.input as object))) ctx.reject('Missing a.'); } }],
    }));
    const outcome = await agent.turn('go');
    expect(add.execute).not.toHaveBeenCalled();
    expect(outcome.messages.slice(1, 3)).toEqual([
      { role: 'tool', toolCallId: 'c1', toolName: 'add', content: 'Missing a.', isError: true },
      { role: 'tool', toolCallId: 'c2', toolName: 'nope', content: 'Tool "nope" is not available.', isError: true },
    ]);
  });

  it('writes tool errors back through afterToolCall', async () => {
    const failing: Tool = { name: 'fail', description: '', inputSchema: {}, execute: async () => { throw new Error('boom'); } };
    const model = scripted(calls(['c1', 'fail', {}]), reply('handled'));
    const def = definition(model, {
      afterToolCall: [{ name: 'tag', run: (ctx) => { ctx.message.content = `[${ctx.call.id}] ${ctx.message.content}`; } }],
    });
    def.hooks = { ...def.hooks, onAgentRegister: [{ name: 'tools', run: ({ assembly }) => addTool(assembly, failing) }] };
    const outcome = await (await registerAgent(def)).turn('go');
    expect(outcome.messages[1]).toMatchObject({ content: '[c1] boom', isError: true });
    expect(model.step.mock.calls[1][0].messages.at(-1)).toMatchObject({ role: 'tool', isError: true });
  });

  it('disables tools on the last allowed step', async () => {
    const model = scripted(calls(['a', 'add', { a: 1, b: 1 }]), calls(['b', 'add', { a: 1, b: 1 }]), calls(['c', 'add', { a: 1, b: 1 }]), reply('stop'));
    const outcome = await (await registerAgent(definition(model))).turn('loop');
    expect(outcome.reply).toBe('stop');
    expect(model.step.mock.calls.map(([request]) => request.toolsDisabled)).toEqual([false, false, false, true]);
  });
});
