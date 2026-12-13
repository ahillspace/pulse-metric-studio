import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearSession, setSession, type TableauSession } from '@pulse-metric-studio/core';
import { beginInventoryMutation, getPulseInventorySnapshot, loadPulseInventory, patchPulseInventory } from './inventory-snapshots.js';
import { exactMetricVariant } from './inventory.js';
import { PulseDeletionService } from './deletion.js';

function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
test('older dispatched refresh cannot replace a newer authoritative inventory or receipt', async () => {
  const originalFetch = globalThis.fetch;
  const session: TableauSession = { serverUrl: 'https://refresh.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
  const owner = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: 'site', datasourceLuid: 'datasource' };
  setSession(session, { connectionId: 'connection', patSecret: '' });
  const pending = gate(), started = gate(); let lists = 0;
  const source = { id: 'source', definition_id: 'definition', is_default: false, specification: { filters: [] } };
  globalThis.fetch = async input => {
    if (new URL(String(input)).pathname.endsWith('/definitions')) return Response.json({ definitions: [{ metadata: { id: 'definition' }, specification: { datasource: { id: 'datasource' } } }] });
    const read = ++lists; if (read === 2) { started.resolve(); await pending.promise; }
    return Response.json({ metrics: read === 3 ? [source, { ...source, id: 'remote' }] : [source] });
  };
  try {
    await loadPulseInventory(session, 'datasource', { refresh: true });
    const a = loadPulseInventory(session, 'datasource', { refresh: true }); await started.promise;
    const b = await loadPulseInventory(session, 'datasource', { refresh: true }); pending.resolve(); await a;
    const patch = patchPulseInventory(session, owner, b.snapshotId, { upserts: [{ definitionId: 'definition', metric: exactMetricVariant('local', {}, source) }], removedMetricIds: [], removedDefinitionIds: [] })!;
    assert.deepEqual(getPulseInventorySnapshot(session, owner, patch.snapshotId).definitions[0]!.metrics.map(row => row.metricId), ['source', 'remote', 'local']);
    assert.equal(patch.lifetimeId, b.lifetimeId);
    assert.deepEqual(patch.inventory, getPulseInventorySnapshot(session, owner, patch.snapshotId));
    const later = patchPulseInventory(session, owner, b.snapshotId, { upserts: [], removedMetricIds: ['source'], removedDefinitionIds: [] })!;
    assert.deepEqual(later.inventory!.definitions[0]!.metrics.map(row => row.metricId), ['remote', 'local']);
    assert.ok(later.revision > patch.revision);
    assert.equal(lists, 3);
  } finally { pending.resolve(); globalThis.fetch = originalFetch; clearSession(); }
});
test('local patches rebase pending refreshes, preserve reviewed evidence and fence older create results after deletion', async () => {
  const originalFetch = globalThis.fetch;
  const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'patch-user', token: 'token', apiVersion: '3.27' };
  const owner = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: 'site', datasourceLuid: 'datasource' };
  setSession(session, { connectionId: 'connection', patSecret: '' });
  const pending = gate(), started = gate(); let lists = 0;
  const source = { id: 'source', definition_id: 'definition', is_default: false, specification: { filters: [] } };
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/definitions')) return Response.json({ definitions: [{ metadata: { id: 'definition' }, specification: { datasource: { id: 'datasource' } }, extension_options: { allowed_dimensions: [] } }] });
    if (++lists === 2) { started.resolve(); await pending.promise; }
    return Response.json({ metrics: [source] });
  };
  try {
    const base = await loadPulseInventory(session, 'datasource', { refresh: true });
    const reviewed = await new PulseDeletionService().preview({ context: owner, snapshotId: base.snapshotId, metricIds: ['source'], definitionIds: [], allowIncompleteInventory: false });
    const admitted = beginInventoryMutation(session, owner, base.snapshotId);
    const refresh = loadPulseInventory(session, 'datasource', { refresh: true }); await started.promise;
    const row = exactMetricVariant('new', {}, { id: 'new', definition_id: 'definition', is_default: false, specification: { filters: [] } });
    const created = patchPulseInventory(session, owner, base.snapshotId, { upserts: [{ definitionId: 'definition', metric: row }], removedMetricIds: [], removedDefinitionIds: [] }, admitted)!;
    const deleted = patchPulseInventory(session, owner, created.snapshotId, { upserts: [], removedMetricIds: ['source'], removedDefinitionIds: [] })!;
    pending.resolve(); const fresh = await refresh;
    assert.deepEqual(fresh.definitions[0]!.metrics.map(metric => metric.metricId), ['new']);
    assert.ok(fresh.revision! > deleted.revision);
    assert.deepEqual(getPulseInventorySnapshot(session, owner, base.snapshotId).definitions[0]!.metrics.map(metric => metric.metricId), ['source']);
    assert.equal((await new PulseDeletionService().preview({ context: owner, snapshotId: base.snapshotId, metricIds: ['source'], definitionIds: [], allowIncompleteInventory: false })).previewFingerprint, reviewed.previewFingerprint);
    const newReview = await new PulseDeletionService().preview({ context: owner, snapshotId: fresh.snapshotId, metricIds: ['new'], definitionIds: [], allowIncompleteInventory: false });
    assert.deepEqual(newReview.targets[0]!.affectedMetricIds, ['new']);
    const oldCreate = patchPulseInventory(session, owner, base.snapshotId, { upserts: [{ definitionId: 'definition', metric: exactMetricVariant('source', {}, source) }], removedMetricIds: [], removedDefinitionIds: [] }, admitted)!;
    assert.deepEqual(oldCreate.upserts, []);
    assert.deepEqual(getPulseInventorySnapshot(session, owner, oldCreate.snapshotId).definitions[0]!.metrics.map(metric => metric.metricId), ['new']);
    assert.equal(lists, 2, 'All patching and deletion review stays local.');
  } finally { pending.resolve(); globalThis.fetch = originalFetch; clearSession(); }
});

test('a later ownership conflict blocks an open metric deletion without invalidating unrelated reviews', async t => {
  const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
  const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: 'site', datasourceLuid: 'datasource' };
  const originalFetch = globalThis.fetch;
  setSession(session, { connectionId: 'connection', patSecret: '' });
  t.after(() => { globalThis.fetch = originalFetch; clearSession(); });
  const writes: string[] = [];
  let phase: 'before' | 'conflict' | 'partial' | 'moved' = 'before';
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === 'DELETE') {
      writes.push(path);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/definitions')) return Response.json({
      definitions: ['first', 'second'].map(id => ({ metadata: { id }, specification: { datasource: { id: 'datasource' } } })),
    });
    const owner = path.includes('/first/') ? 'first' : 'second';
    if (owner === 'second' && phase === 'partial') return Response.json({}, { status: 403 });
    const ids = owner === 'first' ? (phase === 'moved' ? ['peer'] : ['shared', 'peer']) : phase === 'before' ? [] : ['shared'];
    return Response.json({ metrics: ids.map(id => ({ id, definition_id: owner, specification: { filters: [] }, is_default: false })) });
  };
  const { snapshotId } = await loadPulseInventory(session, 'datasource');
  const service = new PulseDeletionService();
  const review = (id: string) => service.preview({ context, snapshotId, metricIds: [id], definitionIds: [], allowIncompleteInventory: false });
  const plan = await review('shared');
  const peer = await review('peer');
  const pending = service.execute(plan);
  // The inventory can change while execute awaits its local plan.
  queueMicrotask(() => patchPulseInventory(session, context, snapshotId, {
    upserts: [{ definitionId: 'second', metric: exactMetricVariant('shared', {}, {
      id: 'shared', definition_id: 'second', is_default: false, specification: { filters: [] },
    }) }], removedMetricIds: [], removedDefinitionIds: [],
  }));
  await assert.rejects(pending, { code: 'delete_selection_unavailable' });
  phase = 'conflict';
  await loadPulseInventory(session, 'datasource', { refresh: true });
  await assert.rejects(service.execute(plan), { code: 'delete_selection_unavailable' });
  assert.deepEqual(writes, []);
  assert.equal((await review('peer')).previewFingerprint, peer.previewFingerprint);
  phase = 'partial';
  const partial = await loadPulseInventory(session, 'datasource', { refresh: true });
  await assert.rejects(service.preview({ ...plan, snapshotId: partial.snapshotId }), { code: 'delete_selection_unavailable' });
  phase = 'moved';
  const fresh = await loadPulseInventory(session, 'datasource', { refresh: true });
  await assert.rejects(service.execute(plan), { code: 'delete_selection_unavailable' });
  assert.deepEqual(writes, []);
  const newReview = await service.preview({ ...plan, snapshotId: fresh.snapshotId });
  assert.equal(newReview.targets[0]!.definitionId, 'second');
});

for (const newer of ['clean', 'partial', 'missing row', 'patched', 'clean before patch', 'clean after patch']) test(`a late conflict closes earlier reviews while preserving the newer view (${newer})`, async t => {
  const session: TableauSession = { serverUrl: 'https://refresh.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
  const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: 'site', datasourceLuid: 'datasource' };
  const originalFetch = globalThis.fetch;
  const pending = gate(), started = gate();
  setSession(session, { connectionId: 'connection', patSecret: '' });
  t.after(() => { pending.resolve(); globalThis.fetch = originalFetch; clearSession(); });
  let lists = 0;
  const writes: string[] = [];
  const variant = { id: 'A', definition_id: 'first', is_default: false, specification: { filters: [] } };
  const patchDuringRefresh = newer === 'patched' || newer === 'clean before patch' || newer === 'clean after patch';
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === 'DELETE') {
      writes.push(path);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/definitions')) return Response.json({ definitions: [
      { metadata: { id: 'first' }, specification: { datasource: { id: 'datasource' } } },
    ] });
    if (++lists === 2) {
      started.resolve();
      await pending.promise;
      const primary = { ...variant, is_default: true };
      return Response.json({ metrics: patchDuringRefresh ? [primary] : [variant, primary] });
    }
    if (lists === 3 && patchDuringRefresh && newer !== 'clean before patch') return Response.json({ metrics: [] });
    if (lists === 3 && newer === 'missing row') return Response.json({ metrics: [], total_available: 1 });
    return Response.json({ metrics: [variant], ...(lists === 3 && newer === 'partial' ? { total_available: 2 } : {}) });
  };
  const service = new PulseDeletionService();
  const load = () => loadPulseInventory(session, 'datasource', { refresh: true });
  const review = (snapshotId: string) => service.preview({ context, snapshotId, metricIds: ['A'], definitionIds: [], allowIncompleteInventory: false });
  const prior = await review((await load()).snapshotId);
  const late = load();
  await started.promise;
  const upsert = (snapshotId: string) => patchPulseInventory(session, context, snapshotId, {
    upserts: [{ definitionId: 'first', metric: exactMetricVariant('A', {}, variant) }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  const fresh = await load();
  const patch = patchDuringRefresh ? upsert(fresh.snapshotId) : undefined;
  const patchedPlan = patch && await review(patch.snapshotId);
  const latest = newer === 'clean after patch' ? await load() : patch?.inventory ?? fresh;
  pending.resolve();
  assert.deepEqual(await late, latest);
  await assert.rejects(service.execute(prior), { code: 'delete_selection_unavailable' });
  if (patchedPlan) await assert.rejects(service.execute(patchedPlan), { code: 'delete_selection_unavailable' });
  assert.deepEqual(writes, []);
  if (newer === 'clean' || newer === 'clean after patch') assert.equal((await review(latest.snapshotId)).targets[0]!.kind, 'metric');
  else {
    await assert.rejects(review(latest.snapshotId), { code: 'delete_selection_unavailable' });
    assert.deepEqual(upsert(latest.snapshotId).upserts, []);
    if (newer === 'clean before patch') assert.equal((await review(fresh.snapshotId)).targets[0]!.kind, 'metric');
  }
});

for (const first of ['contradiction', 'omission']) test(`pending refreshes share a disputed upsert when the ${first} finishes first`, async t => {
  const session: TableauSession = { serverUrl: 'https://refresh.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
  const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: 'site', datasourceLuid: 'datasource' };
  const originalFetch = globalThis.fetch;
  const contradiction = gate(), omission = gate(), firstStarted = gate(), secondStarted = gate();
  setSession(session, { connectionId: 'connection', patSecret: '' });
  t.after(() => { contradiction.resolve(); omission.resolve(); globalThis.fetch = originalFetch; clearSession(); });
  const variant = { id: 'A', definition_id: 'first', is_default: false, specification: { filters: [] } };
  let reads = 0, deletes = 0;
  globalThis.fetch = async (input, init) => {
    if (init?.method === 'DELETE') {
      deletes++;
      return new Response(null, { status: 204 });
    }
    if (new URL(String(input)).pathname.endsWith('/definitions')) return Response.json({ definitions: [
      { metadata: { id: 'first' }, specification: { datasource: { id: 'datasource' } } },
    ] });
    if (++reads === 2) {
      firstStarted.resolve();
      await contradiction.promise;
      return Response.json({ metrics: [{ ...variant, is_default: true }] });
    }
    if (reads === 3) {
      secondStarted.resolve();
      await omission.promise;
      return Response.json({ metrics: [] });
    }
    return Response.json({ metrics: [variant] });
  };
  const load = () => loadPulseInventory(session, 'datasource', { refresh: true });
  const service = new PulseDeletionService();
  const review = (snapshotId: string) => service.preview({ context, snapshotId, metricIds: ['A'], definitionIds: [], allowIncompleteInventory: true });
  const base = await load();
  const older = load();
  await firstStarted.promise;
  const newer = load();
  await secondStarted.promise;
  const patch = patchPulseInventory(session, context, base.snapshotId, {
    upserts: [{ definitionId: 'first', metric: base.definitions[0]!.metrics[0]! }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  const plan = await review(patch.snapshotId);
  if (first === 'contradiction') {
    contradiction.resolve(); await older;
    omission.resolve();
  } else {
    omission.resolve(); await newer;
    contradiction.resolve();
  }
  const [, latest] = await Promise.all([older, newer]);
  await assert.rejects(service.execute(plan), { code: 'delete_selection_unavailable' });
  await assert.rejects(review(latest.snapshotId).then(reviewed => service.execute(reviewed)), { code: 'delete_selection_unavailable' });
  assert.equal(deletes, 0);
  assert.equal((await review((await load()).snapshotId)).targets[0]!.kind, 'metric');
});
