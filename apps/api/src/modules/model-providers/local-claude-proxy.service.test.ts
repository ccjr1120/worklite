import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayService } from './gateway.service';
import { LocalClaudeProxyService } from './local-claude-proxy.service';

const gateway = {
  providers: vi.fn(async () => [
    { name: 'anthropic', protocol: 'anthropic/messages', status: 'connected', models: ['sonnet', 'haiku'] },
    { name: 'openai', protocol: 'openai/responses', status: 'connected', models: ['gpt'] },
  ]),
};
const service = new LocalClaudeProxyService(gateway as unknown as GatewayService);
let home: string;
let settings: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'worklite-claude-proxy-'));
  settings = join(home, '.claude', 'settings.json');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  vi.stubEnv('WORKLITE_GATEWAY_PORT', '23492');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('local Claude Code proxy', () => {
  it('switches models and restores the previous routing while keeping unrelated edits', async () => {
    mkdirSync(join(home, '.claude'));
    const original = `{
      // Keep personal settings.
      "model": "previous",
      "apiKeyHelper": "/path/to/helper",
      "env": {
        "ANTHROPIC_BASE_URL": "https://previous.example",
        "ANTHROPIC_API_KEY": "previous-key",
        "ANTHROPIC_MODEL": "previous-override",
        "ANTHROPIC_CUSTOM_HEADERS": "X-Test: previous-header",
        "CLAUDE_CODE_USE_BEDROCK": "1",
        "OTHER_ENV": "keep",
      },
      "permissions": { "allow": ["Read"] },
      "enabledPlugins": { "custom@local": true },
    }`;
    writeFileSync(settings, original);

    await expect(service.apply('anthropic/sonnet')).resolves.toEqual({ enabled: true, appliedModel: 'anthropic/sonnet' });
    expect(service.status()).toEqual({ enabled: true, appliedModel: 'anthropic/sonnet' });
    const applied = parse(readFileSync(settings, 'utf8'));
    expect(applied).toMatchObject({
      model: 'anthropic/sonnet',
      permissions: { allow: ['Read'] },
      enabledPlugins: { 'custom@local': true },
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:23492',
        ANTHROPIC_AUTH_TOKEN: 'worklite-claude-code',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic/sonnet',
        OTHER_ENV: 'keep',
      },
    });
    expect(applied).not.toHaveProperty('apiKeyHelper');
    expect(applied.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(applied.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(applied.env).not.toHaveProperty('CLAUDE_CODE_USE_BEDROCK');

    await service.apply('anthropic/haiku');
    const backupDirectory = join(home, '.worklite', 'claude-proxy-backups');
    const [backup] = readdirSync(backupDirectory);
    if (process.platform !== 'win32') expect(statSync(join(backupDirectory, backup)).mode & 0o777).toBe(0o600);
    expect(service.status()).toEqual({ enabled: true, appliedModel: 'anthropic/haiku' });
    const switched = readFileSync(settings, 'utf8');
    writeFileSync(settings, applyEdits(switched, modify(switched, ['language'], 'Chinese', {})));

    expect(service.restore()).toEqual({ enabled: false, appliedModel: null });
    const restored = readFileSync(settings, 'utf8');
    expect(restored).toContain('// Keep personal settings.');
    expect(parse(restored)).toEqual({ ...parse(original), language: 'Chinese' });
    expect(readdirSync(backupDirectory)).toEqual([]);
  });

  it('creates settings in a custom config directory through a directory symlink', async () => {
    const target = join(home, 'dotfiles');
    const link = join(home, 'claude-config');
    mkdirSync(target);
    symlinkSync(target, link, 'junction');
    vi.stubEnv('CLAUDE_CONFIG_DIR', link);

    await service.apply('anthropic/sonnet');
    const targetSettings = join(target, 'settings.json');
    expect(parse(readFileSync(targetSettings, 'utf8')).model).toBe('anthropic/sonnet');
    expect(service.restore().enabled).toBe(false);
    expect(parse(readFileSync(targetSettings, 'utf8'))).toEqual({});
  });

  it('leaves settings alone for unsupported models and malformed configuration', async () => {
    mkdirSync(join(home, '.claude'));
    writeFileSync(settings, '{"env": []}');
    await expect(service.apply('openai/gpt')).rejects.toThrow('Anthropic Messages');
    await expect(service.apply('anthropic/sonnet')).rejects.toThrow('settings.json 格式无效');
    expect(readFileSync(settings, 'utf8')).toBe('{"env": []}');
  });

  it('refuses to route the isolated WorkLite Agent configuration', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.worklite', 'claude'));
    await expect(service.apply('anthropic/sonnet')).rejects.toThrow('WorkLite Agent');
  });
});
