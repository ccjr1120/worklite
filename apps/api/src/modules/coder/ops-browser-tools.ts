import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, appendFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Tool } from '@worklite/agent-runtime';
import { z } from 'zod';

const run = promisify(execFile);
const hosts = ['home.console.aliyun.com', 'ecs.console.aliyun.com', 'console.cucloud.cn'];
const inputSchema = z.strictObject({
  action: z.enum(['open', 'goto', 'resume', 'snapshot', 'click', 'fill', 'press', 'screenshot', 'wait', 'back', 'close']),
  space: z.string().max(64).regex(/^ops-cloud(?:-[a-zA-Z0-9_-]+)?$/).optional(),
  spaceId: z.number().int().positive().optional(),
  page: z.string().regex(/^p[1-9]\d*$/).max(16).optional(),
  url: z.string().max(2048).optional(),
  ref: z.string().max(12).regex(/^@[1-9]\d*$/).optional(),
  value: z.string().min(1).max(256).regex(/^[^\r\n]+$/).optional(),
  key: z.enum(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']).optional(),
});

function allowedUrl(raw: string): boolean {
  const url = new URL(raw);
  return ['http:', 'https:'].includes(url.protocol) && hosts.includes(url.hostname) &&
    !url.username && !url.password && !url.port;
}

function stderrSummary(stderr: string): string {
  return stderr.match(/\bEGO_(?:STALE_REF|RESTRICTED_CONTROL|SEARCH_FIELD_REQUIRED)\b/)?.[0]
    ?? (stderr.trim() ? '诊断内容已隐藏' : '空');
}

async function binary() {
  if (process.env.EGO_BROWSER_BIN?.trim()) return process.env.EGO_BROWSER_BIN.trim();
  const local = join(homedir(), '.local/bin/ego-browser');
  return await access(local, constants.X_OK).then(() => local, () => 'ego-browser');
}

// Only this fixed program runs in the CLI. Model input is serialized as a JSON literal.
const program = String.raw`
const allowed = raw => {
  const url = new URL(raw);
  return ["https:", "http:"].includes(url.protocol) && hosts.includes(url.hostname) &&
    !url.username && !url.password && !url.port;
};
async function observe(page) {
  const raw = await page.url();
  if (!allowed(raw)) return { blocked: true, text: "页面已离开云控制台，可能需要用户在 ego lite 自行登录。" };
  const tree = String(await page.snapshot({ scope: "full_page" }));
  if (await page.evaluate(() => [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],input[autocomplete="username"]')].some(el => el.getClientRects().length))) {
    return { blocked: true, text: "检测到登录表单，请用户在 ego lite 自行登录。" };
  }
  if (/登录|登入|sign[ -]?in|log[ -]?in|验证码|password|密码输入/i.test(tree) &&
      /扫码|验证码|password|输入密码|密码登录|立即登录|登录账号|sign[ -]?in|log[ -]?in/i.test(tree)) {
    return { blocked: true, text: "检测到身份验证，请用户在 ego lite 自行登录。" };
  }
  return { blocked: false, text: tree };
}
async function perform() {
  const entry = (await listTaskSpaces()).find(space => space.name === input.space);
  if (input.spaceId && entry?.id !== input.spaceId) return "原任务空间已关闭，请重新打开目标云控制台。";
  const resume = input.action === "resume";
  if (resume && !entry) return "找不到原任务空间，请重新打开目标云控制台。";
  if (entry && entry.ownership !== "agent" && entry.ownership !== "agentDelegatedToUser") {
    return "任务空间已结束或由用户持有，请核对原空间。";
  }
  const delegated = entry?.ownership === "agentDelegatedToUser";
  if (delegated && !resume) return "用户正在操作空间 " + entry.id + "。等用户确认完成后用 resume 续办。";
  const task = delegated ? await takeOverTaskSpace(entry.id) : await taskSpace(entry?.id ?? input.space);
  let page = task.page(input.page ?? "p1");
  if (resume) {
    const tabs = await task.tabs();
    const userPage = task.userPage();
    const tab = tabs.find(tab => tab.targetId === userPage?.targetId) ?? tabs.find(tab => tab.active);
    if (tab) page = tab.label ? task.page(tab.label) : await task.adopt(tab.page);
  }
  async function pageResult(view) {
    const location = "space=" + input.space + " spaceId=" + task.spaceId + " page=" + page.label;
    if (!view.blocked) return location + "\n" + view.text;
    await task.handOff();
    return location + "\n" + view.text + " 已交给用户，请在该空间完成验证后回复；收到确认时用 resume 继续。";
  }
  switch (input.action) {
    case "close":
      await task.finish({ keep: [] });
      return "空间已关闭";
    case "resume": {
      let view = await observe(page);
      if (view.blocked && input.url && allowed(input.url)) {
        await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 15000 });
        view = await observe(page);
      }
      return pageResult(view);
    }
    case "open":
    case "goto":
      await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 15000 });
      break;
    default: {
      const view = await observe(page);
      if (view.blocked || input.action === "snapshot") return pageResult(view);
      if (["fill", "click", "press"].includes(input.action)) {
        const number = input.ref.slice(1);
        const marker = new RegExp("(?:@|ref=)(?:@)?" + number + "(?![0-9])");
        const target = view.text.split("\n").find(line => marker.test(line));
        if (!target) throw new Error("EGO_STALE_REF");
        if (/登录|密码|验证码|凭据|终端|执行命令|远程连接|远程命令|脚本|cloud\s*shell|terminal|command|password|sign[ -]?in|log[ -]?in/i.test(target)) {
          throw new Error("EGO_RESTRICTED_CONTROL");
        }
        if (input.action === "fill" && !/搜索|筛选|过滤|名称|实例\s*ID|资源\s*ID|关键词|关键字|search|filter/i.test(target)) {
          throw new Error("EGO_SEARCH_FIELD_REQUIRED");
        }
      }
      switch (input.action) {
        case "click": await page.click(input.ref, { timeout: 8000 }); break;
        case "fill": await page.fill(input.ref, input.value, { clearFirst: true }); break;
        case "press": await page.press(input.ref, input.key); break;
        case "wait": await page.waitForSelector(input.ref, { timeout: 8000 }); break;
        case "screenshot": await page.screenshot({ path: screenshot }); return screenshot;
        case "back": {
          const history = await page.cdp("Page.getNavigationHistory");
          const entry = history.entries[history.currentIndex - 1];
          if (!entry || !allowed(entry.url)) return "没有可返回的云控制台页面";
          await page.cdp("Page.navigateToHistoryEntry", { entryId: entry.id });
          break;
        }
      }
    }
  }
  return pageResult(await observe(page));
}
console.log(marker + JSON.stringify((await perform()).slice(0, 32000)) + marker);
`;

export function makeOpsBrowserTools(directory: string): Tool[] {
  return [{
    name: 'ego_browser',
    description: '在 ego lite 的云控制台操作。遇验证自动交接。用户确认完成后调用 resume，沿用原 space 和已知 spaceId，可提供原控制台 url 复查登录。后续动作沿用返回的 page。open/goto 需要 url，click/fill/press/wait 需要当前 ref，fill 需要 value，press 需要 key。space 默认为 ops-cloud。',
    inputSchema: z.toJSONSchema(inputSchema),
    async execute(raw, context) {
      const input = inputSchema.parse(raw);
      const space = input.space ?? 'ops-cloud';
      const audit = (status: string, output: string) => appendFile(join(directory, 'audit.jsonl'), JSON.stringify({
        time: new Date().toISOString(), callId: context.callId, action: input.action, space, ref: input.ref,
        url: input.url && URL.canParse(input.url) ? new URL(input.url).origin + new URL(input.url).pathname : undefined,
        status, output: output.slice(0, 2000),
      }) + '\n', { mode: 0o600 });
      await audit('started', '');
      try {
        if (['open', 'goto'].includes(input.action) && (!input.url || !allowedUrl(input.url))) throw new Error('需要受支持的云控制台 HTTP(S) URL。');
        if (['click', 'fill', 'press', 'wait'].includes(input.action) && !input.ref) throw new Error('需要当前页面 ref。');
        if (input.action === 'fill' && !input.value) throw new Error('需要填写值。');
        if (input.action === 'press' && !input.key) throw new Error('需要按键。');
        if (input.action === 'resume' && input.url && !allowedUrl(input.url)) throw new Error('需要受支持的云控制台 URL。');
        const folder = join(directory, 'screenshots');
        let screenshot = '';
        if (input.action === 'screenshot') {
          await mkdir(folder, { recursive: true, mode: 0o700 });
          screenshot = join(folder, randomUUID() + '.png');
        }
        const marker = `WORKLITE_RESULT_${randomUUID()}`;
        const script = `const marker = ${JSON.stringify(marker)}; const input = ${JSON.stringify({ ...input, space })}; const hosts = ${JSON.stringify(hosts)}; const screenshot = ${JSON.stringify(screenshot)};\n${program}`;
        const { stdout, stderr } = await run(await binary(), ['nodejs', '-e', script], {
          timeout: 30000, maxBuffer: 512 * 1024, signal: context.signal,
        }).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
          if (error.code === 'ENOENT') throw new Error('找不到 ego-browser，请安装或配置 EGO_BROWSER_BIN。');
          throw new Error(`ego-browser 调用失败（退出码 ${error.code ?? '未知'}，stderr：${stderrSummary(error.stderr ?? '')}）。`);
        });
        let output: unknown;
        for (const stream of [stdout, stderr]) {
          const start = stream.indexOf(marker);
          const end = stream.indexOf(marker, start + marker.length);
          if (start < 0 || end < 0) continue;
          try {
            output = JSON.parse(stream.slice(start + marker.length, end));
            break;
          } catch { /* Try the other stream. */ }
        }
        if (typeof output !== 'string' || !output.trim()) {
          throw new Error(`ego-browser 未返回有效正文（退出码 0，stderr：${stderrSummary(stderr)}）。`);
        }
        await audit('completed', input.action === 'fill' ? '已返回页面状态' : output);
        return output;
      } catch (error) {
        await audit('failed', error instanceof Error ? error.message : '浏览器调用失败');
        throw error;
      }
    },
  }];
}
