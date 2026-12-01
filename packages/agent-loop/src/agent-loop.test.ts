import { describe, expect, it, vi } from 'vitest';
import { AgentLoop, AgentLoopError, type LoopMessage, type LoopTool, type ModelAdapter, type ModelStep } from './index.ts';

const user = (content = 'Add two numbers.'): LoopMessage[] => [{ role: 'user', content }];
const final = (text = 'Done'): ModelStep => ({ text, toolCalls: [] });
const call = (id = 'sum', input = '[2,3]', name = 'add') => ({ id, name, input });
const batch = (...calls: ReturnType<typeof call>[]): ModelStep => ({ text: '', toolCalls: calls });
const scripted = (...steps: ModelStep[]): ModelAdapter => ({ generate: vi.fn(async () => {
  const step = steps.shift();
  if (!step) throw new Error('Unexpected model call.');
  return step;
}) });
const add = (): LoopTool => ({
  name: 'add', description: 'Add two numbers.',
  inputSchema: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
  parseInput(input) {
    if (!Array.isArray(input) || input.length !== 2 || input.some((item) => typeof item !== 'number')) throw new Error('Expected two numbers.');
    return input;
  },
  execute: vi.fn(async (input) => (input as number[])[0] + (input as number[])[1]),
});

describe('standalone AgentLoop', () => {
  it('feeds paired tool results into the next model step and returns only new messages', async () => {
    const model = scripted(batch(call()), final('5'));
    const input = user();
    const loop = new AgentLoop({ instructions: 'Calculate.', tools: [add()] }, model);
    const result = await loop.run(input);
    expect(input).toEqual(user());
    expect(result).toEqual({ reply: '5', messages: [
      { role: 'assistant', content: '', toolCalls: [call()] },
      { role: 'tool', content: '5', toolCallId: 'sum', toolName: 'add' },
      { role: 'assistant', content: '5' },
    ] });
    expect(model.generate).toHaveBeenNthCalledWith(2, expect.objectContaining({ messages: [...input, ...result.messages.slice(0, 2)] }));
    const request = vi.mocked(model.generate).mock.calls[0][0];
    expect(request.tools[0]).toEqual({ name: 'add', description: 'Add two numbers.', inputSchema: add().inputSchema });
    expect(request.tools[0]).not.toHaveProperty('execute');
    expect(request.tools[0]).not.toHaveProperty('parseInput');
  });

  it.each([
    ['unknown tool', batch(call('one'), call('two', '[]', 'shell')), 'tool_not_allowed'],
    ['invalid JSON', batch(call('one'), call('two', '{')), 'invalid_tool_input'],
    ['invalid arguments', batch(call('one'), call('two', '[2,"3"]')), 'invalid_tool_input'],
    ['duplicate IDs', batch(call('one'), call('one')), 'invalid_model_response'],
  ])('rejects an entire %s batch before any side effects', async (_name, step, code) => {
    const tool = add();
    const model = scripted(step as ModelStep);
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, model).run(user())).rejects.toMatchObject({ code });
    expect(tool.execute).not.toHaveBeenCalled();
    expect(model.generate).toHaveBeenCalledTimes(1);
  });

  it('rejects IDs already present in history', async () => {
    const tool = add();
    const history: LoopMessage[] = [
      { role: 'assistant', content: '', toolCalls: [call()] },
      { role: 'tool', content: '5', toolName: 'add', toolCallId: 'sum' },
      ...user(),
    ];
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, scripted(batch(call()))).run(history)).rejects.toMatchObject({ code: 'invalid_model_response' });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it('executes a valid batch sequentially and supplies all results to the model', async () => {
    const order: string[] = [];
    const tool = add();
    tool.execute = async (input) => {
      order.push(`start:${String(input)}`);
      await Promise.resolve();
      order.push(`end:${String(input)}`);
      return input;
    };
    const model = scripted(batch(call('first'), call('second', '[4,5]')), final());
    const result = await new AgentLoop({ instructions: '', tools: [tool] }, model).run(user());
    expect(order).toEqual(['start:2,3', 'end:2,3', 'start:4,5', 'end:4,5']);
    expect(result.messages.filter((message) => message.role === 'tool').map((message) => message.toolCallId)).toEqual(['first', 'second']);
  });

  it('bounds model steps and rejects oversized batches before executing tools', async () => {
    const tool = add();
    const model = scripted(batch(call()));
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, model, { maxSteps: 1 }).run(user())).rejects.toMatchObject({ code: 'loop_limit' });
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(tool.execute).toHaveBeenCalledTimes(1);
    vi.mocked(tool.execute).mockClear();
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, scripted(batch(call('a'), call('b'))), { maxToolCallsPerStep: 1 }).run(user())).rejects.toMatchObject({ code: 'loop_limit' });
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each([null, { text: 1, toolCalls: [] }, { text: '', toolCalls: [null] }, batch(call('')), final(' ')])('rejects malformed or empty model output: %j', async (step) => {
    const model: ModelAdapter = { generate: async () => step as ModelStep };
    await expect(new AgentLoop({ instructions: '', tools: [] }, model).run(user())).rejects.toBeInstanceOf(AgentLoopError);
  });

  it('does not retry model or tool failures or execute later tools after failure', async () => {
    const providerFailure = new Error('provider down');
    const model = { generate: vi.fn(async () => { throw providerFailure; }) };
    await expect(new AgentLoop({ instructions: '', tools: [] }, model).run(user())).rejects.toMatchObject({ code: 'model_failure', cause: providerFailure });
    expect(model.generate).toHaveBeenCalledTimes(1);
    const tool = add();
    tool.execute = vi.fn(async () => { throw new Error('failed after effect'); });
    const toolModel = scripted(batch(call('a'), call('b')));
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, toolModel).run(user())).rejects.toMatchObject({ code: 'tool_failure' });
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(toolModel.generate).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, BigInt(1)])('rejects tool output that cannot be encoded as JSON: %s', async (output) => {
    const tool = add();
    tool.execute = async () => output;
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, scripted(batch(call()))).run(user())).rejects.toMatchObject({ code: 'tool_failure' });
  });

  it('forwards cancellation and starts no model/tool work after cancellation', async () => {
    const controller = new AbortController();
    const reason = new Error('stopped');
    controller.abort(reason);
    const model = scripted(final());
    await expect(new AgentLoop({ instructions: '', tools: [] }, model).run(user(), { signal: controller.signal })).rejects.toBe(reason);
    expect(model.generate).not.toHaveBeenCalled();

    const duringModel = new AbortController();
    const tool = add();
    const cancellingModel: ModelAdapter = { generate: async ({ signal }) => {
      expect(signal).toBe(duringModel.signal);
      duringModel.abort(reason);
      return batch(call());
    } };
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, cancellingModel).run(user(), { signal: duringModel.signal })).rejects.toBe(reason);
    expect(tool.execute).not.toHaveBeenCalled();

    const duringTool = new AbortController();
    tool.execute = vi.fn(async (_input, { signal }) => { expect(signal).toBe(duringTool.signal); duringTool.abort(reason); return 5; });
    await expect(new AgentLoop({ instructions: '', tools: [tool] }, scripted(batch(call('a'), call('b')))).run(user(), { signal: duringTool.signal })).rejects.toBe(reason);
    expect(tool.execute).toHaveBeenCalledTimes(1);
  });

  it('isolates overlapping runs, repeated runs and adapter mutations', async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const model: ModelAdapter = { generate: async ({ messages, tools }) => {
      const first = messages[0].content;
      if (messages.at(-1)?.role === 'tool') return final(first);
      if (first === 'slow') await ready;
      else release();
      (messages as LoopMessage[]).push({ role: 'assistant', content: 'adapter mutation' });
      tools[0].inputSchema.mutated = true;
      return batch(call());
    } };
    const definition = { instructions: '', tools: [add()] };
    const loop = new AgentLoop(definition, model);
    const slowInput = user('slow');
    const fastInput = user('fast');
    const [slow, fast] = await Promise.all([loop.run(slowInput), loop.run(fastInput)]);
    expect(slow.reply).toBe('slow');
    expect(fast.reply).toBe('fast');
    expect(slow.messages).toHaveLength(3);
    expect(fast.messages).toHaveLength(3);
    expect(slowInput).toEqual(user('slow'));
    expect(fastInput).toEqual(user('fast'));
    expect(definition.tools[0].inputSchema).not.toHaveProperty('mutated');
    expect((await loop.run(user('again'))).reply).toBe('again');
  });

  it('rejects invalid limits and ambiguous tool definitions', () => {
    for (const maxSteps of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => new AgentLoop({ instructions: '', tools: [] }, scripted(), { maxSteps })).toThrow(AgentLoopError);
    }
    expect(() => new AgentLoop({ instructions: '', tools: [add(), add()] }, scripted())).toThrow(AgentLoopError);
  });
});
