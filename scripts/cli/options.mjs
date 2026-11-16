export class CliError extends Error {
  constructor(message, exitCode = 1, status) { super(message); this.exitCode = exitCode; this.status = status; }
}

export const HELP = `WorkLite · 在终端与 Chat 对话

用法：worklite [选项]
      worklite chat [消息] [选项]
      worklite <命令> [选项]

命令：
  chat       进入对话；默认恢复上次 CLI 会话
  sessions   列出会话（--search 关键词，--cursor 游标）
  status     检查服务连接
  start      启动已部署版本
  restart    重启已部署版本

对话选项：
  -n, --new          新建会话
  -c, --continue     恢复上次 CLI 会话（单次模式默认新建）
  -r, --resume ID    恢复指定会话
  -p, --print        单次执行，输出回复后退出
      --json         单次执行，输出一个 JSON 结果
      --plain        线性纯文本交互，关闭颜色和原地重绘
      --no-input     禁用交互；需通过参数或 stdin 提供消息
      --timeout 秒   单次执行等待上限，默认 300 秒
      --api-url URL  指定服务地址，也可用 WORKLITE_API_URL
      --no-color     关闭颜色（也支持 NO_COLOR）
  -h, --help         显示帮助

示例：
  worklite
  worklite chat --new
  worklite chat -p "总结今天的任务"
  cat notes.txt | worklite chat -p "提取待办"
  worklite chat --resume <ID> --json "继续"

输入 /help 查看交互命令。Enter 发送；Ctrl+J 或反斜杠+Enter 换行。
退出码：0 成功，1 失败，2 参数错误，3 等待回答，124 超时，130 中断。`;

const flags = new Map([
  ['-n', 'new'], ['--new', 'new'], ['-c', 'continue'], ['--continue', 'continue'],
  ['-p', 'print'], ['--print', 'print'], ['--json', 'json'], ['--plain', 'plain'],
  ['--no-color', 'noColor'], ['--no-input', 'noInput'], ['-h', 'help'], ['--help', 'help'],
]);
const values = new Map([['-r', 'resume'], ['--resume', 'resume'], ['--api-url', 'apiUrl'], ['--timeout', 'timeout'], ['--search', 'search'], ['--cursor', 'cursor']]);

export function parseArgs(argv) {
  const options = { command: 'chat', prompt: '', timeout: 300 };
  const args = [...argv];
  if (['chat', 'sessions', 'status', 'start', 'restart', 'help'].includes(args[0])) options.command = args.shift();
  else if (args[0] && !args[0].startsWith('-')) throw new CliError(`未知命令：${args[0]}。运行 worklite --help 查看用法。`, 2);
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { words.push(...args.slice(i + 1)); break; }
    const equal = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = equal > 0 ? arg.slice(0, equal) : arg;
    if (flags.has(key)) {
      if (equal > 0) throw new CliError(`${key} 不接受值。`, 2);
      options[flags.get(key)] = true;
    } else if (values.has(key)) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (!value || value.startsWith('--')) throw new CliError(`${key} 需要一个值。`, 2);
      options[values.get(key)] = value;
    } else if (arg.startsWith('-')) throw new CliError(`未知选项：${arg}。运行 worklite --help 查看用法。`, 2);
    else words.push(arg);
  }
  options.prompt = words.join(' ');
  if (options.help || options.command === 'help') return { ...options, help: true };
  options.timeout = Number(options.timeout);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > 86400) throw new CliError('--timeout 必须是 0 到 86400 之间的秒数。', 2);
  if ([options.new, options.continue, options.resume].filter(Boolean).length > 1) throw new CliError('--new、--continue 和 --resume 不能同时使用。', 2);
  const allowed = options.command === 'chat'
    ? new Set(['new', 'continue', 'resume', 'print', 'json', 'plain', 'noColor', 'noInput', 'timeout', 'apiUrl'])
    : new Set(options.command === 'sessions' ? ['json', 'apiUrl', 'search', 'cursor', 'timeout', 'noColor'] : options.command === 'status' ? ['json', 'apiUrl', 'timeout', 'noColor'] : []);
  for (const key of Object.keys(options)) {
    if (!['command', 'prompt'].includes(key) && !(key === 'timeout' && options.timeout === 300) && !allowed.has(key)) throw new CliError(`${options.command} 不支持选项 ${key}。`, 2);
  }
  if (options.command !== 'chat' && options.prompt) throw new CliError(`${options.command} 不接受消息参数。`, 2);
  return options;
}
