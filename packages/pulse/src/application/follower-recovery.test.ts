import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TableauSession } from '@pulse-metric-studio/core';
import type { FollowerCountBatchResult } from '../pulse/pulse-client.js';
import { getFollowState } from './subscriptions.js';
import { defaultDependencies, type SubscriptionDependencies } from './registry-dependencies.js';

const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };

test('one discovery and 200 single-page metrics complete when counts are unavailable', async () => {
  const ids = Array.from({ length: 200 }, (_, index) => `metric-${index}`);
  const calls: string[] = [];
  const deps: SubscriptionDependencies = { ...defaultDependencies,
    followerCounts: async () => ({ countsByMetricId: {}, errorsByMetricId: {} }),
    listSubscriptionPage: async (_session, { metricId }) => {
      calls.push(metricId ?? 'site');
      return { subscriptions: metricId ? [{ metricId, follower: { type: 'USER', id: metricId } }] : [], nextPageToken: null };
    },
  };
  const result = await getFollowState(session, 'user', [], ids, { detail: true }, deps);
  assert.equal(result.coverage?.status, 'available');
  assert.equal(calls.length, 201);
  for (const id of ids) assert.deepEqual(result.userFollowerIdsByMetricId?.[id], [id]);
});

for (const laterCountAvailable of [true, false]) test(`a count-only contradiction invalidates Alice even when the next count is ${laterCountAvailable ? 'available' : 'unavailable'}`, async () => {
  let followers = ['Alice'], countsAvailable = true;
  const deps: SubscriptionDependencies = { ...defaultDependencies, siteNegativeCoverageQualified: true,
    followerCounts: async (): Promise<FollowerCountBatchResult> => countsAvailable ? { countsByMetricId: { m: followers.length }, errorsByMetricId: {} }
      : { countsByMetricId: {}, errorsByMetricId: { m: { message: 'Count temporarily unavailable' } } },
    listSubscriptionPage: async () => ({ subscriptions: followers.map(id => ({ metricId: 'm', follower: { type: 'USER', id } })), nextPageToken: null }),
  };
  const read = (detail: boolean) => getFollowState(session, 'user', [], ['m'], { detail }, deps);
  assert.deepEqual((await read(true)).userFollowerIdsByMetricId?.m, ['Alice']);
  followers = ['Bob', 'Carol'];
  assert.equal((await read(false)).followerCountsByMetricId.m, 2);
  countsAvailable = laterCountAvailable;
  const result = await read(true);
  assert.deepEqual(result.userFollowerIdsByMetricId?.m, followers);
  assert.equal(result.availabilityByMetricId.m?.followerIdsStatus, 'available');
});

test('a terminal page that still contradicts a fresh count stays incomplete until reconciled', async () => {
  let ids = ['Alice'];
  const deps: SubscriptionDependencies = { ...defaultDependencies,
    followerCounts: async () => ({ countsByMetricId: { m: 2 }, errorsByMetricId: {} }),
    listSubscriptionPage: async (_session, { metricId }) => ({
      subscriptions: metricId ? ids.map(id => ({ metricId, follower: { type: 'USER', id } })) : [], nextPageToken: null,
    }),
  };
  const read = () => getFollowState(session, 'user', [], ['m'], { detail: true }, deps);
  const first = await read();
  assert.equal(first.followerCountsByMetricId.m, 2);
  assert.notEqual(first.availabilityByMetricId.m?.followerIdsStatus, 'available');
  assert.match(first.errors.join(' '), /count/i);
  ids = ['Bob', 'Carol'];
  const second = await read();
  assert.equal(second.availabilityByMetricId.m?.followerIdsStatus, 'available');
  assert.deepEqual(second.userFollowerIdsByMetricId?.m, ids);
});

test('a slow follower page cannot restore complete identities contradicted by a later summary', async () => {
  let markPending!: () => void, finishPage!: () => void;
  const pending = new Promise<void>(resolve => { markPending = resolve; });
  const release = new Promise<void>(resolve => { finishPage = resolve; });
  let count = 1;
  const deps: SubscriptionDependencies = { ...defaultDependencies,
    followerCounts: async () => ({ countsByMetricId: { m: count }, errorsByMetricId: {} }),
    listSubscriptionPage: async (_session, { metricId }) => {
      if (!metricId) return { subscriptions: [], nextPageToken: null };
      markPending();
      await release;
      return { subscriptions: [{ metricId, follower: { type: 'USER', id: 'Alice' } }], nextPageToken: null };
    },
  };
  const read = (detail: boolean) => getFollowState(session, 'user', [], ['m'], { detail }, deps);
  const first = read(true);
  await pending;
  count = 2;
  assert.equal((await read(false)).followerCountsByMetricId.m, 2);
  finishPage();
  const stale = await first;
  assert.notEqual(stale.availabilityByMetricId.m?.followerIdsStatus, 'available');
  assert.notEqual(stale.followerCountsByMetricId.m, 1);
});

for (const [alias, foreign] of Object.entries({ direct: { metric_id: 'other' }, secondary: { metric_id: 'm', metric: { metadata: { id: 'other' } } } })) {
  test(`one foreign subscription cannot satisfy a fresh count with a contradictory ${alias} metric ID`, async t => {
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith(':batchGetMetricFollowerCounts')) {
        return Response.json({ follower_counts: [{ metric_id: 'm', follower_count: 1 }] });
      }
      assert.ok(url.pathname.endsWith('/subscriptions'));
      if (!url.searchParams.has('metric_id')) return Response.json({ subscriptions: [] });
      return Response.json({ subscriptions: [{ ...foreign, follower: { user_id: 'foreign-user' } }], next_page_token: 'more' });
    });
    const result = await getFollowState(session, 'user', [], ['m'], { detail: true }, { ...defaultDependencies });
    assert.equal(result.followerCountsByMetricId.m, 1);
    assert.notEqual(result.availabilityByMetricId.m?.followerIdsStatus, 'available');
    assert.ok(!result.userFollowerIdsByMetricId?.m?.includes('foreign-user'));
    assert.match(result.errors.join(' '), /metric identity/i);
  });
}
