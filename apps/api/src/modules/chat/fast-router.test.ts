import { describe, expect, it } from 'vitest';
import { CHOICE_REQUEST, decide, FAST_ROUTER_QUESTIONS, HANDOFF_MIN_CONFIDENCE, readJudgments, routerState, type RouterJudgments } from './fast-router';

const no: RouterJudgments = { coder_task: 0.02, miniprogram_task: 0.02, continues_last_speaker: 0.02, ack_only: 0.02, redeploy_action: 0.02, names_coder: 0.02, names_miniprogram: 0.02 };
const judged = (values: Partial<RouterJudgments>): RouterJudgments => ({ ...no, ...values });

describe('Fast Router decision table', () => {
  it('sends chit-chat and unsettled messages to Chat', () => {
    expect(decide(no, undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
    expect(decide(judged({ coder_task: 0.5 }), undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
    expect(decide(judged({ coder_task: 0.8, miniprogram_task: 0.6 }), undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
  });

  it('sends a clear task to the member it belongs to', () => {
    expect(decide(judged({ coder_task: 0.98 }), undefined)).toEqual(expect.objectContaining({ target: 'coder' }));
    expect(decide(judged({ miniprogram_task: 0.98, coder_task: 0.3 }), undefined)).toEqual(expect.objectContaining({ target: 'miniprogram' }));
  });

  it('lets an explicit name win over the task judgments', () => {
    expect(decide(judged({ names_coder: 0.98, miniprogram_task: 0.98 }), 'chat')).toEqual(expect.objectContaining({ target: 'coder' }));
    expect(decide(judged({ names_miniprogram: 0.95 }), 'coder')).toEqual(expect.objectContaining({ target: 'miniprogram' }));
    expect(decide(judged({ names_coder: 0.9, names_miniprogram: 0.8 }), undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
  });

  it('keeps a follow-up with the member that spoke last, but not with Chat or the user', () => {
    expect(decide(judged({ continues_last_speaker: 0.98 }), 'miniprogram')).toEqual(expect.objectContaining({ target: 'miniprogram' }));
    expect(decide(judged({ continues_last_speaker: 0.98 }), 'chat')).toEqual(expect.objectContaining({ target: 'chat' }));
    expect(decide(judged({ continues_last_speaker: 0.98 }), 'user')).toEqual(expect.objectContaining({ target: 'chat' }));
  });

  it('reports the deciding judgment as the confidence', () => {
    expect(decide(judged({ coder_task: 0.98 }), undefined)).toEqual({ target: 'coder', confidence: 0.98 });
    expect(decide(judged({ names_miniprogram: 0.95 }), 'coder')).toEqual({ target: 'miniprogram', confidence: 0.95 });
    expect(decide(judged({ ack_only: 0.9 }), 'coder')).toEqual({ target: 'chat', confidence: 0.9 });
    expect(decide(judged({ coder_task: 0.5 }), undefined).confidence).toBeCloseTo(0.5);
  });

  it('answers thanks and acknowledgements with Chat, even right after a member spoke', () => {
    expect(decide(judged({ ack_only: 0.95, continues_last_speaker: 0.94 }), 'coder')).toEqual(expect.objectContaining({ target: 'chat' }));
  });
});

describe('Fast Router direct actions', () => {
  it('redeploys on a clear request at or above 0.8, even when the task judgments also fire', () => {
    expect(decide(judged({ redeploy_action: 0.9, coder_task: 0.9 }), undefined)).toEqual({ action: 'redeploy', confidence: 0.9 });
    expect(decide(judged({ redeploy_action: 0.8 }), 'coder')).toEqual({ action: 'redeploy', confidence: 0.8 });
  });

  it('does not act below 0.8, when a member is named, or for thanks', () => {
    expect(decide(judged({ redeploy_action: 0.79 }), undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
    expect(decide(judged({ redeploy_action: 0.95, names_coder: 0.95 }), undefined)).toEqual(expect.objectContaining({ target: 'coder' }));
    expect(decide(judged({ redeploy_action: 0.95, ack_only: 0.9 }), undefined)).toEqual(expect.objectContaining({ target: 'chat' }));
  });
});

describe('Fast Router questions', () => {
  it('counts feature and UI requirements as coder tasks, not only explicit file edits', () => {
    const { instructions, criteria } = FAST_ROUTER_QUESTIONS.coder_task;
    for (const text of [instructions, criteria.true]) expect(text).toMatch(/feature/);
    expect(instructions).toContain('UI');
    expect(criteria.true).toContain('requirement');
  });
});

describe('Fast Router handoff threshold', () => {
  it('hands off to another member at or above 0.8 and asks the user below it', () => {
    expect(HANDOFF_MIN_CONFIDENCE).toBe(0.8);
    expect(decide(judged({ coder_task: 0.8 }), undefined)).toEqual({ target: 'coder', confidence: 0.8 });
    expect(decide(judged({ miniprogram_task: 0.79 }), undefined)).toEqual(expect.objectContaining({ target: 'chat', askUser: true }));
    expect(decide(judged({ coder_task: 0.75 }), undefined)).toEqual(expect.objectContaining({ target: 'chat', askUser: true }));
  });

  it('applies the same threshold to continuing the last speaker', () => {
    expect(decide(judged({ continues_last_speaker: 0.8 }), 'coder')).toEqual({ target: 'coder', confidence: 0.8 });
    expect(decide(judged({ continues_last_speaker: 0.75 }), 'coder')).toEqual(expect.objectContaining({ target: 'chat', askUser: true }));
  });

  it('does not ask for Chat decisions or an unsettled message', () => {
    expect(decide(judged({ ack_only: 0.75 }), 'coder').askUser).toBeUndefined();
    expect(decide(judged({ coder_task: 0.5 }), undefined).askUser).toBeUndefined();
  });

  it('lists both candidates in the prompt', () => {
    expect(CHOICE_REQUEST).toContain('代码助手');
    expect(CHOICE_REQUEST).toContain('小程序助手');
  });
});

describe('Fast Router request', () => {
  it('shortens long earlier messages and keeps the new one whole', () => {
    const long = 'x'.repeat(700);
    const state = routerState([{ from: 'coder', text: long }], long);
    expect(state.recent_messages[0].text).toHaveLength(601);
    expect(state.recent_messages[0].text.endsWith('…')).toBe(true);
    expect(state.new_message).toBe(long);
  });

  it('rejects a missing or out-of-range answer instead of reading it as no', () => {
    const answers = Object.fromEntries(Object.keys(no).map((name) => [name, { type: 'noul', noul: 0.5 }]));
    expect(readJudgments(answers)).toEqual(Object.fromEntries(Object.keys(no).map((name) => [name, 0.5])));
    expect(() => readJudgments({ ...answers, ack_only: undefined })).toThrow('缺少 ack_only');
    expect(() => readJudgments({ ...answers, names_coder: { type: 'noul', noul: 1.5 } })).toThrow('缺少 names_coder');
  });
});
