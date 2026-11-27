import { modelRequestParameters, type ModelParameters } from '@worklite/contracts';
import { type Context, Hono } from 'hono';
import { addProviderModels, createProvider, deleteProvider, getProvider, listProviders, providerView, requestLog, requestLogReplay, requestLogs, requestLogTimeline, requestStats, updateProvider } from './worklite/provider-registry.ts';
import { codexAuthStatus, deleteCodexAccount, importCodexAccounts, refreshCodexAccount, startCodexLogin, updateCodexAccount } from './worklite/codex-auth.ts';
import { codexAccountUsages, codexRateLimits, codexRequestHandler } from './worklite/codex-transport.ts';
import { SYSTEM_ONE_TEST_INPUT, parseSystemOneTestOutput } from './worklite/systemone-test.ts';
import { canReadRequestLogBodies } from './worklite/request-log-capture.ts';
import { resolveUnifiedModel, UnifiedProxyError, type UnifiedProxyOperation } from './worklite/unified-proxy.ts';
import { codexBridgeAuthorized, magpieHealthy, removeMagpieProvider } from './magpie.ts';
import { discoverModels, relayModel } from './relay.ts';

const app = new Hono();
const operations = ['chat/completions', 'responses', 'messages', 'images/generations', 'systemone'] as const;

function parseJSON(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

app.get('/', async (c) => c.json({ name: 'magpie' }, await magpieHealthy() ? 200 : 503));
app.get('/worklite/runtime', (c) => c.json({
  releaseHash: process.env.WORKLITE_RELEASE_HASH ?? null,
  version: process.env.WORKLITE_VERSION ?? null,
  gatewayHash: process.env.WORKLITE_GATEWAY_HASH ?? null,
  wrapperPid: process.env.WORKLITE_GATEWAY_PID ? Number(process.env.WORKLITE_GATEWAY_PID) : null,
}));

app.get('/worklite/providers', async (c) => c.json(await listProviders()));
// Attribution filters select one platform surface's traffic. The same names apply to
// statistics and to request details, so a reader can move between the two stores
// without rewriting the question.
const attributionQuery = (c: Context) => ({
  surface: c.req.query('surface'),
  conversationId: c.req.query('conversationId'),
  agentRunId: c.req.query('agentRunId'),
  agentExecutionId: c.req.query('agentExecutionId'),
  executor: c.req.query('executor'),
  coderId: c.req.query('coderId'),
  teamRunId: c.req.query('teamRunId'),
  workflowId: c.req.query('workflowId'),
  workflowRunId: c.req.query('workflowRunId'),
  nodeRunId: c.req.query('nodeRunId'),
});
app.get('/worklite/stats', (c) => {
  try {
    return c.json(requestStats({ from: c.req.query('from'), to: c.req.query('to'), groupBy: c.req.query('groupBy'), ...attributionQuery(c) }));
  } catch (error) {
    return c.json({ message: error instanceof RangeError ? error.message : 'Gateway statistics are unavailable.' }, 400);
  }
});
app.get('/worklite/request-logs', (c) => {
  const statusClass = c.req.query('statusClass');
  try {
    return c.json(requestLogs({
      from: c.req.query('from'),
      to: c.req.query('to'),
      provider: c.req.query('provider'),
      model: c.req.query('model'),
      statusClass: statusClass === 'success' || statusClass === 'client_error' || statusClass === 'server_error' ? statusClass : undefined,
      ...attributionQuery(c),
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
      cursor: c.req.query('cursor'),
    }));
  } catch (error) {
    return c.json({ message: error instanceof RangeError ? error.message : 'Request logs are unavailable.' }, 400);
  }
});
app.get('/worklite/request-logs/timeline', (c) => {
  try {
    return c.json(requestLogTimeline({ from: c.req.query('from'), to: c.req.query('to'), teamRunId: c.req.query('teamRunId'), nodeRunId: c.req.query('nodeRunId') }));
  } catch (error) {
    return c.json({ message: error instanceof RangeError ? error.message : 'Request logs are unavailable.' }, 400);
  }
});
app.get('/worklite/request-logs/replay', (c) => {
  c.header('Cache-Control', 'no-store');
  if (!canReadRequestLogBodies(c.req.header('Authorization'))) {
    return c.json({ message: 'Gateway replay access is required.' }, 403);
  }
  try {
    return c.json(requestLogReplay(c.req.query()));
  } catch (error) {
    if (error instanceof RangeError) return c.json({ message: error.message }, 400);
    return c.json({ message: 'Gateway replay is unavailable.' }, 500);
  }
});
app.get('/worklite/request-logs/:requestLogId', (c) => {
  c.header('Cache-Control', 'no-store');
  const log = requestLog(c.req.param('requestLogId'), canReadRequestLogBodies(c.req.header('Authorization')));
  return log ? c.json(log) : c.json({ message: 'Request log not found.' }, 404);
});
app.get('/worklite/codex/auth/status', (c) => c.json(codexAuthStatus()));
app.get('/worklite/codex/rate-limits', async (c) => {
  try { return c.json(await codexRateLimits()); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Codex rate limits are unavailable.' }, 502); }
});
app.get('/worklite/codex/accounts/usage', async (c) => {
  try { return c.json(await codexAccountUsages()); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Codex account usage is unavailable.' }, 502); }
});
app.post('/worklite/codex/auth/login', (c) => c.json(startCodexLogin()));
app.post('/worklite/codex/accounts/import', async (c) => {
  try { return c.json(importCodexAccounts(await c.req.json())); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Codex account import failed.' }, 400); }
});
app.patch('/worklite/codex/accounts/:accountId', async (c) => {
  const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== 'boolean') return c.json({ message: 'Enabled must be a boolean.' }, 400);
  try { return c.json(updateCodexAccount(c.req.param('accountId'), body.enabled)); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Codex account update failed.' }, 404); }
});
app.post('/worklite/codex/accounts/:accountId/refresh', async (c) => {
  try { return c.json(await refreshCodexAccount(c.req.param('accountId'))); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Codex token refresh failed.' }, 502); }
});
app.delete('/worklite/codex/accounts/:accountId', (c) => c.json(deleteCodexAccount(c.req.param('accountId'))));
app.get('/worklite/providers/:providerId', async (c) => {
  const provider = await getProvider(c.req.param('providerId'));
  return provider ? c.json(providerView(provider)) : c.json({ message: 'Model provider not found.' }, 404);
});
app.post('/worklite/providers/:providerId/discover-models', async (c) => {
  const provider = await getProvider(c.req.param('providerId'));
  if (!provider) return c.json({ message: 'Model provider not found.' }, 404);
  try { return c.json({ models: await discoverModels(provider, c.req.raw.signal) }); }
  catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Provider model discovery failed.' }, 502); }
});
type ResponsesTestPayload = {
  output_text?: string;
  output?: Array<{ type?: string; content?: unknown; summary?: unknown }>;
};

const responseContentText = (content: unknown): string => {
  const parts = Array.isArray(content) ? content : content ? [content] : [];
  return parts.map((part) => (
    part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? (part as { text: string }).text
      : ''
  )).join('');
};

// Providers often explain a rejected provider test in their error body; surfacing it avoids reporting a
// misleading generic failure (for example an authentication error caused by a wrong request path).
const upstreamErrorText = (raw: string): string => {
  try {
    const payload = JSON.parse(raw) as { error?: unknown; message?: unknown };
    const error = payload?.error;
    const message = typeof error === 'string'
      ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : payload?.message;
    return typeof message === 'string' ? message.trim().slice(0, 500) : '';
  } catch {
    return '';
  }
};

const parseResponsesTestOutput = (payload: ResponsesTestPayload): string => {
  const sections: string[] = [];

  for (const item of payload.output ?? []) {
    if (item.type === 'reasoning') {
      const reasoning = [responseContentText(item.content), responseContentText(item.summary)]
        .filter((text) => text.length > 0)
        .join('\n');
      if (reasoning) sections.push(`Reasoning\n${reasoning}`);
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      const response = item.content.map((part) => {
        if (!part || typeof part !== 'object') return '';
        const content = part as { type?: string; text?: unknown; refusal?: unknown };
        if (content.type === 'refusal') return typeof content.refusal === 'string' ? content.refusal : '';
        return typeof content.text === 'string' ? content.text : '';
      }).join('');
      if (response) sections.push(`Response\n${response}`);
    }
  }

  return sections.join('\n\n');
};

app.post('/worklite/providers/:providerId/test', async (c) => {
  const provider = await getProvider(c.req.param('providerId'));
  if (!provider) return c.json({ message: 'Model provider not found.' }, 404);
  const input = await c.req.json().catch(() => null) as { model?: unknown; modelParameters?: ModelParameters } | null;
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  if (!model) return c.json({ message: 'Select a model before testing this provider.' }, 400);
  if (!provider.models.includes(model)) return c.json({ message: 'The selected model is not configured for this provider.' }, 400);
  let parameters: Record<string, unknown>;
  try { parameters = modelRequestParameters(provider.protocol, input?.modelParameters); }
  catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Invalid model parameters.' }, 400); }
  const requestLogId = `glog_${crypto.randomUUID()}`;
  const headers = new Headers({ 'content-type': 'application/json', 'x-worklite-surface': 'provider_test', 'x-worklite-log-id': requestLogId });
  const prompt = '你好';
  const isCodex = provider.protocol === 'codex/responses';
  const isMessages = provider.protocol === 'anthropic/messages';
  const isResponses = isCodex || provider.protocol === 'openai/responses';
  const isSystemOne = provider.protocol === 'typesafe/systemone';
  const operation = isSystemOne ? 'systemone' : isMessages ? 'messages' : isResponses ? 'responses' : 'chat/completions';
  const body = isSystemOne ? SYSTEM_ONE_TEST_INPUT
    : isCodex ? { input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], store: false, stream: true }
    : isMessages ? { max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }
    : isResponses ? { input: prompt, max_output_tokens: 1024 }
    : { messages: [{ role: 'user', content: prompt }], max_tokens: 32 };
  const upstream = await relayModel({ provider, model, operation, headers, signal: c.req.raw.signal, body: { ...body, ...parameters, model } });
  const raw = await upstream.text();
  if (isSystemOne) {
    const output = parseSystemOneTestOutput(parseJSON(raw));
    if (!upstream.ok || !output) {
      const message = upstream.ok ? 'TypeSafe provider returned an invalid System One response.' : upstreamErrorText(raw) || 'Provider connection failed.';
      return c.json({ message, requestLogId, protocol: 'typesafe/systemone', testInput: SYSTEM_ONE_TEST_INPUT }, (upstream.ok ? 502 : upstream.status) as 400);
    }
    return c.json({ connection: 'connected', protocol: provider.protocol, model, input: SYSTEM_ONE_TEST_INPUT, output, traceId: crypto.randomUUID() });
  }

  if (!upstream.ok) {
    const detail = upstreamErrorText(raw);
    return c.json({ message: detail ? `Provider connection failed: ${detail}` : 'Provider connection failed.', requestLogId }, upstream.status as 400);
  }
  let payload: { choices?: Array<{ message?: { content?: string } }>; content?: Array<{ type?: string; text?: string }>; output_text?: string; output?: Array<{ type?: string; content?: unknown; summary?: unknown }> } = {};
  try { payload = JSON.parse(raw); } catch { /* Keep the empty payload when the upstream response is not JSON. */ }
  const streamedResponse = [...raw.matchAll(/"delta":"((?:\\.|[^"\\])*)"/g)].map((match) => JSON.parse(`"${match[1]}"`)).join('');
  const response = isResponses
    ? parseResponsesTestOutput(payload) || payload.output_text || streamedResponse
    : isMessages
        ? payload.content?.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('') ?? ''
        : payload.choices?.[0]?.message?.content ?? '';
  return c.json({ connection: 'connected', protocol: provider.protocol, model, prompt, response, traceId: crypto.randomUUID() });
});
app.post('/worklite/providers', async (c) => {
  try { return c.json(await createProvider(await c.req.json()), 201); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Provider could not be created.' }, 400); }
});
app.patch('/worklite/providers/:providerId', async (c) => {
  try { return c.json(await updateProvider(c.req.param('providerId'), await c.req.json())); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Provider could not be updated.' }, 400); }
});
app.patch('/worklite/providers/:providerId/models', async (c) => {
  try {
    return c.json(await addProviderModels(c.req.param('providerId'), await c.req.json()));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Provider models could not be updated.';
    return c.json({ message }, message === 'Model provider not found.' ? 404 : 400);
  }
});
app.delete('/worklite/providers/:providerId', async (c) => {
  try { await deleteProvider(c.req.param('providerId')); await removeMagpieProvider(c.req.param('providerId')); return c.body(null, 204); } catch (error) { return c.json({ message: error instanceof Error ? error.message : 'Provider could not be deleted.' }, 404); }
});

app.post('/worklite/discover-models', async (c) => {
  try {
    const input = await c.req.json<Parameters<typeof discoverModels>[0] & { owner?: string }>();
    return c.json({ models: await discoverModels(input, c.req.raw.signal, input.owner) });
  } catch (error) {
    return c.json({ message: error instanceof Error ? error.message : 'Provider model discovery failed.' }, 502);
  }
});

app.on(['GET', 'POST'], '/worklite/codex-upstream/*', async (c) => {
  if (!codexBridgeAuthorized(c.req.header('authorization'))) return c.notFound();
  return codexRequestHandler(c.req.raw, c.req.method === 'POST' ? await c.req.json() : undefined);
});

async function proxy(c: Context, operation: UnifiedProxyOperation | 'messages/count_tokens', providerId?: string): Promise<Response> {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body.model !== 'string') return c.json({ error: { message: 'A model is required.' } }, 400);
  const headers = new Headers(c.req.raw.headers);
  let model = body.model;
  const protocolOperation = operation === 'messages/count_tokens' ? 'messages' : operation;
  try {
    if (!providerId) {
      const selection = resolveUnifiedModel(model, protocolOperation, await listProviders());
      providerId = selection.providerId;
      model = selection.modelId;
      if (!headers.has('x-worklite-surface')) headers.set('x-worklite-surface', 'external');
    }
    const provider = await getProvider(providerId);
    if (!provider) return c.json({ error: { message: 'Model provider not found.' } }, 404);
    resolveUnifiedModel(`${provider.name}/${model}`, protocolOperation, [provider]);
    return relayModel({ provider, model, operation, body: { ...body, model }, headers, signal: c.req.raw.signal, search: new URL(c.req.url).search });
  } catch (error) {
    if (error instanceof UnifiedProxyError) return c.json({ error: { message: error.message } }, error.status);
    throw error;
  }
}

app.get('/v1/models', async (c) => c.json({
  object: 'list',
  data: (await listProviders()).flatMap((provider) => provider.models.map((model) => ({
    id: `${provider.name}/${model}`, object: 'model' as const, created: 0, owned_by: provider.name,
  }))),
}));
for (const operation of operations) {
  app.post(`/v1/${operation}`, (c) => proxy(c, operation));
  app.post(`/worklite/proxy/${operation}`, (c) => {
    const providerId = c.req.header('x-worklite-provider-id');
    return providerId ? proxy(c, operation, providerId) : c.notFound();
  });
}

app.post('/v1/messages/count_tokens', (c) => proxy(c, 'messages/count_tokens'));

app.post('/v1/responses/compact', async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body) return c.json({ error: { message: 'A model is required.' } }, 400);
  try {
    const selection = resolveUnifiedModel(body.model, 'responses', await listProviders());
    const provider = await getProvider(selection.providerId);
    if (!provider) return c.notFound();
    return relayModel({
      provider, model: selection.modelId, operation: 'responses/compact', body,
      headers: c.req.raw.headers, signal: c.req.raw.signal,
    });
  } catch (error) {
    if (error instanceof UnifiedProxyError) return c.json({ error: { message: error.message } }, error.status);
    throw error;
  }
});

export default app;
