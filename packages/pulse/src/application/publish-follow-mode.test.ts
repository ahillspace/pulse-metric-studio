import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { captureTableauUserAccess, clearSession, closeDb, config, getDb, getSessionContext, registerTableauRoutes, setSession, type TableauSession } from '@pulse-metric-studio/core';
import { defaultPulseMetric, emptyPulseDocument, type DatasourceCatalog } from '@pulse-metric-studio/shared';
import { registerPulseRoutes } from '../pulse/routes.js';

const originalFetch = globalThis.fetch;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-publish-follow-mode-'));
config.dataDir = directory;
config.dbPath = path.join(directory, 'test.db');
const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'publisher', userName: 'Fixture Publisher', token: 'fixture-token', apiVersion: '3.27' };
const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' };
const field = (id: string, role: 'MEASURE' | 'DIMENSION', dataType: string) => ({ id, name: id, label: id, caption: id, role, dataType, table: null, defaultAggregation: null, formula: null, requiresUserAgg: false });
const catalog: DatasourceCatalog = { datasourceLuid: 'datasource', datasourceName: 'Orders', measures: [field('Sales', 'MEASURE', 'REAL')], dimensions: [field('Region', 'DIMENSION', 'STRING')], timeDimensions: [{ ...field('Date', 'DIMENSION', 'DATE'), timeType: 'DATE' }], excluded: [], parameters: [], source: 'vds', warnings: [] };
beforeEach(() => setSession(session, { connectionId: 'connection', patSecret: '' }));
afterEach(() => { globalThis.fetch = originalFetch; clearSession(); });
after(() => { closeDb(); fs.rmSync(directory, { recursive: true, force: true }); });

async function fixture(mode: 'none' | 'self' | 'group', access: 'allowed' | 'denied' | 'unknown' | 'actual' = 'allowed', owner = session, itemCount = 1) {
  const calls = { writes: 0, group: 0, currentUser: 0, access: 0 };
  const bodies: Array<{ metric_id: string; followers: unknown[] }> = [];
  const actualContext = { ...context, serverUrl: owner.serverUrl, datasourceLuid: `datasource-${crypto.randomUUID()}` };
  const names = ['Sales', 'Profit', 'Orders'].slice(0, itemCount);
  const catalogForDraft = { ...catalog, datasourceLuid: actualContext.datasourceLuid, measures: names.map((name) => field(name, 'MEASURE', 'REAL')) };
  let definitions = 0;
  let beforeCatalog: (() => Promise<void>) | undefined;
  globalThis.fetch = async (input, init) => {
    assert.equal(init?.method, 'POST');
    calls.writes++;
    if (String(input).endsWith('/definitions')) { definitions++; return Response.json({ definition: { metadata: { id: itemCount === 1 ? 'created-definition' : `created-definition-${definitions}` } } }); }
    assert.ok(String(input).endsWith('/subscriptions:batchCreate'));
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return Response.json({ subscriptions: body.followers.map((follower: unknown) => ({ metric_id: body.metric_id, follower })) });
  };
  const app = Fastify();
  registerPulseRoutes(app, { catalog: async () => { await beforeCatalog?.(); return catalogForDraft; }, publish: {
    resolve: async (_session, definitionId) => definitionId.replace('created-definition', 'confirmed-metric'),
    ensureGroup: async () => { calls.group++; return { id: 'group', name: 'Audience', existedBefore: false }; },
    addMember: async () => { calls.group++; }, currentUser: async () => { calls.currentUser++; return 'unexpected-user'; },
    ...(access === 'actual' ? {} : { groupCreationAccess: () => { calls.access++; return { state: access, reasonCode: `fixture_${access}`, message: `Group creation is ${access}.` }; } }),
  } });
  const document = { ...emptyPulseDocument(), followMode: mode };
  for (const name of names) document.metrics[name] = defaultPulseMetric(catalogForDraft, name)!;
  document.slicers.Region = { active: true, fieldId: 'Region', fieldLabel: 'Region' };
  document.digestAudience = 'Audience';
  const created = await app.inject({ method: 'POST', url: '/api/pulse/drafts', payload: { context: actualContext, datasourceName: 'Orders', document } });
  assert.equal(created.statusCode, 200, created.body);
  const draft = created.json();
  const preview = await app.inject({ method: 'POST', url: `/api/pulse/drafts/${draft.id}/publish-preview`, payload: { expectedRevision: draft.revision } });
  assert.equal(preview.statusCode, 200, preview.body);
  const request = { commandId: crypto.randomUUID(), expectedRevision: draft.revision, previewFingerprint: preview.json().previewFingerprint };
  return { app, draft, catalog: catalogForDraft, plan: preview.json(), request, calls, bodies, beforeCatalog: (hook: () => Promise<void>) => { beforeCatalog = hook; }, publish: () => app.inject({ method: 'POST', url: `/api/pulse/drafts/${draft.id}/publish`, payload: request }) };
}

for (const refreshed of ['denied', 'unknown', 'allowed'] as const) {
  test(`a same-owner capability refresh to ${refreshed} during publication catalog loading uses current access`, async () => {
    const owner = { ...session, serverUrl: 'https://fixture.online.tableau.com' };
    setSession(owner, { connectionId: 'connection', patSecret: '' });
    captureTableauUserAccess(owner, { user: { id: owner.userId, siteRole: 'SiteAdministratorCreator' } });
    const run = await fixture('group', 'actual', owner);
    let started!: () => void;
    let release!: () => void;
    const catalogStarted = new Promise<void>((resolve) => { started = resolve; });
    const catalogRelease = new Promise<void>((resolve) => { release = resolve; });
    run.beforeCatalog(async () => { started(); await catalogRelease; });
    try {
      const pending = run.publish().then((response) => response);
      await catalogStarted;
      captureTableauUserAccess(owner, refreshed === 'unknown' ? null : { user: { id: owner.userId, siteRole: refreshed === 'allowed' ? 'SiteAdministratorCreator' : 'Creator' } });
      release();
      const response = await pending;
      assert.equal(response.statusCode, refreshed === 'allowed' ? 200 : refreshed === 'denied' ? 403 : 409, response.body);
      if (refreshed !== 'allowed') {
        assert.equal(response.json().code, 'tableau_group_creation_unavailable');
        assert.equal(run.calls.writes, 0);
        assert.equal(run.calls.group, 0);
        const preview = await run.app.inject({ method: 'POST', url: `/api/pulse/drafts/${run.draft.id}/publish-preview`, payload: { expectedRevision: run.draft.revision } });
        assert.equal(preview.json().followMode, 'group');
        assert.ok(preview.json().issues.some((issue: { field: string }) => issue.field === 'followMode'));
      } else {
        assert.equal(run.calls.writes, 2);
        assert.equal(response.json().follow.mode, 'group');
      }
    } finally { release(); await run.app.close(); }
  });
}

test('self publication follows captured publisher and persists receipt without any group work', async () => {
  const run = await fixture('self', 'denied');
  try {
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    const receipt = response.json();
    assert.equal(receipt.follow.mode, 'self');
    assert.deepEqual(receipt.follow.selfRecipient, { id: 'publisher', name: 'Fixture Publisher' });
    assert.deepEqual(run.plan.selfRecipient, receipt.follow.selfRecipient);
    assert.deepEqual(run.bodies, [{ metric_id: 'confirmed-metric', followers: [{ user_id: 'publisher' }] }]);
    assert.equal(run.calls.group, 0);
    assert.equal(run.calls.currentUser, 0);
    assert.equal(run.calls.access, 0);
    const read = await run.app.inject(`/api/pulse/receipts/${receipt.id}`);
    assert.deepEqual(read.json().follow, receipt.follow);
    await run.publish();
    assert.equal(run.calls.writes, 2);
  } finally { await run.app.close(); }
});

test('a delayed older allowed status cannot replace a newer denial and admit group publication', async () => {
  const owner = { ...session, serverUrl: 'https://fixture.online.tableau.com' };
  setSession(owner, { connectionId: 'connection', patSecret: '' });
  let reads = 0;
  let started!: () => void;
  let release!: (response: Response) => void;
  const oldReadStarted = new Promise<void>((resolve) => { started = resolve; });
  const status = Fastify();
  registerTableauRoutes(status, { fetchImpl: async (input) => {
    assert.ok(String(input).endsWith(`/users/${encodeURIComponent(owner.userId)}`));
    reads++;
    if (reads === 2) { started(); return new Promise<Response>((resolve) => { release = resolve; }); }
    return Response.json({ user: { id: owner.userId, siteRole: reads === 1 ? 'SiteAdministratorCreator' : 'Creator' } });
  } });
  let run: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    assert.equal((await status.inject('/api/tableau/status')).json().session.groupCreation.state, 'allowed');
    run = await fixture('group', 'actual', owner);
    const oldAllowed = status.inject('/api/tableau/status').then((response) => response);
    await oldReadStarted;
    const latest = await status.inject('/api/tableau/status');
    assert.equal(latest.json().session.groupCreation.state, 'denied');
    release(Response.json({ user: { id: owner.userId, siteRole: 'SiteAdministratorCreator' } }));
    await oldAllowed;
    const publication = await run.publish();
    assert.equal(publication.statusCode, 403, publication.body);
    assert.equal(publication.json().code, 'tableau_group_creation_unavailable');
    assert.equal(run.calls.writes, 0);
    assert.equal(run.calls.group, 0);
    assert.equal(run.calls.currentUser, 0);
    assert.equal(run.calls.access, 0);
    assert.equal(reads, 3);
  } finally {
    release?.(Response.json({}));
    await run?.app.close();
    await status.close();
  }
});

for (const access of ['denied', 'unknown'] as const) {
  test(`${access} group access blocks publication before its first write`, async () => {
    const run = await fixture('group', access);
    try { const response = await run.publish(); assert.ok(response.statusCode >= 400, response.body); assert.equal(run.calls.writes, 0); assert.equal(run.calls.group, 0); }
    finally { await run.app.close(); }
  });
}

test('a new authenticated generation invalidates the reviewed self publication fingerprint', async () => {
  const run = await fixture('self');
  try {
    setSession({ ...session, userId: 'replacement' }, { connectionId: 'connection', patSecret: '' });
    const response = await run.publish();
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(run.calls.writes, 0);
  } finally { await run.app.close(); }
});

test('a publication conflict retains descriptive provider detail and code through its receipt', async () => {
  const run = await fixture('none');
  globalThis.fetch = async () => Response.json({ error: { code: '409902', summary: 'Definition conflict', detail: 'A matching metric definition already exists.' } }, { status: 409, headers: { validation_code: '409902' } });
  try {
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    const receipt = response.json();
    assert.equal(receipt.items[0].creationStatus, 'not_created');
    assert.equal(receipt.items[0].definitionId, null);
    assert.equal(receipt.items[0].undoStatus, null);
    assert.equal(receipt.undoEligible, false);
    assert.equal(receipt.items[0].diagnostic.status, 409);
    assert.equal(receipt.items[0].diagnostic.providerCode, '409902');
    assert.match(receipt.items[0].diagnostic.message, /matching metric definition already exists/i);
    assert.doesNotMatch(receipt.items[0].diagnostic.message, /POST \/api/);
    const persisted = await run.app.inject(`/api/pulse/receipts/${receipt.id}`);
    assert.deepEqual(persisted.json().items[0].diagnostic, receipt.items[0].diagnostic);
  } finally { await run.app.close(); }
});

for (const role of ['Creator', undefined]) {
  test(`the real capability helper blocks ${role ?? 'unverified'} group access before provider writes`, async () => {
    const owner = { ...session, serverUrl: 'https://fixture.online.tableau.com' };
    setSession(owner, { connectionId: 'connection', patSecret: '' });
    if (role) captureTableauUserAccess(owner, { user: { id: owner.userId, siteRole: role } });
    const run = await fixture('group', 'actual', owner);
    try {
      assert.equal(run.plan.followMode, 'group');
      assert.ok(run.plan.issues.some((issue: { field: string }) => issue.field === 'followMode'));
      const response = await run.publish();
      assert.equal(response.statusCode, role ? 403 : 409, response.body);
      assert.equal(response.json().code, 'tableau_group_creation_unavailable');
      assert.equal(run.calls.writes, 0);
      assert.equal(run.calls.group, 0);
    } finally { await run.app.close(); }
  });
}

test('the real capability helper retains an administrator group publication workflow', async () => {
  const owner = { ...session, serverUrl: 'https://fixture.online.tableau.com' };
  setSession(owner, { connectionId: 'connection', patSecret: '' });
  captureTableauUserAccess(owner, { user: { id: owner.userId, siteRole: 'SiteAdministratorCreator' } });
  const run = await fixture('group', 'actual', owner);
  try {
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().follow.mode, 'group');
    assert.equal(run.calls.group, 2);
    assert.deepEqual(run.bodies, [{ metric_id: 'confirmed-metric', followers: [{ group_id: 'group' }] }]);
  } finally { await run.app.close(); }
});

test('self subscriptions retain confirmed, definite authentication rejection and unsent outcomes', async () => {
  const run = await fixture('self', 'denied', session, 3);
  let creates = 0;
  let follows = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/definitions')) { creates++; return Response.json({ definition: { metadata: { id: `created-definition-${creates}` } } }); }
    follows++;
    const body = JSON.parse(String(init?.body));
    return follows === 1 ? Response.json({ subscriptions: body.followers.map((follower: unknown) => ({ metric_id: body.metric_id, follower })) }) : Response.json({ error: { code: '401001', detail: 'Session ended.' } }, { status: 401 });
  };
  try {
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    const receipt = response.json();
    assert.deepEqual(receipt.follow.subscriptions.map((row: { status: string }) => row.status), ['created', 'failed', 'not_attempted']);
    assert.equal(receipt.createdCount, 3);
    assert.equal(follows, 2);
    assert.equal(run.calls.group, 0);
    const read = await run.app.inject(`/api/pulse/receipts/${receipt.id}`);
    assert.deepEqual(read.json().follow, receipt.follow);
    await run.publish();
    assert.equal(follows, 2);
  } finally { await run.app.close(); }
});

test('an unconfirmed self-follow response remains unknown and is never replayed', async () => {
  const run = await fixture('self');
  let writes = 0;
  globalThis.fetch = async (input) => {
    writes++;
    return String(input).endsWith('/definitions') ? Response.json({ definition: { metadata: { id: 'created-definition' } } }) : Response.json({});
  };
  try {
    const first = await run.publish();
    assert.equal(first.json().follow.subscriptions[0].status, 'unknown');
    assert.equal(first.json().follow.selfRecipient.id, 'publisher');
    await run.publish();
    assert.equal(writes, 2);
    assert.equal(run.calls.group, 0);
  } finally { await run.app.close(); }
});

test('a self-follow conflict then confirmation authentication failure remains unknown without sending later metrics', async () => {
  const run = await fixture('self', 'denied', session, 3);
  let creates = 0;
  let follows = 0;
  let confirmations = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/definitions')) { creates++; return Response.json({ definition: { metadata: { id: `created-definition-${creates}` } } }); }
    if (init?.method === 'POST') { follows++; return Response.json({ error: 'Conflict requires confirmation' }, { status: 409 }); }
    confirmations++;
    return Response.json({ error: 'The owning session ended.' }, { status: 401, headers: { validation_code: '401001' } });
  };
  try {
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    const receipt = response.json();
    assert.deepEqual(receipt.follow.subscriptions.map((row: { status: string }) => row.status), ['unknown', 'not_attempted', 'not_attempted']);
    assert.match(receipt.follow.subscriptions[0].error, /owning account.*401001/);
    assert.equal(follows, 1);
    assert.equal(confirmations, 1);
    assert.equal(run.calls.group, 0);
    const read = await run.app.inject(`/api/pulse/receipts/${receipt.id}`);
    assert.deepEqual(read.json().follow, receipt.follow);
    await run.publish();
    assert.equal(follows, 1);
  } finally { await run.app.close(); }
});

test('stored legacy group documents and follow receipts retain their original intent at persistence boundaries', async () => {
  const run = await fixture('group');
  try {
    const legacy = { ...run.draft.document, groupFollow: true, digestAudienceLocked: true };
    delete legacy.followMode;
    getDb().prepare('UPDATE pulse_workspaces SET document_json=? WHERE id=?').run(JSON.stringify(legacy), run.draft.id);
    const draft = (await run.app.inject(`/api/pulse/drafts/${run.draft.id}`)).json();
    assert.equal(draft.document.followMode, 'group');
    assert.equal(draft.document.digestAudience, 'Audience');
    assert.equal(draft.document.digestAudienceLocked, true);
    assert.equal(Object.hasOwn(draft.document, 'groupFollow'), false);
    const response = await run.publish();
    assert.equal(response.statusCode, 200, response.body);
    const receipt = response.json();
    const oldFollow = { ...receipt.follow };
    delete oldFollow.mode;
    getDb().prepare('UPDATE pulse_publish_runs SET follow_receipt_json=? WHERE id=?').run(JSON.stringify(oldFollow), receipt.id);
    const read = (await run.app.inject(`/api/pulse/receipts/${receipt.id}`)).json();
    assert.equal(read.follow.mode, 'group');
    assert.equal(read.follow.requested, true);
    assert.equal(read.follow.group.id, 'group');
  } finally { await run.app.close(); }
});

test('clearing history retires the command while a second editor still holds the reviewed request', async () => {
  const run = await fixture('none');
  try {
    assert.equal((await run.publish()).statusCode, 200);
    const receiptUrl = `/api/pulse/receipts/${run.request.commandId}`;
    assert.equal((await run.app.inject({ method: 'DELETE', url: receiptUrl })).statusCode, 200);
    assert.equal((await run.app.inject(receiptUrl)).statusCode, 404);
    assert.equal((await run.publish()).statusCode, 409);
    assert.equal(run.calls.writes, 1);
  } finally { await run.app.close(); }
});

test('a publication replay with its original session returns the durable receipt after disconnect', async () => {
  const run = await fixture('none');
  try {
    const endpoint = `/api/pulse/drafts/${run.draft.id}`;
    const owner = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId,
      userId: session.userId, sessionGeneration: getSessionContext(session)!.generation };
    const query = new URLSearchParams({ expectedOwner: JSON.stringify(owner) });
    const submit = (payload = run.request) => run.app.inject({ method: 'POST', url: `${endpoint}/publish?${query}`, payload });
    const original = await submit();
    assert.equal(original.statusCode, 200, original.body);
    const receipt = original.json();
    assert.equal(receipt.createdCount, 1);
    clearSession();
    const replay = await submit();
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), receipt);
    assert.equal((await submit({ ...run.request, expectedRevision: run.request.expectedRevision + 1 })).json().code, 'publish_command_conflict');

    setSession(session, { connectionId: 'connection', patSecret: '' });
    const reviewed = await run.app.inject({ method: 'POST', url: `${endpoint}/publish-preview`, payload: { expectedRevision: run.request.expectedRevision } });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    const fresh = { ...run.request, commandId: crypto.randomUUID(), previewFingerprint: reviewed.json().previewFingerprint };
    const stale = await submit(fresh);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().code, 'tableau_context_changed');
    assert.equal((await run.app.inject(`${endpoint}/publication-attempt/${fresh.commandId}`)).json().attempt, null);
    assert.equal((await run.app.inject({ method: 'DELETE', url: `/api/pulse/receipts/${receipt.id}` })).statusCode, 200);
    assert.equal((await submit()).json().code, 'publish_command_retired');
    assert.equal(run.calls.writes, 1);
  } finally { await run.app.close(); }
});

test('pending review identity survives lost acknowledgements, is observable during preparation, and admits only once', async () => {
  const run = await fixture('none');
  const endpoint = `/api/pulse/drafts/${run.draft.id}/publication-attempt`;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const preparing = new Promise<void>(resolve => { started = resolve; });
  try {
    const prepared = await run.app.inject({ method: 'POST', url: endpoint, payload: run.request });
    assert.equal(prepared.statusCode, 200, prepared.body);
    assert.deepEqual((await run.app.inject(endpoint)).json().attempt.request, run.request);
    assert.equal(prepared.json().attempt.state, 'prepared');
    assert.equal(run.calls.writes, 0);
    run.beforeCatalog(async () => { started(); await barrier; });
    const submission = run.publish().then(reply => reply);
    await preparing;
    assert.equal((await run.app.inject(`/api/pulse/receipts/${run.request.commandId}`)).statusCode, 404);
    const attempt = (await run.app.inject(endpoint)).json().attempt;
    assert.equal(attempt.state, 'preparing');
    const duplicate = await run.publish();
    assert.equal(duplicate.statusCode, 202, duplicate.body);
    assert.equal(duplicate.json().job.id, attempt.jobId);
    const changed = await run.app.inject({ method: 'POST', url: `/api/pulse/drafts/${run.draft.id}/publish`, payload: { ...run.request, expectedRevision: 42 } });
    assert.equal(changed.statusCode, 409);
    const competing = await run.app.inject({ method: 'POST', url: endpoint, payload: { ...run.request, commandId: crypto.randomUUID() } });
    assert.equal(competing.statusCode, 409);
    assert.equal((await run.app.inject({ method: 'POST', url: `${endpoint}/${run.request.commandId}/abandon`, payload: run.request })).json().attempt.state, 'preparing');
    release();
    const receipt = (await submission).json();
    assert.equal(receipt.createdCount, 1);
    assert.equal((await run.app.inject(`/api/pulse/jobs/${attempt.jobId}`)).statusCode, 404);
    closeDb();
    const recovered = (await run.app.inject(endpoint)).json().attempt;
    assert.equal(recovered.state, 'admitted');
    assert.deepEqual(recovered.receipt, receipt);
    setSession({ ...session, userId: 'another-account' }, { connectionId: 'connection', patSecret: '' });
    assert.equal((await run.app.inject(endpoint)).json().attempt, null);
    assert.equal((await run.app.inject({ method: 'POST', url: `/api/pulse/receipts/${receipt.id}/undo` })).statusCode, 409);
    clearSession();
    assert.deepEqual((await run.publish()).json(), receipt);
    assert.equal(run.calls.writes, 1);
  } finally { release(); await run.app.close(); }
});

test('abandon before a delayed submission prevents execution of the original command', async () => {
  const run = await fixture('none');
  try {
    const endpoint = `/api/pulse/drafts/${run.draft.id}/publication-attempt/${run.request.commandId}`;
    const retired = await run.app.inject({ method: 'POST', url: `${endpoint}/abandon`, payload: run.request });
    assert.equal(retired.statusCode, 200, retired.body);
    assert.equal(retired.json().attempt.state, 'rejected');
    assert.equal((await run.publish()).statusCode, 409);
    assert.equal(run.calls.writes, 0);
  } finally { await run.app.close(); }
});

for (const phase of ['preparing', 'admitted'] as const) {
  test(`unclean backend exit while ${phase} preserves original identity and dispatch evidence`, async () => {
    const run = await fixture('none', 'allowed', session, 3);
    const commandId = crypto.randomUUID();
    try {
      closeDb();
      const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../pulse/test-support/publication-crash.ts', import.meta.url))], {
        input: JSON.stringify({ dbPath: config.dbPath, session, draft: run.draft, catalog: run.catalog, phase, commandId }),
        encoding: 'utf8',
      });
      assert.equal(result.status, 73, result.stderr + result.stdout);
      const endpoint = `/api/pulse/drafts/${run.draft.id}`;
      const { attempt } = (await run.app.inject(`${endpoint}/publication-attempt`)).json();
      assert.equal(attempt.request.commandId, commandId);
      const replay = await run.app.inject({ method: 'POST', url: `${endpoint}/publish`, payload: attempt.request });
      if (phase === 'preparing') {
        assert.equal(attempt.state, 'rejected');
        assert.equal(replay.statusCode, 409);
        assert.equal((await run.app.inject(`/api/pulse/receipts/${commandId}`)).statusCode, 404);
      } else {
        assert.equal(attempt.state, 'admitted');
        assert.equal(attempt.receipt.interrupted, true);
        assert.deepEqual(attempt.receipt.items.map((row: { creationStatus: string }) => row.creationStatus), ['created', 'unknown', 'not_attempted']);
        assert.equal(attempt.receipt.items[0].definitionId, 'confirmed-first-definition');
        assert.deepEqual(replay.json(), attempt.receipt);
      }
      assert.equal(run.calls.writes, 0);
    } finally { await run.app.close(); }
  });
}

test('a changed revision during a Tableau cooldown prevents dispatch of the rejected write', async (t) => {
  const owner = { ...session, userId: 'revision-during-cooldown' };
  setSession(owner, { connectionId: 'connection', patSecret: '' });
  const run = await fixture('none', 'allowed', owner);
  let writes = 0;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  globalThis.fetch = async () => ++writes === 1
    ? Response.json({}, { status: 429, headers: { 'Retry-After': '60' } })
    : Response.json({ definition: { metadata: { id: 'unexpected' } } });
  try {
    const started = await run.publish();
    assert.equal(started.statusCode, 202);
    const saved = await run.app.inject({ method: 'PUT', url: `/api/pulse/drafts/${run.draft.id}`, payload: { expectedRevision: run.draft.revision, document: run.draft.document } });
    assert.equal(saved.statusCode, 200);
    const job = started.json().job;
    t.mock.timers.tick(job.retryAt - Date.now());
    await new Promise(resolve => setImmediate(resolve));
    const final = await run.app.inject(`/api/pulse/jobs/${job.id}`);
    assert.equal(final.statusCode, 200);
    assert.equal(final.json().items[0].creationStatus, 'not_attempted');
    assert.match(final.json().items[0].diagnostic.message, /draft changed/i);
    assert.equal(writes, 1);
  } finally { await run.app.close(); }
});

test('deleting a draft retires its unadmitted intent while finished receipts stay readable', async () => {
  const run = await fixture('none');
  try {
    const url = `/api/pulse/drafts/${run.draft.id}`;
    const receipt = (await run.publish()).json();
    const pending = { ...run.request, commandId: crypto.randomUUID() };
    assert.equal((await run.app.inject({ method: 'POST', url: `${url}/publication-attempt`, payload: pending })).json().attempt.state, 'prepared');
    assert.equal((await run.app.inject({ method: 'DELETE', url, payload: { expectedRevision: run.draft.revision } })).statusCode, 200);
    const delayed = await run.app.inject({ method: 'POST', url: `${url}/publish`, payload: pending });
    assert.equal(delayed.json().code, 'publish_command_retired');
    clearSession();
    assert.deepEqual((await run.publish()).json(), receipt);
    assert.equal(run.calls.writes, 1);
  } finally { await run.app.close(); }
});
