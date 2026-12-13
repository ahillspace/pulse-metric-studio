import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { clearSession, setSession, type TableauSession } from '@pulse-metric-studio/core';
import { listMetricsForDefinition, listMetricsInventory } from './pulse-client.js';
import { clearInventoryCache } from '../application/inventory.js';
import { getInventorySourceFacts, getPulseInventorySnapshot, loadPulseInventory, patchPulseInventory } from '../application/inventory-snapshots.js';
import { PulseDeletionService } from '../application/deletion.js';

const originalFetch = globalThis.fetch;
const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
beforeEach(() => setSession(session, { connectionId: 'connection', patSecret: '' }));
afterEach(() => { globalThis.fetch = originalFetch; clearSession(); clearInventoryCache(); });

test('metric lists consume continuation pages and deduplicate metric IDs', async () => {
  const paths: string[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    paths.push(url.pathname + url.search);
    return Response.json(url.searchParams.has('page_token')
      ? { metrics: [{ id: 'metric-a' }, { id: 'metric-b' }], total_available: 2 }
      : { metrics: [{ id: 'metric-a' }], total_available: 2, next_page_token: 'next' });
  };
  assert.deepEqual((await listMetricsForDefinition(session, 'definition')).map((metric) => metric.id), ['metric-a', 'metric-b']);
  assert.equal(paths.length, 2);
  assert.match(paths[1]!, /page_token=next/);
});

test('a missing advertised metric page is retained as partial deletion authority', async () => {
  setSession(session, { connectionId: 'connection', patSecret: '' });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/definitions')) return Response.json({ definitions: [{ metadata: { id: 'definition' }, specification: { datasource: { id: 'datasource' } } }] });
    if (url.pathname.endsWith('/metrics')) return Response.json({ metrics: [{ id: 'metric-a' }], total_available: 2 });
    return Response.json({ metric: { id: 'metric-a', definition_id: 'definition', specification: { filters: [] } } });
  };
  const displayed = await loadPulseInventory(session, 'datasource');
  const retained = getPulseInventorySnapshot(session, { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' }, displayed.snapshotId);
  assert.equal(retained.definitions[0]!.inventoryStatus, 'partial');
  assert.equal(retained.truncated, true);
  assert.equal(retained.definitions[0]!.metrics.length, 1);
  const request = { context: { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' }, snapshotId: displayed.snapshotId, definitionIds: ['definition'], metricIds: [], allowIncompleteInventory: false };
  let reviewReads = 0;
  globalThis.fetch = async () => { reviewReads++; throw new Error('review must use the snapshot'); };
  const service = new PulseDeletionService();
  await assert.rejects(service.preview(request), /complete current inventory/);
  const plan = await service.preview({ ...request, allowIncompleteInventory: true });
  assert.equal(plan.targets[0]!.inventoryComplete, false);
  assert.deepEqual(plan.targets[0]!.affectedMetricIds, ['metric-a']);
  assert.equal(reviewReads, 0);
});

async function loadInventoryWithDuplicateOwners() {
  const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' };
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/definitions')) return Response.json({
      definitions: ['first', 'second', 'other'].map(id => ({ metadata: { id }, specification: { datasource: { id: 'datasource' } } })),
    });
    const definitionId = path.match(/definitions\/(\w+)\/metrics$/)?.[1];
    assert.ok(definitionId);
    const metric = { definition_id: definitionId, specification: { filters: [] }, is_default: false };
    return Response.json({ metrics: [
      { ...metric, id: `variant-${definitionId}` },
      ...(definitionId === 'other' ? [] : [{ ...metric, id: 'duplicate', is_default: definitionId === 'second' }]),
    ] });
  };
  return { context, inventory: await loadPulseInventory(session, 'datasource') };
}

test('a metric listed under different definitions cannot authorize individual deletion', async () => {
  const { context, inventory: { snapshotId, definitions, failures } } = await loadInventoryWithDuplicateOwners();
  const service = new PulseDeletionService();
  const request = { context, snapshotId, definitionIds: [], metricIds: ['duplicate'], allowIncompleteInventory: true };
  await assert.rejects(service.preview(request), { code: 'delete_selection_unavailable' });
  assert.deepEqual(definitions.map(node => node.inventoryStatus), ['partial', 'partial', 'complete']);
  assert.deepEqual(failures.map(row => [row.definitionId, row.metricId]), [['first', 'duplicate'], ['second', 'duplicate']]);
  const { facts } = getInventorySourceFacts(session, snapshotId, ['duplicate', 'variant-first']);
  assert.deepEqual([...facts.keys()], ['variant-first']);
  const sibling = await service.preview({ ...request, metricIds: ['variant-first'], allowIncompleteInventory: false });
  assert.equal(sibling.targets[0]!.kind, 'metric');
  const group = await service.preview({ ...request, definitionIds: ['first'], metricIds: ['variant-first'] });
  assert.equal(group.targets.length, 1);
  assert.equal(group.targets[0]!.inventoryComplete, false);
  assert.deepEqual(group.targets[0]!.affectedMetricIds, ['variant-first']);
  const other = await service.preview({ ...request, definitionIds: ['other'], metricIds: [], allowIncompleteInventory: false });
  assert.equal(other.targets[0]!.inventoryComplete, true);
});

test('a local upsert cannot introduce or restore a conflicting metric ID', async () => {
  const { context, inventory } = await loadInventoryWithDuplicateOwners();
  const variant = inventory.definitions[0]!.metrics[0]!;
  const patch = patchPulseInventory(session, context, inventory.snapshotId, {
    upserts: [
      { definitionId: 'second', metric: variant },
      { definitionId: 'first', metric: { ...variant, metricId: 'duplicate' } },
      { definitionId: 'first', metric: { ...variant, metricId: 'new' } },
    ],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  assert.deepEqual(patch.upserts.map(row => row.metric.metricId), ['new']);
  const { facts } = getInventorySourceFacts(session, patch.snapshotId, ['duplicate', variant.metricId, 'new']);
  assert.deepEqual([...facts.keys()], ['new']);
  assert.deepEqual(patch.inventory, getPulseInventorySnapshot(session, context, patch.snapshotId));
  for (const id of ['duplicate', variant.metricId]) {
    await assert.rejects(new PulseDeletionService().preview({
      context, snapshotId: patch.snapshotId, definitionIds: [], metricIds: [id], allowIncompleteInventory: true,
    }), { code: 'delete_selection_unavailable' });
  }
});

for (const scenario of ['failure', 'repeat', 'malformed', 'page-limit', 'item-limit'] as const) {
  test(`metric pagination preserves useful partial results for ${scenario}`, async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls > 1 && scenario === 'failure') return new Response('not available', { status: 400 });
      if (calls > 1 && scenario === 'malformed') return Response.json({ metrics: 'bad' });
      return Response.json({ metrics: [{ id: `metric-${calls}` }], next_page_token: 'repeat' });
    };
    const result = await listMetricsInventory(session, 'definition', { maxPages: scenario === 'page-limit' ? 1 : 5, maxItems: scenario === 'item-limit' ? 1 : 100 });
    assert.equal(result.truncated, true);
    assert.ok(result.metrics.length >= 1);
    assert.ok(result.diagnostic?.message);
    assert.equal(calls, scenario === 'page-limit' ? 1 : 2);
  });
}
