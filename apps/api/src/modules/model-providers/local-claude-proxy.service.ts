import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { LOCAL_CLAUDE_MODEL_ROLES, type LocalClaudeModelRole, type LocalClaudeProxyModels, type LocalClaudeProxyView } from '@worklite/contracts';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree, type Node, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { localGatewayBaseUrl } from '../agents/project-executor.types';
import { GatewayService } from './gateway.service';

const GATEWAY_TOKEN = 'worklite-claude-code';
const MODEL_ENV = {
  default: 'ANTHROPIC_DEFAULT_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  subagent: 'CLAUDE_CODE_SUBAGENT_MODEL',
} as const satisfies Record<LocalClaudeModelRole, string>;
const modelSelection = z.record(z.enum(LOCAL_CLAUDE_MODEL_ROLES), z.string().min(1).nullable());
const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'ANTHROPIC_SMALL_FAST_MODEL',
  ...Object.values(MODEL_ENV),
] as const;
const TOP_LEVEL_KEYS = ['model', 'apiKeyHelper'] as const;
type RoutingValues = Partial<Record<typeof ENV_KEYS[number] | typeof TOP_LEVEL_KEYS[number], string>>;
const ROUTING_PATHS = [
  ...TOP_LEVEL_KEYS.map((key) => ({ key, path: [key] })),
  ...ENV_KEYS.map((key) => ({ key, path: ['env', key] })),
];
type RoutingSnapshot = { hadEnv: boolean; values: RoutingValues };

function readOptionalFile(path: string): string | null {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function resolveSettingsPath(path: string): string {
  // Edit the target of an existing settings symlink so dotfiles setups keep working.
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) {
      return join(resolveSettingsPath(dirname(path)), basename(path));
    }
    throw error;
  }
}

function hasUniqueProperties(node: Node): boolean {
  const keys = (node.children ?? []).map((property) => property.children?.[0]?.value);
  return new Set(keys).size === keys.length;
}

function readRouting(source: string): RoutingSnapshot {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { allowTrailingComma: true });
  const env = root && findNodeAtLocation(root, ['env']);
  if (errors.length || root?.type !== 'object' || !hasUniqueProperties(root) ||
      (env && (env.type !== 'object' || !hasUniqueProperties(env)))) {
    throw new BadRequestException('Claude Code 的 settings.json 格式无效，请修正后重试。');
  }

  const values: RoutingValues = {};
  for (const { key, path } of ROUTING_PATHS) {
    const node = findNodeAtLocation(root, path);
    if (!node) continue;
    if (node.type !== 'string') throw new BadRequestException('Claude Code 的代理或模型配置格式无效。');
    values[key] = getNodeValue(node) as string;
  }
  return { hadEnv: Boolean(env), values };
}

function editRouting(source: string, snapshot: RoutingSnapshot): string {
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' };
  const options = { formattingOptions };
  const target = ROUTING_PATHS.reduce((document, { key, path }) => (
    applyEdits(document, modify(document, path, snapshot.values[key], options))
  ), source);
  const root = parseTree(target, [], { allowTrailingComma: true });
  const env = root && findNodeAtLocation(root, ['env']);
  return !snapshot.hadEnv && env?.children?.length === 0
    ? applyEdits(target, modify(target, ['env'], undefined, options))
    : target;
}

function replaceFile(path: string, contents: string, original: string | null): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx', flush: true });
    if (readOptionalFile(path) !== original) throw new ConflictException('Claude Code 配置刚刚被修改，请重试。');
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function isProxied(values: RoutingValues): boolean {
  return values.ANTHROPIC_AUTH_TOKEN === GATEWAY_TOKEN && /^http:\/\/127\.0\.0\.1:\d+$/.test(values.ANTHROPIC_BASE_URL ?? '');
}

function configuredModels(values: RoutingValues): LocalClaudeProxyModels {
  return {
    default: values[MODEL_ENV.default] ?? null,
    haiku: values[MODEL_ENV.haiku] ?? null,
    sonnet: values[MODEL_ENV.sonnet] ?? null,
    opus: values[MODEL_ENV.opus] ?? null,
    fable: values[MODEL_ENV.fable] ?? null,
    subagent: values[MODEL_ENV.subagent] ?? null,
  };
}

function readLocalSettings() {
  const home = homedir();
  const directory = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  const path = resolveSettingsPath(resolve(directory, 'settings.json'));
  const isolatedPath = resolveSettingsPath(join(home, '.worklite', 'claude', 'settings.json'));
  if (path === isolatedPath) throw new BadRequestException('本机 Claude Code 配置不能指向 WorkLite Agent 的配置。');
  const original = readOptionalFile(path);
  const source = original ?? '{}\n';
  const routing = readRouting(source);
  const backupId = createHash('sha256').update(path).digest('hex');
  const backupPath = join(home, '.worklite', 'claude-proxy-backups', `${backupId}.json`);
  return { path, original, source, routing, backupPath };
}

@Injectable()
export class LocalClaudeProxyService {
  constructor(private readonly gateway: GatewayService) {}

  status(): LocalClaudeProxyView {
    const { routing } = readLocalSettings();
    const enabled = isProxied(routing.values);
    return { enabled, models: enabled ? configuredModels(routing.values) : null };
  }

  async apply(selection: unknown, signal?: AbortSignal): Promise<LocalClaudeProxyView> {
    const parsed = modelSelection.safeParse(selection);
    if (!parsed.success || !parsed.data.default) throw new BadRequestException('请选择 Claude Code 的默认模型及各档位映射。');
    const models = parsed.data;
    const defaultModel = parsed.data.default;
    const providers = await this.gateway.providers();
    signal?.throwIfAborted();
    const available = new Set(providers
      .filter((provider) => provider.protocol === 'anthropic/messages' && provider.status === 'connected')
      .flatMap((provider) => provider.models.map((id) => `${provider.name}/${id}`)));
    if (Object.values(models).some((model) => model !== null && !available.has(model))) {
      throw new BadRequestException('所选模型无法通过 Anthropic Messages 协议使用。');
    }

    const { path, original, source, routing, backupPath } = readLocalSettings();
    const backup = readOptionalFile(backupPath);
    if (isProxied(routing.values)) {
      if (backup === null) throw new ConflictException('找不到切换前的 Claude Code 配置备份。');
    } else {
      // Save only the fields this switch owns, before replacing settings.json.
      replaceFile(backupPath, JSON.stringify(routing), backup);
    }

    const values: RoutingValues = {
      model: defaultModel,
      ANTHROPIC_BASE_URL: localGatewayBaseUrl(),
      ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN,
      // Also set the model selected by the Default entry in /model.
      ANTHROPIC_DEFAULT_MODEL: defaultModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: models.haiku ?? defaultModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: models.sonnet ?? defaultModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: models.opus ?? defaultModel,
      ANTHROPIC_DEFAULT_FABLE_MODEL: models.fable ?? undefined,
      CLAUDE_CODE_SUBAGENT_MODEL: models.subagent ?? undefined,
    };
    replaceFile(path, editRouting(source, { hadEnv: true, values }), original);
    return { enabled: true, models: configuredModels(values) };
  }

  restore(): LocalClaudeProxyView {
    const { path, original, source, routing, backupPath } = readLocalSettings();
    if (isProxied(routing.values)) {
      const backup = readOptionalFile(backupPath);
      if (backup === null) throw new ConflictException('找不到切换前的 Claude Code 配置备份。');
      let previous: RoutingSnapshot;
      try {
        previous = JSON.parse(backup) as RoutingSnapshot;
        if (typeof previous.hadEnv !== 'boolean' || !previous.values || Array.isArray(previous.values) ||
            typeof previous.values !== 'object' || Object.values(previous.values).some((value) => typeof value !== 'string')) {
          throw new Error('Invalid routing snapshot');
        }
      } catch {
        throw new ConflictException('切换前的 Claude Code 配置备份无法读取。');
      }
      replaceFile(path, editRouting(source, previous), original);
      rmSync(backupPath, { force: true });
    }
    return { enabled: false, models: null };
  }
}
