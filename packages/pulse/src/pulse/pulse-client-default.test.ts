import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { TableauSession } from '@pulse-metric-studio/core';
import { TableauError } from '@pulse-metric-studio/core';
import { listMetricsInventory, resolveDefaultMetricId } from './pulse-client.js';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const session: TableauSession = {
  serverUrl: 'https://example.test', siteContentUrl: 'site', siteId: 'site-id',
  userId: 'user-id', token: 'test-token', apiVersion: '3.27',
};
const monthToDate = { filters: [], measurement_period: { granularity: 'GRANULARITY_BY_MONTH', range: 'RANGE_CURRENT_PARTIAL' } };

test('publication resolves the month-to-date metric instead of assuming inventory order', async () => {
  globalThis.fetch = async (_input, init) => {
    assert.notEqual(init?.method, 'POST');
    return Response.json({ metrics: [
      { id: 'year', specification: { measurement_period: { granularity: 'GRANULARITY_BY_YEAR', range: 'RANGE_CURRENT_PARTIAL' } } },
      { id: 'default', is_default: true, specification: monthToDate },
    ] });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'default');
});

test('publication verifies an identifier-only default through the read API', async () => {
  const urls: string[] = [];
  globalThis.fetch = async (input, init) => {
    assert.notEqual(init?.method, 'POST');
    urls.push(String(input));
    return Response.json(urls.length === 1 ? { metrics: [{ id: 'default' }] } : { metric: { id: 'default', specification: monthToDate } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'default');
  assert.equal(urls.length, 2);
});

test('publication keeps polling when only a non-default month-to-date variant is visible', async () => {
  const variant = { id: 'variant', is_default: false, specification: monthToDate };
  let reads = 0;
  globalThis.fetch = async () => Response.json({
    metrics: ++reads === 1 ? [variant] : [variant, { id: 'default', is_default: true, specification: monthToDate }],
  });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), 'default');
  assert.equal(reads, 2);
});

test('an identifier-only candidate stays pending when its details identify a variant', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/variant')
    ? { metric: { id: 'variant', is_default: false, specification: monthToDate } }
    : { metrics: [{ id: 'variant' }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('a month-to-date candidate without a default flag stays pending when its details identify a variant', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/variant')
    ? { metric: { id: 'variant', is_default: false, specification: monthToDate } }
    : { metrics: [{ id: 'variant', specification: monthToDate }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('a month-to-date candidate remains usable when both metric reads omit the default flag', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/unflagged')
    ? { metric: { id: 'unflagged' } }
    : { metrics: [{ id: 'unflagged', specification: monthToDate }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'unflagged');
});

test('publication can find the default after an unflagged month-to-date variant', async () => {
  const metrics = ['variant', 'default'].map(id => ({ id, specification: monthToDate }));
  const reads: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics });
    const id = path.split('/').at(-1);
    reads.push(path);
    return Response.json({ metric: { id, is_default: id === 'default', specification: monthToDate } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'default');
  assert.deepEqual(reads, ['/api/-/pulse/metrics/variant', '/api/-/pulse/metrics/default']);
});

test('an identifier-only primary can resolve alongside an explicitly excluded variant', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/primary')
    ? { metadata: { id: 'primary' }, is_default: true, specification: monthToDate }
    : { metrics: [{ id: 'variant', is_default: false }, { metadata: { id: 'primary' } }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'primary');
});

for (const [problem, detail] of [
  ['mismatched', { metric: { id: 'other', is_default: true, specification: monthToDate } }],
  ['conflicting', { id: 'candidate', metadata: { id: 'other' }, is_default: true }],
  ['malformed', { error: 'failed' }],
] as const) {
  test(`a ${problem} exact metric response cannot confirm the listed candidate`, async () => {
    let reads = 0;
    globalThis.fetch = async input => {
      reads++;
      return Response.json(String(input).endsWith('/metrics/candidate')
        ? detail
        : { metrics: [{ id: 'candidate', specification: monthToDate }] });
    };
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 2),
      (error: unknown) => error instanceof TableauError && error.status === 502);
    assert.equal(reads, 2, 'A permanent detail contract error stops further polling.');
  });
}

for (const [source, mismatch] of [
  ['detail', { definition_id: 'other-definition' }],
  ['detail', { site_id: 'other-site' }],
  ['list', { metadata: { id: 'other-metric' } }],
  ['list', { definition_id: 'definition', specification_reference: { definition_id: 'other-definition' } }],
  ['list', { site_id: session.siteId, site: { id: 'other-site' } }],
] as const) {
  test(`publication rejects contradictory ${Object.keys(mismatch)[0]} in the metric ${source}`, async () => {
    const candidate = { id: 'candidate', specification: monthToDate };
    const contradictory = { ...candidate, is_default: true, ...mismatch };
    globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/candidate')
      ? { metric: contradictory }
      : { metrics: [source === 'list' ? contradictory : candidate] });
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 1),
      (error: unknown) => error instanceof TableauError && error.status === 502);
  });
}

test('publication refuses conflicting duplicates across pages in either order', async () => {
  const primary = { id: 'A', specification: monthToDate };
  const flagged = { ...primary, is_default: true };
  const variant = { ...primary, is_default: false };
  for (const pair of [
    [primary, variant],
    [flagged, variant],
    [flagged, { ...flagged, metric_specification: { filters: [{ field: 'Region' }] } }],
    [flagged, { ...flagged, site_id: 'other' }],
  ]) {
    for (const [first, second] of [pair, [...pair].reverse()]) {
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        assert.ok(url.pathname.endsWith('/metrics'), 'a conflicting inventory cannot select a detail target');
        return Response.json(url.searchParams.has('page_token')
          ? { metrics: [second] }
          : { metrics: [first], next_page_token: 'more' });
      };
      await assert.rejects(resolveDefaultMetricId(session, 'definition', 1), /conflicting/i);
    }
  }
  globalThis.fetch = async () => Response.json({ metrics: [
    flagged, { metadata: { id: 'A', name: 'New name' }, is_default: true, metric_specification: monthToDate },
  ] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'A');
});

test('partial inventory keeps unrelated rows and excludes every conflicting ID across pages', async () => {
  const a = { id: 'A', is_default: false };
  globalThis.fetch = async input => {
    const page = new URL(String(input)).searchParams.get('page_token');
    if (page === 'last') return Response.json({ metrics: [a, { id: 'D' }] });
    if (page === 'middle') return Response.json({ metrics: [{ id: 'B', is_default: true }], next_page_token: 'last' });
    return Response.json({ metrics: [{ id: 'B', is_default: false }, a, { ...a, is_default: true }, { id: 'C' }], next_page_token: 'middle' });
  };
  const inventory = await listMetricsInventory(session, 'definition');
  assert.equal(inventory.truncated, true);
  assert.deepEqual(inventory.metrics, [{ id: 'C' }, { id: 'D' }]);
  const bounded = await listMetricsInventory(session, 'definition', { maxItems: 2 });
  assert.deepEqual(bounded.metrics, [{ id: 'B', is_default: false }]);
  assert.match(bounded.diagnostic?.message ?? '', /item limit/);
});

test('an invalid list flag fails before selection or another poll', async () => {
  for (const metrics of [
    [{ id: 'A', is_default: 'false' }],
    [{ id: 'A', is_default: 'true' }, { id: 'B', is_default: true, specification: monthToDate }],
  ]) {
    let reads = 0;
    globalThis.fetch = async () => {
      reads++;
      return Response.json({ metrics });
    };
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 2),
      (error: unknown) => error instanceof TableauError && error.status === 502 && /identity/.test(error.message));
    assert.equal(reads, 1);
  }
});

test('two explicitly listed defaults never select a follow target by order', async () => {
  globalThis.fetch = async () => Response.json({
    metrics: ['first', 'second'].map(id => ({ id, is_default: true, specification: monthToDate })),
  });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('later polls advance past unflagged details to a confirmed default', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index), specification: monthToDate }));
  const details: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics });
    const id = path.split('/').at(-1)!;
    details.push(id);
    return Response.json({ metric: id === '5' ? { id, is_default: true } : { id } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), '5');
  assert.deepEqual(details, ['0', '1', '2', '3', '4', '5']);
});

test('a repeated detail 404 allows a later candidate only when explicitly confirmed', async () => {
  const reads: string[] = [];
  let polls = 0;
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split('/').at(-1)!;
    reads.push(id);
    if (id === 'metrics') {
      polls++;
      return Response.json({ metrics: [{ id: 'A' }, { id: 'B' }] });
    }
    if (id === 'A') return Response.json({ error: 'Not visible yet' }, { status: 404 });
    return Response.json({ metric: { id, specification: monthToDate, is_default: polls === 2 ? true : undefined } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), 'B');
  assert.deepEqual(reads, ['metrics', 'A', 'B', 'metrics', 'A', 'B']);
});

test('detail 404s count against the read cap and the next poll advances to the sixth candidate', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
  const reads: string[] = [];
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split('/').at(-1)!;
    reads.push(id);
    if (id === 'metrics') return Response.json({ metrics });
    if (id === '5') return Response.json({ metric: { id, is_default: true, specification: monthToDate } });
    return Response.json({ error: { summary: `Missing metric ${id}` } }, { status: 404 });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 1),
    (error: unknown) => error instanceof TableauError && error.status === 404 && error.providerInfo?.summary === 'Missing metric 4');
  reads.length = 0;
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), '5');
  assert.deepEqual(reads, ['metrics', '0', '1', '2', '3', '4', 'metrics', '5']);
});

test('an inconclusive sixth detail preserves only the missing candidates still eligible after the read cap', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
  let polls = 0;
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split('/').at(-1)!;
    if (id === 'metrics') return Response.json({ metrics: ++polls === 1
      ? metrics
      : [{ id: '2' }, { id: '1' }, { id: '3', is_default: false }, { id: '5' }] });
    if (id === '5') return Response.json({ metric: { id, specification: monthToDate } });
    return Response.json({ error: { summary: `Missing metric ${id}` } }, { status: 404 });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2),
    (error: unknown) => error instanceof TableauError && error.status === 404 && error.providerInfo?.summary === 'Missing metric 2');
});

test('a filtered list row beyond the detail cap clears its previous 404', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
  let polls = 0;
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split('/').at(-1)!;
    if (id === 'metrics') return Response.json({ metrics: ++polls === 1
      ? [{ id: 'A' }]
      : [...metrics, { id: 'A', specification: { filters: [{ field: 'Region' }] } }] });
    if (id === 'A') return Response.json({ error: 'Not visible yet' }, { status: 404 });
    return Response.json({ metric: { id, is_default: false } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
});

test('a missing detail is retried and its final diagnostic survives exhaustion', async () => {
  let details = 0;
  globalThis.fetch = async input => String(input).endsWith('/metrics/A')
    ? Response.json({ error: { code: `40400${++details}`, summary: `Missing on attempt ${details}` } }, { status: 404 })
    : Response.json({ metrics: [{ id: 'A' }] });
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2),
    (error: unknown) => error instanceof TableauError && error.status === 404
      && error.providerCode === '404002' && error.providerInfo?.summary === 'Missing on attempt 2');
});

test('a healthy empty list clears an earlier detail 404', async () => {
  let polls = 0;
  globalThis.fetch = async input => String(input).endsWith('/metrics/A')
    ? Response.json({ error: 'Not visible yet' }, { status: 404 })
    : Response.json({ metrics: ++polls === 1 ? [{ id: 'A' }] : [] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
  assert.equal(polls, 2);
});

test('permission and service failures stop the detail scan', async () => {
  for (const status of [403, 503]) {
    const reads: string[] = [];
    globalThis.fetch = async input => {
      const id = new URL(String(input)).pathname.split('/').at(-1)!;
      reads.push(id);
      if (id === 'metrics') return Response.json({ metrics: [{ id: 'A' }, { id: 'B' }] });
      return Response.json({ error: 'Unavailable' }, { status });
    };
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 1),
      (error: unknown) => error instanceof TableauError && error.status === status);
    assert.deepEqual(reads, ['metrics', 'A']);
  }
});

test('an unusually large unflagged inventory has a bounded number of detail reads per poll', async () => {
  const metrics = Array.from({ length: 100 }, (_, index) => ({ id: String(index), specification: monthToDate }));
  let details = 0;
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics });
    details++;
    return Response.json({ metric: { id: path.split('/').at(-1), is_default: false } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
  assert.ok(details <= 5);
});

test('later polls advance past previously excluded variants without repeating their detail reads', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index), specification: monthToDate }));
  const details: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics });
    const id = path.split('/').at(-1)!;
    details.push(id);
    return Response.json({ metric: { id, is_default: id === '5' } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), '5');
  assert.deepEqual(details, ['0', '1', '2', '3', '4', '5']);
});

test('multiple unflagged month-to-date metrics remain pending when neither is confirmed', async () => {
  const metrics = ['one', 'two'].map(id => ({ id, specification: monthToDate }));
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    return Response.json(path.endsWith('/metrics') ? { metrics } : { metric: { id: path.split('/').at(-1) } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('a previously listed variant stays excluded if a later poll omits its default flag', async () => {
  const variant = { id: 'variant', specification: monthToDate };
  let polls = 0;
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/variant')
    ? { metric: variant }
    : { metrics: [++polls === 1 ? { ...variant, is_default: false } : variant] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
  assert.equal(polls, 2);
});

test('a missing detail for an explicit default cannot undo an earlier variant exclusion', async () => {
  const lists = [
    { id: 'A', is_default: false },
    { id: 'A', is_default: true },
    { id: 'A', specification: monthToDate },
  ];
  let polls = 0;
  globalThis.fetch = async input => {
    if (!String(input).endsWith('/metrics/A')) return Response.json({ metrics: [lists[polls++]] });
    if (polls === 2) return Response.json({ error: 'Not visible yet' }, { status: 404 });
    return Response.json({ metric: { id: 'A', specification: monthToDate } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 3), null);
  assert.equal(polls, 3);
});

const regional = {
  ...monthToDate,
  filters: [{ field: 'Region', operator: 'OPERATOR_EQUAL', categorical_values: [{ string_value: 'Captured West' }], include_null: false }],
};

test('a partial unfiltered summary is checked before following a dimensional month-to-date metric', async () => {
  const variant = { id: 'variant', specification: regional };
  const primary = { id: 'primary', specification: { filters: [] } };
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics: [variant, primary] });
    return Response.json({ metric: path.endsWith('/primary')
      ? { id: 'primary', is_default: true, specification: monthToDate }
      : variant });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'primary');
});

test('a dimensional filter in the exact response disqualifies an otherwise unflagged candidate', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/variant')
    ? { metric: { id: 'variant', specification: regional } }
    : { metrics: [{ id: 'variant', specification: monthToDate }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('yearly details do not consume the next poll before an identifier-only default', async () => {
  const metrics = Array.from({ length: 6 }, (_, index) => ({ id: String(index) }));
  const yearly = { measurement_period: { granularity: 'GRANULARITY_BY_YEAR', range: 'RANGE_CURRENT_PARTIAL' } };
  const details: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics });
    const id = path.split('/').at(-1)!;
    details.push(id);
    return Response.json({ metric: id === '5' ? { id, is_default: true, specification: monthToDate } : { id, specification: yearly } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), '5');
  assert.deepEqual(details, ['0', '1', '2', '3', '4', '5']);
});

test('a partial measurement period alongside a dimensional variant requires exact detail', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/primary')
    ? { metric: { id: 'primary', is_default: true, specification: monthToDate } }
    : { metrics: [
      { id: 'variant', specification: regional },
      { id: 'primary', specification: { measurement_period: { granularity: 'GRANULARITY_BY_MONTH' } } },
    ] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), 'primary');
});

test('a later poll can confirm a previously incomplete candidate', async () => {
  let polls = 0;
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics: ++polls === 1
      ? [{ id: 'A' }, { id: 'B' }]
      : [{ id: 'A', specification: monthToDate }] });
    if (path.endsWith('/B')) return Response.json({ metric: { id: 'B', is_default: false } });
    return Response.json({ metric: polls === 1 ? { id: 'A' } : { id: 'A', is_default: true, specification: monthToDate } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), 'A');
  assert.equal(polls, 2);
});

test('an incomplete candidate prevents guessing that another unflagged metric is the default', async () => {
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics: [{ id: 'A' }, { id: 'B', specification: monthToDate }] });
    return Response.json({ metric: { id: path.split('/').at(-1) } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

for (const [issue, detail] of [
  ['malformed period', { specification: { measurement_period: false } }],
  ['numeric granularity', { specification: { measurement_period: { granularity: 1 } } }],
  ['conflicting periods', { specification: monthToDate, metric_specification: { measurement_period: { granularity: 'GRANULARITY_BY_YEAR' } } }],
] as const) {
  test(`exact details with ${issue} cannot rely on a valid listed timeframe`, async () => {
    globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/A')
      ? { metric: { id: 'A', ...detail } }
      : { metrics: [{ id: 'A', specification: monthToDate }] });
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 1),
      (error: unknown) => error instanceof TableauError && error.status === 502);
  });
}

test('a comparison-only specification does not hide dimensional filters in metric_specification', async () => {
  globalThis.fetch = async input => Response.json(String(input).endsWith('/metrics/A')
    ? { metric: { id: 'A', specification: { comparison: {} }, metric_specification: regional } }
    : { metrics: [{ id: 'A', specification: monthToDate }] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 1), null);
});

test('a confirmed default without a timeframe cannot be replaced by an unflagged fallback', async () => {
  let polls = 0;
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics: ++polls === 1
      ? [{ id: 'A', is_default: true }]
      : [{ id: 'B', specification: monthToDate }] });
    return Response.json({ metric: path.endsWith('/A') ? { id: 'A', is_default: true } : { id: 'B' } });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2),
    (error: unknown) => error instanceof TableauError && error.status === 502);
  assert.equal(polls, 1);
});

test('a missing detail for an explicit default does not authorize following a different unflagged metric', async () => {
  let polls = 0;
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) return Response.json({ metrics: ++polls === 1
      ? [{ id: 'A', is_default: true }]
      : [{ id: 'B', specification: monthToDate }] });
    if (path.endsWith('/A')) return Response.json({ error: 'Not visible yet' }, { status: 404 });
    return Response.json({ metric: { id: 'B' } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
  assert.equal(polls, 2);
});

test('a later partial yearly summary cannot reuse an earlier unflagged month-to-date result', async () => {
  let polls = 0;
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/metrics')) {
      const specification = ++polls === 1 ? monthToDate : { measurement_period: { granularity: 'GRANULARITY_BY_YEAR' } };
      return Response.json({ metrics: [{ id: 'A', specification }, { id: 'B' }] });
    }
    if (path.endsWith('/A')) return Response.json({ metric: { id: 'A' } });
    return polls === 1 ? Response.json({ error: 'Not visible yet' }, { status: 404 })
      : Response.json({ metric: { id: 'B', is_default: false } });
  };
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
  assert.equal(polls, 2);
});

test('unexpected provider timeframe is reported without creating another metric', async () => {
  globalThis.fetch = async (_input, init) => {
    assert.notEqual(init?.method, 'POST');
    return Response.json({ metrics: [{ id: 'default', is_default: true, specification: { measurement_period: { granularity: 'GRANULARITY_BY_YEAR', range: 'RANGE_CURRENT_PARTIAL' } } }] });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 1), /initial metric is not month-to-date/);
});

for (const failure of ['permission', 'contract'] as const) {
  test(`a permanent ${failure} resolution failure stops before another poll`, async () => {
    let reads = 0;
    globalThis.fetch = async () => {
      reads++;
      return failure === 'permission'
        ? Response.json({ error: { summary: 'Permission denied' } }, { status: 403 })
        : Response.json({ metrics: null });
    };
    await assert.rejects(resolveDefaultMetricId(session, 'definition', 2), (error: unknown) => error instanceof TableauError && error.status === (failure === 'permission' ? 403 : 502));
    assert.equal(reads, 1);
  });
}

test('healthy empty reads after a transient failure retain pending visibility rather than a stale diagnostic', async () => {
  let reads = 0;
  globalThis.fetch = async () => ++reads === 1
    ? Response.json({ error: { summary: 'Temporarily unavailable' } }, { status: 503 })
    : Response.json({ metrics: [] });
  assert.equal(await resolveDefaultMetricId(session, 'definition', 2), null);
  assert.equal(reads, 2);
});

test('exhausted transient polling preserves the final provider status and diagnostic', async () => {
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return Response.json({ error: { code: `50300${reads}`, summary: `Unavailable attempt ${reads}` } }, { status: 503 });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2), (error: unknown) => error instanceof TableauError && error.status === 503 && error.providerCode === '503002' && error.providerInfo?.summary === 'Unavailable attempt 2');
  assert.equal(reads, 2);
});

for (const initialStatus of [404, 503]) {
  test(`a retryable ${initialStatus} resolution read can recover to the actual default metric`, async () => {
    let reads = 0;
    globalThis.fetch = async () => ++reads === 1
      ? Response.json({ error: { summary: 'Not visible yet' } }, { status: initialStatus })
      : Response.json({ metrics: [{ id: 'default', is_default: true, specification: monthToDate }] });
    assert.equal(await resolveDefaultMetricId(session, 'definition', 2), 'default');
    assert.equal(reads, 2);
  });
}

test('a provider failure during pagination retains its status instead of becoming a generic contract error', async () => {
  let reads = 0;
  globalThis.fetch = async () => ++reads === 1
    ? Response.json({ metrics: [{ id: 'default', is_default: true, specification: monthToDate }], next_page_token: 'next' })
    : Response.json({ error: { code: '503006', summary: 'Next page unavailable' } }, { status: 503 });
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 1), (error: unknown) => error instanceof TableauError && error.status === 503 && error.providerCode === '503006');
  assert.equal(reads, 2);
});

test('a successful response beyond the local body limit is a permanent resolution failure', async () => {
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return Response.json({ metrics: [] }, { headers: { 'content-length': '999999999' } });
  };
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2), /permitted size/);
  assert.equal(reads, 1, 'the unchanged local size limit does not cause another provider poll');
});

test('a later-page size failure preserves the partial inventory but remains permanent for resolution', async () => {
  let reads = 0;
  globalThis.fetch = async () => ++reads % 2 === 1
    ? Response.json({ metrics: [{ id: 'default', is_default: true, specification: monthToDate }], next_page_token: 'next' })
    : Response.json({ metrics: [] }, { headers: { 'content-length': '999999999' } });
  const partial = await listMetricsInventory(session, 'definition');
  assert.equal(partial.metrics[0].id, 'default');
  assert.equal(partial.truncated, true);
  assert.match(partial.diagnostic?.message ?? '', /permitted size/);
  await assert.rejects(resolveDefaultMetricId(session, 'definition', 2), /permitted size/);
  assert.equal(reads, 4, 'resolution reads two pages once rather than replaying the inventory after a size failure');
});
