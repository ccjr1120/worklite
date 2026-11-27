import { createHash } from 'node:crypto';

const GATEWAY_ENV_KEYS = [
  'NODE_ENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SECRET_ENCRYPTION_KEY',
  'CODEX_ACCESS_TOKEN', 'CODEX_ACCOUNT_ID', 'CODEX_UPSTREAM_URL', 'CODEX_CLIENT_VERSION',
  'CODEX_USER_AGENT', 'CODEX_ORIGINATOR', 'CODEX_RESIDENCY', 'CODEX_OAUTH_CALLBACK_ENABLED',
  'GATEWAY_REQUEST_LOG_CAPTURE_BODIES', 'GATEWAY_REQUEST_LOG_REPLAY_TOKEN', 'GATEWAY_REQUEST_LOG_MAX_BODY_MIB',
  'GATEWAY_REQUEST_LOG_RETENTION_HOURS',
];

const GATEWAY_FILE = (path) => path.startsWith('apps/gateway/src/')
  || path === 'apps/gateway/package.json'
  || path === 'apps/gateway/tsconfig.json'
  || path === 'scripts/magpie-binary.mjs'
  || path === 'scripts/managed-gateway.mjs'
  || path === 'pnpm-lock.yaml'
  || path === 'pnpm-workspace.yaml';

export function gatewayFingerprint(files, environment = process.env) {
  const source = files
    .filter((file) => GATEWAY_FILE(file.path))
    .map(({ path, hash, mode, symlink }) => ({ path, hash, mode, symlink }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const configuration = Object.fromEntries(GATEWAY_ENV_KEYS.map((key) => [key, environment[key] ?? null]));
  return createHash('sha256').update(JSON.stringify({ source, configuration })).digest('hex');
}

