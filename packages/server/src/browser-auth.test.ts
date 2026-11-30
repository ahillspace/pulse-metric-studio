import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { ProviderRegistry, config, registerLlmRoutes } from '@pulse-metric-studio/core';
import { CodexCliProvider } from '@pulse-metric-studio/core/dist/llm/providers/codex-cli.js';
import { BROWSER_BOOTSTRAP_HEADER, BROWSER_BOOTSTRAP_PATH, BROWSER_AUTH_ERROR } from '@pulse-metric-studio/shared';
import { registerBrowserAuthentication } from './browser-auth.js';
import { buildApp } from './app.js';

test('browser status and mutation handlers require an application capability', async () => {
  let effects = 0;
  const app = buildApp({ registerPulseRoutes(server) {
    server.get('/api/fixture/status', async () => ++effects);
    server.post('/api/fixture/change', async () => ++effects);
  } });
  try {
    const host = '127.0.0.1:4620';
    const status = await app.inject({ url: '/api/fixture/status', headers: { host } });
    assert.equal(status.statusCode, 403);
    assert.equal(status.json().code, 'application_authentication_required');
    for (const authorization of ['', 'Bearer malformed', 'Basic fixture', 'Bearer ' + '0'.repeat(64)]) {
      const response = await app.inject({ method: 'POST', url: '/api/fixture/change', headers: { host, authorization } });
      assert.equal(response.statusCode, 403);
    }
    assert.equal(effects, 0);
  } finally { await app.close(); }
});

function browserHeaders(host = '127.0.0.1:4620') {
  return {
    host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'empty', [BROWSER_BOOTSTRAP_HEADER]: '1',
  };
}

test('bootstrap requires a local browser fetch and rejects cross-origin, navigation and forwarded authority', async () => {
  const logs: string[] = [];
  const app = buildApp({}, { logStream: { write: message => logs.push(message) } });
  const headers = browserHeaders();
  try {
    for (const changed of [
      { origin: undefined }, { origin: 'null' }, { origin: 'http://localhost:5173' },
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': undefined },
      { 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-dest': 'iframe' }, { 'sec-fetch-dest': 'object' },
      { [BROWSER_BOOTSTRAP_HEADER]: undefined }, { [BROWSER_BOOTSTRAP_HEADER]: 'wrong' },
      { host: 'fixture.invalid:4620', origin: 'http://fixture.invalid:4620', forwarded: 'host=127.0.0.1:4620', 'x-forwarded-host': headers.host },
      browserHeaders('localhost:4621'), browserHeaders('localhost:5173'),
    ]) {
      const result = await app.inject({ method: 'POST', url: BROWSER_BOOTSTRAP_PATH, headers: Object.fromEntries(Object.entries({ ...headers, ...changed }).filter(([, value]) => value !== undefined)) });
      assert.equal(result.statusCode, 403);
      assert.equal(result.json().token, undefined);
      assert.equal(result.headers['access-control-allow-origin'], undefined);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
      const result = await app.inject({ method, url: BROWSER_BOOTSTRAP_PATH, headers });
      assert.equal(result.statusCode, 403);
      assert.equal(result.headers['access-control-allow-origin'], undefined);
    }
    const remote = await app.inject({ method: 'POST', url: BROWSER_BOOTSTRAP_PATH, remoteAddress: '192.0.2.20', headers });
    assert.equal(remote.statusCode, 403);

    const response = await app.inject({ method: 'POST', url: BROWSER_BOOTSTRAP_PATH, headers });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    const { token } = response.json();
    assert.ok(typeof token === 'string' && /^[a-f0-9]{64}$/.test(token));
    const appRequest = { url: '/api/tableau/status?restore=false', headers: { host: headers.host, authorization: `Bearer ${token}` } };
    assert.equal((await app.inject(appRequest)).statusCode, 200);
    const obsolete = await app.inject({ ...appRequest, url: '/api/desktop/bootstrap' });
    assert.equal(obsolete.statusCode, 404);
    assert.equal(obsolete.body.includes(token), false);
    assert.ok(logs.length > 0);
    assert.equal(logs.join('').includes(token), false);

    const restarted = buildApp();
    try {
      const stale = await restarted.inject(appRequest);
      assert.equal(stale.statusCode, 403);
      assert.equal(stale.json().code, BROWSER_AUTH_ERROR);
      assert.equal(stale.body.includes(token), false);
    } finally { await restarted.close(); }
  } finally { await app.close(); }
});

test('development proxy preserves the browser authority and requires the renderer capability', async () => {
  const app = buildApp({ registerPulseRoutes(server) { server.get('/api/fixture', async () => ({ ok: true })); } });
  const originalTarget = process.env.PULSE_METRIC_STUDIO_API_PROXY_TARGET;
  const previousDevPort = config.browserDevProxyPort;
  let vite: ViteDevServer | undefined;
  try {
    const backend = await app.listen({ host: '127.0.0.1', port: 0 });
    process.env.PULSE_METRIC_STUDIO_API_PROXY_TARGET = backend;
    const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
    vite = await createServer({ root: webRoot, configFile: webRoot + 'vite.config.ts', logLevel: 'silent', server: { host: '127.0.0.1', port: 0, hmr: false } });
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address !== 'string');
    config.browserDevProxyPort = address.port;
    const host = `127.0.0.1:${address.port}`;
    const proxy = `http://${host}`;
    assert.equal((await fetch(proxy + '/api/fixture')).status, 403);
    const bootstrap = await fetch(proxy + BROWSER_BOOTSTRAP_PATH, { method: 'POST', headers: browserHeaders(host), mode: 'same-origin' });
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.headers.get('access-control-allow-origin'), null);
    const { token } = await bootstrap.json() as { token: string };
    assert.deepEqual(await (await fetch(proxy + '/api/fixture', { headers: { authorization: `Bearer ${token}` } })).json(), { ok: true });
    assert.equal((await fetch(proxy)).headers.get('content-security-policy'), "frame-ancestors 'none'");
  } finally {
    if (originalTarget === undefined) delete process.env.PULSE_METRIC_STUDIO_API_PROXY_TARGET;
    else process.env.PULSE_METRIC_STUDIO_API_PROXY_TARGET = originalTarget;
    config.browserDevProxyPort = previousDevPort;
    await vite?.close();
    await app.close();
  }
});

test('only an authenticated POST reaches the configured CLI with its original arguments', async () => {
  const app = Fastify();
  const calls: Array<{ file: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const registry = new ProviderRegistry({ providerFactory: profile => new CodexCliProvider(profile, {
    resolve: async file => ({ file }),
    spawn: (file, args, options) => {
      calls.push({ file, args, env: options.env });
      throw new Error('Fixture launcher stopped at the process boundary.');
    },
  }) });
  await app.register(sensible);
  registerBrowserAuthentication(app);
  registerLlmRoutes(app, { service: registry });
  try {
    const headers = browserHeaders();
    const bootstrap = await app.inject({ method: 'POST', url: BROWSER_BOOTSTRAP_PATH, headers });
    const { token } = bootstrap.json();
    const path = '/api/llm/setup/codex-cli/status';
    const payload = { command: 'custom-fixture --profile "test account" --config "mcp fixture"' };
    for (const authorization of ['', 'Basic fixture', 'Bearer invalid', 'Bearer ' + '0'.repeat(64)]) {
      assert.equal((await app.inject({ method: 'POST', url: path, payload, headers: { host: headers.host, authorization } })).statusCode, 403);
    }
    for (const origin of [undefined, 'https://unrelated.example']) {
      assert.equal((await app.inject({ method: 'GET', url: path, headers: origin ? { host: headers.host, origin } : { host: headers.host } })).statusCode, 403);
    }
    assert.equal(calls.length, 0);
    const authorized = { host: headers.host, authorization: `Bearer ${token}` };
    assert.equal((await app.inject({ url: path, headers: authorized })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: path, headers: authorized, payload: { command: ['invalid'] } })).statusCode, 400);
    assert.equal(calls.length, 0);
    const setup = await app.inject({ method: 'POST', url: path, headers: authorized, payload });
    assert.equal(setup.statusCode, 200);
    assert.equal(setup.body.includes(token), false);
    assert.deepEqual(calls.map(call => [call.file, ...call.args]), [
      ['custom-fixture', '--profile', 'test account', '--config', 'mcp fixture', 'exec', '--help'],
    ]);
    assert.ok(!Object.values(calls[0].env ?? {}).includes(token));
  } finally { await app.close(); }
});
