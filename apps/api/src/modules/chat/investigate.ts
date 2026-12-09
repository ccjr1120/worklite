import type { RunTrace } from '../../infrastructure/run-recorder';
import type { EngineToolUse } from '../engines/engine.types';
import type { EnginesService } from '../engines/engines.service';

const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'TodoWrite']);
export const INVESTIGATE_REPORT_LIMIT = 1500;

const INSTRUCTIONS = [
  '你是只读调查员，在指定目录内查找并核实信息，不修改任何文件。',
  '结论控制在 300 字内：先给答案，再列关键证据（文件:行号）。不要贴大段代码或原文，不确定的地方明说。',
].join('\n');

/** Runs a read-only investigation in its own context and returns only a short conclusion. */
export async function investigate(
  engines: EnginesService,
  input: { question: string; workingDirectory: string; model: string; conversationId: string; signal: AbortSignal; trace: RunTrace },
): Promise<{ conclusion: string }> {
  const checkToolUse = async (use: EngineToolUse) => READ_ONLY_TOOLS.has(use.tool) ? undefined : `调查只允许读取：不能使用 ${use.tool}。`;
  const reply = await engines.run({
    engine: 'claude', model: input.model, instructions: INSTRUCTIONS, input: input.question,
    workingDirectory: input.workingDirectory, readOnly: false, onSession: () => {}, mcpServers: [], skills: [],
    signal: input.signal, correlation: { surface: 'chat', conversationId: input.conversationId }, checkToolUse,
    onActivity: (activity) => input.trace.engineActivity(activity),
  });
  const text = reply.trim();
  return { conclusion: text.length > INVESTIGATE_REPORT_LIMIT ? `${text.slice(0, INVESTIGATE_REPORT_LIMIT)}…（已截断）` : text };
}
