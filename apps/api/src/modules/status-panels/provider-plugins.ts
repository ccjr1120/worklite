import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Logger } from '@nestjs/common';
import { BUILTIN_STATUS_PROVIDERS } from './providers';
import type { StatusProvider } from './status-provider';

// A real dynamic import: bundlers and TypeScript's CommonJS output must not rewrite it into require().
type ModuleImporter = (specifier: string) => Promise<{ default?: unknown }>;
const nativeImport = new Function('specifier', 'return import(specifier)') as ModuleImporter;

const isProvider = (value: unknown): value is StatusProvider => {
  const provider = value as Partial<StatusProvider> | null;
  return !!provider && typeof provider.type === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(provider.type)
    && typeof provider.validateSource === 'function' && typeof provider.fetchItem === 'function';
};

/**
 * Built-in providers plus trusted local plugins from `<directory>/providers/*.mjs`.
 * Plugins run with the API's privileges, so only files the user placed there are loaded;
 * a plugin cannot replace a built-in or another plugin's type.
 */
export async function loadStatusProviders(directory: string, logger?: Logger, importModule: ModuleImporter = nativeImport): Promise<Map<string, StatusProvider>> {
  const providers = new Map<string, StatusProvider>(BUILTIN_STATUS_PROVIDERS.map((provider) => [provider.type, provider]));
  const pluginDirectory = join(directory, 'providers');
  let names: string[];
  try { names = readdirSync(pluginDirectory).filter((name) => name.endsWith('.mjs')).sort(); } catch { return providers; }
  for (const name of names) {
    try {
      const loaded = (await importModule(pathToFileURL(join(pluginDirectory, name)).href)).default;
      if (!isProvider(loaded)) throw new Error('default export is not a status provider');
      if (providers.has(loaded.type)) throw new Error(`provider type "${loaded.type}" is already registered`);
      providers.set(loaded.type, loaded);
    } catch (error) {
      logger?.warn(`Status provider plugin ${name} skipped: ${error instanceof Error ? error.message : 'load failed'}`);
    }
  }
  return providers;
}
