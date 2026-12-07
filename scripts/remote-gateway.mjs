import { hash, readCredentials } from './remote-credentials.mjs';

const keyFormat = /^wlg_[a-f0-9]{64}$/;
const modelApi = '/api/gateway/v1';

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

export function acceptsGatewayKey(path, { authorization, 'x-api-key': header }) {
  const key = authorization?.match(/^Bearer (wlg_[a-f0-9]{64})$/i)?.[1] ?? header;
  if (typeof key !== 'string' || !keyFormat.test(key)) return false;
  const entries = readCredentials(path);
  if (entries === undefined) return false;
  if (!Array.isArray(entries)) throw new Error('Invalid WorkLite Gateway key store.');
  const digest = hash(key).toString('hex');
  return entries.some((entry) => entry.digest === digest);
}
