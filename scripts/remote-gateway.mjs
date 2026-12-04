import { randomBytes, randomUUID } from 'node:crypto';
import { hash, readCredentials, writeCredentials } from './remote-credentials.mjs';

const keyFormat = /^wlg_[a-f0-9]{64}$/;
const modelApi = '/api/gateway/v1';
export const gatewayKeysPath = '/api/gateway/api-keys';

const modelOperations = new Set([
  'chat/completions', 'responses', 'responses/compact', 'messages', 'images/generations', 'systemone',
]);

export function isGatewayModelPath(path) {
  return path === modelApi || path.startsWith(modelApi + '/');
}

export function supportsGatewayModelRequest(path, method) {
  if (path === modelApi + '/models') return method === 'GET' || method === 'HEAD';
  return method === 'POST' && modelOperations.has(path.slice(modelApi.length + 1));
}

export function createRemoteGateway(path) {
  const saved = readCredentials(path);
  if (saved !== undefined && !Array.isArray(saved)) throw new Error('Invalid WorkLite Gateway key store.');
  let entries = saved ?? [];

  function persist(next) {
    writeCredentials(path, next);
    entries = next;
  }

  return {
    accepts({ authorization, 'x-api-key': header }) {
      const key = authorization?.match(/^Bearer (wlg_[a-f0-9]{64})$/i)?.[1] ?? header;
      if (typeof key !== 'string' || !keyFormat.test(key)) return false;
      const digest = hash(key).toString('hex');
      return entries.some((entry) => entry.digest === digest);
    },
    list() {
      return entries.map(({ id, name }) => ({ id, name }));
    },
    generate(name) {
      const key = 'wlg_' + randomBytes(32).toString('hex');
      const id = randomUUID();
      persist([...entries, { id, name, digest: hash(key).toString('hex') }]);
      return { id, name, key };
    },
    revoke(id) {
      const next = entries.filter((entry) => entry.id !== id);
      if (next.length !== entries.length) persist(next);
    },
  };
}
