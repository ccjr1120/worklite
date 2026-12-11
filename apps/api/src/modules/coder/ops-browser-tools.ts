import { execFile } from 'node:child_process';
import { constants, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { access, appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Tool } from '@worklite/agent-runtime';
import { withFileGuard } from '@worklite/db';
import { z } from 'zod';

const run = promisify(execFile);
const allowedHosts = ['home.console.aliyun.com', 'ecs.console.aliyun.com', 'console.cucloud.cn'] as const;
const policy = {
  allowedHosts, requireHttps: true, defaultUserSpaceId: 0,
  allowAutoNavigateUserSpace: false, longTermAttachmentApproved: true,
};
const inputSchema = z.strictObject({
  action: z.enum(['attach', 'detach', 'open', 'goto', 'resume', 'snapshot', 'click', 'fill', 'press', 'screenshot', 'wait', 'back', 'close']),
  space: z.union([z.number().int().nonnegative(), z.string().trim().min(1).max(128)]).optional(),
  host: z.enum(allowedHosts).optional(),
  page: z.string().regex(/^p[1-9]\d*$/).max(16).optional(),
  url: z.string().max(2048).optional(),
  ref: z.string().max(12).regex(/^@[1-9]\d*$/).optional(),
  value: z.string().min(1).max(256).regex(/^[^\r\n]+$/).optional(),
  key: z.enum(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp']).optional(),
});

function stderrSummary(stderr: string): string {
  return stderr.match(/\bEGO_(?:STALE_REF|RESTRICTED_CONTROL|SEARCH_FIELD_REQUIRED)\b/)?.[0]
    ?? (stderr.trim() ? '诊断内容已隐藏' : '空');
}

async function binary() {
  if (process.env.EGO_BROWSER_BIN?.trim()) return process.env.EGO_BROWSER_BIN.trim();
  const local = join(homedir(), '.local/bin/ego-browser');
  return await access(local, constants.X_OK).then(() => local, () => 'ego-browser');
}

type Input = z.infer<typeof inputSchema>;
type Actor = 'ops' | 'cloud-viewer';
type Space = { id: number; name: string; profileId: string | number; ownership: string; createdBy?: string };
// z.object strips unrecognized fields at both levels on read and write.
const bindingSchema = z.object({
  spaceId: z.number().int().nonnegative(),
  spaceName: z.string(),
  profileId: z.union([z.number().int().nonnegative(), z.string().regex(/^[a-zA-Z0-9_.-]+$/)]),
  mode: z.enum(['user-space', 'managed-task']),
  createdBy: z.string().min(1),
  originalCreatedBy: z.enum(['user', 'agent']),
  ownership: z.enum(['user', 'agent', 'agentDelegatedToUser', 'unknown']),
  phase: z.enum(['attaching', 'attached', 'delegated', 'recovery_required']),
  pages: z.array(z.object({
    label: z.string().regex(/^p[1-9]\d*$/).max(16),
    host: z.enum(allowedHosts),
    pathname: z.string().regex(/^\/[^?#]*$/),
  })),
  attachedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
type Binding = z.infer<typeof bindingSchema>;
type Result = {
  ok: boolean;
  status: string;
  text: string;
  entry?: Space;
  spaceId?: number;
  profileId?: Space['profileId'];
  ownershipBefore?: string;
  ownershipAfter?: string;
  pageLabel?: string;
  host?: string;
  pathname?: string;
  candidates?: string[];
  warning?: string;
};

// Resolve once for the lock key and again inside the locked operation.
const resolveSpace = String.raw`
async function resolve() {
  const spaces = await listTaskSpaces();
  const matches = spaces.filter(s => typeof input.space === "number" ? s.id === input.space : s.name === input.space);
  if (matches.length !== 1) return { ok: false, status: matches.length ? "ambiguous_space" : "missing_space", text: "请指定唯一的已有空间。" };
  const { id, name, profileId, ownership, createdBy } = matches[0];
  if (spaces.filter(s => s.id === id).length !== 1) return { ok: false, status: "ambiguous_space", text: "空间 ID 不唯一。" };
  const defaults = spaces.filter(s => s.id === policy.defaultUserSpaceId);
  if (!Number.isSafeInteger(id) || id < 0 || defaults.length !== 1 || defaults[0].profileId !== profileId ||
      !["number", "string"].includes(typeof profileId) || !/^[a-zA-Z0-9_.-]+$/.test(String(profileId))) {
    return { ok: false, status: "profile_mismatch", text: "无法核对默认空间的 Profile。" };
  }
  return { ok: true, status: "resolved", text: "已定位空间", entry: { id, name: name ?? "", profileId, ownership, createdBy },
    spaceId: id, profileId, ownershipBefore: ownership, ownershipAfter: ownership };
}
`;

const program = String.raw`
function allowed(raw) {
  try {
    const url = new URL(raw);
    if (policy.requireHttps && url.protocol !== "https:") return false;
    return policy.allowedHosts.includes(url.hostname) && !url.username && !url.password && !url.port &&
      raw.split(/[/?#]/)[2]?.toLowerCase() === url.hostname;
  } catch { return false; }
}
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
  const check = await resolve();
  const current = check.entry;
  const result = { spaceId: entry.id, profileId: entry.profileId, ownershipBefore: entry.ownership, ownershipAfter: entry.ownership };
  const fail = (status, text) => ({ ...result, ok: false, status, text });
  if (!current || current.id !== entry.id || current.profileId !== entry.profileId || current.name !== entry.name ||
      current.ownership !== entry.ownership || current.createdBy !== entry.createdBy) {
    result.ownershipAfter = current?.ownership ?? "unknown";
    return fail("space_changed", "空间或控制权发生变化，已停止。");
  }
  const action = input.action;
  const selecting = action === "attach" || action === "resume";
  const userSpace = binding.mode === "user-space";
  let task;
  let verified = false;
  async function release(response) {
    if (!verified) return { ...fail("space_changed", "空间身份未确认，未交还。"), ownershipAfter: "unknown" };
    try {
      await task.handOff();
      return { ...response, ownershipAfter: "agentDelegatedToUser", text: response.text + " 已交还用户。" };
    } catch {
      return { ...response, ok: false, status: response.ok ? "handoff_failed" : response.status, ownershipAfter: "unknown", text: response.text + " 交还未确认，请人工核对。" };
    }
  }
  const stop = (status, text) => release(fail(status, text));
  try {
    task = entry.ownership === "user" ? await claimTaskSpace(entry.id)
      : entry.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(entry.id) : await taskSpace(entry.id);
    result.ownershipAfter = "agent";
    if (task.spaceId !== entry.id || (task.profileId != null && task.profileId !== entry.profileId)) {
      return { ...fail("space_changed", "空间身份不符，未交还。"), ownershipAfter: "unknown" };
    }
    if (task.profileId == null) {
      const matches = (await listTaskSpaces()).filter(s => s.id === entry.id);
      const live = matches[0];
      if (matches.length !== 1 || (live.name ?? "") !== entry.name || live.ownership !== "agent" ||
          (live.profileId != null && live.profileId !== entry.profileId) ||
          (action === "close" && live.createdBy !== "agent")) {
        return { ...fail("space_changed", "无法复核空间身份，未交还。"), ownershipAfter: "unknown" };
      }
      if (live.profileId == null) result.warning = "SDK 未返回 Profile，沿用锁内已核验的 Profile。";
    }
    verified = true;
    if (action === "detach") {
      result.pageLabel = binding.pages[0]?.label;
      result.host = binding.pages[0]?.host;
      return release({ ...result, ok: true, status: "detached", text: "操作结束。" });
    }
    if (action === "close") {
      if (actor !== "ops" || current.createdBy !== "agent" || current.ownership !== "agent" ||
          binding.phase !== "attached" || binding.ownership !== "agent" ||
          binding.profileId !== current.profileId || binding.spaceName !== current.name ||
          binding.mode !== "managed-task" || binding.originalCreatedBy !== "agent" || binding.spaceId !== entry.id) {
        return fail("close_denied", "禁止关闭该空间。");
      }
      await task.finish({ keep: [] });
      return { ...result, ownershipAfter: "ended", ok: true, status: "closed", text: "空间已关闭" };
    }
    const tabs = await task.tabs();
    const saved = binding.pages[0];
    let page;
    if (selecting) {
      const candidates = tabs.filter(tab => allowed(tab.url) && (!input.host || new URL(tab.url).hostname === input.host));
      if (!candidates.length) return stop("no_authorized_tab", "请在该空间打开授权的 HTTPS 云控制台。");
      if (candidates.length > 1) {
        return release({ ...fail("multiple_authorized_tabs", "请指定 host 或只保留一个目标标签。"),
          candidates: candidates.map(t => new URL(t.url).hostname) });
      }
      const [tab] = candidates;
      const label = saved && saved.label === tab.label ? saved.label : tab.label;
      page = label ? task.page(label) : await task.adopt(tab.page);
    } else {
      const label = saved?.label ?? (!userSpace ? "p1" : undefined);
      if (!label || !tabs.some(t => t.label === label)) return stop("ATTACHED_TAB_MISSING", "绑定标签已关闭，已停止。");
      page = task.page(label);
    }
    result.pageLabel = page.label;
    const navigate = action === "open" || action === "goto";
    if (navigate) {
      if (userSpace || !allowed(input.url)) return fail("navigation_denied", "禁止该导航。");
      await page.goto(input.url, { waitUntil: "domcontentloaded", timeout: 15000 });
    }
    async function inspect() {
      const raw = await page.url();
      if (!allowed(raw) || (input.host && new URL(raw).hostname !== input.host)) {
        return { blocked: true, text: "标签已离开授权范围。" };
      }
      const view = await observe(page);
      const after = await page.url();
      if (raw !== after) return { blocked: true, text: "页面位置变化，请核对。" };
      if (!view.blocked) {
        result.host = new URL(raw).hostname;
        result.pathname = new URL(raw).pathname;
      }
      return view;
    }
    let view = await inspect();
    if (view.blocked) return stop("blocked", view.text);
    if (!selecting && !navigate && action !== "snapshot") {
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
        case "screenshot": await page.screenshot({ path: screenshot }); break;
        case "back": {
          const history = await page.cdp("Page.getNavigationHistory");
          const entry = history.entries[history.currentIndex - 1];
          if (!entry || !allowed(entry.url)) return fail("no_history", "没有可返回的云控制台页面");
          await page.cdp("Page.navigateToHistoryEntry", { entryId: entry.id });
          break;
        }
      }
      view = await inspect();
      if (view.blocked) return stop("blocked", view.text);
    }
    return { ...result, ok: true, status: "attached", text: action === "screenshot" ? screenshot : view.text };
  } catch (error) {
    const status = String(error).match(/EGO_(?:STALE_REF|RESTRICTED_CONTROL|SEARCH_FIELD_REQUIRED)/)?.[0];
    if (status) return fail(status, status);
    if (/hard.stop|user.take.?over|taken over by (?:the )?user|用户接管/i.test(String(error))) {
      return { ...fail("hard_stop", "用户接管或 SDK 要求停止，请核对控制权。"), ownershipAfter: "unknown" };
    }
    if (!task && entry.ownership === "user") {
      return { ...fail("claim_unconfirmed", "接管未确认，请人工核对。"), ownershipAfter: "unknown" };
    }
    if (task && userSpace && action !== "detach") return stop("browser_error", "操作中断，已停止，请核对控制权。");
    return { ...fail("browser_error", "操作中断，请核对控制权。"), ownershipAfter: "unknown" };
  }
}
`;

async function invoke(input: Input, signal: AbortSignal, deadline: number, operation?: {
  entry: Space; binding: Binding; screenshot: string; actor: Actor;
}): Promise<Result> {
  const marker = `WORKLITE_RESULT_${randomUUID()}`;
  const script = `
    const { marker, input, policy, entry, binding, screenshot, actor } = ${JSON.stringify({ marker, input, policy, ...operation })};
    ${resolveSpace}
    ${operation ? program : ''}
    const response = await ${operation ? 'perform' : 'resolve'}();
    response.text = response.text.slice(0, 32000);
    console.log(marker + JSON.stringify(response) + marker);
  `;
  const executable = await binary();
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('ego-browser 调用超时。');
  const { stdout, stderr } = await run(executable, ['nodejs', '-e', script], {
    timeout, maxBuffer: 512 * 1024, signal,
  }).catch((error: NodeJS.ErrnoException & { stderr?: string }) => {
    if (error.code === 'ENOENT') throw new Error('找不到 ego-browser，请安装或配置 EGO_BROWSER_BIN。');
    throw new Error(`ego-browser 调用失败（退出码 ${error.code ?? '未知'}，stderr：${stderrSummary(error.stderr ?? '')}）。`);
  });
  for (const stream of [stdout, stderr]) {
    const start = stream.indexOf(marker);
    const end = stream.indexOf(marker, start + marker.length);
    if (start < 0 || end < 0) continue;
    try {
      const result = JSON.parse(stream.slice(start + marker.length, end));
      if (typeof result.ok === 'boolean' && typeof result.status === 'string' &&
          typeof result.text === 'string' && result.text.trim()) return result;
    } catch { /* Try the other stream. */ }
  }
  throw new Error(`ego-browser 未返回有效正文（退出码 0，stderr：${stderrSummary(stderr)}）。`);
}

async function save(file: string, binding: Binding) {
  binding.updatedAt = new Date().toISOString();
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(bindingSchema.parse(binding)), { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

const lockSchema = z.object({ token: z.uuid(), pid: z.number().int(), time: z.number().int() });

function acquire(lock: string) {
  const token = randomUUID();
  const guard = lock + '.guard';
  const read = () => lockSchema.parse(JSON.parse(readFileSync(lock, 'utf8')));
  withFileGuard(guard, () => {
    const record = JSON.stringify({ token, pid: process.pid, time: Date.now() });
    const temp = lock + '.' + token;
    try {
      writeFileSync(temp, record, { flag: 'wx', mode: 0o600 });
      try {
        linkSync(temp, lock);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const previous = read();
      if (Date.now() - previous.time <= 60000) throw new Error('空间正在操作中。');
      if (read().token !== previous.token) throw new Error('空间锁已变化。');
      renameSync(temp, lock);
    } finally {
      rmSync(temp, { force: true });
    }
  });
  return () => withFileGuard(guard, () => {
    try {
      if (read().token === token) rmSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  });
}

async function readBinding(file: string) {
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (raw === undefined) return undefined;
  try { return bindingSchema.parse(JSON.parse(raw)); } catch { return null; }
}

async function recover(file: string, binding: Binding) {
  await save(file, { ...binding, phase: 'recovery_required', ownership: 'unknown' });
}

async function operate(file: string, entry: Space, input: Input, actor: Actor,
  execute: (binding: Binding) => Promise<Result>): Promise<Result> {
  const { id, name, profileId, ownership } = entry;
  const reject = (status: string, text: string): Result => ({
    ok: false, status, text, spaceId: id, profileId, ownershipBefore: ownership, ownershipAfter: ownership,
  });
  const { action } = input;
  const selecting = action === 'attach' || action === 'resume';
  let binding = await readBinding(file);
  if (binding === null) return reject('invalid_binding', '空间绑定格式无效。');
  if (binding && (binding.profileId !== profileId || binding.spaceId !== id || binding.spaceName !== name)) {
    return reject('binding_mismatch', '绑定与当前空间不符。');
  }
  if (ownership !== 'user' && ownership !== 'agent' && ownership !== 'agentDelegatedToUser') {
    return { ...reject('ended', '空间已结束或控制权未知。'), ownershipAfter: 'unknown' };
  }
  const managed = binding?.mode === 'managed-task' && binding.originalCreatedBy === 'agent';
  const user = binding?.mode === 'user-space' && binding.originalCreatedBy === 'user';
  if (binding && !managed && !user) return reject('invalid_binding', '无法核实空间来源。');
  const canFinish = managed && entry.createdBy === 'agent' && actor === 'ops' && ownership === 'agent' &&
    binding?.phase === 'attached' && binding.ownership === 'agent';
  if (action === 'close' && !canFinish) {
    return reject('close_denied', '仅主 Agent 可关闭已核实来源的自建任务空间。');
  }
  if (managed && entry.createdBy !== 'agent') return reject('invalid_binding', '无法核实自建空间来源。');
  if (ownership === 'user' && managed) return reject('ownership_changed', '自建空间已由用户持有。');
  if (ownership !== 'user' && !binding) return reject('unregistered', '禁止接管未登记的任务空间。');
  if (action === 'resume' && (binding?.phase !== 'delegated' || binding.ownership !== ownership || ownership === 'agent')) {
    return reject('unverified_claim', '仅允许恢复已记录交还的空间。');
  }
  if (action === 'detach' && binding && ownership !== 'agent') {
    await save(file, { ...binding, phase: 'delegated', ownership });
    return { ...reject('detached', '控制权已交还用户。'), ok: true };
  }
  if (ownership === 'agent' && binding) {
    const recovering = action === 'detach' && user &&
      ['attaching', 'recovery_required', 'attached'].includes(binding.phase);
    if (!recovering && (binding.phase !== 'attached' || binding.ownership !== 'agent')) {
      return reject('unverified_claim', '接管未确认，请先 detach 核验并交还。');
    }
  }
  if (ownership === 'agentDelegatedToUser' && action !== 'resume') {
    return reject('delegated', '控制权在用户手中，确认用户已完成操作后用 resume 恢复。');
  }
  if (ownership === 'user') {
    if (!selecting || !policy.longTermAttachmentApproved) return reject('attach_required', '请先 attach 用户空间。');
    const now = new Date().toISOString();
    binding = {
      mode: 'user-space', spaceId: id, spaceName: name, profileId, createdBy: entry.createdBy ?? 'user',
      originalCreatedBy: 'user', ownership, phase: 'attaching', pages: binding?.pages ?? [], attachedAt: now, updatedAt: now,
    };
  }
  if (!binding) return reject('unregistered', '缺少空间绑定。');
  if (!selecting && action !== 'detach' && binding.phase !== 'attached') {
    return reject('recovery_required', '需核对控制权后恢复或交还。');
  }
  if (!managed && !policy.allowAutoNavigateUserSpace && ['open', 'goto', 'back'].includes(action)) {
    return reject('navigation_denied', '禁止导航用户空间。');
  }
  if (!selecting && action !== 'detach' && input.page && input.page !== (binding.pages[0]?.label ?? (managed ? 'p1' : undefined))) {
    return reject('page_denied', '只允许操作绑定的标签。');
  }
  if (action === 'detach') await recover(file, binding);
  if (selecting) {
    binding.ownership = ownership;
    binding.phase = 'attaching';
    await save(file, binding);
  }
  try {
    const result = await execute(binding);
    if (result.ok && result.status === 'closed' && action === 'close') {
      await rm(file);
      return result;
    }
    const after = result.ownershipAfter;
    if (result.status === 'space_changed' || (after !== 'agent' && after !== 'agentDelegatedToUser') ||
        (selecting && !result.ok && after === 'agent')) {
      await recover(file, binding);
      return { ...result, ownershipAfter: 'unknown', text: result.text + ' 控制权状态未知，可能仍由 Agent 持有。' };
    }
    binding.ownership = after;
    if (binding.ownership === 'agentDelegatedToUser') binding.phase = 'delegated';
    else if (result.ok && result.pageLabel && result.host && result.pathname) {
      binding.phase = 'attached';
      binding.pages = [{ label: result.pageLabel, host: result.host, pathname: result.pathname }];
    } else if (selecting || action === 'detach') binding.phase = 'recovery_required';
    await save(file, binding);
    return result;
  } catch (error) {
    await recover(file, binding);
    throw error;
  }
}

export function makeOpsBrowserTools(directory: string, actor: Actor): Tool[] {
  return [{
    name: 'ego_browser',
    description: '长期授权 attach 已有空间（默认数字 0，可指定 host），将返回的 pageLabel 作为 page 操作，完成后 detach。用户空间禁止导航和关闭。人工操作完成后 resume 同一 space。仅主 Agent 可 close 已登记自建空间。云资源写操作须明确指定资源与动作。click/fill/press/wait 需当前 ref，fill 需 value，press 需 key。',
    inputSchema: z.toJSONSchema(inputSchema),
    async execute(raw, context) {
      const input = inputSchema.parse(raw);
      input.space ??= policy.defaultUserSpaceId;
      let result: Result | undefined;
      const url = input.url && URL.canParse(input.url) ? new URL(input.url) : undefined;
      const audit = (status: string, output: string) => appendFile(join(directory, 'audit.jsonl'), JSON.stringify({
        time: new Date().toISOString(), callId: context.callId, actor, action: input.action, space: input.space,
        spaceId: result?.spaceId ?? (typeof input.space === 'number' ? input.space : undefined), profileId: result?.profileId,
        ownershipBefore: result?.ownershipBefore, ownershipAfter: result?.ownershipAfter ?? 'unknown',
        warning: result?.warning,
        url: url?.protocol === 'https:' && policy.allowedHosts.some(host => host === url.hostname)
          ? url.origin + url.pathname : undefined,
        page: input.page, label: result?.pageLabel, host: result?.host ?? input.host, ref: input.ref,
        status, resultStatus: result?.status, output: output.slice(0, 2000),
      }) + '\n', { mode: 0o600 });
      // A broken audit sink must prevent a claim, but must not trap a user's space.
      let auditUnavailable = false;
      await audit('started', '').catch(error => {
        if (input.action !== 'detach') throw error;
        auditUnavailable = true;
      });
      let unlock: (() => void) | undefined;
      let file: string | undefined;
      try {
        if (['open', 'goto'].includes(input.action) && !input.url) throw new Error('需要云控制台 HTTPS URL。');
        if (['click', 'fill', 'press', 'wait'].includes(input.action) && !input.ref) throw new Error('需要当前页面 ref。');
        if (input.action === 'fill' && !input.value) throw new Error('需要填写值。');
        if (input.action === 'press' && !input.key) throw new Error('需要按键。');
        const deadline = Date.now() + 30000;
        result = await invoke(input, context.signal, deadline);
        const entry = result.entry;
        if (entry) {
          const folder = join(directory, 'browser', 'attachments');
          const locks = join(folder, 'locks');
          await mkdir(locks, { recursive: true, mode: 0o700 });
          await chmod(folder, 0o700);
          await chmod(locks, 0o700);
          const key = entry.profileId + '-' + entry.id;
          const lock = join(locks, key + '.lock');
          unlock = acquire(lock);
          file = join(folder, key + '.json');
          result = await operate(file, entry, input, actor, async binding => {
            let screenshot = '';
            if (input.action === 'screenshot') {
              const path = join(directory, 'screenshots');
              await mkdir(path, { recursive: true, mode: 0o700 });
              screenshot = join(path, randomUUID() + '.png');
            }
            return invoke(input, context.signal, deadline, { entry, binding, screenshot, actor });
          });
        }
      } catch (error) {
        const diagnostic = error instanceof Error && (error.message.startsWith('ego-browser') || error.message.startsWith('需要'))
          ? error.message : '浏览器调用失败。';
        result = {
          ok: false, status: 'browser_error', spaceId: result?.spaceId, profileId: result?.profileId,
          ownershipBefore: result?.ownershipBefore, ownershipAfter: 'unknown',
          text: diagnostic + ' 控制权状态未知，可能仍由 Agent 持有。',
        };
      }
      const summary = input.action === 'fill' ? '填写内容已隐藏' : result.ok ? result.status : result.text;
      try {
        await audit(result.ok ? 'completed' : 'failed', summary);
        if (auditUnavailable) result.text = '起始审计写入失败。' + result.text;
      } catch {
        let message = '审计写入失败，控制权状态未知，可能仍由 Agent 持有。';
        if (file) {
          try {
            const binding = await readBinding(file);
            if (binding?.phase === 'attached') await recover(file, binding);
          } catch {
            message += ' 恢复状态写入失败。';
          }
        }
        result = { ok: false, status: 'audit_failed', ownershipAfter: 'unknown', text: message };
      } finally {
        try {
          unlock?.();
        } catch {
          result.ok = false;
          result.text = '空间锁释放失败。' + result.text;
        }
      }
      const { text, ...metadata } = result;
      return (JSON.stringify(metadata) + '\n' + text).slice(0, 32000);
    },
  }];
}
