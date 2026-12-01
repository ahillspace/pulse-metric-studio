import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { clearSession, setSession, type TableauSession } from '@pulse-metric-studio/core';
import { clearInventoryCache } from './inventory.js';
import { getPulseInventorySnapshot, loadPulseInventory } from './inventory-snapshots.js';
import { PulseApplicationError } from './errors.js';
import { getFollowState } from './subscriptions.js';
import { invalidateSubscriptionCoverage } from './subscription-coverage.js';
import { defaultDependencies, type SubscriptionDependencies } from './registry-dependencies.js';
import type { FollowerCountBatchResult } from '../pulse/pulse-client.js';

const originalFetch = globalThis.fetch;
const session: TableauSession = {
  serverUrl: 'https://tableau.example.test', siteContentUrl: 'site', siteId: 'site',
  userId: 'user', token: 'test-only-token', apiVersion: '3.27',
};
const owner = { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' };
let reads = 0;
beforeEach(() => {
  reads = 0;
  clearInventoryCache();
  setSession(session, { connectionId: owner.connectionId, patSecret: '' });
  globalThis.fetch = async (input) => {
    reads++;
    const url = new URL(String(input));
    assert.equal(url.origin, session.serverUrl);
    if (url.pathname === '/api/-/pulse/definitions')
      return Response.json({ definitions: [{ metadata: { id: 'definition', name: 'Original' }, specification: { datasource: { id: 'datasource' } } }] });
    if (url.pathname === '/api/-/pulse/definitions/definition/metrics')
      return Response.json({ metrics: [{ id: 'metric', is_default: false }] });
    assert.equal(url.pathname, '/api/-/pulse/metrics/metric');
    return Response.json({ metric: { id: 'metric', definition_id: 'definition', specification: { filters: [] } } });
  };
});
afterEach(() => { globalThis.fetch = originalFetch; clearSession(); clearInventoryCache(); });

test('displayed inventory and snapshot reads cannot mutate retained deletion authority', async () => {
  const displayed = await loadPulseInventory(session, owner.datasourceLuid);
  const snapshotId = displayed.snapshotId;
  displayed.definitions[0]!.name = 'Invented';
  displayed.definitions[0]!.metrics[0]!.metricId = 'unrelated';
  const first = getPulseInventorySnapshot(session, owner, snapshotId);
  assert.equal(first.definitions[0]!.name, 'Original');
  assert.equal(first.definitions[0]!.metrics[0]!.metricId, 'metric');
  first.definitions.length = 0;
  assert.equal(getPulseInventorySnapshot(session, owner, snapshotId).definitions.length, 1);
  assert.equal(reads, 3);
});

test('bounded snapshot retention evicts old inventory without a provider fallback', async () => {
  const first = await loadPulseInventory(session, owner.datasourceLuid);
  let latest = first;
  for (let index = 0; index < 32; index++) latest = await loadPulseInventory(session, owner.datasourceLuid);
  const beforeLookup = reads;
  assert.throws(() => getPulseInventorySnapshot(session, owner, first.snapshotId),
    (error: unknown) => error instanceof PulseApplicationError && error.code === 'delete_snapshot_unavailable' && /refresh/i.test(error.message));
  assert.equal(getPulseInventorySnapshot(session, owner, latest.snapshotId).snapshotId, latest.snapshotId);
  assert.equal(reads, beforeLookup);
});

test('snapshot acquisition rejects a stale session before provider access', async () => {
  clearSession();
  await assert.rejects(loadPulseInventory(session, owner.datasourceLuid),
    (error: unknown) => error instanceof PulseApplicationError && error.statusCode === 401);
  assert.equal(reads, 0);
});

test('reactivating the same session object invalidates its earlier snapshot generation without provider reads', async () => {
  const displayed = await loadPulseInventory(session, owner.datasourceLuid);
  const beforeReactivation = reads;
  setSession(session, { connectionId: owner.connectionId, patSecret: '' });
  assert.throws(() => getPulseInventorySnapshot(session, owner, displayed.snapshotId),
    (error: unknown) => error instanceof PulseApplicationError && error.code === 'delete_snapshot_unavailable');
  assert.equal(reads, beforeReactivation);
});

test('reactivation at identical coordinates reloads the definition inventory for the new generation', async () => {
  await loadPulseInventory(session, owner.datasourceLuid);
  const before = reads;
  setSession(session, { connectionId: owner.connectionId, patSecret: '' });
  await loadPulseInventory(session, owner.datasourceLuid);
  assert.equal(reads - before, 3);
});


test('owner-state eviction starts a unique revision lifetime', async () => {
  const first = await loadPulseInventory(session, owner.datasourceLuid);
  for (let index = 0; index < 32; index++) await loadPulseInventory(session, `other-datasource-${index}`);
  const replacement = await loadPulseInventory(session, owner.datasourceLuid);
  assert.ok(first.lifetimeId);
  assert.ok(replacement.lifetimeId);
  assert.notEqual(first.lifetimeId, replacement.lifetimeId);
  assert.equal(replacement.revision, 1);
});

for (const change of ['audience', 'mutation'] as const) {
  test(`an evicted follower view cannot report stale subscriptions after ${change} invalidation`, async () => {
    let begin!: () => void, finish!: () => void;
    const loading = new Promise<void>(resolve => { begin = resolve; });
    const held = new Promise<void>(resolve => { finish = resolve; });
    let count = 1, targeted = 0;
    const dependencies: SubscriptionDependencies = { ...defaultDependencies,
      followerCounts: async () => ({ countsByMetricId: { metric: count }, errorsByMetricId: {} }),
      listSubscriptionPage: async (_session, { metricId }) => {
        if (!metricId) return { subscriptions: [], nextPageToken: null };
        const first = ++targeted === 1;
        if (first) { begin(); await held; }
        const ids = first ? ['Alice'] : count === 1 ? ['Bob'] : ['Bob', 'Carol'];
        return { subscriptions: ids.map(id => ({ metricId, follower: { id, type: 'USER' as const } })), nextPageToken: null };
      },
    };
    const read = (snapshotId: string) => getFollowState(session, 'user', [], ['metric'], { detail: true, snapshotId }, dependencies);
    let latest = await loadPulseInventory(session, owner.datasourceLuid);
    const stale = read(latest.snapshotId);
    await loading;
    for (let i = 0; i < 8; i++) {
      latest = await loadPulseInventory(session, owner.datasourceLuid);
      await read(latest.snapshotId);
    }
    if (change === 'mutation') invalidateSubscriptionCoverage(session, ['metric']);
    else {
      count = 2;
      const summary = await getFollowState(session, 'user', [], ['metric'], { detail: false }, dependencies);
      assert.equal(summary.followerCountsByMetricId.metric, count);
    }
    const fresh = await read(latest.snapshotId);
    finish();
    await assert.rejects(stale, { code: 'follower_view_expired', statusCode: 409 });
    assert.deepEqual(fresh.userFollowerIdsByMetricId?.metric, count === 1 ? ['Bob'] : ['Bob', 'Carol']);
    const before = targeted;
    assert.deepEqual(await read(latest.snapshotId), fresh);
    assert.equal(targeted, before, 'the still-retained view keeps its complete subscriptions');
  });
}

for (const withInitialView of [true, false]) {
  test(`an overlapping older count cannot seed stale evidence in a new view (initial view: ${withInitialView})`, async () => {
    let count = 1, ids = ['Alice'];
    let nextCount: Promise<FollowerCountBatchResult> | undefined;
    let targeted = 0;
    const dependencies: SubscriptionDependencies = { ...defaultDependencies,
      followerCounts: async () => {
        if (nextCount) {
          const pending = nextCount;
          nextCount = undefined;
          return pending;
        }
        return { countsByMetricId: { metric: count }, errorsByMetricId: {} };
      },
      listSubscriptionPage: async (_session, { metricId }) => {
        if (!metricId) return { subscriptions: [], nextPageToken: null };
        targeted++;
        return { subscriptions: ids.map(id => ({ metricId, follower: { type: 'USER' as const, id } })), nextPageToken: null };
      },
    };
    const read = (snapshotId?: string) => getFollowState(session, 'user', [], ['metric'], { detail: Boolean(snapshotId), snapshotId }, dependencies);
    if (withInitialView) await read((await loadPulseInventory(session, owner.datasourceLuid)).snapshotId);
    let finishOlder!: (value: FollowerCountBatchResult) => void;
    nextCount = new Promise(resolve => { finishOlder = resolve; });
    const older = read();
    count = 2;
    ids = ['Bob', 'Carol'];
    assert.equal((await read()).followerCountsByMetricId.metric, 2);
    const laterView = await loadPulseInventory(session, owner.datasourceLuid);
    let finishNewView!: (value: FollowerCountBatchResult) => void;
    nextCount = new Promise(resolve => { finishNewView = resolve; });
    const pending = read(laterView.snapshotId);
    finishOlder({ countsByMetricId: { metric: 1 }, errorsByMetricId: {} });
    const olderResult = await older;
    finishNewView({ countsByMetricId: {}, errorsByMetricId: { metric: { message: 'Count unavailable.' } } });
    assert.deepEqual((await pending).userFollowerIdsByMetricId?.metric, ['Bob', 'Carol']);
    ids = ['Dana'];
    count = 1;
    const before = targeted;
    assert.deepEqual((await read(laterView.snapshotId)).userFollowerIdsByMetricId?.metric, ['Dana']);
    assert.equal(targeted, before + 1);
    assert.equal(olderResult.followerCountsByMetricId.metric, 2, 'the older summary cannot restore the superseded count');
  });
}

for (const qualified of [true, false]) {
  test(`discovery that starts after an audience change keeps its group evidence (qualified: ${qualified})`, async () => {
    let count = 1;
    const pages: string[] = [];
    const dependencies: SubscriptionDependencies = { ...defaultDependencies, siteNegativeCoverageQualified: qualified,
      followerCounts: async () => ({ countsByMetricId: { metric: count }, errorsByMetricId: {} }),
      listSubscriptionPage: async (_session, { metricId }) => {
        pages.push(metricId ?? 'site');
        if (metricId) throw new Error('Targeted subscription read failed.');
        return { subscriptions: [{ metricId: 'metric', follower: { id: count === 1 ? 'Previous' : 'Fresh', type: 'GROUP' } }], nextPageToken: null };
      },
    };
    const read = async () => {
      const inventory = await loadPulseInventory(session, owner.datasourceLuid);
      return getFollowState(session, 'user', [], ['metric'], { detail: true, selectedGroupId: 'Fresh', snapshotId: inventory.snapshotId }, dependencies);
    };
    assert.deepEqual((await read()).groupFollowerIdsByMetricId.metric, ['Previous']);
    count = 2;
    const before = pages.length;
    const result = await read();
    assert.equal(result.followerCountsByMetricId.metric, 2);
    assert.deepEqual(result.groupFollowerIdsByMetricId.metric, ['Fresh']);
    assert.equal(result.groupFollowsByMetricId.metric, true);
    assert.equal(result.availabilityByMetricId.metric?.followerIdsStatus, qualified ? 'available' : 'partial');
    assert.deepEqual(pages.slice(before), qualified ? ['site'] : ['site', 'metric']);
  });
}
