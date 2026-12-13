import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BROWSER_AUTH_CHALLENGE, BROWSER_AUTH_ERROR, BROWSER_BOOTSTRAP_HEADER, BROWSER_BOOTSTRAP_PATH } from '@pulse-metric-studio/shared';
import { createBrowserTransport } from './desktop-transport';

const tokens = ['a'.repeat(64), 'b'.repeat(64)];
const change = { method: 'POST', body: '{"review":"original"}', headers: { 'Content-Type': 'application/json' } };
const challenge = () => Response.json({ code: BROWSER_AUTH_ERROR }, { status: 403, headers: { 'WWW-Authenticate': BROWSER_AUTH_CHALLENGE } });

test('concurrent requests refresh a restarted server capability once and dispatch each mutation once', async () => {
  let generation = 0, bootstraps = 0;
  const writes: Array<{ path: string; body: BodyInit | null | undefined }> = [];
  const send = createBrowserTransport(async (input, init) => {
    const path = String(input), headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.mode, 'same-origin');
    assert.ok(tokens.every(token => !path.includes(token)));
    if (path === BROWSER_BOOTSTRAP_PATH) {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.cache, 'no-store');
      assert.equal(headers.get(BROWSER_BOOTSTRAP_HEADER), '1');
      assert.equal(headers.has('Authorization'), false);
      bootstraps++;
      return Response.json({ token: tokens[generation] });
    }
    if (headers.get('authorization') !== 'Bearer ' + tokens[generation]) return challenge();
    writes.push({ path, body: init?.body });
    return Response.json({ ok: true });
  });
  await send('/api/initial', change);
  generation++;
  await Promise.all([send('/api/first', change), send('/api/second', change)]);
  assert.equal(bootstraps, 2);
  assert.deepEqual(writes, ['initial', 'first', 'second'].map(name => ({ path: '/api/' + name, body: change.body })));
});

test('only the pre-handler application challenge permits one repeat', async () => {
  let attempts = 0, bootstraps = 0, result: Response | Error = challenge();
  const send = createBrowserTransport(async (input) => {
    if (input === BROWSER_BOOTSTRAP_PATH) {
      bootstraps++;
      return Response.json({ token: tokens[0] });
    }
    attempts++;
    if (result instanceof Error) throw result;
    return result;
  });
  assert.equal((await send('/api/change', change)).status, 403);
  assert.equal(attempts, 2);
  assert.equal(bootstraps, 2);
  for (const status of [401, 403, 500]) {
    attempts = 0;
    result = Response.json({ message: 'Provider refused' }, { status });
    assert.equal((await send('/api/change', change)).status, status);
    assert.equal(attempts, 1);
  }
  attempts = 0;
  result = new TypeError('Lost response');
  await assert.rejects(send('/api/change', change), /Lost response/);
  assert.equal(attempts, 1);
});

test('aborting a caller waiting for a shared bootstrap leaves other callers intact', async () => {
  let complete!: (response: Response) => void;
  const bootstrapping = new Promise<Response>(resolve => { complete = resolve; });
  const calls: string[] = [];
  const send = createBrowserTransport(async input => {
    calls.push(String(input));
    return input === BROWSER_BOOTSTRAP_PATH ? bootstrapping : Response.json({ ok: true });
  });
  const abort = new AbortController();
  const cancelled = send('/api/cancelled', { ...change, signal: abort.signal });
  const admitted = send('/api/admitted', change);
  abort.abort(new Error('Closed editor'));
  await assert.rejects(cancelled, /Closed editor/);
  complete(Response.json({ token: tokens[0] }));
  assert.equal((await admitted).status, 200);
  assert.deepEqual(calls, [BROWSER_BOOTSTRAP_PATH, '/api/admitted']);
});

test('untrusted destinations and paths outside the API fail before acquiring a capability', async () => {
  let requests = 0;
  const send = createBrowserTransport(async () => { requests++; return Response.json({}); });
  for (const path of ['https://example.test/api/pulse', '//example.test/api/pulse', '/api/../private', '/api/%2e%2e/private', 'api/pulse']) {
    await assert.rejects(send(path, change), /local application API path/);
  }
  assert.equal(requests, 0);
});

test('rejected bootstrap gives a local recovery action without exposing response text or sending the mutation', async () => {
  const send = createBrowserTransport(async path => {
    assert.equal(path, BROWSER_BOOTSTRAP_PATH);
    return Response.json({ message: 'fixture response detail' }, { status: 403 });
  });
  await assert.rejects(send('/api/change', change), error =>
    error instanceof Error && /reload the page/.test(error.message) && !error.message.includes('fixture response detail'));
});
