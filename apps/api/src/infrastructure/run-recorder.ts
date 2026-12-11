import { stripVTControlCharacters } from 'node:util';
import type { AfterToolCall, BeforeToolCall, ModelAdapter, Mount } from '@worklite/agent-runtime';
import type { AgentRun, AgentRunDetail, AgentRunStatus, AgentRunStep, AgentRunStepKind, GroupAgentId } from '@worklite/contracts';

const LIMIT = 240;

/** A one-line summary of at most 240 characters; steps keep summaries, never full content. */
export function summarize(value: unknown, limit = LIMIT): string | null {
  if (value == null) return null;
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const text = stripVTControlCharacters(raw).replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…` : text || null;
}

export function redactToolInput(name: string, input: unknown): unknown {
  if (name !== 'ego_browser' || input == null) return input;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return '[redacted]'; }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '[redacted]';
  const safe: Record<string, unknown> = { ...input };
  if ('value' in safe) safe.value = '[redacted]';
  if ('url' in safe) {
    const url = typeof safe.url === 'string' && URL.canParse(safe.url) ? new URL(safe.url) : undefined;
    safe.url = url && ['https:', 'http:'].includes(url.protocol) ? url.origin + url.pathname : '[redacted]';
  }
  return safe;
}

export type FinalRunStatus = Exclude<AgentRunStatus, 'running'>;

/** Where Agent runs and their steps are written and read. */
export interface RunRecorder {
  startRun(run: { id: string; conversationId: string; agent: GroupAgentId; triggerMessageId: string }): AgentRun;
  /** Ends the run and closes its steps that are still running with the same outcome. */
  finishRun(runId: string, status: FinalRunStatus, error?: string): AgentRun;
  /** Marks every run left `running` as `interrupted` and returns them. */
  interruptRunning(): AgentRun[];
  startStep(runId: string, step: { parentStepId?: string; kind: AgentRunStepKind; name: string; input?: unknown }): AgentRunStep;
  finishStep(stepId: string, result: { status: FinalRunStatus; output?: unknown }): AgentRunStep;
  /** A step that is already done, such as the text a model said. */
  recordStep(runId: string, step: { parentStepId?: string; kind: AgentRunStepKind; name: string; status: FinalRunStatus; input?: unknown; output?: unknown }): AgentRunStep;
  setTotalTokens(stepId: string, totalTokens: number): void;
  listRuns(conversationId: string): AgentRun[];
  getRun(conversationId: string, runId: string): AgentRunDetail;
}

/** Tools that launch another Agent; the steps of that Agent are recorded under the launching step. */
const SUB_AGENT_TOOLS = new Set(['run_sub_agent', 'investigate']);

/** What an engine reports about its own loop, as far as recording needs it. */
type ActivityLike = {
  phase: string;
  usage?: { totalTokens: number | null };
  itemId?: string;
  tool?: string;
  input?: string;
  output?: string;
  text?: string;
  status?: 'completed' | 'failed';
};

/**
 * One run's recording handle, scoped to the steps of a single Agent. A sub-Agent gets `child(callKey)`,
 * which records under the step that launched it.
 */
export class RunTrace {
  private readonly steps = new Map<string, string>();

  constructor(private readonly recorder: RunRecorder, readonly runId: string, private readonly parentStepId?: string) {}

  /** A trace whose steps nest under the step recorded for `callKey`. */
  child(callKey: string): RunTrace {
    const parent = this.steps.get(callKey);
    if (!parent) throw new Error(`No recorded step for call ${callKey}.`);
    return new RunTrace(this.recorder, this.runId, parent);
  }

  message(text: string): void {
    if (!text.trim()) return;
    this.recorder.recordStep(this.runId, { parentStepId: this.parentStepId, kind: 'message', name: 'message', status: 'completed', output: text });
  }

  toolStarted(key: string, name: string, input: unknown): void {
    const step = this.recorder.startStep(this.runId, { parentStepId: this.parentStepId, ...describe(name, input), input: redactToolInput(name, input) });
    this.steps.set(key, step.id);
  }

  toolFinished(key: string, name: string, input: unknown, result: { isError: boolean; content: string }): void {
    const status = result.isError ? 'failed' : 'completed';
    const id = this.steps.get(key);
    if (id) {
      this.recorder.finishStep(id, { status, output: result.content });
      return;
    }
    // Never started: rejected before it ran, or an engine that only reports completion.
    const step = this.recorder.recordStep(this.runId, { parentStepId: this.parentStepId, ...describe(name, input), status, input: redactToolInput(name, input), output: result.content });
    this.steps.set(key, step.id);
  }

  /** Records the text of every model step as a message step. */
  model(adapter: ModelAdapter): ModelAdapter {
    let totalTokens = 0;
    return {
      step: async (request) => {
        const call = this.recorder.startStep(this.runId, { parentStepId: this.parentStepId, kind: 'model', name: '模型调用' });
        let step;
        try {
          step = await adapter.step(request);
        } catch (error) {
          this.recorder.finishStep(call.id, { status: request.signal?.aborted ? 'cancelled' : 'failed' });
          throw error;
        }
        this.recorder.finishStep(call.id, { status: 'completed' });
        if (this.parentStepId && step.totalTokens != null) {
          totalTokens += step.totalTokens;
          this.recorder.setTotalTokens(this.parentStepId, totalTokens);
        }
        this.message(step.message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'));
        return step;
      },
    };
  }

  /** Records one observation from an engine's own loop. */
  engineActivity(activity: ActivityLike): void {
    const { phase, itemId, tool = 'tool' } = activity;
    if (phase === 'usage' && this.parentStepId && activity.usage?.totalTokens != null) {
      this.recorder.setTotalTokens(this.parentStepId, activity.usage.totalTokens);
    } else if (phase === 'message' && activity.text) this.message(activity.text);
    else if (phase === 'tool-started' && itemId) this.toolStarted(itemId, tool, activity.input);
    else if (phase === 'tool-completed' && itemId) {
      this.toolFinished(itemId, tool, activity.input, { isError: activity.status === 'failed', content: activity.output ?? '' });
    }
  }
}

function describe(tool: string, input: unknown): { kind: AgentRunStepKind; name: string } {
  if (!SUB_AGENT_TOOLS.has(tool)) return { kind: 'tool', name: tool };
  const agent = tool === 'run_sub_agent' && input && typeof input === 'object' ? (input as { agent?: unknown }).agent : undefined;
  return { kind: 'sub_agent', name: typeof agent === 'string' && agent ? agent : tool };
}

/** Tool-hook mounts for a native Agent Loop: each call becomes a step, opened before it runs and closed with its result. */
export function toolTraceMounts<S, I>(traceOf: (input: I) => RunTrace): {
  before: Mount<BeforeToolCall<S, I>>;
  after: Mount<AfterToolCall<S, I>>;
} {
  return {
    before: { name: '运行记录', run: ({ call, turn }) => traceOf(turn.input).toolStarted(call.id, call.name, call.input) },
    after: { name: '运行记录', run: ({ call, message, turn }) => traceOf(turn.input).toolFinished(call.id, call.name, call.input, message) },
  };
}
