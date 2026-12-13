import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { clearSession, setSession, postJson, getJson, TableauError, type TableauSession } from '@pulse-metric-studio/core';
import { defaultDependencies } from '../application/registry-dependencies.js';
import { followTargets, getFollowersDetail, getFollowState, unfollowTargets } from '../application/subscriptions.js';
import Fastify from 'fastify';
import { registerPulseRoutes } from './routes.js';
const originalFetch = globalThis.fetch;
const session: TableauSession = { serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site', userId: 'user', token: 'token', apiVersion: '3.27' };
beforeEach(() => setSession(session, { connectionId: 'connection', patSecret: '' }));
afterEach(() => { globalThis.fetch = originalFetch; clearSession(); });
const operations = [{ metricId: 'metric', target: { id: 'recipient-a', kind: 'USER' as const } }, { metricId: 'metric', target: { id: 'recipient-b', kind: 'USER' as const } }, { metricId: 'metric', target: { id: 'recipient-c', kind: 'GROUP' as const } }];

test('three mixed recipients on one metric use one supported POST and identity mapping', async () => {
  const requests: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ subscriptions: [{ follower: { group_id: 'recipient-c' } }, { follower: { user_id: 'recipient-a' } }, { follower: { user_id: 'recipient-b' } }] });
  };
  const results = await followTargets(session, { operations });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { metric_id: 'metric', followers: [{ user_id: 'recipient-a' }, { user_id: 'recipient-b' }, { group_id: 'recipient-c' }] });
  assert.deepEqual(results.map((result) => result.status), ['followed', 'followed', 'followed']);
});

test('a targeted read cannot attribute a follower from another metric to the requested metric', async () => {
  globalThis.fetch = async input => Response.json({
    subscriptions: new URL(String(input)).searchParams.has('metric_id')
      ? [{ metric_id: 'other', id: 'other-subscription', follower: { user_id: session.userId } }]
      : [],
  });

  const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true });
  assert.equal(state.userFollowsByMetricId.metric, undefined);
  assert.equal(state.availabilityByMetricId.metric?.relationshipStatus, 'unavailable');
});

test('a malformed site continuation cannot confirm a previously disputed direct subscription', async () => {
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    const targeted = params.has('metric_id');
    if (params.has('page_token')) return targeted
      ? Response.json({}, { status: 403 })
      : Response.json({ subscriptions: [], next_page_token: {} });
    return Response.json({
      subscriptions: [{ id: 'shared', metric_id: 'metric', follower: targeted ? { user_id: session.userId } : { group_id: 'other' } }],
      next_page_token: 'last',
    });
  };
  for (const continueCoverage of [false, true]) {
    const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true, continueCoverage });
    assert.equal(state.userFollowsByMetricId.metric, undefined);
  }
});

for (const defect of ['token', 'row', 'follower']) test(`a rejected site page can disprove but cannot add a direct follower (invalid ${defect})`, async () => {
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    if (params.has('page_token')) return Response.json({}, { status: 403 });
    if (params.has('metric_id')) return Response.json({
      subscriptions: [{ id: 'shared', follower: { user_id: session.userId } }, { id: 'direct', follower: { user_id: 'bob' } }],
      next_page_token: 'last',
    });
    return Response.json({
      subscriptions: [
        ...(defect === 'row' ? [null] : []),
        { id: 'shared', metric_id: 'metric', follower: defect === 'follower' ? {} : { group_id: 'other' } },
        { id: 'late', metric_id: 'metric', follower: { user_id: 'eve' } },
      ],
      ...(defect === 'token' ? { next_page_token: {} } : {}),
    });
  };
  const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true });
  assert.deepEqual(state.userFollowerIdsByMetricId.metric, ['bob']);
  assert.equal(state.userFollowsByMetricId.metric, undefined);
});

test('rejected site rows outside the current view cannot affect a later direct read', async () => {
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    if (params.has('metric_id')) {
      if (params.get('metric_id') === 'a') return Response.json({ subscriptions: [] });
      if (params.has('page_token')) return Response.json({}, { status: 403 });
      return Response.json({ subscriptions: [{ id: 'shared', follower: { user_id: session.userId } }], next_page_token: 'end' });
    }
    return Response.json({
      subscriptions: params.has('page_token')
        ? [{ id: 'shared', metric_id: 'b', follower: { group_id: 'other' } }]
        : [{ id: 'first', metric_id: 'a', follower: { user_id: 'bob' } }],
      next_page_token: 'repeat',
    });
  };
  await getFollowState(session, session.userId, [], ['a'], { detail: true, continueCoverage: true });
  const state = await getFollowState(session, session.userId, [], ['b'], { detail: true });
  assert.deepEqual(state.userFollowerIdsByMetricId.b, [session.userId]);
});

test('a malformed continuation cannot leave a conflicting subscription confirmed', async () => {
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    if (!params.has('metric_id')) return Response.json({ subscriptions: [] });
    return Response.json(params.has('page_token')
      ? { subscriptions: [{ id: 's', follower: { user_id: null } }] }
      : { subscriptions: [{ id: 's', follower: { user_id: session.userId } }], next_page_token: 'last' });
  };
  const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true });
  assert.equal(state.userFollowsByMetricId.metric, undefined);
  assert.ok(state.errors.length);
});

test('an invalid continuation cannot revive a conflicting subscription on retry', async () => {
  let attempts = 0;
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    if (!params.has('metric_id')) return Response.json({ subscriptions: [] });
    if (!params.has('page_token')) return Response.json({
      subscriptions: [{ id: 's', follower: { user_id: session.userId } }], next_page_token: 'last',
    });
    if (++attempts > 1) return Response.json({}, { status: 403 });
    return Response.json({ subscriptions: [{ id: 's', follower: { group_id: 'g' } }], next_page_token: {} });
  };
  for (const continueCoverage of [false, true]) {
    const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true, continueCoverage });
    assert.equal(state.userFollowsByMetricId.metric, undefined);
  }
});

test('only raw rows within the scan limit can establish positives', async () => {
  for (const overflow of [false, true]) {
    globalThis.fetch = async input => {
      const params = new URL(String(input)).searchParams;
      if (!params.has('metric_id')) return Response.json({ subscriptions: [] });
      const page = Number(params.get('page_token') ?? 0);
      return Response.json({
        subscriptions: Array.from({ length: overflow && page === 19 ? 101 : 100 }, (_, i) => ({
          id: overflow && page === 0 && i === 1 ? '0-0' : `${page}-${i}`,
          ...(page === 0 && i === 0 && !overflow ? { subscription_id: 'other-id' } : {}),
          follower: { user_id: page === 19 && i === (overflow ? 100 : 99) ? session.userId : 'another' },
        })),
        ...(page < 19 ? { next_page_token: String(page + 1) } : {}),
      });
    };
    const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true, refresh: true });
    assert.equal(state.userFollowsByMetricId.metric, overflow ? undefined : true);
  }
});

for (const extra of [0, 1]) test(`a boundary row keeps its claimed IDs together at the site scan limit plus ${extra}`, async () => {
  globalThis.fetch = async input => {
    const params = new URL(String(input)).searchParams;
    if (params.has('metric_id')) {
      if (params.has('page_token')) return Response.json({}, { status: 403 });
      return Response.json({ subscriptions: [{ id: 'shared', follower: { user_id: session.userId } }], next_page_token: 'last' });
    }
    const page = Number(params.get('page_token') ?? 0);
    const subscriptions = Array.from({ length: page === 19 ? 100 + extra : 100 }, (_, i) => ({
      id: `s-${page}-${i}`, metric_id: 'metric', follower: { user_id: `user-${page}-${i}` },
      ...(page === 19 && i === 99 + extra ? { subscription_id: 'shared' } : {}),
    }));
    return Response.json({ subscriptions, ...(page < 19 ? { next_page_token: String(page + 1) } : {}) });
  };
  const state = await getFollowState(session, session.userId, [], ['metric'], { detail: true, continueCoverage: true });
  assert.equal(state.userFollowsByMetricId.metric, undefined);
  assert.ok(state.userFollowerIdsByMetricId.metric?.includes('user-0-0'));
});

test('a display name does not resolve an unknown follower type', async () => {
  globalThis.fetch = async () => Response.json({
    subscriptions: [{ follower: { id: 'recipient-a', name: 'Sales' } }],
  });

  const [detail] = await getFollowersDetail(session, ['metric']);
  assert.equal(detail?.status, 'partial');
  assert.deepEqual(detail.followers, [{ id: 'recipient-a', name: 'Sales', type: 'UNKNOWN' }]);
  assert.match(detail.errors.join(' '), /unsupported follower type/i);
});

test('follower detail takes names only from identified entities or the directory', async () => {
  globalThis.fetch = async () => Response.json({ subscriptions: [
    { id: 's1', group_id: 'actual-group', user: { name: 'Unrelated user' } },
    { id: 's2', follower: { user_id: 'actual-user', group: { name: 'Unrelated group' } } },
    { id: 's3', follower: { user: { id: 'known', fullName: 'Known user' } } },
  ] });
  const [detail] = await getFollowersDetail(session, ['metric'], {
    ...defaultDependencies,
    listGroups: async () => [{ id: 'actual-group', name: 'Sales' }],
    getUserName: async (_session, id) => id === 'actual-user' ? 'Alice' : null,
  });
  assert.equal(detail?.status, 'available');
  assert.deepEqual(Object.fromEntries(detail.followers.map(row => [row.id, row.name])), {
    'actual-group': 'Sales', 'actual-user': 'Alice', known: 'Known user',
  });
});

test('ambiguous follower types cannot identify a subscription for deletion', async () => {
  const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (init?.method === 'DELETE') {
      deletes.push(new URL(String(input)).pathname);
      return new Response(null, { status: 204 });
    }
    return Response.json({ subscriptions: [
      { id: 'unknown', follower: { id: 'recipient-a', type: 'NOT_A_USER', name: 'Sales' } },
      { subscription_id: 'known', follower_id: null, luid: 'recipient-b', type: null, subjectType: 'user', name: 'Bob' },
      { id: 'contradiction', follower: { user_id: 'recipient-c', type: 'GROUP', name: 'Sales' } },
    ] });
  };
  const [detail] = await getFollowersDetail(session, ['metric']);
  assert.equal(detail?.status, 'partial');
  assert.deepEqual(detail.followers.map(follower => follower.type).sort(), ['UNKNOWN', 'UNKNOWN', 'USER']);
  const results = await unfollowTargets(session, { operations });
  assert.deepEqual(results.map(result => result.status), ['failed', 'unfollowed', 'failed']);
  assert.deepEqual(deletes, ['/api/-/pulse/subscriptions/known']);
});

test('multiple follower shapes cannot override contradictory type evidence or block a valid peer', async () => {
  const rows = [
    { id: 'both', follower: { id: 'recipient-a', type: 'USER' }, group: { id: 'recipient-a' } },
    { id: 'valid', follower: { user_id: 'recipient-b' } },
    { id: 'two-types', follower: { user_id: 'recipient-c', group_id: 'recipient-c' } },
    { id: 'two-ids', follower: { user_id: 'recipient-a' }, group: { id: 'recipient-c' } },
  ];
  const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (init?.method === 'DELETE') {
      deletes.push(new URL(String(input)).pathname);
      return new Response(null, { status: 204 });
    }
    return Response.json({ subscriptions: rows });
  };
  const removed = await unfollowTargets(session, { operations });
  assert.deepEqual(deletes, ['/api/-/pulse/subscriptions/valid']);
  assert.deepEqual(removed.map(row => row.status), ['failed', 'unfollowed', 'failed']);
  globalThis.fetch = async (_input, init) => Response.json({ subscriptions: init?.method === 'POST' ? rows : [] });
  const added = await followTargets(session, { operations });
  assert.deepEqual(added.map(row => row.status), ['unknown', 'followed', 'unknown']);
});

for (const [scenario, rows] of Object.entries({
  'repeated and nested follower types': [
    { id: 'a', follower: { user: { id: 'recipient-a', type: 'GROUP' } } },
    { id: 'b', follower: { user_id: 'recipient-b' } },
    { id: 'c', follower: { group_id: 'recipient-c' } },
    { id: 'c', follower: { group_id: 'recipient-c' } },
    { id: 'c', follower: { user_id: 'recipient-c' } },
    { id: 'b', follower: { user_id: 'recipient-b' } },
  ],
  'type declarations split across primary follower fields': [
    { id: 'a', user_id: 'recipient-a', follower: { type: 'GROUP' } },
    { id: 'b', user_id: 'recipient-b', follower: { subjectType: 'user' } },
    { id: 'c', group_id: 'recipient-c', subscription: { follower: { kind: 'NOT_A_GROUP' } } },
  ],
  'type declarations on alternate follower envelopes': [
    { id: 'a', user_id: 'recipient-a', subscriber: { type: 'GROUP' } },
    { id: 'b', user_id: 'recipient-b', subject: { type: 'USER' } },
    { id: 'c', group_id: 'recipient-c', subject: { subjectType: 'USER' } },
  ],
  'type-only wrappers beside generic IDs': [
    { id: 'a', follower_id: 'recipient-a', follower: { type: 'USER' } },
    { id: 'b', follower: { user_id: 'recipient-b' } },
    { id: 'c', follower_id: 'recipient-c', subscription: { follower: { type: 'GROUP' } } },
  ],
  'empty sibling wrappers': [
    { id: 'a', follower: { id: 'recipient-a' }, user: {} },
    { id: 'b', follower: { user_id: 'recipient-b' } },
    { id: 'c', follower: { id: 'recipient-c' }, group: { type: 'GROUP' } },
  ],
  'overlapping subscription ID aliases': [
    { id: 'a', subscription_id: 'shared', follower: { user_id: 'recipient-a' } },
    { id: 'b', kind: 'subscription', user_id: null, user: { id: 'recipient-b' } },
    { subscription: { id: 'shared', follower: { group_id: 'recipient-c' } } },
  ],
  'repeated subscription ID with an empty alias': [
    { id: 'shared', follower: { user_id: 'recipient-a' } },
    { id: 'b', follower: { user_id: 'recipient-b' } },
    { id: 'shared', follower: { user_id: null, group_id: 'recipient-c' } },
  ],
})) test(`conflicting ${scenario} cannot confirm a recipient or permit deletion`, async () => {
  const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'DELETE') {
      deletes.push(url.pathname);
      return new Response(null, { status: 204 });
    }
    if (!url.searchParams.has('metric_id')) return Response.json({ subscriptions: [] });
    return Response.json(url.searchParams.has('page_token')
      ? { subscriptions: rows.slice(2) }
      : { subscriptions: rows.slice(0, 2), next_page_token: 'last' });
  };
  const state = await getFollowState(session, 'recipient-a', ['recipient-c'], ['metric'], { detail: true });
  assert.equal(state.availabilityByMetricId.metric?.relationshipStatus, 'partial');
  assert.deepEqual(state.userFollowerIdsByMetricId.metric, ['recipient-b']);
  assert.deepEqual(state.groupFollowerIdsByMetricId.metric, []);
  const removed = await unfollowTargets(session, { operations });
  assert.deepEqual(deletes, ['/api/-/pulse/subscriptions/b']);
  assert.deepEqual(removed.map(row => row.status), ['failed', 'unfollowed', 'failed']);
  globalThis.fetch = async (_input, init) => Response.json({ subscriptions: init?.method === 'POST' ? rows : [] });
  const added = await followTargets(session, { operations });
  assert.deepEqual(added.map(row => row.status), ['unknown', 'followed', 'unknown']);
});

test('unfollow leaves ambiguous follower IDs untouched and handles unrelated recipients', async () => {
  const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (init?.method === 'DELETE') {
      deletes.push(new URL(String(input)).pathname);
      return new Response(null, { status: 204 });
    }
    return Response.json({ subscriptions: [
      { id: 'untyped-user', follower: { id: 'recipient-a', name: 'Sales' } },
      { id: 'known-user', follower: { user_id: 'recipient-b' } },
      { id: 'known-group', follower: { group_id: 'recipient-c' } },
      { id: 'untyped-group', follower: { id: 'recipient-c' } },
    ] });
  };

  const results = await unfollowTargets(session, {
    operations: [...operations, { metricId: 'metric', target: { id: 'absent', kind: 'GROUP' } }],
  });
  assert.deepEqual(results.map(({ status, ok, sent }) => [status, ok, sent]), [
    ['failed', false, false],
    ['unfollowed', true, true],
    ['failed', false, false],
    ['not_followed', true, false],
  ]);
  assert.match(results[0]!.error!, /follower type/i);
  assert.match(results[2]!.error!, /follower type/i);
  assert.deepEqual(deletes, ['/api/-/pulse/subscriptions/known-user']);
});

for (const limit of ['page', 'record'] as const) {
  test(`unfollow scans a metric once per command when it reaches the local ${limit} limit`, async () => {
    let reads = 0;
    let recovered = false;
    const deletes: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === 'DELETE') {
        deletes.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (url.searchParams.get('metric_id') === 'other') {
        return Response.json({ subscriptions: [{ id: 'other-subscription', follower: { group_id: 'recipient-c' } }] });
      }
      reads++;
      if (recovered) return Response.json({ subscriptions: [] });
      const subscriptions = Array.from({ length: limit === 'record' ? 100 : 1 }, (_, index) => ({
        id: `subscription-${reads}-${index}`,
        follower: { user_id: reads === 1 && index === 0 ? 'recipient-a' : `user-${reads}-${index}` },
      }));
      return Response.json({ subscriptions, next_page_token: `page-${reads}` });
    };

    const results = await unfollowTargets(session, {
      operations: [operations[0]!, { ...operations[2]!, metricId: 'other' }, operations[1]!],
    });
    assert.equal(reads, 20);
    assert.deepEqual(results.map(({ status, sent }) => [status, sent]), [
      ['failed', false], ['unfollowed', true], ['failed', false],
    ]);
    assert.match(results[0]!.error!, new RegExp(`local ${limit} limit`));
    assert.equal(results[2]!.error, results[0]!.error);
    assert.deepEqual(deletes, ['/api/-/pulse/subscriptions/other-subscription']);

    recovered = true;
    const [retry] = await unfollowTargets(session, { operations: [operations[0]!] });
    assert.equal(retry?.status, 'not_followed');
    assert.equal(reads, 21);
  });
}

test('unfollow retries a transient lookup failure for the next recipient on the same metric', async () => {
  let reads = 0;
  const results = await unfollowTargets(session, { operations: operations.slice(0, 2) }, {
    ...defaultDependencies,
    listSubscriptions: async () => {
      if (++reads === 1) throw new TableauError('Bad gateway', 502);
      return [];
    },
  });
  assert.equal(reads, 2);
  assert.deepEqual(results.map(({ status, sent }) => [status, sent]), [
    ['failed', false], ['not_followed', false],
  ]);
});

test('unfollow rejects a mismatched later page before deleting any subscriptions', async () => {
  const deletes: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'DELETE') {
      deletes.push(url.pathname);
      return new Response(null, { status: 204 });
    }
    const follower = { user_id: 'recipient-a' };
    return Response.json(url.searchParams.has('page_token')
      ? { subscriptions: [{ subscription: { metric_id: 'other', id: 'other-subscription', follower } }] }
      : { subscriptions: [{ metric_id: 'metric', id: 'matching-subscription', follower }], next_page_token: 'more' });
  };

  const [result] = await unfollowTargets(session, { operations: [operations[0]!] });
  assert.deepEqual(deletes, []);
  assert.equal(result?.status, 'failed');
  assert.equal(result?.sent, false);
});

test('a malformed supplied metric ID cannot fall back to the requested ID for Unfollow', async () => {
  let deletes = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'DELETE') deletes++;
    return Response.json({ subscriptions: [{ metric_id: {}, id: 'shared', follower: { user_id: 'recipient-a' } }] });
  };
  const [result] = await unfollowTargets(session, { operations: [operations[0]!] });
  assert.equal(result?.sent, false);
  assert.equal(deletes, 0);
});

for (const conflict of ['subscription', 'metric', 'metadata', 'invalid nested', 'none'] as const) {
  test(`unfollow requires consistent metric identifiers across subscription fields (conflict in ${conflict})`, async () => {
    const deletes: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (init?.method === 'DELETE') {
        deletes.push(new URL(String(input)).pathname);
        return new Response(null, { status: 204 });
      }
      return Response.json({ subscriptions: [{
        metric_id: 'metric',
        subscription: {
          metric_id: conflict === 'subscription' ? 'other' : conflict === 'invalid nested' ? {} : 'metric',
          id: 'nested-subscription',
          follower: { user_id: 'recipient-a' },
        },
        metric: {
          id: conflict === 'metric' ? 'other' : 'metric',
          metadata: { id: conflict === 'metadata' ? 'other' : 'metric' },
        },
      }] });
    };

    const [result] = await unfollowTargets(session, { operations: [operations[0]!] });
    assert.deepEqual(deletes, conflict === 'none' ? ['/api/-/pulse/subscriptions/nested-subscription'] : []);
    assert.equal(result?.status, conflict === 'none' ? 'unfollowed' : 'failed');
    assert.equal(result?.sent, conflict === 'none');
  });
}

for (const mismatch of ['nested', 'metadata', 'conflicting'] as const) {
  test(`a ${mismatch} metric mismatch in a follow receipt leaves only that recipient unconfirmed`, async () => {
    let posts = 0;
    globalThis.fetch = async (_input, init) => {
      if (init?.method === 'GET') return Response.json({ subscriptions: [] });
      posts++;
      return Response.json({ subscriptions: [
        { subscription: { metric_id: 'metric', follower: { user_id: 'recipient-a' } } },
        mismatch === 'metadata'
          ? { metric: { metadata: { id: 'other' } }, follower: { user_id: 'recipient-b' } }
          : {
              ...(mismatch === 'conflicting' ? { metric_id: 'metric' } : {}),
              subscription: { metric_id: 'other', follower: { user_id: 'recipient-b' } },
            },
        { follower: { group_id: 'recipient-c' } },
      ] });
    };
    const results = await followTargets(session, { operations });
    assert.deepEqual(results.map(result => result.status), ['followed', 'unknown', 'followed']);
    assert.equal(posts, 1);
  });
}

test('a missing returned recipient remains unknown without replay', async () => {
  let posts = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    posts++;
    return Response.json({ subscriptions: [{ follower: { user_id: 'recipient-b' } }] });
  };
  const results = await followTargets(session, { operations: operations.slice(0, 2) });
  assert.deepEqual(results.map((result) => result.status), ['unknown', 'followed']);
  assert.equal(posts, 1);
});

for (const [problem, untrusted] of Object.entries({
  foreign: { subscription: { metric_id: 'other' }, follower: { user_id: 'recipient-a' } },
  contradictory: { metric_id: 'other', metric: { metadata: { id: 'metric' } }, follower: { user_id: 'recipient-a' } },
  malformed: null,
  'invalid metric': { metric_id: {}, follower: { user_id: 'recipient-a' } },
  'invalid nested metric': { metric_id: 'metric', subscription: { metric_id: {} }, follower: { user_id: 'recipient-a' } },
})) test(`subscription confirmations retain a valid recipient beside a ${problem} row`, async () => {
  let posts = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    posts++;
    return Response.json({ subscriptions: [
      untrusted,
      { follower: { user_id: 'recipient-b' } },
    ] });
  };
  const results = await followTargets(session, { operations: operations.slice(0, 2) });
  assert.deepEqual(results.map(result => result.status), ['unknown', 'followed']);
  assert.match(results[0]?.error ?? '', /conflicting.*metric identity|unsupported.*record/i);
  assert.equal(results[1]?.error, undefined);
  assert.equal(posts, 1);
});

test('a malformed confirmation only disqualifies the subscription IDs it claims', async () => {
  globalThis.fetch = async (_input, init) => Response.json({ subscriptions: init?.method === 'POST' ? [
    { id: 'a', follower: { user_id: 'recipient-a' } },
    { id: 'b', follower: { user_id: 'recipient-b' } },
    { subscription: { id: 'c', follower: { group_id: 'recipient-c' } } },
    { subscription_id: 'a', follower: { user_id: null } },
    { id: 'c', metric_id: 'other', follower: { user_id: 'recipient-a' } },
  ] : [] });
  const results = await followTargets(session, { operations });
  assert.deepEqual(results.map(row => row.status), ['unknown', 'followed', 'unknown']);
});

test('different metrics remain separate envelopes and duplicate recipients send once', async () => {
  const ids: string[] = [];
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    const body = JSON.parse(String(init?.body));
    ids.push(body.metric_id);
    return Response.json({ subscriptions: body.followers.map((follower: unknown) => ({ metric_id: body.metric_id, follower })) });
  };
  const results = await followTargets(session, { operations: [operations[0]!, operations[0]!, { ...operations[0]!, metricId: 'other-metric' }] });
  assert.deepEqual(ids, ['metric', 'other-metric']);
  assert.equal(results.length, 2);
  assert.ok(results.every((result) => result.status === 'followed'));
});

test('batch 409 confirms only recipients proven by subsequent identity evidence', async () => {
  let reads = 0;
  let posts = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') {
      reads++;
      return Response.json({ subscriptions: reads === 1 ? [] : [{ follower: { user_id: 'recipient-b' } }] });
    }
    posts++;
    return Response.json({ error: 'Subscription already exists for this follower' }, { status: 409 });
  };
  const results = await followTargets(session, { operations: operations.slice(0, 2) });
  assert.deepEqual(results.map((result) => result.status), ['unknown', 'already_followed']);
  assert.equal(posts, 1);
});

test('cancelling a batch 409 confirmation keeps submitted follows unknown and later metrics unsent', async () => {
  const owner = { ...session, userId: 'cancel-follow-confirmation' };
  setSession(owner, { connectionId: 'connection', patSecret: '' });
  const posts: string[] = [];
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return posts.length ? limited(60) : Response.json({ subscriptions: [] });
    const body = JSON.parse(String(init?.body));
    posts.push(body.metric_id);
    if (body.metric_id === 'metric') return Response.json({ error: 'conflict' }, { status: 409 });
    return Response.json({ subscriptions: [{ follower: { user_id: 'recipient-a' } }] });
  };
  const app = Fastify();
  registerPulseRoutes(app);
  try {
    const started = await app.inject({
      method: 'POST', url: '/api/pulse/follow',
      payload: { context: context(owner), operations: [
        { ...operations[0], metricId: 'first' }, operations[0], operations[2], { ...operations[0], metricId: 'later' },
      ] },
    });
    assert.equal(started.statusCode, 202, started.body);
    const cancelled = await app.inject({ method: 'POST', url: `/api/pulse/jobs/${started.json().job.id}/cancel` });
    assert.equal(cancelled.json().job.stopReason, 'cancelled');
    const response = await finish(app, cancelled);
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(body.stopped, true);
    assert.deepEqual(body.results.map((item: { status: string; sent: boolean }) => [item.status, item.sent]), [
      ['followed', true], ['unknown', true], ['unknown', true], ['not_attempted', false],
    ]);
    assert.equal(body.results[1].code, 'batch_stopped');
    assert.match(body.results[1].error, /cancelled.*confirmed/i);
    assert.doesNotMatch(body.results[1].error, /not sent/i);
    assert.match(body.results[3].error, /not sent.*cancelled/i);
    assert.deepEqual(posts, ['first', 'metric']);
  } finally { await app.close(); }
});

for (const failure of ['network', 'timeout', 'auth'] as const) {
  test(`a ${failure} failure labels every sent recipient and leaves other metrics unattempted`, async () => {
    let posts = 0;
    globalThis.fetch = async (_input, init) => {
      if (init?.method === 'GET') return Response.json({ subscriptions: [] });
      posts++;
      if (failure === 'network') throw new TypeError('fetch failed');
      if (failure === 'timeout') throw new DOMException('The operation timed out.', 'AbortError');
      return Response.json({ error: 'invalid token' }, { status: 401 });
    };
    const results = await followTargets(session, { operations: [...operations.slice(0, 2), { ...operations[0]!, metricId: 'later-metric' }] });
    assert.deepEqual(results.map((result) => result.status), [failure === 'auth' ? 'failed' : 'unknown', failure === 'auth' ? 'failed' : 'unknown', 'not_attempted']);
    assert.equal(posts, 1);
  });
}

test('a conflict verification 401 leaves submitted recipients unknown and later metrics unsent', async () => {
  const calls: string[] = [];
  let posts = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'POST') { posts++; calls.push('POST'); return Response.json({ error: 'conflict' }, { status: 409 }); }
    calls.push(`GET ${url.searchParams.get('metric_id')}`);
    return posts ? Response.json({ error: { detail: 'The owning session ended.' } }, { status: 401, headers: { validation_code: '401001' } }) : Response.json({ subscriptions: [] });
  };
  const app = Fastify();
  registerPulseRoutes(app);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/pulse/follow', payload: { context: { connectionId: 'connection', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource' }, operations: [operations[0], operations[2], { ...operations[1], metricId: 'later-metric' }] } });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.deepEqual(result.results.map((entry: { status: string }) => entry.status), ['unknown', 'unknown', 'not_attempted']);
    assert.equal(result.terminated, true);
    assert.equal(result.stopped, true);
    assert.ok(result.results.every((entry: { code: string }) => entry.code === 'authentication_required'));
    assert.match(result.results[0].error, /401001/);
    assert.equal(posts, 1);
    assert.deepEqual(calls, ['GET metric', 'GET later-metric', 'POST', 'GET metric']);
  } finally { await app.close(); }
});

const context = (owner: TableauSession) => ({ connectionId: 'connection', serverUrl: owner.serverUrl, siteId: owner.siteId, datasourceLuid: 'datasource' });
const limited = (seconds = 1) => Response.json({ error: 'limited' }, { status: 429, headers: { 'Retry-After': String(seconds) } });

/** Follows a job started by `start` until it answers with its final response. */
async function finish(app: ReturnType<typeof Fastify>, start: { statusCode: number; body: string; json(): any }) {
  let response = start;
  if (response.statusCode === 200 && response.json().job) response = await app.inject({ method: 'GET', url: `/api/pulse/jobs/${response.json().job.id}` });
  for (let polls = 0; response.statusCode === 202 && polls < 200; polls++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    response = await app.inject({ method: 'GET', url: `/api/pulse/jobs/${response.json().job.id}` });
  }
  return response;
}

for (const action of ['follow', 'unfollow'] as const) test(`${action} started during a known cooldown waits for Tableau instead of refusing`, async () => {
  // A distinct owner isolates gate lifetime from other tests.
  const owner = { ...session, userId: `cooldown-${action}` }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  let limitedOnce = false;
  const calls: string[] = [];
  globalThis.fetch = async (_input, init) => {
    if (!limitedOnce) { limitedOnce = true; return limited(); }
    const method = String(init?.method ?? 'GET'); calls.push(method);
    if (method === 'GET') return Response.json({ subscriptions: action === 'unfollow' ? [{ id: 'subscription', follower: { user_id: 'recipient-a' } }] : [] });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ subscriptions: [{ follower: { user_id: 'recipient-a' } }] });
  };
  await assert.rejects(postJson(owner, '/api/-/pulse/test', {}, { timeoutMs: 100 }));
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const started = await app.inject({ method: 'POST', url: `/api/pulse/${action}`, payload: { context: context(owner), operations: [operations[0]] } });
    assert.equal(started.statusCode, 202, started.body);
    assert.equal(started.json().job.throttled, true);
    assert.equal(calls.length, 0, 'Nothing is sent while Tableau is limiting requests.');
    const response = await finish(app, started);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().results[0].status, action === 'follow' ? 'followed' : 'unfollowed');
  } finally { await app.close(); }
});

test('real follow route resends a throttled write until Tableau accepts it', async () => {
  const owner = { ...session, userId: 'sent-follow-throttle' }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  let posts = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    const body = JSON.parse(String(init?.body));
    if (++posts === 1) return limited();
    return Response.json({ subscriptions: body.followers.map((follower: unknown) => ({ metric_id: body.metric_id, follower })) });
  };
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const started = await app.inject({ method: 'POST', url: '/api/pulse/follow', payload: { context: context(owner), operations: [operations[0], { ...operations[1], metricId: 'later' }] } });
    assert.equal(started.statusCode, 202, started.body);
    assert.equal(started.json().job.total, 2);
    const response = await finish(app, started);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().results.map((item: { status: string }) => item.status), ['followed', 'followed']);
    assert.equal(posts, 3, 'The throttled envelope is resent once; the later metric is sent once.');
  } finally { await app.close(); }
});

test('real unfollow route resends a throttled delete until Tableau accepts it', async () => {
  const owner = { ...session, userId: 'sent-unfollow-throttle' }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  const calls: string[] = [];
  globalThis.fetch = async (_input, init) => {
    calls.push(String(init?.method));
    if (init?.method === 'GET') return Response.json({ subscriptions: [{ id: 'subscription', follower: { user_id: 'recipient-a' } }] });
    return calls.filter(call => call === 'DELETE').length === 1 ? limited() : new Response(null, { status: 204 });
  };
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const response = await finish(app, await app.inject({ method: 'POST', url: '/api/pulse/unfollow', payload: { context: context(owner), operations: [operations[0]] } }));
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().results.map((item: { status: string; sent: boolean }) => [item.status, item.sent]), [['unfollowed', true]]);
    assert.deepEqual(calls, ['GET', 'DELETE', 'DELETE']);
  } finally { await app.close(); }
});

test('a throttled subscription preflight waits and the batch completes', async () => {
  const owner = { ...session, userId: 'preflight-follow-throttle' }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  const calls: string[] = [];
  globalThis.fetch = async (_input, init) => {
    calls.push(String(init?.method));
    if (calls.length === 1) return limited();
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    return Response.json({ subscriptions: [{ follower: { user_id: 'recipient-a' } }] });
  };
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const response = await finish(app, await app.inject({ method: 'POST', url: '/api/pulse/follow', payload: { context: context(owner), operations: [operations[0]] } }));
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().results[0].status, 'followed');
    assert.deepEqual(calls, ['GET', 'GET', 'POST']);
  } finally { await app.close(); }
});

test('cancelling a throttled follow keeps completed work and reports queued writes as not sent', async () => {
  const owner = { ...session, userId: 'cancel-follow-throttle' }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  let posts = 0;
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'GET') return Response.json({ subscriptions: [] });
    const body = JSON.parse(String(init?.body));
    if (++posts === 2) return limited(60);
    return Response.json({ subscriptions: body.followers.map((follower: unknown) => ({ metric_id: body.metric_id, follower })) });
  };
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const started = await app.inject({ method: 'POST', url: '/api/pulse/follow', payload: { context: context(owner), operations: [operations[0], { ...operations[1], metricId: 'later' }] } });
    assert.equal(started.statusCode, 202, started.body);
    const cancelled = await app.inject({ method: 'POST', url: `/api/pulse/jobs/${started.json().job.id}/cancel` });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(cancelled.json().job.state, 'stopping', 'Cancel answers with the confirmed stop, not the batch result.');
    assert.equal(cancelled.json().job.stopReason, 'cancelled');
    const response = await finish(app, cancelled);
    const body = response.json();
    assert.deepEqual(body.results.map((item: { status: string; sent: boolean }) => [item.status, item.sent]), [['followed', true], ['not_attempted', false]]);
    assert.equal(body.results[1].code, 'batch_stopped');
    assert.match(body.results[1].error, /cancelled/);
    assert.equal(body.stopped, true);
    assert.equal(posts, 2, 'A write waiting out a throttle is never resent after Cancel.');
  } finally { await app.close(); }
});

test('a job is only visible to the session that started it', async () => {
  const owner = { ...session, userId: 'job-owner' }; setSession(owner, { connectionId: 'connection', patSecret: '' });
  globalThis.fetch = async (_input, init) => init?.method === 'GET' ? Response.json({ subscriptions: [] }) : limited(60);
  const app = Fastify(); registerPulseRoutes(app);
  try {
    const started = await app.inject({ method: 'POST', url: '/api/pulse/follow', payload: { context: context(owner), operations: [operations[0]] } });
    assert.equal(started.statusCode, 202, started.body);
    const id = started.json().job.id;
    setSession({ ...session, userId: 'someone-else' }, { connectionId: 'connection', patSecret: '' });
    assert.equal((await app.inject({ method: 'GET', url: `/api/pulse/jobs/${id}` })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/pulse/jobs/${id}/cancel` })).statusCode, 404);
    setSession(owner, { connectionId: 'connection', patSecret: '' });
    const response = await finish(app, await app.inject({ method: 'POST', url: `/api/pulse/jobs/${id}/cancel` }));
    assert.equal(response.json().results[0].status, 'not_attempted');
    const late = await app.inject({ method: 'POST', url: `/api/pulse/jobs/${id}/cancel` });
    assert.equal(late.statusCode, 200, late.body);
    assert.equal(late.json().job.state, 'finished', 'Cancelling a finished job confirms there is nothing left to stop.');
  } finally { await app.close(); }
});
