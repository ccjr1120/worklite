import type { StoredAgentModelMessage as Message } from '@worklite/db';

// rex-hub's recent-history budget applies to previous turns. The active turn is separate.
const HISTORY_TURNS = 30;
const HISTORY_MESSAGES = 60;
const HISTORY_BYTES = 260_000;
const TURN_MESSAGES = 18;
const TURN_BYTES = 32_000;
const REPLY_CHARS = 2_000;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function compactPastTurn(turn: Message[]): Message[] {
  if (turn.length <= TURN_MESSAGES && bytes(turn) <= TURN_BYTES) return turn;

  // Keep the user's instructions and the final answer in their original positions.
  // Drop reasoning from the shortened answer; preserve signed tool exchanges verbatim.
  const selected = new Map<number, Message>();
  for (const [index, message] of turn.entries()) {
    if (message.role === 'user') selected.set(index, message);
  }
  const last = turn.at(-1);
  if (last?.role === 'assistant' && !last.content.some((part) => part.type === 'tool-call')) {
    const text = last.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
    const reply = text.length > REPLY_CHARS ? text.slice(0, REPLY_CHARS - 1).replace(/\p{Surrogate}$/u, '') + '…' : text;
    if (reply) selected.set(turn.length - 1, { role: 'assistant', content: [{ type: 'text', text: reply }] });
  }

  let size = bytes([...selected.values()]);
  for (let i = turn.length - 1; i > 0; i--) {
    const result = turn[i]!;
    const call = turn[i - 1]!;
    // DB normalization pairs one assistant message with the results of its entire parallel batch.
    if (result.role !== 'tool' || call.role !== 'assistant') continue;
    if (selected.size + 2 > TURN_MESSAGES) break;
    const added = bytes(call) + bytes(result) + 2;
    if (size + added > TURN_BYTES) continue;
    selected.set(i - 1, call);
    selected.set(i, result);
    size += added;
  }
  return turn.flatMap((_, i) => selected.get(i) ?? []);
}

export function recentChatHistory(
  messages: readonly Message[], activeStart: number,
  project: (message: Message, historical: boolean) => Message[],
): Message[] {
  const turns: Message[][] = [];
  let count = 0;
  // Account for the opening bracket, then each serialized message and its separator.
  let size = 1;
  let end = activeStart;
  while (end > 0 && turns.length < HISTORY_TURNS) {
    let start = end - 1;
    while (start > 0) {
      const message = messages[start]!;
      if (message.role === 'user' && !message.steering) break;
      start--;
    }
    const turn = compactPastTurn(messages.slice(start, end).flatMap((message) => project(message, true)));
    const added = turn.length ? bytes(turn) - 1 : 0;
    if (count + turn.length > HISTORY_MESSAGES || size + added > HISTORY_BYTES) break;
    turns.push(turn);
    count += turn.length;
    size += added;
    end = start;
  }
  return [...turns.reverse().flat(), ...messages.slice(activeStart).flatMap((message) => project(message, false))];
}
