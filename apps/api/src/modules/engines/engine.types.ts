import type { GatewayCorrelation } from '@worklite/model-gateway';

export type EngineName = 'codex' | 'claude';
export const ENGINE_NAMES: readonly EngineName[] = ['codex', 'claude'];

/** One observation from the engine's own Agent Loop. */
export type EngineActivity = {
  phase: 'session' | 'message' | 'reasoning' | 'tool-started' | 'tool-completed' | 'usage' | 'plan';
  itemId?: string;
  tool?: string;
  summary?: string;
  input?: string;
  output?: string;
  text?: string;
  status?: 'completed' | 'failed';
  usage?: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null };
  plan?: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
};

/** A native tool use the engine asks to perform; the caller's beforeToolCall decides. */
export type EngineToolUse = {
  tool: string;
  /** Working directory the engine will run a command in, when it says so. */
  cwd?: string;
  command?: string;
  /** Files the use would write. */
  paths: string[];
  input: unknown;
};

export type EngineMcpServer = {
  key: string;
  endpoint: string;
  authToken?: string;
  /** Tools the engine may call on this server; others are hidden. */
  tools: string[];
};

export type EngineRequest = {
  engine: EngineName;
  /** Gateway public model id, a native model designation, or null for the engine's own default. */
  model: string | null;
  instructions: string;
  input: string;
  workingDirectory: string;
  /** The engine's own thread (Codex) or session (Claude) id to continue. */
  resumeId?: string;
  onSession: (id: string) => void | Promise<void>;
  mcpServers: readonly EngineMcpServer[];
  /** Restricts the Claude tools available to this role. */
  nativeTools?: readonly string[];
  /** Skill directories, each containing a SKILL.md. */
  skills: ReadonlyArray<{ name: string; directory: string }>;
  signal: AbortSignal;
  correlation: GatewayCorrelation;
  /** Returns a rejection reason, or undefined to allow. */
  checkToolUse: (use: EngineToolUse) => Promise<string | undefined>;
  onActivity?: (activity: EngineActivity) => void | Promise<void>;
  onTextDelta?: (delta: string) => void | Promise<void>;
  /** Answers an engine's own user question. Undefined ends the wait as cancelled. */
  onQuestion?: (question: string, options?: string[]) => Promise<string | undefined>;
};

export type PreparedSkills = { root: string; pluginDirectory: string } | undefined;

export interface Engine {
  run(request: EngineRequest, skills: PreparedSkills): Promise<string>;
}

export class EngineError extends Error {}

// A Gateway public model id is `<providerName>/<modelId>`; anything else is the engine's native designation.
export function isGatewayPublicModel(model: string | null | undefined): model is string {
  if (typeof model !== 'string') return false;
  const separator = model.indexOf('/');
  return separator > 0 && separator < model.length - 1;
}

export function localGatewayBaseUrl(): string {
  return `http://127.0.0.1:${Number(process.env.WORKLITE_GATEWAY_PORT ?? 23392)}`;
}

/** Give the engine time to persist an interrupted turn; an unresponsive one still releases the run. */
export async function settleInterruption(stop: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(stop).catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
