import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { applyWalSizeLimit, databaseMaintenanceSettings } from './maintenance';
import * as schema from './schema';


// Serialize short synchronous filesystem changes across processes. The guard
// contains no application data and SQLite releases the lock on process exit.
export function withFileGuard<T>(path: string, change: () => T): T {
  const guard = new BetterSqlite3(path, { timeout: 1000 });
  try {
    return guard.transaction(change).immediate();
  } finally {
    guard.close();
  }
}

export function createDb(filePath: string) {
  const path = filePath === ':memory:' ? filePath : (isAbsolute(filePath) ? filePath : resolve(process.cwd(), filePath));
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const client = new BetterSqlite3(path);
  // WAL keeps readers off the writer's lock; rollback mode made every read wait behind
  // the continuous event-stream writes. busy_timeout turns lock contention into a wait
  // instead of an immediate SQLITE_BUSY error.
  if ((client.pragma('page_count', { simple: true }) as number) === 0) client.pragma('auto_vacuum = INCREMENTAL');
  client.pragma('journal_mode = WAL');
  client.pragma('busy_timeout = 5000');
  client.pragma('foreign_keys = ON');
  applyWalSizeLimit(client, databaseMaintenanceSettings());
  return drizzle(client, { schema });
}

export type Database = ReturnType<typeof createDb>;

export async function initializeDatabase(db: Database): Promise<void> {
  const migrationsFolder = [
    resolve(process.cwd(), 'packages/db/drizzle'),
    resolve(process.cwd(), '../../packages/db/drizzle'),
  ].find((candidate) => existsSync(candidate));
  if (!migrationsFolder) throw new Error('Drizzle migrations folder could not be located.');
  migrate(db, { migrationsFolder });
  db.$client.exec(`
    INSERT INTO workspaces (id, slug, name) VALUES ('workspace_personal', 'personal', 'Personal Workspace') ON CONFLICT (slug) DO NOTHING;
    INSERT INTO workspace_settings (workspace_id) SELECT id FROM workspaces WHERE slug = 'personal' ON CONFLICT (workspace_id) DO NOTHING;
    INSERT INTO chat_channels (id, workspace_id) SELECT 'wechat', id FROM workspaces WHERE slug = 'personal' ON CONFLICT (id) DO NOTHING;
  `);
}
