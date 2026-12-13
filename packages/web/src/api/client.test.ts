import { useTestBrowserSession } from '../../test/browser-session';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, extractErrorMessage } from './client.js';

useTestBrowserSession();

test('reconciliation requests non-restoring status while normal initialization still restores', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const paths: unknown[] = [];
  globalThis.fetch = async (url) => { paths.push(url); return Response.json({ connected: false }); };
  await api.status({ restore: false });
  await api.status();
  assert.deepEqual(paths, ['/api/tableau/status?restore=false', '/api/tableau/status']);
});

test('status accepts a default site and rejects malformed success responses', async (t) => {
  const session = {
    connectionId: 'saved', sessionGeneration: 0, serverUrl: 'https://tableau.example',
    siteContentUrl: '', siteId: 'site', userId: 'owner',
  };
  let body = JSON.stringify({ connected: true, session });
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  assert.deepEqual(await api.status(), { connected: true, session });
  const unavailable = {
    connected: true, reachable: false, availabilityError: 'Profile unavailable.',
    session: { ...session, groupCreation: { state: 'unknown', reasonCode: 'check_failed', message: 'Not verified.' } },
  };
  body = JSON.stringify(unavailable);
  assert.deepEqual(await api.status({ restore: false }), unavailable);

  for (const invalid of [
    {}, { connected: 'false' }, { connected: true }, { connected: true, session: {} },
    { connected: true, session: { ...session, sessionGeneration: -1 } },
    { connected: true, session: { ...session, userId: '' } },
    { connected: true, session: { ...session, groupCreation: { state: 'allowed' } } },
    { connected: true, session, availabilityError: {} },
  ]) {
    body = JSON.stringify(invalid);
    await assert.rejects(api.status(), /invalid Tableau connection status/);
  }
});

test('disconnect binds its request to the captured backend session', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let input: unknown;
  let init: RequestInit | undefined;
  globalThis.fetch = async (url, request) => {
    input = url; init = request;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  await api.disconnect({ connectionId: 'connection-a', sessionGeneration: 7 });
  assert.equal(input, '/api/tableau/disconnect');
  assert.equal(init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(init?.body)), { connectionId: 'connection-a', sessionGeneration: 7 });
});

test('uses a string error field verbatim', () => {
  assert.equal(extractErrorMessage({ error: 'Boom' }, 500), 'Boom');
});

test('coerces a structured error object to its message, not "[object Object]"', () => {
  const message = extractErrorMessage({ error: { message: 'Field not found', code: 404904 } }, 404);
  assert.equal(message, 'Field not found');
});

test('serializes a structured error object with no message field', () => {
  const message = extractErrorMessage({ error: { code: 400706, path: 'dimensions' } }, 400);
  assert.notEqual(message, '[object Object]');
  assert.ok(message.includes('400706'));
});

test('falls back to a top-level message field', () => {
  assert.equal(extractErrorMessage({ message: 'Not Found' }, 404), 'Not Found');
});

test('falls back to a generic message with the status when nothing usable is present', () => {
  assert.equal(extractErrorMessage(null, 503), 'Request failed (503)');
  assert.equal(extractErrorMessage({ error: '' }, 502), 'Request failed (502)');
});
