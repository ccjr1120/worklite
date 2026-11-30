import { dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import app from './index.ts';
import { startMagpie, stopMagpie } from './magpie.ts';
import { gatewayDatabasePath, prepareGatewayDatabase, startGatewayDatabaseMaintenance, stopGatewayDatabaseMaintenance } from './worklite/provider-registry.ts';

const port = Number(process.env.WORKLITE_GATEWAY_PORT ?? 23392);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WorkLite Gateway port.');
let server: ReturnType<typeof serve> | undefined;
let stopping = false;

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  server?.close();
  stopGatewayDatabaseMaintenance();
  await stopMagpie();
  process.exit(code);
}

process.once('SIGTERM', () => void stop(0));
process.once('SIGINT', () => void stop(0));
try {
  prepareGatewayDatabase();
  await startMagpie(join(dirname(gatewayDatabasePath()), 'magpie'), () => void stop(1));
  if (!stopping) {
    startGatewayDatabaseMaintenance();
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
    server.once('error', (error) => {
      console.error(error.message);
      void stop(1);
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Magpie Gateway failed to start.');
  await stop(1);
}
