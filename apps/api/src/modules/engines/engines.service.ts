import { Injectable } from '@nestjs/common';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runMounts, runToolCall,
  type AfterToolCallContext, type BeforeToolCallContext, type LoopDriver, type LoopMessage, type LoopOutcome, type LoopTurn, type ToolCall,
} from '@worklite/agent-runtime';
import { ClaudeEngine } from './claude-engine';
import { CodexEngine } from './codex-engine';
import type { Engine, EngineActivity, EngineName, EngineRequest, EngineToolUse, PreparedSkills } from './engine.types';
import { openToolServer } from './tool-server';

/** Per-turn engine settings an instance's onTurnStart mounts provide. */
export type EngineTurnSettings = Omit<EngineRequest, 'instructions' | 'input' | 'mcpServers' | 'signal' | 'checkToolUse' | 'onTextDelta'>;

/** The shared Runtime's execution engines: Codex App Server and Claude CLI. */
@Injectable()
export class EnginesService {
  constructor(private readonly codex: CodexEngine, private readonly claude: ClaudeEngine) {}

  private engine(name: EngineName): Engine {
    return name === 'codex' ? this.codex : this.claude;
  }

  async run(request: EngineRequest): Promise<string> {
    const directory = request.skills.length ? await mkdtemp(join(tmpdir(), 'worklite-skills-')) : undefined;
    try {
      const skills = directory ? await linkSkills(directory, request.skills) : undefined;
      return await this.engine(request.engine).run(request, skills);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * An Agent Loop driven by an engine. The engine runs its own model/tool loop; WorkLite sees each
   * native tool use as beforeToolCall and each finished one as afterToolCall. The instance's own tools
   * reach the engine through a per-turn MCP server and run through the same hooks.
   */
  loop<C>(settings: (context: C) => EngineTurnSettings): LoopDriver<C> {
    return async (turn, context) => {
      const base = settings(context);
      const tools = new Map(turn.tools.map((tool) => [tool.name, tool]));
      const toolServer = turn.tools.length
        ? await openToolServer('worklite', turn.tools, async (name, input) => {
          const message = await runToolCall({ id: `mcp_${crypto.randomUUID()}`, name, input }, tools.get(name), turn);
          return { content: message.content, isError: message.isError };
        })
        : undefined;
      const produced: LoopMessage[] = [];
      const toolInputs = new Map<string, string>();
      try {
        const reply = await this.run({
          ...base,
          instructions: turn.instructions,
          input: lastUserText(turn.messages),
          mcpServers: toolServer ? [toolServer.server] : [],
          signal: turn.signal,
          checkToolUse: (use) => beforeNativeToolCall(use, turn),
          onActivity: async (activity) => {
            const { itemId, input, phase } = activity;
            if (phase === 'tool-started' && itemId && input !== undefined) toolInputs.set(itemId, input);
            if (phase === 'tool-completed') {
              const toolInput = input ?? (itemId ? toolInputs.get(itemId) : undefined);
              if (itemId) toolInputs.delete(itemId);
              produced.push(await afterNativeToolCall({ ...activity, input: toolInput }, turn));
            }
            await base.onActivity?.(activity);
          },
          onTextDelta: (delta) => turn.onEvent?.({ type: 'text-delta', delta }),
        });
        produced.push({ role: 'assistant', content: [{ type: 'text', text: reply }] });
        return { reply, messages: produced } satisfies LoopOutcome;
      } finally {
        await toolServer?.close();
      }
    };
  }
}

async function beforeNativeToolCall(use: EngineToolUse, turn: LoopTurn): Promise<string | undefined> {
  let rejection: string | undefined;
  const context: BeforeToolCallContext = {
    turn: turn.context,
    call: { id: `native_${crypto.randomUUID()}`, name: use.tool, input: use },
    tool: undefined,
    signal: turn.signal,
    reject(reason) { rejection ??= reason; },
    get rejection() { return rejection; },
  };
  await runMounts(turn.hooks.beforeToolCall, context);
  return rejection;
}

async function afterNativeToolCall(activity: EngineActivity, turn: LoopTurn) {
  const call: ToolCall = { id: activity.itemId ?? `native_${crypto.randomUUID()}`, name: activity.tool ?? 'tool', input: activity.input ?? '' };
  const failed = activity.status === 'failed';
  const context: AfterToolCallContext = {
    turn: turn.context,
    call,
    result: failed ? { ok: false, error: activity.output ?? 'failed' } : { ok: true, output: activity.output ?? '' },
    message: { role: 'tool', toolCallId: call.id, toolName: call.name, content: activity.output ?? '', isError: failed },
  };
  await runMounts(turn.hooks.afterToolCall, context);
  return context.message;
}

function lastUserText(messages: readonly LoopMessage[]): string {
  const message = [...messages].reverse().find((item) => item.role === 'user');
  if (!message || message.role !== 'user') throw new Error('An engine turn needs a user message.');
  return typeof message.content === 'string' ? message.content
    : message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
}

// Both engines discover skills as folders containing SKILL.md; Claude additionally needs a plugin manifest.
async function linkSkills(directory: string, skills: EngineRequest['skills']): Promise<PreparedSkills> {
  const root = join(directory, 'skills');
  await mkdir(root, { recursive: true });
  const used = new Set<string>();
  for (const skill of skills) {
    const base = skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
    let slug = base;
    for (let index = 2; used.has(slug); index += 1) slug = `${base}-${index}`;
    used.add(slug);
    await symlink(skill.directory, join(root, slug), 'dir');
  }
  await mkdir(join(directory, '.claude-plugin'), { recursive: true });
  await writeFile(join(directory, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'worklite-skills', version: '1.0.0', description: 'Skills assigned by WorkLite.' }));
  return { root, pluginDirectory: directory };
}
