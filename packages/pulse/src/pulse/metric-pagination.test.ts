import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { clearSession, setSession, type TableauSession } from '@pulse-metric-studio/core';
import { listMetricsForDefinition, listMetricsInventory, resolveDefaultMetricId } from './pulse-client.js';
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

const context = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' };

function mockDefinitionLists(list: (definitionId: string, nextPage: boolean) => Response, ids = ['first', 'second', 'other']) {
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/definitions')) return Response.json({
      definitions: ids.map(id => ({ metadata: { id }, specification: { datasource: { id: 'datasource' } } })),
    });
    const definitionId = url.pathname.match(/definitions\/(\w+)\/metrics$/)?.[1];
    assert.ok(definitionId);
    return list(definitionId, url.searchParams.has('page_token'));
  };
}

function loadInventoryWithDuplicateOwners() {
  mockDefinitionLists(definitionId => {
    const metric = { definition_id: definitionId, specification: { filters: [] }, is_default: false };
    return Response.json({ metrics: [
      { ...metric, id: `variant-${definitionId}` },
      ...(definitionId === 'other' ? [] : [{ ...metric, id: 'duplicate', is_default: definitionId === 'second' }]),
    ] });
  });
  return loadPulseInventory(session, 'datasource');
}

test('a metric listed under different definitions cannot authorize individual deletion', async () => {
  const { snapshotId, definitions, failures } = await loadInventoryWithDuplicateOwners();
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
  const inventory = await loadInventoryWithDuplicateOwners();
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

for (const source of ['another definition', 'a local update'] as const) {
  test(`a conflicting ID omitted by pagination cannot return through ${source}`, async () => {
    mockDefinitionLists((definitionId, nextPage) => {
      const metric = { definition_id: definitionId, specification: { filters: [] }, is_default: false };
      const duplicate = { ...metric, id: 'duplicate' };
      if (nextPage) return Response.json({ metrics: [{ ...duplicate, is_default: true }] });
      if (definitionId === 'first') return Response.json({ metrics: [duplicate, { ...metric, id: 'safe' }], next_page_token: 'next' });
      return Response.json({ metrics: definitionId === 'second' && source === 'another definition' ? [duplicate] : [] });
    });
    const inventory = await loadPulseInventory(session, 'datasource');
    const safe = inventory.definitions[0]!.metrics[0]!;
    assert.equal(safe.metricId, 'safe');
    const snapshotId = source === 'another definition' ? inventory.snapshotId : patchPulseInventory(session, context, inventory.snapshotId, {
      upserts: [{ definitionId: 'first', metric: { ...safe, metricId: 'duplicate' } }],
      removedMetricIds: [], removedDefinitionIds: [],
    })!.snapshotId;
    await assert.rejects(new PulseDeletionService().preview({
      context, snapshotId, definitionIds: [], metricIds: ['duplicate'], allowIncompleteInventory: true,
    }), { code: 'delete_selection_unavailable' });
    assert.equal(getInventorySourceFacts(session, snapshotId, ['duplicate']).facts.size, 0);
  });
}

for (const owner of ['first', 'second']) test(`an in-flight read listing the ${owner} owner cannot settle a conflicting local claim`, async () => {
  mockDefinitionLists(definitionId => Response.json({
    metrics: [{ id: definitionId, definition_id: definitionId, specification: { filters: [] }, is_default: false }],
  }));
  const base = await loadPulseInventory(session, 'datasource');
  mockDefinitionLists(definitionId => Response.json({
    metrics: definitionId === owner ? [{ id: 'first', definition_id: definitionId, specification: { filters: [] }, is_default: false }] : [],
  }));
  const pending = loadPulseInventory(session, 'datasource', { refresh: true });
  const patch = patchPulseInventory(session, context, base.snapshotId, {
    upserts: [{ definitionId: 'second', metric: base.definitions[0]!.metrics[0]! }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  assert.deepEqual(patch.upserts, []);
  const request = { context, definitionIds: [], metricIds: ['first'], allowIncompleteInventory: true };
  const deletion = new PulseDeletionService();
  await assert.rejects(deletion.preview({ ...request, snapshotId: (await pending).snapshotId }), { code: 'delete_selection_unavailable' });
  const fresh = await loadPulseInventory(session, 'datasource', { refresh: true });
  assert.equal((await deletion.preview({ ...request, snapshotId: fresh.snapshotId })).targets[0]!.definitionId, owner);
});

test('a confirmed variant still claims its ID after its definition leaves the refreshed inventory', async () => {
  const row = (id: string) => ({ id, definition_id: id, specification: { filters: [] }, is_default: false });
  mockDefinitionLists(id => Response.json({ metrics: [row(id)] }), ['first', 'second']);
  const base = await loadPulseInventory(session, 'datasource');
  mockDefinitionLists(id => Response.json({ metrics: [row(id)] }), ['first']);
  await loadPulseInventory(session, 'datasource', { refresh: true });
  const patch = patchPulseInventory(session, context, base.snapshotId, {
    upserts: [{ definitionId: 'second', metric: { ...base.definitions[1]!.metrics[0]!, metricId: 'first' } }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  assert.deepEqual(patch.upserts, []);
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId: patch.snapshotId, definitionIds: [], metricIds: ['first'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
});

test('a pending refresh retains a variant claim even when the refresh omits its parent', async () => {
  const row = (id: string, definition_id: string) => ({ id, definition_id, specification: { filters: [] }, is_default: false });
  mockDefinitionLists(id => Response.json({ metrics: [row('source', id)] }), ['second']);
  const base = await loadPulseInventory(session, 'datasource');
  mockDefinitionLists(id => Response.json({ metrics: [row('variant', id)] }), ['first']);
  const pending = loadPulseInventory(session, 'datasource', { refresh: true });
  const patch = patchPulseInventory(session, context, base.snapshotId, {
    upserts: [{ definitionId: 'second', metric: { ...base.definitions[0]!.metrics[0]!, metricId: 'variant' } }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  assert.equal(patch.upserts.length, 1);
  const { snapshotId } = await pending;
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId, definitionIds: [], metricIds: ['variant'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
});

for (const malformed of [false, true]) test(`a disputed alias blocks deletion across definitions with preceding malformed row: ${malformed}`, async () => {
  mockDefinitionLists(id => Response.json({ metrics: [...(malformed && id === 'second' ? [null] : []), {
    id, definition_id: id, specification: { filters: [] }, is_default: false,
    ...(id === 'second' ? { metadata: { id: 'first' } } : {}),
  }] }), ['first', 'second']);
  const { snapshotId } = await loadPulseInventory(session, 'datasource');
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId, definitionIds: [], metricIds: ['first'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
});

for (const late of [
  [{ id: 'A', definition_id: 'another' }],
  [{ id: 'A', site_id: 'another' }],
  [{ id: 'A', is_default: true }, { id: 'A', is_default: false }],
]) test(`a malformed page retains contrary evidence after the cutoff (${Object.keys(late[0]!)[1]})`, async () => {
  mockDefinitionLists(id => Response.json({ metrics: id === 'first'
    ? [{ id: 'A', definition_id: id, specification: { filters: [] }, is_default: false }]
    : [null, ...late] }), ['first', 'second']);
  const { snapshotId } = await loadPulseInventory(session, 'datasource');
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId, definitionIds: [], metricIds: ['A'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
});

test('a second owner after the cutoff can contradict a displayed or locally added metric', async () => {
  const row = (id: string, definition_id: string) => ({ id, definition_id, is_default: false, specification: { filters: [] } });
  mockDefinitionLists(id => Response.json({ metrics: id === 'first'
    ? [row('shown', id), row('safe', id)]
    : [null, row('shown', id), row('new', id)] }), ['first', 'second']);
  const { snapshotId, definitions } = await loadPulseInventory(session, 'datasource');
  const review = new PulseDeletionService();
  await assert.rejects(review.preview({
    context, snapshotId, definitionIds: [], metricIds: ['shown'], allowIncompleteInventory: false,
  }), { code: 'delete_selection_unavailable' });
  assert.deepEqual(definitions.flatMap(node => node.metrics.map(metric => metric.metricId)), ['safe']);
  const patch = patchPulseInventory(session, context, snapshotId, {
    upserts: [{ definitionId: 'first', metric: { ...definitions[0]!.metrics[0]!, metricId: 'new' } }],
    removedMetricIds: [], removedDefinitionIds: [],
  })!;
  assert.deepEqual(patch.upserts, []);
  assert.deepEqual([...getInventorySourceFacts(session, patch.snapshotId, ['shown', 'new', 'safe']).facts.keys()], ['safe']);
});

test('a previously disputed ID can still introduce another conflicting alias', async () => {
  globalThis.fetch = async () => Response.json({ metrics: [
    { id: 'A', is_default: false }, { id: 'A', is_default: true },
    { id: 'A', metadata: { id: 'B' } }, { id: 'B' }, { id: 'safe' },
  ] });
  const listed = await listMetricsInventory(session, 'first');
  assert.deepEqual(listed.metrics, [{ id: 'safe' }]);
  assert.deepEqual(listed.conflictingMetricIds, ['A', 'B']);
});

test('a malformed row cannot hide a later contradictory default flag from deletion review', async () => {
  let reads = 0;
  mockDefinitionLists((definitionId, nextPage) => {
    reads++;
    const metric = { id: 'A', definition_id: definitionId, specification: { filters: [] }, is_default: false };
    return Response.json(nextPage
      ? { metrics: [null, { ...metric, is_default: true }, { ...metric, id: 'late' }], next_page_token: 'unused' }
      : { metrics: [metric, { ...metric, id: 'safe' }], next_page_token: 'next' });
  }, ['first']);
  const { snapshotId, failures } = await loadPulseInventory(session, 'datasource');
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId, definitionIds: [], metricIds: ['A'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
  assert.deepEqual([...getInventorySourceFacts(session, snapshotId, ['A', 'late', 'safe']).facts.keys()], ['safe']);
  assert.match(failures[0]!.diagnostic.message, /malformed record/);
  assert.equal(reads, 2);
});

for (const [cause, firstRow, diagnostic] of [
  ['invalid total', { id: 'extra' }, /invalid total/],
  ['missing ID', {}, /without an identifier/],
  ['item limit', { id: 'extra' }, /item limit/],
] as const) {
  test(`retained IDs and aliases are checked through the end of a page after a pagination error (${cause})`, async () => {
    let reads = 0;
    globalThis.fetch = async () => Response.json(++reads === 1
      ? { metrics: [{ id: 'A', is_default: false }, { id: 'B' }, { id: 'safe' }], next_page_token: 'next' }
      : {
        ...(cause === 'invalid total' ? { total_available: -1 } : {}),
        metrics: [firstRow, { id: 'A', is_default: true }, { id: 'other', metadata: { id: 'B' } }, { id: 'late' }],
        next_page_token: 'unused',
      });
    const result = await listMetricsInventory(session, 'first', { maxItems: cause === 'item limit' ? 3 : 10 });
    assert.deepEqual(result.metrics, [{ id: 'safe' }]);
    assert.deepEqual(result.conflictingMetricIds, ['A', 'other', 'B']);
    assert.match(result.diagnostic!.message, diagnostic);
    assert.equal(reads, 2);
  });
}

test('an exact metric read that contradicts its ID disqualifies both aliases', async () => {
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/definitions')) return Response.json({ definitions: [
      { metadata: { id: 'first' }, specification: { datasource: { id: 'datasource' } } },
    ] });
    const metric = { id: 'A', definition_id: 'first', is_default: false, specification: { filters: [] } };
    if (path.endsWith('/metrics')) return Response.json({ metrics: [{ id: 'A' }, { ...metric, id: 'B' }] });
    return Response.json({ metric: { ...metric, metadata: { id: 'B' } } });
  };
  const { snapshotId } = await loadPulseInventory(session, 'datasource');
  await assert.rejects(new PulseDeletionService().preview({
    context, snapshotId, definitionIds: [], metricIds: ['B'], allowIncompleteInventory: true,
  }), { code: 'delete_selection_unavailable' });
});

test('a repeated definition uses a single metric listing and retains its valid rows', async () => {
  let calls = 0;
  mockDefinitionLists(definitionId => Response.json({ metrics: [
    { id: 'duplicate', definition_id: definitionId, is_default: ++calls === 2, specification: { filters: [] } },
  ] }), ['first', 'first']);
  const { definitions } = await loadPulseInventory(session, 'datasource');
  assert.equal(calls, 1);
  assert.deepEqual(definitions.map(node => node.metrics.map(row => row.metricId)), [['duplicate']]);
});

test('a later provider failure cannot turn a known pagination conflict into a retry', async () => {
  let reads = 0;
  globalThis.fetch = async input => {
    reads++;
    const page = new URL(String(input)).searchParams.get('page_token');
    if (page === 'last') return Response.json({ error: { summary: 'Unavailable' } }, { status: 503 });
    return Response.json({ metrics: [{ id: 'A', is_default: !!page }], next_page_token: page ? 'last' : 'next' });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'first', 2), /conflicting/i);
  assert.equal(reads, 3);
  const partial = await listMetricsInventory(session, 'first');
  assert.equal(partial.diagnostic?.status, 503);
  assert.deepEqual(partial.conflictingMetricIds, ['A']);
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

for (const source of ['exact read', 'displayed row', 'cutoff', 'failed detail', 'pending refresh'] as const) {
  test(`opposing default flags block deletion (${source})`, async () => {
    const variant = { id: 'A', definition_id: 'first', specification: { filters: [] }, is_default: false };
    const primary = { ...variant, is_default: true };
    const peer = { ...variant, id: 'peer' };
    let initial = true;
    const writes: string[] = [];
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === 'DELETE') {
        writes.push(path);
        return new Response(null, { status: 204 });
      }
      if (path.endsWith('/definitions')) return Response.json({ definitions: [
        { metadata: { id: 'first' }, specification: { datasource: { id: 'datasource' } } },
      ] });
      if (path.endsWith('/metrics/A')) return source === 'failed detail'
        ? Response.json({}, { status: 403 })
        : Response.json({ metric: variant });
      if (initial) return Response.json({ metrics: [peer, variant] });
      if (source === 'cutoff') return Response.json({ metrics: [peer, null, primary] });
      if (source === 'exact read' || source === 'failed detail') return Response.json({ metrics: [peer, { id: 'A', is_default: true }] });
      return Response.json({ metrics: [peer, primary] });
    };

    const base = await loadPulseInventory(session, 'datasource');
    const service = new PulseDeletionService();
    const review = (snapshotId: string) => service.preview({ context, snapshotId, metricIds: ['A'], definitionIds: [], allowIncompleteInventory: true });
    const prior = await review(base.snapshotId);
    initial = false;
    const refresh = loadPulseInventory(session, 'datasource', { refresh: true });
    const update = (snapshotId: string) => patchPulseInventory(session, context, snapshotId, {
      upserts: [{ definitionId: 'first', metric: base.definitions[0]!.metrics[1]! }],
      removedMetricIds: [], removedDefinitionIds: [],
    })!;
    if (source === 'pending refresh') update(base.snapshotId);
    const refreshed = await refresh;
    const patch = source === 'exact read' || source === 'pending refresh' ? undefined : update(refreshed.snapshotId);
    const snapshotId = patch?.snapshotId ?? refreshed.snapshotId;
    await assert.rejects(review(snapshotId).then(plan => service.execute(plan)), { code: 'delete_selection_unavailable' });
    await assert.rejects(service.execute(prior), { code: 'delete_selection_unavailable' });
    assert.deepEqual(writes, []);
    if (patch) assert.deepEqual(patch.upserts, []);
    const inventory = getPulseInventorySnapshot(session, context, snapshotId);
    assert.equal(inventory.definitions[0]!.inventoryStatus, 'partial');
    assert.deepEqual(inventory.definitions[0]!.metrics.map(row => row.metricId), ['peer']);
    assert.deepEqual([...getInventorySourceFacts(session, snapshotId, ['A', 'peer']).facts.keys()], ['peer']);
    assert.deepEqual(update(snapshotId).upserts, []);
  });
}

for (const middle of ['equivalent rows', 'an empty page']) test(`a fresh continuation after ${middle} can disprove an earlier variant`, async () => {
  const variant = { id: 'A', definition_id: 'first', is_default: false, specification: { filters: [] } };
  const pages: Array<string | null> = [];
  let deletes = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'DELETE') {
      deletes++;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/definitions')) return Response.json({ definitions: [
      { metadata: { id: 'first' }, specification: { datasource: { id: 'datasource' } } },
    ] });
    const page = url.searchParams.get('page_token');
    pages.push(page);
    if (page === 'last') return Response.json({ metrics: [{ ...variant, is_default: true }] });
    if (page === 'middle') return Response.json({ metrics: middle === 'an empty page' ? [] : [variant], next_page_token: 'last' });
    return Response.json({ metrics: [variant, { ...variant, id: 'peer' }], next_page_token: 'middle' });
  };
  const { snapshotId, definitions } = await loadPulseInventory(session, 'datasource');
  const service = new PulseDeletionService();
  await assert.rejects(service.preview({
    context, snapshotId, metricIds: ['A'], definitionIds: [], allowIncompleteInventory: true,
  }).then(plan => service.execute(plan)), { code: 'delete_selection_unavailable' });
  assert.equal(deletes, 0);
  assert.deepEqual(pages, [null, 'middle', 'last']);
  assert.deepEqual(definitions[0]!.metrics.map(row => row.metricId), ['peer']);
});

test('fresh continuation tokens remain bounded when every page repeats one metric', async () => {
  let reads = 0;
  globalThis.fetch = async () => Response.json({ metrics: [{ id: 'A' }], next_page_token: String(++reads) });
  const inventory = await listMetricsInventory(session, 'first', { maxPages: 3 });
  assert.equal(reads, 3);
  assert.match(inventory.diagnostic!.message, /page limit/);
  assert.deepEqual(inventory.metrics, [{ id: 'A' }]);
});
