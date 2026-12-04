export class CliError extends Error {
  constructor(message, exitCode = 1, status) { super(message); this.exitCode = exitCode; this.status = status; }
}

export const HELP = `WorkLite · Chat from your terminal

Usage: worklite [options]
       worklite chat [prompt] [options]
       worklite <command> [options]

Commands:
  chat       Open Chat (starts a new session by default)
  login      Sign in to a remote server (worklite login https://host [--username NAME])
  logout     Sign out of the remote server
  sessions   List sessions (--search <query>)
  status     Check service connection
  start      Start the deployed release
  restart    Restart the deployed release

Chat options:
  -n, --new          Start a new session (default)
  -c, --continue     Resume last CLI session
  -r, --resume ID    Resume a specific session
  -p, --print        Run once, print the reply, and exit
      --json         Run once and print a single JSON result
      --plain        Linear plain-text interactive mode (no color or redraw)
      --no-input     Disable interactive input (use prompt arg or stdin)
      --timeout SEC  Single-run timeout in seconds (default: 300)
      --api-url URL  Override API URL (or set WORKLITE_API_URL)
      --no-color     Disable colors (also respects NO_COLOR)
  -h, --help         Show help

Examples:
  worklite
  worklite chat --new
  worklite chat -p "Summarize today's tasks"
  cat notes.txt | worklite chat -p "Extract action items"
  worklite chat --resume <ID> --json "Continue"

Type /help for interactive commands. Enter sends; Ctrl+J or backslash+Enter inserts a newline.
Exit codes: 0 ok, 1 error, 2 invalid arguments, 3 waiting for input, 124 timeout, 130 interrupted.`;

const flags = new Map([
  ['-n', 'new'], ['--new', 'new'], ['-c', 'continue'], ['--continue', 'continue'],
  ['-p', 'print'], ['--print', 'print'], ['--json', 'json'], ['--plain', 'plain'],
  ['--no-color', 'noColor'], ['--no-input', 'noInput'], ['-h', 'help'], ['--help', 'help'],
]);
const values = new Map([['-r', 'resume'], ['--resume', 'resume'], ['--api-url', 'apiUrl'], ['--timeout', 'timeout'], ['--search', 'search'], ['--username', 'username']]);

export function parseArgs(argv) {
  const options = { command: 'chat', prompt: '', timeout: 300 };
  const args = [...argv];
  if (['chat', 'login', 'logout', 'sessions', 'status', 'start', 'restart', 'help'].includes(args[0])) options.command = args.shift();
  else if (args[0] && !args[0].startsWith('-')) throw new CliError(`Unknown command: ${args[0]}. Run worklite --help for usage.`, 2);
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { words.push(...args.slice(i + 1)); break; }
    const equal = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = equal > 0 ? arg.slice(0, equal) : arg;
    if (flags.has(key)) {
      if (equal > 0) throw new CliError(`${key} does not take a value.`, 2);
      options[flags.get(key)] = true;
    } else if (values.has(key)) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (!value || value.startsWith('--')) throw new CliError(`${key} requires a value.`, 2);
      options[values.get(key)] = value;
    } else if (arg.startsWith('-')) throw new CliError(`Unknown option: ${arg}. Run worklite --help for usage.`, 2);
    else words.push(arg);
  }
  options.prompt = words.join(' ');
  if (options.help || options.command === 'help') return { ...options, help: true };
  options.timeout = Number(options.timeout);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > 86400) throw new CliError('--timeout must be between 0 and 86400 seconds.', 2);
  if ([options.new, options.continue, options.resume].filter(Boolean).length > 1) throw new CliError('--new, --continue, and --resume cannot be used together.', 2);
  const allowed = options.command === 'chat'
    ? new Set(['new', 'continue', 'resume', 'print', 'json', 'plain', 'noColor', 'noInput', 'timeout', 'apiUrl'])
    : new Set(options.command === 'sessions' ? ['json', 'apiUrl', 'search', 'timeout', 'noColor']
      : options.command === 'status' ? ['json', 'apiUrl', 'timeout', 'noColor']
      : options.command === 'login' ? ['username'] : []);
  for (const key of Object.keys(options)) {
    if (!['command', 'prompt'].includes(key) && !(key === 'timeout' && options.timeout === 300) && !allowed.has(key)) throw new CliError(`${options.command} does not support option ${key}.`, 2);
  }
  if (options.command === 'login' && words.length !== 1) throw new CliError('Usage: worklite login https://host', 2);
  if (options.command !== 'chat' && options.command !== 'login' && options.prompt) {
    throw new CliError(`${options.command} does not accept a prompt argument.`, 2);
  }
  return options;
}
