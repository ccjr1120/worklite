import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { WorkLiteGuideSection } from '@worklite/contracts';
import { workliteReleaseRoot } from '../../infrastructure/release-root';

function group<Id extends string>(title: string, pages: Array<[Id, string]>) {
  return pages.map(([id, pageTitle]) => ({ id, title: pageTitle, group: title }));
}

export const guideDirectory = [
  ...group('快速开始', [
    ['quick_start', '启动、登录与第一次对话'],
    ['first_task', '第一次派发项目任务'],
  ]),
  ...group('对话与会话', [
    ['channels', 'Web 与会话管理'],
    ['cli', 'CLI 连接与命令'],
    ['wechat', '微信绑定与消息'],
  ]),
  ...group('项目与后台任务', [
    ['projects', '定位项目与安排工作'],
    ['background_tasks', '进度、回传、取消与续办'],
  ]),
  ...group('Agent 与工具', [
    ['agents', 'Chat、Coder 与子 Agent'],
    ['file_tools', '搜索、读取与写入配置'],
    ['guide_maintenance', '查阅与维护使用指南'],
  ]),
  ...group('模型与 Gateway', [
    ['models', '提供商与模型选择'],
    ['gateway', '账号池与第三方 API'],
    ['records', '用量、请求记录与回放'],
  ]),
  ...group('部署与排错', [
    ['deployment', '启动、部署与重启'],
    ['remote_access', '远程连接与 HTTPS'],
    ['troubleshooting', '常见故障与排查顺序'],
  ]),
];
export type WorkliteGuideTopic = (typeof guideDirectory)[number]['id'];

export const guideTopicSchema = {
  type: 'string',
  enum: guideDirectory.map(({ id }) => id),
  description: guideDirectory.map(({ id, title }) => id + '（' + title + '）').join('、'),
} as const;

export type GuideInvestigation = { topic: WorkliteGuideTopic; question: string };
type Source = { path: string; line: number };
type GuideNote = { title: string; markdown: string; sources: Source[] };
type StoredNote = GuideNote & { queryHash: string };

const MAX_NOTE_BYTES = 12 * 1024;
const REPORT_FENCE = /\n\x60{3}worklite-guide[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}(?=\r?\n|$)/;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export function guideLink(topic: WorkliteGuideTopic): string {
  return '/guide?section=' + encodeURIComponent(topic);
}

export function guideTaskRequirement({ topic, question }: GuideInvestigation): string {
  const title = guideDirectory.find(({ id }) => id === topic)!.title;
  return [
    '调查 WorkLite 使用问题，核验后用于补充《' + title + '》。',
    '',
    question,
    '',
    '最终回报先向用户回答问题。给出操作步骤、适用条件及已核验的行为。',
    '有可复用且已验证的结论时，在回报末尾另起一行追加以下格式。title 用简短稳定的专题名，markdown 写正文，sources 列出实际读取的仓库相对路径及对应行号。把实际结论填入 JSON。',
    '\x60\x60\x60worklite-guide',
    '{"title":"实际专题标题","markdown":"实际核验的指南正文","sources":[{"path":"apps/example/source.ts","line":1}]}',
    '\x60\x60\x60',
    '只调查，只读核验，不修改源码、配置、运行状态或指南文件。正文只写可复用的产品行为，省略对话内容、凭据、主机路径、实例配置和个人信息。',
    '证据不足时向用户说明缺少什么，并省略 worklite-guide 区块。',
  ].join('\n');
}

export async function readGuideSections(dataDirectory: string): Promise<WorkLiteGuideSection[]> {
  return Promise.all(guideDirectory.map(async (page) => {
    const { markdown, notes } = await readGuidePage(dataDirectory, page.id);
    return { ...page, markdown: renderPage(markdown, notes) };
  }));
}

function renderPage(markdown: string, notes: StoredNote[]): string {
  const additions = notes.map((note) => [
    '## ' + note.title,
    note.markdown,
    '核验依据 ' + note.sources.map(({ path, line }) => '\x60' + path + ':' + line + '\x60').join('、'),
  ].join('\n\n'));
  return [markdown, ...additions].join('\n\n');
}

export async function lookupGuide(dataDirectory: string, topic?: WorkliteGuideTopic, query?: string) {
  if (!topic && !query) {
    return { directory: guideDirectory.map((page) => ({ ...page, link: guideLink(page.id) })) };
  }
  if (topic && !query) {
    const page = guideDirectory.find(({ id }) => id === topic)!;
    const { markdown, notes } = await readGuidePage(dataDirectory, topic);
    const fullPage = renderPage(markdown, notes);
    return {
      title: page.title, link: guideLink(topic), guide: fullPage.slice(0, 24_000),
      truncated: fullPage.length > 24_000,
    };
  }

  const phrase = normalize(query ?? '');
  const queryHash = hash(phrase);
  const terms = [...new Set([...segmenter.segment(phrase)]
    .filter(({ isWordLike, segment }) => isWordLike && segment.length > 1)
    .map(({ segment }) => segment))];
  const focus = topic ? guideDirectory.filter(({ id }) => id === topic) : guideDirectory;
  const candidates = await Promise.all(focus.map(async ({ id, title }) => {
    const { markdown, notes } = await readGuidePage(dataDirectory, id);
    return [
      { topic: id, title, markdown, queryHash: '', sources: [] as Source[] },
      ...notes.map((note) => ({ topic: id, ...note })),
    ];
  }));
  const matches = candidates.flat().map(({ queryHash: original, ...entry }) => ({
    entry,
    score: (original === queryHash ? 150 : 0)
      + matchScore(normalize(entry.title), phrase, terms) * 3
      + matchScore(normalize(entry.markdown), phrase, terms),
  })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, 3)
    .map(({ entry }) => ({
      ...entry, markdown: entry.markdown.slice(0, 6000), link: guideLink(entry.topic),
    }));
  return { matches };
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function normalize(text: string): string {
  return text.toLowerCase().trim().replace(/[\s\p{P}]+/gu, ' ').trim();
}

function matchScore(text: string, phrase: string, terms: string[]): number {
  const base = phrase && text.includes(phrase) ? 20 : 0;
  return base + terms.filter((term) => text.includes(term)).length;
}

async function readGuidePage(dataDirectory: string, topic: WorkliteGuideTopic) {
  const directory = join(dataDirectory, topic);
  const [markdown, files] = await Promise.all([
    readFile(join(workliteReleaseRoot(), 'docs', 'guide', topic + '.md'), 'utf8'),
    readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }),
  ]);
  const notes = await Promise.all(files.filter((file) => file.isFile() && /^[a-f0-9]{64}\.json$/.test(file.name))
    .map(async (file) => JSON.parse(await readFile(join(directory, file.name), 'utf8')) as StoredNote));
  return { markdown: markdown.trim(), notes: notes.sort((a, b) => a.title.localeCompare(b.title, 'zh')) };
}

export async function completeGuideInvestigation(
  dataDirectory: string, repository: string, investigation: GuideInvestigation, summary: string, signal: AbortSignal,
): Promise<{ summary: string; saved: boolean }> {
  const report = summary.match(REPORT_FENCE);
  const answer = (report ? summary.slice(0, report.index) : summary).trim();
  const note = report && parseGuideNote(report[1]);
  if (!answer || !note || !await sourcesExist(repository, note.sources)) return { summary: answer, saved: false };

  const directory = join(dataDirectory, investigation.topic);
  const file = join(directory, hash(normalize(note.title)) + '.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const stored: StoredNote = { ...note, queryHash: hash(normalize(investigation.question)) };
    await writeFile(temporary, JSON.stringify(stored) + '\n', { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return { summary: answer, saved: true };
}

function parseGuideNote(text: string): GuideNote | undefined {
  if (Buffer.byteLength(text) > MAX_NOTE_BYTES) return;
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return; }
  if (typeof value !== 'object' || value === null) return;
  const { title, markdown, sources } = value as Partial<GuideNote>;
  if (typeof title !== 'string' || !title.trim() || title.length > 100 || /[\r\n]/.test(title)
    || typeof markdown !== 'string' || !markdown.trim() || !Array.isArray(sources) || sources.length < 1 || sources.length > 8
    || !sources.every(validSource)) return;
  return { title: title.trim(), markdown: markdown.trim(), sources };
}

function validSource(source: unknown): source is Source {
  if (typeof source !== 'object' || source === null) return false;
  const { path, line } = source as Partial<Source>;
  return typeof path === 'string' && /^(?:(?:apps|packages|scripts|docs)\/[\w./-]+|README\.md|AGENTS\.md|package\.json)$/.test(path)
    && path.split('/').every((part) => part && !part.startsWith('.'))
    && typeof line === 'number' && Number.isSafeInteger(line) && line > 0;
}

async function sourcesExist(repository: string, sources: Source[]): Promise<boolean> {
  const root = await realpath(repository);
  return (await Promise.all(sources.map(async ({ path, line }) => {
    const file = await realpath(resolve(root, path)).catch(() => '');
    if (!file) return false;
    const offset = relative(root, file);
    if (!offset || isAbsolute(offset) || offset.startsWith('..' + sep) || offset === '..') return false;
    const info = await stat(file);
    return info.isFile() && info.size <= 2 * 1024 * 1024 && (await readFile(file, 'utf8')).split('\n').length >= line;
  }))).every(Boolean);
}
