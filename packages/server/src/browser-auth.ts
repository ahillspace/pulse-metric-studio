import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '@pulse-metric-studio/core';
import { BROWSER_AUTH_CHALLENGE, BROWSER_AUTH_ERROR, BROWSER_BOOTSTRAP_HEADER, BROWSER_BOOTSTRAP_PATH } from '@pulse-metric-studio/shared';

function trustedLocalHost(request: FastifyRequest): boolean {
  const socket = request.raw.socket;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket.remoteAddress ?? '')) return false;
  // Vite forwards the browser's Host unchanged. Forwarded headers never select an origin.
  const authority = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/.exec(request.headers.host ?? '');
  if (!authority) return false;
  const port = Number(authority[1] ?? 80);
  return port === (socket.localPort ?? config.port) || port === config.browserDevProxyPort;
}

export function registerBrowserAuthentication(app: FastifyInstance): void {
  const capability = randomBytes(32);
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url ?? '';
    if (!route.startsWith('/api/') && !/^\/api(?:[/?]|$)/.test(request.url)) return;
    const origin = request.headers.origin;
    const isBootstrap = request.method === 'POST' && route === BROWSER_BOOTSTRAP_PATH;
    const sameOrigin = origin === `http://${request.headers.host}`;
    if (!trustedLocalHost(request) || (origin !== undefined && !sameOrigin)) {
      return reply.code(403).send({ code: BROWSER_AUTH_ERROR, message: 'Open Pulse using its local application address.' });
    }
    if (isBootstrap) {
      if (sameOrigin && request.url === BROWSER_BOOTSTRAP_PATH && request.headers[BROWSER_BOOTSTRAP_HEADER] === '1'
        && request.headers['sec-fetch-site'] === 'same-origin' && request.headers['sec-fetch-mode'] === 'same-origin'
        && request.headers['sec-fetch-dest'] === 'empty') return;
      return reply.code(403).send({ code: BROWSER_AUTH_ERROR, message: 'Open Pulse in a local browser window to authenticate.' });
    }
    const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '');
    if (match && timingSafeEqual(capability, Buffer.from(match[1], 'hex'))) return;
    return reply.code(403).header('Cache-Control', 'no-store').header('WWW-Authenticate', BROWSER_AUTH_CHALLENGE)
      .send({ code: BROWSER_AUTH_ERROR, message: 'The local application session expired. Reload Pulse to reconnect.' });
  });
  app.post(BROWSER_BOOTSTRAP_PATH, async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ token: capability.toString('hex') }));
}
