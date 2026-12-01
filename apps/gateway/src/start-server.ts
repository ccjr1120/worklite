import { serve } from '@hono/node-server';
import app from './index.ts';
import { closeSubscriptionSignIns } from './subscriptions/accounts.ts';
import { closeSubscriptionTurns } from './subscriptions/responses.ts';
import { prepareGatewayDatabase, startGatewayDatabaseMaintenance, stopGatewayDatabaseMaintenance } from './worklite/provider-registry.ts';

const port = Number(process.env.WORKLITE_GATEWAY_PORT ?? 23392);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WorkLite Gateway port.');
let server: ReturnType<typeof serve> | undefined;
let stopping = false;

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  server?.close();
  stopGatewayDatabaseMaintenance();
  await Promise.all([closeSubscriptionSignIns(), closeSubscriptionTurns()]);
  process.exit(code);
}

process.once('SIGTERM', () => void stop(0));
process.once('SIGINT', () => void stop(0));
try {
  prepareGatewayDatabase();
  if (!stopping) {
    startGatewayDatabaseMaintenance();
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
    server.once('error', (error) => {
      console.error(error.message);
      void stop(1);
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'WorkLite Gateway failed to start.');
  await stop(1);
}
