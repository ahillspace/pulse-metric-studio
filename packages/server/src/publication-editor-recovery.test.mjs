import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearSession, closeDb, config, getSessionGeneration, setSession, TableauError } from '@pulse-metric-studio/core';
import { registerPulseRoutes } from '@pulse-metric-studio/pulse';
import { defaultPulseMetric, emptyPulseDocument } from '@pulse-metric-studio/shared';
import { buildApp } from './app.ts';
import { pulseApi } from '../../web/src/features/pulse/api/client.ts';
import { activeEditor, createAuthorController } from '../../web/src/features/pulse/author/controller.ts';
import { setSessionOwner } from '../../web/src/features/pulse/shell/session-events.ts';
import { catalog, field, session } from '../../web/src/features/pulse/testing/fixtures.ts';

test('Author recovers a lost response across renderer and backend restarts and reviews only eligible definitions', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pulse-editor-recovery-'));
  config.dataDir = directory;
  config.dbPath = path.join(directory, 'test.db');
  const metadata = catalog();
  const names = ['Sales', 'Margin', 'Forecast', 'Budget'];
  metadata.measures = names.map(name => field(name));
  const writes = [];
  let owner;
  function connect(userId) {
    setSession({ ...session, userId, apiVersion: '3.27', token: 'fixture-token' }, { connectionId: session.connectionId, patSecret: 'fixture' });
    owner = { ...session, userId, sessionGeneration: getSessionGeneration() };
    setSessionOwner(owner);
  }
  function app() {
    return buildApp({ registerPulseRoutes: server => registerPulseRoutes(server, {
      catalog: async () => metadata,
      publish: {
        create: async (_session, payload) => {
          writes.push(payload.name);
          if (payload.name === 'Margin' && writes.length <= names.length) throw new TableauError('Invalid settings', 422, '', 'http');
          if (payload.name === 'Forecast') throw new TableauError('Response lost', 0, '', 'network');
          if (payload.name === 'Budget') throw new TableauError('Already exists', 409, '', 'http', '409902');
          return { definitionId: 'definition-' + payload.name, raw: {} };
        },
        resolve: async (_session, id) => 'metric-' + id,
      },
    }) });
  }
  let server = app();
  let loseAt;
  let offline = false;
  const originalFetch = globalThis.fetch;
  const submitted = [];
  globalThis.fetch = async (input, init = {}) => {
    assert.ok(typeof input === 'string' && input.startsWith('/api/'), 'only local application requests are allowed');
    if (offline) throw new TypeError('Service unreachable');
    const route = new URL(input, 'http://127.0.0.1:4620').pathname;
    const request = { method: init.method ?? 'GET', url: input, payload: init.body, headers: {
      host: '127.0.0.1:4620', origin: 'http://127.0.0.1:4620', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'empty',
      ...Object.fromEntries(new Headers(init.headers)),
    } };
    const response = await server.inject(request);
    if (route.endsWith('/publish')) submitted.push(JSON.parse(init.body));
    if (request.method === 'POST' && loseAt && route.endsWith(loseAt)) {
      assert.equal(response.statusCode, 200, response.body);
      offline = true;
      throw new TypeError('Response lost');
    }
    return new Response(response.body, { status: response.statusCode, headers: response.headers });
  };
  function editor() {
    return createAuthorController(pulseApi, async () => ({ catalog: metadata }), () => owner);
  }
  let ui = editor();
  t.after(async () => {
    ui.getState().dispose();
    globalThis.fetch = originalFetch;
    await server.close();
    clearSession();
    closeDb();
    rmSync(directory, { recursive: true, force: true });
  });
  connect(session.userId);
  const record = await pulseApi.createDraft({ context: { connectionId: session.connectionId, serverUrl: session.serverUrl,
    siteId: session.siteId, datasourceLuid: 'a' }, datasourceName: 'Orders' });
  const document = emptyPulseDocument();
  for (const name of names) document.metrics[name] = { ...defaultPulseMetric(metadata, name), active: true, name };
  document.slicers.Region = { active: true, fieldId: 'Region', fieldLabel: 'Region' };
  document.followMode = 'none';
  await pulseApi.saveDraft(record.id, { expectedRevision: record.revision, document });
  await ui.getState().openDraft(record.id);
  await ui.getState().reviewPublication();
  assert.deepEqual(activeEditor(ui.getState()).preview?.issues, []);

  // Lose the prepare-only acknowledgement before dispatch. A fresh editor can retire the same ID.
  loseAt = '/publication-attempt';
  await ui.getState().publishReviewed();
  const prepared = activeEditor(ui.getState()).pendingPublication;
  assert.ok(prepared);
  assert.deepEqual(writes, []);
  ui.getState().dispose();
  ui = editor();
  offline = false;
  loseAt = undefined;
  await ui.getState().openDraft(record.id);
  assert.deepEqual(activeEditor(ui.getState()).pendingPublication, prepared);
  await ui.getState().checkPublication('retire', record.id);
  assert.equal(activeEditor(ui.getState()).pendingPublication, null);
  await assert.rejects(pulseApi.publish(record.id, prepared), /retired|rejected/i);
  assert.deepEqual(writes, []);
  submitted.length = 0;

  // Lose the final receipt after admission, then lose access to every read until the app restarts.
  await ui.getState().reviewPublication();
  loseAt = '/publish';
  await ui.getState().publishReviewed();
  const admitted = activeEditor(ui.getState()).pendingPublication;
  assert.deepEqual(submitted, [admitted]);
  assert.deepEqual(writes, names);
  ui.getState().dispose();
  await server.close();
  clearSession();
  closeDb();
  offline = false;
  loseAt = undefined;
  server = app();
  connect('another-account');
  ui = editor();
  await ui.getState().openDraft(record.id);
  assert.equal(activeEditor(ui.getState()).receipt, null);
  assert.equal(activeEditor(ui.getState()).pendingPublication, null);

  connect(session.userId);
  await ui.getState().checkPublication('recover');
  assert.equal(activeEditor(ui.getState()).receiptOpen, false);
  ui.getState().showReceipt();
  assert.equal(activeEditor(ui.getState()).receiptOpen, true);
  const recovered = activeEditor(ui.getState()).receipt;
  assert.equal(recovered.id, admitted.commandId);
  assert.ok(recovered.finishedAt);
  assert.deepEqual(recovered.items.map(item => item.creationStatus), ['created', 'not_created', 'unknown', 'not_created']);
  assert.deepEqual(writes, names);
  await ui.getState().reviewRemaining();
  const preview = activeEditor(ui.getState()).preview;
  assert.deepEqual(preview.metrics.map(metric => metric.name), ['Margin']);
  assert.equal(preview.followMode, 'none');
  assert.equal(submitted.length, 1, 'review itself dispatches nothing');
  await ui.getState().publishReviewed();
  assert.deepEqual(writes, [...names, 'Margin']);
  assert.equal(submitted.length, 2);
  assert.notEqual(submitted[1].commandId, admitted.commandId);
  assert.equal(activeEditor(ui.getState()).receipt.createdCount, 1);
  assert.equal((await pulseApi.readReceipt(admitted.commandId)).unknownCount, 1);
});
