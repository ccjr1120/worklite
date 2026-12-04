import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export const sessionSeconds = 12 * 60 * 60;
const maximumSessions = 64;
const tokenPattern = /^[a-f0-9]{64}$/;
const digest = (token) => createHash('sha256').update(token).digest('hex');

function readSessions(file) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16_384) {
      throw new Error('The remote WorkLite session store must be a private regular file (mode 0600 or stricter).');
    }
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

export function createRemoteSessions({ sessionFile, origin, username, passwordHash }) {
  const scope = createHmac('sha256', passwordHash).update(JSON.stringify([origin, username])).digest('hex');
  const sessions = new Map();

  function persist(records) {
    const entries = [...records].map(([key, { expiresAt }]) => [key, expiresAt]);
    const temporary = `${sessionFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ scope, entries }), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, sessionFile);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function closeSession(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    clearTimeout(session.timer);
    session.controller.abort();
  }

  function openSession(key, expiresAt) {
    const controller = new AbortController();
    setMaxListeners(0, controller.signal);
    const timer = setTimeout(() => closeSession(key), Math.max(0, expiresAt - Date.now())).unref();
    sessions.set(key, { controller, expiresAt, timer });
  }

  const saved = readSessions(sessionFile);
  if (saved?.scope === scope && Array.isArray(saved.entries)) {
    const now = Date.now();
    for (const entry of saved.entries.slice(-maximumSessions)) {
      if (!Array.isArray(entry)) continue;
      const [key, expiresAt] = entry;
      if (typeof key !== 'string' || !tokenPattern.test(key) || sessions.has(key)) continue;
      if (Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + sessionSeconds * 1000) openSession(key, expiresAt);
    }
  } else if (saved !== undefined) {
    persist(sessions);
  }

  return {
    get(token) {
      if (!token) return;
      const key = digest(token);
      const session = sessions.get(key);
      if (session && session.expiresAt <= Date.now()) {
        closeSession(key);
        return;
      }
      return session;
    },
    issue(previousToken) {
      const next = new Map(sessions);
      if (previousToken) next.delete(digest(previousToken));
      if (next.size >= maximumSessions) next.delete(next.keys().next().value);
      const token = randomBytes(32).toString('hex');
      const key = digest(token);
      const expiresAt = Date.now() + sessionSeconds * 1000;
      next.set(key, { expiresAt });
      persist(next);
      for (const active of sessions.keys()) if (!next.has(active)) closeSession(active);
      openSession(key, expiresAt);
      return token;
    },
    revoke(token) {
      if (!token) return;
      const key = digest(token);
      if (!sessions.has(key)) return;
      const next = new Map(sessions);
      next.delete(key);
      persist(next);
      closeSession(key);
    },
    close() {
      for (const key of sessions.keys()) closeSession(key);
    },
  };
}
