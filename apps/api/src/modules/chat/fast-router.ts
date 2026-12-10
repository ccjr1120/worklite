import { GROUP_AGENTS, type GroupAgentId } from '@worklite/contracts';
import type { RouterAction } from './fast-router-actions';

/** The provider and model Fast Router asks, as `<provider>/<model>`. */
export const FAST_ROUTER_MODEL = 'jev-desc/jev-latest';

/** How many earlier group messages Fast Router reads. */
export const FAST_ROUTER_CONTEXT = 6;
const MESSAGE_LIMIT = 600;

/** A handoff to another member (not Chat) needs at least this confidence; below it Fast Router asks the user to pick and hands off to no one. */
export const HANDOFF_MIN_CONFIDENCE = 0.8;

export type RouterMessage = { from: 'user' | GroupAgentId; text: string };

/** The judgments Fast Router asks Jev for. Each is one yes/no; `decide` combines them. */
export const FAST_ROUTER_QUESTIONS = {
  coder_task: {
    type: 'noul',
    instructions: 'Does `new_message` ask for a change to a software project, in any wording: fixing, refactoring or investigating code, tests, docs or config, or describing how a feature, page or UI of the product should look, show or behave ("I want X to show Y", "X should be above Y")?',
    criteria: {
      true: 'The user wants project files changed or investigated, or states a requirement for how the product should display or behave, for example fixing a bug, refactoring, adding or improving a feature, adjusting UI layout or displayed fields, or updating docs.',
      false: 'The user is chatting, asking a general question, comparing options or asking about status.',
    },
  },
  miniprogram_task: {
    type: 'noul',
    instructions: 'Does `new_message` ask for something to be done with WeChat mini programs, such as registering an account, publishing, or operating the mini program console?',
    criteria: {
      true: 'The user wants an action on a WeChat mini program or its account.',
      false: 'The message is not about operating a mini program.',
    },
  },
  continues_last_speaker: {
    type: 'noul',
    instructions: 'Is `new_message` a direct reply to, or a continuation of, `recent_messages[-1].text`?',
    criteria: {
      true: 'The message answers the last question, confirms or picks an option, or follows up on it.',
      false: 'The message starts a new topic.',
    },
  },
  ack_only: {
    type: 'noul',
    instructions: 'Is `new_message` only an acknowledgement or thanks, with no request and no answer to a question?',
    criteria: {
      true: 'A short message such as thanks or okay that needs no action.',
      false: 'The message asks for something or answers a question.',
    },
  },
  redeploy_action: {
    type: 'noul',
    instructions: 'Does `new_message` ask to redeploy or restart WorkLite itself, with no other change to be made first?',
    criteria: {
      true: 'The user wants WorkLite deployed again or restarted, for example "redeploy" or "重新部署".',
      false: 'The message is not a request to deploy or restart WorkLite, or asks for code to be changed before deploying.',
    },
  },
  names_coder: {
    type: 'noul',
    instructions: 'Does `new_message` name the code assistant (coder) as the one who should handle it?',
    criteria: { true: 'The user explicitly picks the code assistant.', false: 'The code assistant is not named.' },
  },
  names_miniprogram: {
    type: 'noul',
    instructions: 'Does `new_message` name the mini program assistant as the one who should handle it?',
    criteria: { true: 'The user explicitly picks the mini program assistant.', false: 'The mini program assistant is not named.' },
  },
} as const;

type Judgment = keyof typeof FAST_ROUTER_QUESTIONS;
export type RouterJudgments = Record<Judgment, number>;

/** The request state: the recent group messages with their authors, and the new message. */
export function routerState(recent: readonly RouterMessage[], text: string) {
  return {
    recent_messages: recent.map(({ from, text: body }) => ({ from, text: body.length > MESSAGE_LIMIT ? `${body.slice(0, MESSAGE_LIMIT)}…` : body })),
    new_message: text,
  };
}

/** Reads each question's Noul; any missing or out-of-range answer is an error, never a "no". */
export function readJudgments(answers: Record<string, unknown>): RouterJudgments {
  return Object.fromEntries((Object.keys(FAST_ROUTER_QUESTIONS) as Judgment[]).map((name) => {
    const value = (answers[name] as { noul?: unknown } | undefined)?.noul;
    if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error(`System One 缺少 ${name} 的有效回答。`);
    return [name, value];
  })) as RouterJudgments;
}

/** `x` leads when it is above 0.7 and at least 0.4 ahead of `y`. */
function leader(x: number, y: number): 'x' | 'y' | undefined {
  return x > 0.7 && x - y >= 0.4 ? 'x' : y > 0.7 && y - x >= 0.4 ? 'y' : undefined;
}

/** Fast Router runs this action itself; no member is woken. */
export type ActionDecision = { action: RouterAction; confidence: number; askUser?: never };

export type HandoffDecision = {
  target: GroupAgentId;
  /** The deciding judgment's Noul; for an unsettled message, how sure it is that no member's task. */
  confidence: number;
  askUser?: undefined;
};

/** A handoff to another member was too uncertain: nobody takes the turn, Fast Router asks the user to pick. */
export type AskUserDecision = { askUser: true };

export type RouterDecision = HandoffDecision | ActionDecision | AskUserDecision;

/** The decision table: who receives a message nobody was @-mentioned in. Unsettled cases go to Chat. */
export function decide(judgments: RouterJudgments, lastAuthor: RouterMessage['from'] | undefined): RouterDecision {
  const fallback = 1 - Math.max(judgments.coder_task, judgments.miniprogram_task);
  /** A handoff below HANDOFF_MIN_CONFIDENCE is not made: the user is asked. */
  const handoff = (target: 'coder' | 'miniprogram', confidence: number): HandoffDecision | AskUserDecision =>
    confidence >= HANDOFF_MIN_CONFIDENCE ? { target, confidence } : { askUser: true };
  if (judgments.ack_only > 0.7) return { target: 'chat', confidence: judgments.ack_only };
  const named = leader(judgments.names_coder, judgments.names_miniprogram);
  if (!named && judgments.redeploy_action >= HANDOFF_MIN_CONFIDENCE) return { action: 'redeploy', confidence: judgments.redeploy_action };
  if (named) return named === 'x' ? { target: 'coder', confidence: judgments.names_coder } : { target: 'miniprogram', confidence: judgments.names_miniprogram };
  if (judgments.continues_last_speaker > 0.7 && (lastAuthor === 'coder' || lastAuthor === 'miniprogram')) return handoff(lastAuthor, judgments.continues_last_speaker);
  const task = leader(judgments.coder_task, judgments.miniprogram_task);
  if (task) return task === 'x' ? handoff('coder', judgments.coder_task) : handoff('miniprogram', judgments.miniprogram_task);
  return { target: 'chat', confidence: fallback };
}

/** What Fast Router says in the group when it will not hand off: the candidates and how to choose one. */
export const CHOICE_REQUEST = `我不确定该交给谁。请选择 ${GROUP_AGENTS.coder} 或 ${GROUP_AGENTS.miniprogram}，或用 @ 指定成员。`;
