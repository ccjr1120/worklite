import { createHmac, randomBytes } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { hash, readCredentials, writeCredentials } from './remote-credentials.mjs';

const digestPattern = /^[a-f0-9]{64}$/;

export function createRemoteSessions({ sessionFile, origin, username, passwordHash }) {
  const scope = createHmac('sha256', passwordHash).update(JSON.stringify([origin, username])).digest('hex');
  const saved = readCredentials(sessionFile);
  const sessions = new Map();
  if (saved?.scope === scope && Array.isArray(saved.entries)) {
    for (const key of saved.entries) {
      if (typeof key === 'string' && digestPattern.test(key)) sessions.set(key, null);
    }
  } else if (saved !== undefined) {
    writeCredentials(sessionFile, { scope, entries: [] });
  }

  function persist(entries) {
    writeCredentials(sessionFile, { scope, entries: [...entries] });
  }

  function closeSession(key) {
    sessions.get(key)?.abort();
    sessions.delete(key);
  }

  return {
    get(token) {
      if (!token) return;
      const key = hash(token).toString('hex');
      if (!sessions.has(key)) return;
      let controller = sessions.get(key);
      if (!controller) {
        controller = new AbortController();
        setMaxListeners(0, controller.signal);
        sessions.set(key, controller);
      }
      return controller.signal;
    },
    issue(previousToken) {
      const previous = previousToken ? hash(previousToken).toString('hex') : undefined;
      const token = randomBytes(32).toString('hex');
      const key = hash(token).toString('hex');
      const next = new Set(sessions.keys());
      next.delete(previous);
      next.add(key);
      persist(next);
      closeSession(previous);
      sessions.set(key, null);
      return token;
    },
    revoke(token) {
      if (!token) return;
      const key = hash(token).toString('hex');
      if (!sessions.has(key)) return;
      const next = new Set(sessions.keys());
      next.delete(key);
      persist(next);
      closeSession(key);
    },
    close() {
      for (const key of sessions.keys()) closeSession(key);
    },
  };
}
