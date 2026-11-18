import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { Injectable, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';

const managementURL = 'http://127.0.0.1:8317/v8/management';
const callbackPort = 51121;
const callbackPath = '/oauth-callback';
const loginTimeout = 5 * 60_000;

type LoginStatus = 'pending' | 'connected' | 'failed' | 'expired';
type Login = { authorizationUrl: string; sessionId: string };
type Session = Login & { state: string; key: string; status: LoginStatus; submitted: boolean };

@Injectable()
export class AntigravityAuthService implements OnModuleDestroy {
  private session?: Session;
  private starting?: Promise<Login>;
  private callbackServer?: Server;
  private expiry?: ReturnType<typeof setTimeout>;

  startLogin(): Promise<Login> {
    if (this.session?.status === 'pending') return Promise.resolve(this.loginView(this.session));
    this.starting ??= this.openLogin().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async accountStatus(): Promise<{ status: 'connected' | 'disconnected' }> {
    const key = await this.managementKey();
    const { files } = await this.managementRequest(key, '/credentials');
    if (!Array.isArray(files)) {
      throw new ServiceUnavailableException('无法读取 CLIProxyAPI 授权状态。');
    }
    const authorized = files.some((file) => file?.provider === 'antigravity'
      && file.source === 'file' && file.disabled === false);
    return { status: authorized ? 'connected' : 'disconnected' };
  }

  async status(sessionId: string): Promise<{ status: LoginStatus }> {
    const session = this.session;
    if (!session || session.sessionId !== sessionId) return { status: 'expired' };
    if (session.status === 'pending' && session.submitted) {
      const query = new URLSearchParams({ state: session.state });
      const { status } = await this.managementRequest(session.key, `/oauth/status?${query}`);
      if (session.status === 'pending' && (status === 'ok' || status === 'error')) {
        session.status = status === 'ok' ? 'connected' : 'failed';
        this.closeCallback();
      }
    }
    return { status: session.status };
  }

  onModuleDestroy(): void {
    this.closeCallback();
  }

  private async openLogin(): Promise<Login> {
    const key = await this.managementKey();
    const server = createServer((request, response) => {
      void this.handleCallback(request, response).catch(() => {
        this.reply(response, 502, '未能转交 Google 授权结果。请刷新此页重试。');
      });
    });
    try {
      await new Promise<void>((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(callbackPort, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolvePromise();
        });
      });
    } catch {
      throw new ServiceUnavailableException('Antigravity 授权回调端口 51121 不可用。');
    }
    this.callbackServer = server;

    try {
      const payload = await this.managementRequest(key, '/oauth/auth-url?provider=antigravity');
      const authorizationUrl = typeof payload.url === 'string' ? new URL(payload.url) : null;
      const state = payload.state;
      if (payload.status !== 'ok' || typeof state !== 'string' || !state
        || authorizationUrl?.origin !== 'https://accounts.google.com'
        || authorizationUrl.searchParams.get('state') !== state
        || authorizationUrl.searchParams.get('redirect_uri') !== `http://localhost:${callbackPort}${callbackPath}`) {
        throw new Error('Invalid Antigravity OAuth response');
      }
      const session: Session = {
        authorizationUrl: authorizationUrl.href,
        sessionId: randomUUID(),
        state,
        key,
        status: 'pending',
        submitted: false,
      };
      this.session = session;
      this.expiry = setTimeout(() => {
        session.status = 'expired';
        this.closeCallback();
      }, loginTimeout);
      this.expiry.unref();
      return this.loginView(session);
    } catch {
      this.closeCallback();
      throw new ServiceUnavailableException('无法发起 Antigravity 登录。请检查本机 CLIProxyAPI 服务。');
    }
  }

  private async handleCallback(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://localhost:${callbackPort}`);
    const session = this.session;
    if (request.method !== 'GET' || url.pathname !== callbackPath || session?.status !== 'pending'
      || url.searchParams.get('state') !== session.state) {
      this.reply(response, 400, 'Antigravity 授权请求已失效。请从 WorkLite 重新发起登录。');
      return;
    }
    if (session.submitted) {
      this.reply(response, 200, '已收到 Google 授权结果。请返回 WorkLite。');
      return;
    }
    const code = url.searchParams.get('code');
    const denied = url.searchParams.has('error') || url.searchParams.has('error_description');
    if (!code && !denied) {
      this.reply(response, 400, '未收到 Google 授权结果。请从 WorkLite 重试。');
      return;
    }
    session.submitted = true;
    try {
      const result = await this.managementRequest(session.key, '/oauth/callback', {
        provider: 'antigravity',
        state: session.state,
        ...(denied ? { error: 'access_denied' } : { code }),
      });
      if (result.status !== 'ok') throw new Error('Callback rejected');
    } catch (error) {
      session.submitted = false;
      throw error;
    }
    this.reply(response, 200, '已收到 Google 授权结果。请返回 WorkLite 查看登录状态。');
  }

  private async managementKey(): Promise<string> {
    const root = process.env.WORKLITE_PROJECT_ROOT || process.cwd();
    const path = resolve(root, '.data/cliproxyapi/management.env');
    try {
      const key = parseEnv(await readFile(path, 'utf8')).MANAGEMENT_PASSWORD;
      if (key) return key;
    } catch {
      // Keep the credential's contents out of errors and logs.
    }
    throw new ServiceUnavailableException('请先初始化并启动本机 CLIProxyAPI。');
  }

  private async managementRequest(key: string, path: string, body?: object): Promise<Record<string, unknown>> {
    try {
      const response = await fetch(managementURL + path, {
        headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      });
      if (response.ok) return await response.json() as Record<string, unknown>;
    } catch {
      // Return a stable error without exposing upstream payloads.
    }
    throw new ServiceUnavailableException('无法连接本机 CLIProxyAPI 管理接口。');
  }

  private loginView(session: Session): Login {
    return { authorizationUrl: session.authorizationUrl, sessionId: session.sessionId };
  }

  private reply(response: ServerResponse, status: number, message: string): void {
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' });
    response.end(message);
  }

  private closeCallback(): void {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.callbackServer?.close();
    this.callbackServer = undefined;
  }
}
