import { resolve } from 'node:path';

export function gatewayDatabasePath(): string {
  const configured = process.env.WORKLITE_GATEWAY_DB_PATH?.trim();
  return configured ? resolve(process.cwd(), configured) : resolve(process.cwd(), '../../.data/deployment/worklite-gateway.db');
}
