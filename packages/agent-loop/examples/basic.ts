import { AgentLoop, type LoopTool } from '../src/index.ts';

const add: LoopTool = {
  name: 'add', description: 'Add two numbers.',
  inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
  parseInput(input) {
    const value = input as { a?: unknown; b?: unknown } | null;
    if (!value || typeof value.a !== 'number' || typeof value.b !== 'number' || Object.keys(value).some((key) => key !== 'a' && key !== 'b')) throw new Error('Expected numbers a and b.');
    return value;
  },
  async execute(input) {
    const { a, b } = input as { a: number; b: number };
    return a + b;
  },
};

// Deterministic model adapter: no provider, credentials or network are needed.
const loop = new AgentLoop({ instructions: 'Use add to calculate the answer.', tools: [add] }, {
  async generate({ messages }) {
    const last = messages.at(-1);
    return last?.role === 'tool'
      ? { text: `2 + 3 = ${last.content}`, toolCalls: [] }
      : { text: '', toolCalls: [{ id: 'sum', name: 'add', input: '{"a":2,"b":3}' }] };
  },
});

console.log(JSON.stringify(await loop.run([{ role: 'user', content: 'Add 2 and 3.' }]), null, 2));
