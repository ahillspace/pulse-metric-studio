import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearSession, setSession } from '@pulse-metric-studio/core';
import { registerPulseRoutes } from '@pulse-metric-studio/pulse';
import { existingFollowTargets } from '../../web/src/features/pulse/follow-target-actions.ts';
import { followStateLabel } from '../../web/src/features/pulse/follow-state.ts';
import { authenticatedApp } from './testing/authenticated-app.ts';

const group = id => ({ group_id: id });
const alice = { user_id: 'Alice' };

const cases = [
  { name: 'one subscribed group of ten people', people: 10, pages: [[group('Team')]],
    expectedGroups: ['Team'], expectedLabel: 'Group follows (10)' },
  { name: 'two subscribed groups sharing their only member', people: 1, pages: [[group('G1')], [group('G2')]],
    expectedGroups: ['G1', 'G2'], expectedLabel: 'Group follows (1)' },
  { name: 'one person following directly and through a group', people: 1, pages: [[alice], [group('Team')]],
    expectedGroups: ['Team'], direct: true, expectedLabel: 'You + group (1)' },
  { name: 'a subscribed group with no members', people: 0, pages: [[group('Team')]],
    expectedGroups: ['Team'], expectedLabel: 'Group follows (0)' },
];

for (const fixture of cases) test(fixture.name, async t => {
  const session = { serverUrl: 'https://tableau.test', siteId: 'site', siteContentUrl: 'site', userId: 'Alice', token: 'test-only', apiVersion: '3.27' };
  setSession(session, { connectionId: 'connection', patSecret: '' });
  t.after(clearSession);
  const server = authenticatedApp({ registerPulseRoutes });
  t.after(() => server.close());

  const metricId = 'sales';
  const scopedPages = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input));
    assert.equal(url.origin, session.serverUrl);
    if (url.pathname.endsWith('subscriptions:batchGetMetricFollowerCounts')) {
      return Response.json({ follower_counts: [{ metric_id: metricId, follower_count: fixture.people }] });
    }
    assert.ok(url.pathname.endsWith('/subscriptions'), url.pathname);
    const scoped = url.searchParams.has('metric_id');
    const token = url.searchParams.get('page_token');
    const page = token === null ? 0 : 1;
    if (scoped) {
      assert.equal(url.searchParams.get('metric_id'), metricId);
      scopedPages.push(token);
    }
    return Response.json({
      subscriptions: fixture.pages[page].map(follower => ({ metric_id: metricId, follower })),
      ...(page + 1 < fixture.pages.length ? { next_page_token: 'remaining' } : {}),
    });
  });

  const response = await server.inject({ method: 'POST', url: '/api/pulse/follow-state',
    payload: { metricIds: [metricId], selectedGroupId: fixture.expectedGroups.at(-1), detail: true } });
  assert.equal(response.statusCode, 200, response.body);
  const state = response.json();
  assert.equal(state.followerCountsByMetricId[metricId], fixture.people);
  assert.equal(state.availabilityByMetricId[metricId].followerIdsStatus, 'available');
  assert.equal(state.availabilityByMetricId[metricId].canLoadMore, false);
  assert.deepEqual(state.groupFollowerIdsByMetricId[metricId], fixture.expectedGroups);
  assert.equal(state.groupFollowsByMetricId[metricId], true);
  assert.equal(followStateLabel(state, metricId), fixture.expectedLabel);

  const existing = existingFollowTargets([metricId], state);
  assert.deepEqual(existing.incompleteMetricIds, []);
  assert.deepEqual(existing.targets.map(target => [target.kind, target.id]), [
    ...(fixture.direct ? [['USER', 'Alice']] : []), ...fixture.expectedGroups.map(id => ['GROUP', id]),
  ]);
  assert.deepEqual(scopedPages, fixture.pages.length === 1 ? [null] : [null, 'remaining']);
});
