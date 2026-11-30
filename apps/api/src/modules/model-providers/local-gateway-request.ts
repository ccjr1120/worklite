import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';

function loopback(url: string): boolean {
  const parsed = URL.parse(url);
  return !!parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
}

function isLocalGatewayRequest(request: Request): boolean {
  const address = request.socket?.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return false;

  const origin = request.get('origin');
  return loopback(`http://${request.get('host')}`) &&
    (origin === undefined || loopback(origin)) && request.get('sec-fetch-site') !== 'cross-site';
}

export function requireLocalGatewayRequest(request: Request, message: string): void {
  if (!isLocalGatewayRequest(request)) throw new ForbiddenException(message);
}

export function isLocalChatRequest(request: Request): boolean {
  // Server-side Skill requests also use loopback. Check for a local Chat client.
  return isLocalGatewayRequest(request) && (request.get('origin') !== undefined || request.get('x-chat-channel') === 'cli');
}
