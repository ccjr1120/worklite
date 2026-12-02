import type { StoredAgentModelMessage as Message } from '@worklite/db';

// rex-hub's recent-history budget applies to previous turns. The active turn is separate.
const HISTORY_TURNS = 30;
const HISTORY_MESSAGES = 60;
const HISTORY_BYTES = 260_000;
// A trim keeps at most this share of each budget, so the window then grows for many turns
// before the next trim instead of sliding (and rewriting the cached prefix) on every turn.
const TRIMMED_SHARE = 0.5;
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

type Projection = { messages: Message[]; count: number; size: number };

function measured(messages: Message[]): Projection {
  return { messages, count: messages.length, size: messages.reduce((total, message) => total + bytes(message) + 1, 0) };
}

/**
 * Past turns for the next request, followed by the active turn.
 *
 * The result only ever grows by appending, except at a trim: when the past turns exceed the
 * budget, every retained turn is compacted and the oldest are dropped down to a fraction of the
 * budget in one step. Between trims, finished turns stay exactly as they were sent, so the
 * provider's prompt cache keeps matching the whole earlier prefix. The window is replayed from the
 * first turn on each call, so the same history always yields the same cut without stored state.
 */
export function recentChatHistory(
  messages: readonly Message[], activeStart: number,
  project: (message: Message, compacted: boolean) => Message[],
): Message[] {
  const starts = [0];
  for (let index = 1; index < activeStart; index++) {
    const message = messages[index]!;
    if (message.role === 'user' && !message.steering) starts.push(index);
  }
  const turns = activeStart > 0 ? starts.map((start, index) => messages.slice(start, starts[index + 1] ?? activeStart)) : [];
  const verbatim = turns.map((turn) => measured(turn.flatMap((message) => project(message, false))));
  const compacted = turns.map((turn) => measured(compactPastTurn(turn.flatMap((message) => project(message, true)))));

  let from = 0;
  let compactedUntil = 0;
  const fits = (last: number, share: number) => {
    let turnCount = 0, count = 0, size = 1;
    for (let index = from; index <= last; index++) {
      const turn = index < compactedUntil ? compacted[index]! : verbatim[index]!;
      if (!turn.count) continue;
      turnCount++;
      count += turn.count;
      size += turn.size;
    }
    return turnCount <= HISTORY_TURNS * share && count <= HISTORY_MESSAGES * share && size <= HISTORY_BYTES * share;
  };
  for (let index = 0; index < turns.length; index++) {
    if (fits(index, 1)) continue;
    compactedUntil = index + 1;
    while (from <= index && !fits(index, TRIMMED_SHARE)) from++;
  }
  const past = turns.flatMap((_, index) => index < from ? [] : (index < compactedUntil ? compacted[index]! : verbatim[index]!).messages);
  return [...past, ...messages.slice(activeStart).flatMap((message) => project(message, false))];
}
