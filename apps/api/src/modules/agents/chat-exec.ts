import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import type { GatewayToolDefinition } from '@worklite/model-gateway';
import type { CommandsService } from '../commands/commands.service';

export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 120_000;
export const MAX_EXEC_STREAM_CHARS = 20_000;
const MAX_COMMAND_CHARS = 8_000;

export const EXEC_COMMAND_TOOL: GatewayToolDefinition = {
  name: 'exec_command',
  description: `Run one shell command on the WorkLite host and return its result. The working directory must be an existing directory inside the user's home directory or the system temp directory (default ~/.worklite; use ~/.worklite/skills/<skill> to run a Skill's scripts/ files, or a project directory under ~ to work on a repository). Commands time out after timeoutMs (default ${DEFAULT_EXEC_TIMEOUT_MS}, max ${MAX_EXEC_TIMEOUT_MS}); stdout and stderr are each truncated to ${MAX_EXEC_STREAM_CHARS} characters. Privilege escalation and destructive system commands are refused. Do not start long-running or background processes. Report a non-zero exitCode or timedOut honestly.`,
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['command'],
    properties: {
      command: { type: 'string', minLength: 1, maxLength: MAX_COMMAND_CHARS },
      cwd: { type: 'string', description: 'Absolute directory (or ~/...), or relative to ~/.worklite.' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: MAX_EXEC_TIMEOUT_MS },
    },
  },
};

export type ChatExecResult = {
  command: string; cwd: string; timeoutMs: number;
  status: 'succeeded' | 'failed' | 'cancelled'; exitCode: number | null; signal: string | null;
  stdout: string; stderr: string; truncated: boolean; timedOut: boolean;
};

const DENIED: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|[\s;&|(`$])(sudo|su|doas|pkexec|runas)(\s|$)/, 'privilege escalation'],
  [/(^|[\s;&|(`])(mkfs(\.\w+)?|fdisk|parted|diskutil\s+(erase|partition|zero)\w*|shutdown|reboot|halt|poweroff|launchctl\s+(unload|remove|bootout))(\s|$)/, 'system administration'],
  [/\brm\s+(-\w+\s+)*(-\w*[rR]\w*|--recursive)\b[^;&|]*\s(\/|~|\$HOME|\/\*|~\/\*)(\s|$|\/?\*)/, 'recursive delete of a root or home directory'],
  [/\bdd\b[^;&|]*\bof=\/dev\//, 'raw device write'],
  [/>\s*\/dev\/(sd|disk|nvme|rdisk)/, 'raw device write'],
  [/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/, 'fork bomb'],
  [/\bch(mod|own)\s+(-\w+\s+)*[^;&|]*\s\/(\s|$)/, 'permission change on the filesystem root'],
  [/\b(curl|wget)\b[^;&|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'piping a download into a shell'],
];

export function rejectDangerousCommand(command: string): void {
  for (const [pattern, reason] of DENIED) {
    if (pattern.test(command)) throw new BadRequestException(`Command refused: ${reason}.`);
  }
}

/**
 * Admission rule: Chat can run commands anywhere inside the user's home directory
 * (every project directory included) and the system temp directory. Anything else is refused.
 * The first root's `.worklite` folder is only the default cwd, not a restriction.
 */
export function chatExecRoots(): string[] {
  return [homedir(), tmpdir()];
}

const DEFAULT_CWD = () => join(homedir(), '.worklite');

/**
 * Resolves symlinks first (for the path and for each root, e.g. macOS /var → /private/var)
 * so a link inside an allowed root cannot reach outside it. Must be an existing directory.
 */
export async function resolveExecCwd(raw: unknown, roots: readonly string[] = chatExecRoots(), base: string = DEFAULT_CWD()): Promise<string> {
  if (raw !== undefined && (typeof raw !== 'string' || !raw.trim())) throw new BadRequestException('cwd must be a non-empty string.');
  const requested = typeof raw === 'string' ? (raw.trim().startsWith('~/') ? join(homedir(), raw.trim().slice(2)) : raw.trim()) : base;
  let real: string;
  try { real = await realpath(isAbsolute(requested) ? requested : resolve(base, requested)); }
  catch { throw new BadRequestException('cwd does not exist.'); }
  if (!(await stat(real)).isDirectory()) throw new BadRequestException('cwd is not a directory.');
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => resolve(root));
    const rel = relative(realRoot, real);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return real;
  }
  throw new BadRequestException('cwd must be inside the home directory or the system temp directory.');
}

function clip(text: string): { text: string; truncated: boolean } {
  return text.length <= MAX_EXEC_STREAM_CHARS ? { text, truncated: false }
    : { text: `${text.slice(0, MAX_EXEC_STREAM_CHARS)}\n[truncated ${text.length - MAX_EXEC_STREAM_CHARS} characters]`, truncated: true };
}

export async function runChatExec(commands: CommandsService, input: unknown, signal?: AbortSignal): Promise<ChatExecResult> {
  const args = input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) throw new BadRequestException('command is required.');
  if (command.length > MAX_COMMAND_CHARS) throw new BadRequestException(`command is longer than ${MAX_COMMAND_CHARS} characters.`);
  const timeoutMs = args.timeoutMs === undefined ? DEFAULT_EXEC_TIMEOUT_MS : args.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1000 || (timeoutMs as number) > MAX_EXEC_TIMEOUT_MS) {
    throw new BadRequestException(`timeoutMs must be an integer between 1000 and ${MAX_EXEC_TIMEOUT_MS}.`);
  }
  rejectDangerousCommand(command);
  const cwd = await resolveExecCwd(args.cwd);
  const started = await commands.createWithReservation(command, cwd, () => undefined);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void commands.cancel(started.id).catch(() => undefined); }, timeoutMs as number);
  const onAbort = () => { void commands.cancel(started.id).catch(() => undefined); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const finished = await commands.waitForCompletion(started.id);
    const events = await commands.events(started.id);
    const stream = (type: string) => clip(events.filter((event) => event.type === type).map((event) => event.data).join(''));
    const stdout = stream('stdout');
    const stderr = stream('stderr');
    return {
      command, cwd, timeoutMs: timeoutMs as number, status: finished.status === 'succeeded' || finished.status === 'cancelled' ? finished.status : 'failed',
      exitCode: finished.exitCode, signal: finished.signal, stdout: stdout.text, stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated, timedOut,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
