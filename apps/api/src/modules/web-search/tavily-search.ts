import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { GatewayToolDefinition } from '@worklite/model-gateway';

const MAX_QUERY_CHARS = 400;
const MAX_RESULTS = 5;

export const WEB_SEARCH_TOOL: GatewayToolDefinition = {
  name: 'web_search',
  description: 'Search the public web for relevant sources and return links with short excerpts.',
  executionMode: 'parallel',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: { query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS } },
  },
};

export async function searchWeb(rawQuery: string, signal?: AbortSignal) {
  const query = rawQuery.trim();
  if (!query || query.length > MAX_QUERY_CHARS) throw new BadRequestException(`Search query must contain 1–${MAX_QUERY_CHARS} characters.`);
  const home = homedir();
  const env = {
    HOME: home,
    PATH: [join(home, '.local', 'bin'), process.env.PATH].filter(Boolean).join(delimiter),
    TAVILY_API_KEY: process.env.TAVILY_API_KEY,
  };
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile('tvly', ['search', '--max-results', String(MAX_RESULTS), '--json', '-'], {
      cwd: home, env, signal, timeout: 20_000, maxBuffer: 128_000,
    }, (error, output) => {
      if (!error) return resolve(output);
      if (signal?.aborted) return reject(signal.reason);
      const message = error.code === 'ENOENT' ? 'Tavily CLI (tvly) is unavailable on the WorkLite host.'
        : error.code === 3 ? 'Tavily search authentication failed. Check the WorkLite host’s Tavily login.'
        : error.killed ? 'Tavily search timed out.'
        : 'Tavily search failed. The service may be unavailable or rate limited.';
      reject(new ServiceUnavailableException(message));
    });
    // Stdin keeps the query out of the child’s command line and cannot be parsed as CLI flags.
    child.stdin?.on('error', () => {}).end(query);
  });
  let payload: { results?: unknown } | null;
  try { payload = JSON.parse(stdout); }
  catch { throw new ServiceUnavailableException('Tavily returned invalid search results.'); }
  if (!Array.isArray(payload?.results)) throw new ServiceUnavailableException('Tavily returned invalid search results.');
  const results = payload.results.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const { title, url, content } = entry as Record<string, unknown>;
    if (typeof url !== 'string' || url.length > 1_024 || !/^https?:\/\//i.test(url)) return [];
    return [{ url, title: typeof title === 'string' ? title.slice(0, 160) : '', excerpt: typeof content === 'string' ? content.slice(0, 400) : '' }];
  }).slice(0, MAX_RESULTS);
  return { results };
}
