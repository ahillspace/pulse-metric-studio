import { createHmac, randomBytes } from 'node:crypto';
import type { InjectOptions } from 'fastify';
import { buildApp } from '../app.js';

/** Exercise normal route handlers through the signed native request boundary. */
export function authenticatedApp(...[hooks, options]: Parameters<typeof buildApp>) {
  const token = randomBytes(32).toString('hex');
  const app = buildApp(hooks, { ...options, desktopToken: token });
  return {
    close: () => app.close(),
    inject(input: string | InjectOptions) {
      const request = typeof input === 'string' ? { url: input } : input;
      const method = request.method ?? 'GET';
      const nonce = randomBytes(32).toString('hex');
      const timestamp = String(Date.now());
      const signature = createHmac('sha256', token).update(`request:${method}\n${request.url}\n${nonce}\n${timestamp}`).digest('hex');
      return app.inject({ ...request, headers: {
        ...request.headers, 'x-pulse-nonce': nonce, 'x-pulse-timestamp': timestamp, 'x-pulse-signature': signature,
      } });
    },
  };
}
