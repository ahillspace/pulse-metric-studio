import {
clearSession,closeDb,config,currentTableauMutationJob,setSession,
TableauError,
type TableauSession
} from '@pulse-metric-studio/core';
import { defaultPulseMetric, emptyPulseDocument, PulseVariantSummarySchema, type DatasourceCatalog, type PulseDraftRecord } from '@pulse-metric-studio/shared';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after,beforeEach,test } from 'node:test';
import {
canonicalizeForkPlanRequest,
forkPlanHttpStatus,
PulseForkPlanError,
PulseForkPlanService,
type PulseForkPlanDependencies,
type PulseForkPlanSummary
} from './fork-plan-service.js';
import { registerPulseRoutes } from './routes.js';
import { getPulseInventorySnapshot, loadPulseInventory } from '../application/inventory-snapshots.js';
import { PulseDimensionalForkService } from './dimensional-fork-service.js';
import { getOrCreatePulseMetric, getPulseDefinition, getPulseMetric } from './pulse-client.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-fork-plan-'));
config.dataDir = directory; config.dbPath = path.join(directory, 'test.db');
after(() => { closeDb(); fs.rmSync(directory, { recursive: true, force: true }); });

const session: TableauSession = {
  serverUrl: 'https://example.test',
  siteContentUrl: 'site',
  siteId: 'site-id',
  userId: 'user-id',
  token: 'token',
  apiVersion: '3.27',
};

let ownerSequence = 0;
beforeEach(() => { session.userId = `user-${++ownerSequence}`; setSession(session, { connectionId: 'fixture', patSecret: '' }); });

const catalog: DatasourceCatalog = {
  datasourceLuid: 'datasource-1',
  datasourceName: 'Orders',
  measures: [],
  dimensions: [
    field('field-region', 'Region'),
    field('field-category', 'Category'),
    field('field-segment', 'Segment'),
  ],
  timeDimensions: [],
  parameters: [],
  excluded: [],
  source: 'vds',
  warnings: [],
};

function field(id: string, name: string) {
  return {
    id,
    label: name,
    name,
    caption: name,
    role: 'DIMENSION' as const,
    dataType: 'STRING',
    table: 'Orders',
    defaultAggregation: null,
    formula: null,
    requiresUserAgg: false,
  };
}

function dependencies(overrides: Partial<PulseForkPlanDependencies> = {}): PulseForkPlanDependencies {
  return {
    getMetric: async (_session, metricId) => ({
      id: metricId,
      site_id: 'site-id',
      definition_id: 'definition-1',
      specification: {
        datasource: { id: '00000000-0000-0000-0000-000000000000' },
        filters: [
          {
            field: 'Region',
            operator: 'OPERATOR_EQUAL',
            categorical_values: [{ string_value: 'Old region' }],
            include_null: false,
          },
          {
            field: 'Segment',
            operator: 'OPERATOR_EQUAL',
            categorical_values: [{ string_value: 'Enterprise' }],
            include_null: false,
          },
        ],
        measurement_period: { granularity: 'GRANULARITY_BY_MONTH', range: 'RANGE_CURRENT_PARTIAL' },
        comparison: { comparison: 'TIME_COMPARISON_PREVIOUS_PERIOD' },
        preserved: { enabled: true },
      },
    }),
    getDefinition: async () => ({
      metadata: { id: 'definition-1' },
      specification: { datasource: { id: 'datasource-1' } },
      extension_options: { allowed_dimensions: ['Region', 'Category', 'Segment'] },
    }),
    getCatalog: async () => structuredClone(catalog),
    queryValues: async (_session, input) => input.fieldName === 'Region'
      ? [['East'], ['West']]
      : [['Office Supplies'], ['Technology']],
    getOrCreate: async () => ({ metricId: 'fork-1', created: true }),
    ...overrides,
  };
}

test('builds one canonical combined specification per exact source metric', async () => {
  const requests: Array<{ definitionId: string; specification: Record<string, unknown> }> = [];
  const source = await dependencies().getMetric(session, 'metric-1');
  const deps = dependencies({
    getMetric: async () => source,
    getOrCreate: async (_session, input) => {
      requests.push(structuredClone(input));
      return { metricId: 'fork-1', created: true };
    },
  });

  const summary = await new PulseForkPlanService(deps).forkMetrics(session, {
    version: 1,
    sourceMetricIds: [' metric-1 ', 'metric-1'],
    timeframe: { key: 'LAST_30_DAYS' },
    clauses: [
      { fieldId: 'field-region', selection: { mode: 'VALUES', values: ['West', 'East', 'West'] } },
      { fieldId: 'field-category', selection: { mode: 'VALUES', values: ['Office Supplies'] } },
    ],
  });

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    definitionId: 'definition-1',
    specification: {
      filters: [
        {
          field: 'Region',
          operator: 'OPERATOR_EQUAL',
          categorical_values: [{ string_value: 'East' }, { string_value: 'West' }],
          include_null: false,
        },
        {
          field: 'Segment',
          operator: 'OPERATOR_EQUAL',
          categorical_values: [{ string_value: 'Enterprise' }],
          include_null: false,
        },
        {
          field: 'Category',
          operator: 'OPERATOR_EQUAL',
          categorical_values: [{ string_value: 'Office Supplies' }],
          include_null: false,
        },
      ],
      measurement_period: {
        granularity: 'GRANULARITY_BY_DAY',
        range: 'RANGE_BY_CONFIG',
        last_x_period: {
          period: 30,
          period_type: 'GRANULARITY_BY_DAY',
          include_current_period: true,
        },
      },
      comparison: { comparison: 'TIME_COMPARISON_PREVIOUS_PERIOD' },
      preserved: { enabled: true },
    },
  });
  assert.equal((source.specification?.datasource as { id: string }).id, '00000000-0000-0000-0000-000000000000');
  assert.deepEqual(summary, {
    attempted: 1,
    notAttempted: 0,
    created: 1,
    existing: 0,
    failed: 0,
    pendingVisibility: 0,
    results: [{
      sourceMetricId: 'metric-1',
      status: 'created',
      creationStatus: 'created',
      sent: true,
      definitionId: 'definition-1',
      metric: summary.results[0]!.metric,
      metricId: 'fork-1',
      requestedSpecification: requests[0]!.specification,
    }],
  });
});

test('fork route waits for in-flight work after auth termination and preserves completed and unsent outcomes', async () => {
  let failAuth!: () => void;
  let finishInflight!: () => void;
  let completedA!: () => void;
  const authGate = new Promise<void>((resolve) => { failAuth = resolve; });
  const flightGate = new Promise<void>((resolve) => { finishInflight = resolve; });
  const aDone = new Promise<void>((resolve) => { completedA = resolve; });
  const started: string[] = [];
  const base = dependencies();
  const service = new PulseForkPlanService(dependencies({
    getMetric: async (session, id) => {
      const metric = await base.getMetric(session, id);
      return { ...metric, specification: { ...metric.specification, sourceKey: id } };
    },
    getOrCreate: async (_session, { specification }) => {
      const id = String(specification.sourceKey);
      started.push(id);
      if (id === 'b') { await authGate; throw new TableauError('Session ended', 401, '', 'auth'); }
      if (id !== 'a') await flightGate;
      if (id === 'a') completedA();
      return { metricId: `fork-${id}`, created: true };
    },
  }));
  const app = Fastify();
  registerPulseRoutes(app, { forkPlanService: service });
  setSession(session, { connectionId: 'fork-settled-test', patSecret: 'test' });
  let settled = false;
  const response = app.inject({ method: 'POST', url: '/api/pulse/metrics/fork', payload: {
    context: { connectionId: 'fork-settled-test', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource-1' }, version: 1, sourceMetricIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], timeframe: { key: 'LAST_MONTH' }, clauses: [],
  } }).then((result) => { settled = true; return result; });
  try {
    await aDone;
    failAuth();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'response must await already-started work');
    assert.ok(!started.includes('g') && !started.includes('h'));
    const startedAtTermination = [...started];
    finishInflight();
    const reply = await response;
    assert.equal(reply.statusCode, 207, reply.body);
    const summary = reply.json() as PulseForkPlanSummary;
    assert.equal(summary.terminated, true);
    assert.deepEqual(started, startedAtTermination, 'no new mutations after termination');
    assert.equal(summary.results.length, 8);
    assert.equal(summary.results.find((item) => item.sourceMetricId === 'a')?.metricId, 'fork-a');
    assert.equal(summary.results.find((item) => item.sourceMetricId === 'c')?.metricId, 'fork-c');
    assert.equal(summary.results.find((item) => item.sourceMetricId === 'b')?.creationStatus, 'failed');
    assert.equal(summary.results.find((item) => item.sourceMetricId === 'h')?.creationStatus, 'not_attempted');
  } finally {
    failAuth(); finishInflight(); await response; await app.close(); clearSession();
  }
});

test('confirmed response returns without post-write provider reads', async () => {
  const summary = await new PulseForkPlanService(dependencies()).forkMetrics(session, { version: 1, sourceMetricIds: ['a'], timeframe: { key: 'LAST_MONTH' }, clauses: [] });
  assert.equal(summary.results[0]?.metricId, 'fork-1');
  assert.equal(summary.results[0]?.status, 'created');
  assert.equal(summary.results[0]?.metric?.isDefault, null);
  assert.equal(forkPlanHttpStatus(summary), 200);
});

test('date-only plans do not require dimensional metadata', async () => {
  let catalogCalls = 0;
  const summary = await new PulseForkPlanService(dependencies({
    getDefinition: async () => ({
      metadata: { id: 'definition-1' },
      specification: { datasource: { id: 'datasource-1' } },
    }),
    getCatalog: async () => {
      catalogCalls++;
      return structuredClone(catalog);
    },
  })).forkMetrics(session, {
    version: 1,
    sourceMetricIds: ['metric-1'],
    timeframe: { key: 'LAST_30_DAYS' },
    clauses: [],
  });

  assert.equal(catalogCalls, 0);
  assert.equal(summary.created, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.results[0]?.creationStatus, 'created');
  assert.equal(summary.results[0]?.status, 'created');
});

test('rejects a stale domain value before any get-or-create request', async () => {
  let createCalls = 0;
  const summary = await new PulseForkPlanService(dependencies({
    getOrCreate: async () => {
      createCalls++;
      return { metricId: 'fork-1', created: true };
    },
  })).forkMetrics(session, {
    version: 1,
    sourceMetricIds: ['metric-1'],
    clauses: [{ fieldId: 'field-region', selection: { mode: 'VALUES', values: ['Missing'] } }],
  });

  assert.equal(createCalls, 0);
  assert.equal(summary.failed, 1);
  assert.match(summary.results[0]!.error ?? '', /current domain/);
  assert.equal(forkPlanHttpStatus(summary), 422);
});

test('preserves partial results when one exact source cannot resolve', async () => {
  const summary = await new PulseForkPlanService(dependencies({
    getMetric: async (_session, metricId) => {
      if (metricId === 'metric-bad') throw new Error('Exact source metric is unavailable.');
      return dependencies().getMetric(session, metricId);
    },
  })).forkMetrics(session, {
    version: 1,
    sourceMetricIds: ['metric-good', 'metric-bad'],
    timeframe: { key: 'LAST_7_DAYS' },
    clauses: [],
  });

  assert.equal(summary.attempted, 2);
  assert.equal(summary.created, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.pendingVisibility, 0);
  assert.deepEqual(summary.results.map((result) => result.status), ['failed', 'created']);
  assert.equal(summary.results[1]?.creationStatus, 'created');
  assert.equal(summary.results[1]?.metric?.metricId, 'fork-1');
  assert.equal(forkPlanHttpStatus(summary), 207);
});

test('a contradictory definition preserves reuse evidence and withholds the inventory row', async () => {
  const summary = await new PulseForkPlanService(dependencies({
    getOrCreate: async () => ({ metricId: 'fork-1', created: false, raw: { metric: { id: 'fork-1', definition_id: 'another-definition' } } }),
  })).forkMetrics(session, {
    version: 1,
    sourceMetricIds: ['metric-1'],
    timeframe: { key: 'LAST_30_DAYS' },
    clauses: [],
  });

  assert.equal(summary.existing, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.results[0]?.status, 'existing');
  assert.equal(summary.results[0]?.metricId, 'fork-1');
  assert.equal(summary.results[0]?.metric, undefined);
  assert.equal(summary.results[0]?.reconciliationStatus, 'failed');
  assert.equal(forkPlanHttpStatus(summary), 200);
});

test('variant receipts preserve confirmed outcomes but conflicting identities or filters cannot authorize deletion', async () => {
  const context = { connectionId: 'fixture', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource-1' };
  const definition = { metadata: { id: 'definition' }, specification: { datasource: { id: context.datasourceLuid } } };
  const west = { field: 'Region', operator: 'OPERATOR_EQUAL', include_null: false, categorical_values: [{ string_value: 'West' }] };
  const lastMonth = { granularity: 'GRANULARITY_BY_MONTH', range: 'RANGE_LAST_COMPLETE' };
  const responses = [
    { definition_id: 'another-definition' },
    { specification_reference: { definition_id: 'another-definition' } },
    { definition: { metadata: { id: 'another-definition' } } },
    { id: 'another-metric' },
    { site: { id: 'another-site' } },
    { metric_specification: { datasource: { id: 'another-datasource' } } },
    { specification: { measurement_period: lastMonth, filters: [{ ...west, operator: 'OPERATOR_NOT_EQUAL' }] } },
    { specification: { measurement_period: lastMonth, filters: [{ ...west, categorical_values: [{ string_value: 'East' }] }] } },
    { specification: { filters: [west] }, metric_specification: { measurement_period: lastMonth, filters: [{ ...west, field: 'Segment' }] } },
    { definition_id: 'definition', site_id: session.siteId },
  ];
  const metrics = responses.map((_, index) => ({
    id: `source-${index}`, definition_id: 'definition', is_default: false, specification: { index, filters: [west] },
  }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/definitions')) return Response.json({ definitions: [definition] });
    if (pathname.endsWith('/definitions/definition/metrics')) return Response.json({ metrics });
    assert.ok(pathname.endsWith('/metrics:getOrCreate'), pathname);
    const { specification: { index } } = JSON.parse(String(init?.body));
    const id = `destination-${index}`;
    return Response.json({
      is_metric_created: index % 2 === 0,
      metric: { id, metadata: { id }, definition_id: 'definition', is_default: false, ...responses[index] },
    });
  };
  const app = Fastify();
  registerPulseRoutes(app);
  try {
    const inventory = await loadPulseInventory(session, context.datasourceLuid, { refresh: true });
    const response = await app.inject({ method: 'POST', url: '/api/pulse/metrics/fork', payload: {
      version: 1, context, snapshotId: inventory.snapshotId, sourceMetricIds: metrics.map(metric => metric.id),
      timeframe: { key: 'LAST_MONTH' }, clauses: [],
    } });
    assert.equal(response.statusCode, 200, response.body);
    const summary = response.json<PulseForkPlanSummary>();
    assert.equal(summary.failed, 0);
    assert.deepEqual(summary.results.map(result => [result.metricId, result.creationStatus]),
      responses.map((_, index) => [`destination-${index}`, index % 2 === 0 ? 'created' : 'existing']));
    const patch = summary.inventoryPatch!;
    const preview = (metricId: string) => app.inject({ method: 'POST', url: '/api/pulse/registry/delete-preview', payload: {
      context, snapshotId: patch.snapshotId, definitionIds: [], metricIds: [metricId],
    } });
    for (const result of summary.results.slice(0, -1)) {
      const rejected = await preview(result.metricId!);
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().code, 'delete_selection_unavailable');
      assert.equal(result.status, result.creationStatus);
      assert.equal(result.reconciliationStatus, 'failed');
      assert.equal(result.metric, undefined);
      assert.deepEqual(result.requestedSpecification?.filters, [west]);
      assert.deepEqual(result.requestedSpecification?.measurement_period, lastMonth);
    }
    assert.deepEqual(patch.upserts.map(entry => entry.metric.metricId), ['destination-9']);
    assert.equal((await preview('destination-9')).statusCode, 200);
  } finally { await app.close(); globalThis.fetch = originalFetch; }
});

test('conflicting provider periods or filters cannot enter inventory while normalized filters remain mergeable', async () => {
  const context = { connectionId: 'fixture', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: catalog.datasourceLuid };
  const definition = await dependencies().getDefinition(session, 'definition-1');
  const region = { field: 'Region', operator: 'OPERATOR_EQUAL', include_null: false, categorical_values: [{ string_value: 'West' }] };
  const source = { id: 'source', definition_id: 'definition-1', is_default: false, specification: { filters: [region] } };
  const partial = { ...source, id: 'partial', specification: { filters: [region], measurement_period: { range: 'RANGE_LAST_COMPLETE' } } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/definitions')) return Response.json({ definitions: [definition] });
    assert.ok(pathname.endsWith('/definitions/definition-1/metrics'), pathname);
    return Response.json({ metrics: [source, partial] });
  };
  try {
    const inventory = await loadPulseInventory(session, context.datasourceLuid, { refresh: true });
    const request = { version: 1, context, snapshotId: inventory.snapshotId, sourceMetricIds: ['source'], clauses: [] };
    const fork = (key: string | undefined, fields: Record<string, unknown>, sourceId = 'source') => new PulseForkPlanService(dependencies({
      getOrCreate: async () => ({
        created: true, metricId: 'destination', raw: { metric: { id: 'destination', is_default: false, ...fields } },
      }),
    })).forkMetrics(session, key ? { ...request, timeframe: { key } } : {
      ...request, sourceMetricIds: [sourceId],
      clauses: [{ fieldId: 'field-region', selection: { mode: 'VALUES', values: ['East'] } }],
    });
    const lastMonth = { granularity: 'GRANULARITY_BY_MONTH', range: 'RANGE_LAST_COMPLETE' };
    const conflicting = {
      specification: { measurement_period: lastMonth },
      metric_specification: { measurement_period: { ...lastMonth, granularity: 'GRANULARITY_BY_WEEK' } },
    };
    for (const result of [
      await fork(undefined, conflicting),
      await fork(undefined, conflicting, 'partial'),
      await fork(undefined, {
        specification: { measurement_period: { range: 'RANGE_BY_CONFIG', last_x_period: { period: 7 } } },
        metric_specification: { measurement_period: { last_x_periods: { period: 30 } } },
      }),
      await fork('LAST_MONTH', { specification: { measurement_period: { granularity: 'GRANULARITY_BY_YEAR', range: 'RANGE_CURRENT_PARTIAL' } } }),
      await fork('LAST_MONTH', { specification: { measurement_period: { granularity: 'GRANULARITY_BY_WEEK' } } }),
      await fork('LAST_MONTH', { specification: { measurement_period: lastMonth }, metric_specification: { measurement_period: { range: 'RANGE_CURRENT_PARTIAL' } } }),
      await fork('LAST_30_DAYS', { specification: { measurement_period: { last_x_period: { period: 7 } } } }),
      await fork('LAST_30_DAYS', { specification: { measurement_period: { last_x_period: { period_type: 'GRANULARITY_BY_WEEK' } } } }),
      await fork('LAST_30_DAYS', { metric_specification: { measurement_period: { last_x_periods: { include_current_period: false } } } }),
      await fork('LAST_MONTH', { specification: { filters: [] } }),
      await fork('LAST_MONTH', { metric_specification: { filters: [{ ...region, include_null: true }] } }),
    ]) {
      assert.equal(result.created, 1);
      assert.equal(result.results[0]?.metricId, 'destination');
      assert.equal(result.inventoryPatch?.upserts.length ?? 0, 0);
      assert.equal(result.results[0]?.reconciliationStatus, 'failed');
    }
    const enriched = await fork(undefined, {
      specification: { measurement_period: { range: 'RANGE_LAST_COMPLETE' } },
      metric_specification: { measurement_period: { granularity: 'GRANULARITY_BY_MONTH' } },
    });
    assert.equal(enriched.inventoryPatch?.upserts.length, 1);
    const normalized = await fork('LAST_MONTH', { specification: {
      measurement_period: lastMonth,
      filters: [{ ...region, categorical_values: [{ string_value: 'West', bool_value: false }] }],
    } });
    assert.deepEqual(normalized.inventoryPatch?.upserts[0]?.metric.measurementPeriod, lastMonth);
  } finally { globalThis.fetch = originalFetch; }
});

test('classifies a complete provider failure as 502', async () => {
  const summary = await new PulseForkPlanService(dependencies({
    getOrCreate: async () => {
      throw new TableauError('Provider rejected the request.', 400, JSON.stringify({ error: 'invalid specification' }));
    },
  })).forkMetrics(session, {
    version: 1,
    sourceMetricIds: ['metric-1'],
    timeframe: { key: 'LAST_30_DAYS' },
    clauses: [],
  });

  assert.equal(summary.failed, 1);
  assert.equal(forkPlanHttpStatus(summary), 502);
  assert.match(summary.results[0]!.error ?? '', /invalid specification/);
});

test('real getOrCreate adapter accepts a filtered variant whose returned specification Tableau normalized', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const requested = JSON.parse(String(init?.body)).specification;
    return Response.json({
      is_metric_created: true,
      metric: {
        id: 'fork-1',
        definition_id: 'definition-1',
        specification: {
          ...requested,
          filters: [
            { field: 'Segment', operator: 'OPERATOR_EQUAL', categorical_values: [{ string_value: 'Enterprise' }] },
            { field: 'Region', operator: 'OPERATOR_EQUAL', include_null: false, categorical_values: [
              { string_value: 'West', bool_value: false, null_value: 'NULL_VALUE' }, { string_value: 'East' },
            ] },
          ],
        },
      },
    });
  };
  try {
    const summary = await new PulseForkPlanService(dependencies({ getOrCreate: getOrCreatePulseMetric })).forkMetrics(session, {
      version: 1, sourceMetricIds: ['metric-1'], timeframe: { key: 'LAST_30_DAYS' },
      clauses: [{ fieldId: 'field-region', selection: { mode: 'VALUES', values: ['West', 'East'] } }],
    });
    assert.equal(summary.results[0]?.status, 'created');
    assert.equal(summary.results[0]?.creationStatus, 'created');
    assert.equal(summary.results[0]?.metric?.metricId, 'fork-1');
    assert.equal(summary.failed, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('validates and canonicalizes the combined request', () => {
  assert.deepEqual(canonicalizeForkPlanRequest({
    version: 1,
    sourceMetricIds: ['metric-2', ' metric-1 ', 'metric-2'],
    clauses: [
      { fieldId: 'field-region', selection: { mode: 'VALUES', values: ['West'] } },
      { fieldId: 'field-region', selection: { mode: 'VALUES', values: ['East'] } },
    ],
  }), {
    version: 1,
    sourceMetricIds: ['metric-1', 'metric-2'],
    clauses: [{
      fieldId: 'field-region',
      selection: { mode: 'VALUES', exclude: false, values: ['East', 'West'] },
    }],
  });
  assert.throws(
    () => canonicalizeForkPlanRequest({ version: 1, sourceMetricIds: ['metric-1'], clauses: [] }),
    (error: unknown) => error instanceof PulseForkPlanError && error.statusCode === 400,
  );
});

test('combined route retains the canonical summary on a non-2xx response', async () => {
  const expected: PulseForkPlanSummary = {
    attempted: 1,
    created: 0,
    existing: 0,
    failed: 1,
    pendingVisibility: 0,
    results: [{
      sourceMetricId: 'metric-1',
      status: 'failed',
      requestedSpecification: {},
      error: 'Source metric failed validation.',
    }],
  };
  let received: unknown;
  const app = Fastify({ logger: false });
  setSession(session, { connectionId: 'fork-settled-test', patSecret: 'test' });
  registerPulseRoutes(app, {
    forkPlanService: {
      forkMetrics: async (_session, input) => {
        received = input;
        return expected;
      },
    },
  });
  try {
    const payload = { context: { connectionId: 'fork-settled-test', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource-1' }, version: 1, sourceMetricIds: ['metric-1'], timeframe: { key: 'LAST_30_DAYS' }, clauses: [] };
    const response = await app.inject({ method: 'POST', url: '/api/pulse/metrics/fork', payload });
    assert.equal(response.statusCode, 422);
    assert.deepEqual(received, payload);
    assert.deepEqual(response.json(), expected);
  } finally {
    clearSession();
    await app.close();
  }
});



test('canonical planner handles more than one hundred sources with bounded provider concurrency', async () => {
  let active = 0;
  let maximum = 0;
  const service = new PulseForkPlanService(dependencies({
    getMetric: async (_owner, metricId) => ({ id: metricId, definition_id: `definition-${metricId}`, specification: {} }),
    getDefinition: async (_owner, id) => ({ metadata: { id }, specification: { datasource: { id: 'datasource-1' } } }),
    getOrCreate: async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return { metricId: 'bounded-result', created: true };
    },
  }));
  const result = await service.forkMetrics(session, {
    version: 1,
    sourceMetricIds: Array.from({ length: 125 }, (_, index) => `source-${index}`),
    timeframe: { key: 'LAST_30_DAYS' }, clauses: [],
  });
  assert.equal(result.attempted, 125);
  assert.equal(result.created, 125);
  assert.ok(maximum <= 5);
});

test('identical destinations from different sources are created and owned once', async () => {
  let sends = 0;
  const service = new PulseForkPlanService(dependencies({ getOrCreate: async () => { sends++; return { metricId: 'destination', created: true }; } }));
  const summary = await service.forkMetrics(session, { version: 1, sourceMetricIds: ['source-a', 'source-b'], timeframe: { key: 'LAST_30_DAYS' }, clauses: [] });
  assert.equal(sends, 1);
  assert.equal(summary.attempted, 2);
  assert.equal(summary.created, 1);
  assert.equal(summary.existing, 0);
  assert.equal(summary.results[1]?.sharedWithSourceMetricId, 'source-a');
  assert.deepEqual(summary.results.map((result) => result.sourceMetricId), ['source-a', 'source-b']);
  assert.deepEqual(summary.results.map((result) => result.metricId), ['destination', 'destination']);
});

for (const { sourceCount, poll } of [
  { sourceCount: 200, poll: false },
  { sourceCount: 600, poll: true },
]) test(`a shared destination with ${sourceCount} sources and 1,000 SKU values fits the desktop response limit`, async () => {
  const context = { connectionId: 'fixture', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: catalog.datasourceLuid };
  const values = Array.from({ length: 1000 }, (_, index) => `SKU-${String(index).padStart(6, '0')}`);
  const metrics = values.slice(0, sourceCount).map(value => ({
    id: `source-${value}`, definition_id: 'definition', is_default: false,
    specification: { filters: [{ field: 'SKU', categorical_values: [{ string_value: value }] }] },
  }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/definitions')) return Response.json({ definitions: [{
      metadata: { id: 'definition' }, specification: { datasource: { id: context.datasourceLuid } },
      extension_options: { allowed_dimensions: ['SKU'] },
    }] });
    assert.ok(pathname.endsWith('/definitions/definition/metrics'), pathname);
    return Response.json({ metrics });
  };
  const app = Fastify();
  const write = forkGate();
  const forkPlanService = new PulseForkPlanService(dependencies({
    getCatalog: async () => ({ ...catalog, dimensions: [field('sku', 'SKU')] }),
    queryValues: async () => values,
    getOrCreate: async () => {
      if (poll) {
        currentTableauMutationJob()!.throttled();
        await write.promise;
      }
      return { metricId: 'fork-1', created: true };
    },
  }));
  registerPulseRoutes(app, { forkPlanService });
  try {
    const inventory = await loadPulseInventory(session, context.datasourceLuid, { refresh: true });
    let response = await app.inject({ method: 'POST', url: '/api/pulse/metrics/fork', payload: {
      version: 1, context, snapshotId: inventory.snapshotId, sourceMetricIds: metrics.map(metric => metric.id),
      clauses: [{ fieldId: 'sku', selection: { mode: 'VALUES', exclude: false, values } }],
    } });
    if (poll) {
      assert.equal(response.statusCode, 202);
      write.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      response = await app.inject({ method: 'GET', url: `/api/pulse/jobs/${response.json().job.id}` });
    }
    assert.equal(response.statusCode, 200);
    assert.ok(response.rawPayload.length <= 16 * 1024 * 1024, `Receipt was ${response.rawPayload.length} bytes`);
    const body = response.json<PulseForkPlanSummary>();
    assert.equal(body.results.filter(result => result.requestedSpecification).length, 1);
    const summary = PulseVariantSummarySchema.parse(body);
    assert.equal(summary.created, 1);
    assert.equal(summary.inventoryPatch?.upserts.length, 1);
    assert.equal(summary.results.length, metrics.length);
    const [primary, ...aliases] = summary.results;
    assert.equal(primary!.metric?.metricId, 'fork-1');
    assert.deepEqual(primary!.requestedSpecification.filters, [{
      field: 'SKU', operator: 'OPERATOR_EQUAL', include_null: false,
      categorical_values: values.map(string_value => ({ string_value })),
    }]);
    assert.ok(aliases.every(result => result.metricId === 'fork-1' && result.sharedWithSourceMetricId === primary!.sourceMetricId));
    assert.deepEqual(aliases.at(-1)?.requestedSpecification, primary!.requestedSpecification);
  } finally { write.resolve(); await app.close(); globalThis.fetch = originalFetch; }
});

test('dimension routes read every source from POST bodies and reject invalid input before provider calls', async () => {
  let metricReads = 0;
  const base = dependencies();
  const service = new PulseDimensionalForkService({
    ...base,
    getMetric: async (owner, metricId) => { metricReads++; return base.getMetric(owner, metricId); },
    queryCount: async () => 2,
  });
  const app = Fastify();
  registerPulseRoutes(app, { dimensionalForkService: service });
  setSession(session, { connectionId: 'dimension-post-test', patSecret: 'test' });
  const sourceMetricIds = Array.from({ length: 1000 }, (_, index) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  );
  try {
    for (const [url, input] of [
      ['/api/pulse/dimensions', {}],
      ['/api/pulse/dimensions/count', { fieldId: 'field-region' }],
      ['/api/pulse/dimensions/values', { fieldId: 'field-region', search: 'West', all: true }],
    ] as const) {
      const response = await app.inject({ method: 'POST', url, payload: { sourceMetricIds, ...input } });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404);
    }
    assert.equal(metricReads, 1000);
    for (const payload of [{ sourceMetricIds: [] }, { sourceMetricIds: [null] }, { sourceMetricIds: ['x'.repeat(513)] }]) {
      const response = await app.inject({ method: 'POST', url: '/api/pulse/dimensions', payload });
      assert.equal(response.statusCode, 400, response.body);
    }
    const invalidValues = await app.inject({ method: 'POST', url: '/api/pulse/dimensions/values', payload: { sourceMetricIds: ['metric'], fieldId: 'field-region', search: 'x'.repeat(257) } });
    assert.equal(invalidValues.statusCode, 400, invalidValues.body);
    assert.equal(metricReads, 1000);
  } finally { clearSession(); await app.close(); }
});

test('cached deletion accepts reordered metrics but rejects a tampered fingerprint', async () => {
  const originalFetch = globalThis.fetch;
  let reversed = false;
  let deletes = 0;
  const app = Fastify();
  const context = { connectionId: 'delete-order-test', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource-1' };
  registerPulseRoutes(app, { deletion: {
    inventory: async (owner, coordinates, snapshotId) => {
      const inventory = getPulseInventorySnapshot(owner, coordinates, snapshotId);
      if (reversed) for (const definition of inventory.definitions) definition.metrics.reverse();
      return inventory;
    },
    execute: async () => { deletes++; return { definitionsDeleted: 1, metricsDeleted: 0, failures: [], outcomes: [{ definitionId: 'definition', status: 'deleted', sent: true }] }; },
  } });
  setSession(session, { connectionId: context.connectionId, patSecret: 'test' });
  globalThis.fetch = async input => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith('/definitions')) return Response.json({ definitions: [{ metadata: { id: 'definition', name: 'Sales' }, specification: { datasource: { id: context.datasourceLuid } } }] });
    assert.ok(pathname.endsWith('/definitions/definition/metrics'), pathname);
    return Response.json({ metrics: ['a', 'b'].map(id => ({ id, definition_id: 'definition', is_default: false, specification: { filters: [] } })) });
  };
  try {
    const displayed = await loadPulseInventory(session, context.datasourceLuid, { refresh: true });
    const selection = { context, snapshotId: displayed.snapshotId, definitionIds: ['definition'], metricIds: [] };
    const preview = await app.inject({ method: 'POST', url: '/api/pulse/registry/delete-preview', payload: selection });
    assert.equal(preview.statusCode, 200, preview.body);
    reversed = true;
    const accepted = await app.inject({ method: 'POST', url: '/api/pulse/registry/delete', payload: { ...selection, previewFingerprint: preview.json().previewFingerprint } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.deepEqual(accepted.json().inventoryPatch.removedDefinitionIds, ['definition']);
    assert.equal(getPulseInventorySnapshot(session, context, accepted.json().inventoryPatch.snapshotId).definitions.length, 0);
    assert.equal(getPulseInventorySnapshot(session, context, displayed.snapshotId).definitions.length, 1, 'The reviewed snapshot remains immutable.');
    const rejected = await app.inject({ method: 'POST', url: '/api/pulse/registry/delete', payload: { ...selection, previewFingerprint: 'tampered' } });
    assert.equal(rejected.statusCode, 409, rejected.body);
    assert.equal(rejected.json().code, 'delete_plan_changed');
    assert.equal(deletes, 1);
  } finally { globalThis.fetch = originalFetch; clearSession(); await app.close(); }
});

test('draft and proposal routes preserve prototype-named fields through validated JSON documents', async () => {
  const fields: DatasourceCatalog = {
    ...catalog,
    measures: ['__proto__', 'constructor'].map(id => ({ ...field(id, id), role: 'MEASURE', dataType: 'REAL' })),
  };
  const document = emptyPulseDocument();
  document.metrics = Object.fromEntries([['__proto__', defaultPulseMetric(fields, '__proto__')!]]);
  const app = Fastify();
  app.post('/outside-workflow', async () => ({ ok: true }));
  registerPulseRoutes(app, {
    catalog: async () => fields,
    propose: async () => ({ assistantMessage: 'Configured both fields', ops: [
      { op: 'ADD_METRIC', fieldId: 'constructor', name: 'Constructor metric' },
      { op: 'MODIFY_METRIC', fieldId: '__proto__', name: 'Prototype metric' },
    ] }),
  });
  const context = { connectionId: 'prototype-route-test', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: fields.datasourceLuid };
  setSession(session, { connectionId: context.connectionId, patSecret: 'test' });
  try {
    const created = await app.inject({ method: 'POST', url: '/api/pulse/drafts', payload: { context, datasourceName: 'Prototype fields', document } });
    assert.equal(created.statusCode, 200, created.body);
    const record = created.json<PulseDraftRecord>();
    assert.equal(Object.hasOwn(record.document.metrics, '__proto__'), true);
    record.document.metrics.__proto__!.description = 'Saved before the proposal';
    const saved = await app.inject({ method: 'PUT', url: `/api/pulse/drafts/${record.id}`, payload: { expectedRevision: record.revision, document: record.document } });
    assert.equal(saved.statusCode, 200, saved.body);
    const current = saved.json<PulseDraftRecord>();
    const proposed = await app.inject({ method: 'POST', url: `/api/pulse/drafts/${record.id}/proposals`, payload: { baseRevision: current.revision, document: current.document, message: 'Configure both fields' } });
    assert.equal(proposed.statusCode, 200, proposed.body);
    const candidate = proposed.json().candidateDocument;
    assert.equal(Object.hasOwn(candidate.metrics, '__proto__'), true);
    assert.equal(Object.hasOwn(candidate.metrics, 'constructor'), true);
    assert.equal(candidate.metrics.__proto__.name, 'Prototype metric');
    assert.equal(candidate.metrics.__proto__.description, 'Saved before the proposal');
    assert.equal(candidate.metrics.constructor.name, 'Constructor metric');
    const accepted = await app.inject({ method: 'PUT', url: `/api/pulse/drafts/${record.id}`, payload: { expectedRevision: current.revision, document: candidate } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.deepEqual(accepted.json().document.metrics, candidate.metrics);
    const invalid = await app.inject({ method: 'PUT', url: `/api/pulse/drafts/${record.id}`, payload: { expectedRevision: accepted.json().revision, document: { ...candidate, metrics: [] } } });
    assert.equal(invalid.statusCode, 400, invalid.body);
    assert.equal(invalid.json().code, 'invalid_request');
    const outside = await app.inject({ method: 'POST', url: '/outside-workflow', payload: { document: candidate } });
    assert.equal(outside.statusCode, 400, outside.body);
    assert.equal(outside.json().code, 'FST_ERR_CTP_INVALID_JSON_BODY');
    const poisoned = structuredClone(candidate);
    poisoned.metrics.constructor.prototype = { polluted: true };
    const rejected = await app.inject({ method: 'PUT', url: `/api/pulse/drafts/${record.id}`, payload: { expectedRevision: accepted.json().revision, document: poisoned } });
    assert.equal(rejected.statusCode, 400, rejected.body);
    assert.equal(rejected.json().code, 'FST_ERR_CTP_INVALID_JSON_BODY');
  } finally { clearSession(); await app.close(); }
});

test('dimension routes and fork plan preserve opaque field ID while using provider field name', async () => {
  const id = ' field | Region ';
  const queries: string[] = [];
  const sent: any[] = [];
  const fixtureCatalog = { ...catalog, dimensions: [field(id, 'Region')] };
  const base = dependencies({
    getCatalog: async () => fixtureCatalog,
    queryValues: async (_owner, input) => { queries.push(input.fieldName); return [['West']]; },
    getOrCreate: async (_owner, input) => { sent.push(input); return { metricId: 'fork', created: true }; },
  });
  const app = Fastify();
  registerPulseRoutes(app, { dimensionalForkService: new PulseDimensionalForkService({ ...base, queryCount: async (_owner, input) => { queries.push(input.fieldName); return 1; } }) });
  setSession(session, { connectionId: 'fixture', patSecret: 'fixture' });
  try {
    for (const url of ['/api/pulse/dimensions/count', '/api/pulse/dimensions/values']) {
      const response = await app.inject({ method: 'POST', url, payload: { sourceMetricIds: ['metric'], fieldId: id } });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().fieldId, id);
    }
    const request = { version: 1 as const, sourceMetricIds: ['metric'], clauses: [{ fieldId: id, selection: { mode: 'VALUES' as const, values: ['West'] } }] };
    assert.equal(canonicalizeForkPlanRequest(request).clauses[0].fieldId, id);
    await new PulseForkPlanService(base).forkMetrics(session, request);
    assert.ok(sent.length > 0);
    assert.ok(queries.every((name) => name === 'Region'));
  } finally { clearSession(); await app.close(); }
});

test('fork clause identifiers retain long catalog IDs and reject blank or oversized IDs', () => {
  const id = ` [Region].${'x'.repeat(600)} `;
  const make = (fieldId: string) => ({ version: 1, sourceMetricIds: ['metric'], clauses: [{ fieldId, selection: { mode: 'VALUES', values: ['West'] } }] });
  assert.equal(canonicalizeForkPlanRequest(make(id)).clauses[0].fieldId, id);
  assert.throws(() => canonicalizeForkPlanRequest(make('  ')));
  assert.throws(() => canonicalizeForkPlanRequest(make('x'.repeat(1025))));
});

function forkGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('variant groups await writes before sending the next five destinations', async () => {
  const gate = forkGate(); const started: string[] = []; const base = dependencies();
  const service = new PulseForkPlanService(dependencies({
    getMetric: async (owner, id) => ({ ...await base.getMetric(owner, id), definition_id: id }),
    getDefinition: async (owner, id) => ({ ...await base.getDefinition(owner, id), metadata: { id } }),
    getOrCreate: async (_owner, input) => { started.push(input.definitionId); if (started.length <= 5) await gate.promise; return { metricId: `fork-${input.definitionId}`, created: true }; },
  }));
  const ids = Array.from({ length: 12 }, (_, index) => `source-${index}`);
  const operation = service.forkMetrics(session, { version: 1, sourceMetricIds: ids, timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
  try { await new Promise<void>(done => setImmediate(done)); assert.equal(started.length, 5); gate.resolve(); assert.equal((await operation).created, 12); }
  finally { gate.resolve(); await operation; }
});

for (const status of [400, 401, 403, 404, 409, 422, 429]) {
  test(`an explicit HTTP ${status} creation rejection is failed rather than unknown`, async () => {
    const summary = await new PulseForkPlanService(dependencies({
      getOrCreate: async () => { throw new TableauError('Rejected.', status, '', status === 401 ? 'auth' : 'http'); },
    })).forkMetrics(session, { version: 1, sourceMetricIds: ['source-a', 'source-b'], timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
    assert.ok(summary.results.every(result => result.creationStatus === 'failed'));
    assert.equal(summary.results[1]?.sharedWithSourceMetricId, 'source-a');
    assert.equal(summary.failed, 1, 'Aliases must not multiply failed destination counts.');
    assert.equal(forkPlanHttpStatus(summary), 502, 'Aliases must not make complete provider rejection look partially successful.');
  });
}

for (const error of [new TableauError('Timeout.', 408), new TableauError('Unavailable.', 503), new TableauError('Lost connection.', 0, '', 'network'), new Error('Unconfirmed.')]) {
  test(`an ambiguous create outcome stays unknown: ${error.message}`, async () => {
    const summary = await new PulseForkPlanService(dependencies({ getOrCreate: async () => { throw error; } }))
      .forkMetrics(session, { version: 1, sourceMetricIds: ['source'], timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
    assert.equal(summary.results[0]?.creationStatus, 'unknown');
  });
}

test('a final HTTP 429 retains bounded transport retries and reports one rejected destination with shared sources', async () => {
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  setSession(session, { connectionId: 'variant-final-throttle', patSecret: '' });
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).pathname, '/api/-/pulse/metrics:getOrCreate');
    assert.equal(init?.method, 'POST');
    requests.push(JSON.parse(String(init.body)));
    return new Response('{}', { status: 429, headers: { 'Retry-After': '0' } });
  };
  try {
    const summary = await new PulseForkPlanService(dependencies({ getOrCreate: getOrCreatePulseMetric }))
      .forkMetrics(session, { version: 1, sourceMetricIds: ['source-a', 'source-b'], timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
    assert.equal(requests.length, 5);
    assert.equal(new Set(requests.map(request => JSON.stringify(request))).size, 1);
    assert.ok(summary.results.every(result => result.creationStatus === 'failed'));
    assert.equal(summary.results[1]?.sharedWithSourceMetricId, 'source-a');
    assert.equal(summary.failed, 1);
    assert.equal(forkPlanHttpStatus(summary), 502);
  } finally { globalThis.fetch = originalFetch; clearSession(); }
});

test('a get-or-create response without an identifier keeps the destination outcome unknown', async () => {
  const summary = await new PulseForkPlanService(dependencies({ getOrCreate: async () => ({ metricId: null, created: true }) }))
    .forkMetrics(session, { version: 1, sourceMetricIds: ['source'], timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
  assert.equal(summary.results[0]?.creationStatus, 'unknown');
});

for (const created of [true, false]) {
  test(`response-only confirmation retains ${created ? 'creation' : 'reuse'}`, async () => {
    const summary = await new PulseForkPlanService(dependencies({
      getOrCreate: async () => ({ metricId: 'destination', created }),
    })).forkMetrics(session, { version: 1, sourceMetricIds: ['source'], timeframe: { key: 'YEAR_TO_DATE' }, clauses: [] });
    assert.equal(summary.results[0]?.creationStatus, created ? 'created' : 'existing');
    assert.equal(summary.results[0]?.metricId, 'destination');
    assert.equal(summary.results[0]?.status, created ? 'created' : 'existing');
  });
}

test('variant routes deduplicate final destinations while preserving different timeframes and untouched filters', async () => {
  const originalFetch = globalThis.fetch;
  const cases = [
    { definitions: 5, timeframe: true, dimensional: false, splitRegion: false, splitSegment: false, sends: 5 },
    { definitions: 1, timeframe: true, dimensional: false, splitRegion: true, splitSegment: false, sends: 2 },
    { definitions: 1, timeframe: false, dimensional: true, splitRegion: true, splitSegment: false, sends: 4 },
    { definitions: 1, timeframe: true, dimensional: true, splitRegion: true, splitSegment: false, sends: 1 },
    { definitions: 1, timeframe: true, dimensional: true, splitRegion: true, splitSegment: true, sends: 2 },
  ];
  const categorical = (field: string, value: string) => ({ field, operator: 'OPERATOR_EQUAL', include_null: false, categorical_values: [{ string_value: value }] });
  setSession(session, { connectionId: 'variant-destinations', patSecret: '' });
  try {
    for (const scenario of cases) {
      const sources = new Map<string, any>();
      for (let definition = 0; definition < scenario.definitions; definition++) {
        for (let period = 0; period < 4; period++) {
          const id = `source-${definition}-${period}`;
          sources.set(id, { id, definition_id: `definition-${definition}`, specification: {
            filters: [categorical('Region', scenario.splitRegion && period % 2 ? 'East' : 'West'), categorical('Segment', scenario.splitSegment && period % 2 ? 'Consumer' : 'Enterprise')],
            measurement_period: { granularity: ['GRANULARITY_BY_DAY', 'GRANULARITY_BY_WEEK', 'GRANULARITY_BY_MONTH', 'GRANULARITY_BY_QUARTER'][period], range: 'RANGE_CURRENT_PARTIAL' },
          } });
        }
      }
      const creates: any[] = [];
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.origin, session.serverUrl);
        if (init?.method === 'POST') {
          assert.equal(url.pathname, '/api/-/pulse/metrics:getOrCreate');
          creates.push(JSON.parse(String(init.body)));
          return Response.json({ metric: { id: `destination-${creates.length}` }, is_metric_created: true });
        }
        const id = url.pathname.split('/').at(-1)!;
        if (sources.has(id)) return Response.json({ metric: sources.get(id) });
        assert.ok(id.startsWith('definition-'));
        return Response.json({ definition: { metadata: { id }, specification: { datasource: { id: catalog.datasourceLuid } }, extension_options: { allowed_dimensions: ['Region', 'Segment'] } } });
      };
      const service = new PulseForkPlanService(dependencies({ getMetric: getPulseMetric, getDefinition: getPulseDefinition, getOrCreate: getOrCreatePulseMetric }));
      const app = Fastify();
      registerPulseRoutes(app, { forkPlanService: service });
      try {
        const response = await app.inject({ method: 'POST', url: '/api/pulse/metrics/fork', payload: {
          context: { connectionId: 'variant-destinations', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: catalog.datasourceLuid },
          version: 1, sourceMetricIds: [...sources.keys()],
          ...(scenario.timeframe ? { timeframe: { key: 'YEAR_TO_DATE' } } : {}),
          clauses: scenario.dimensional ? [{ fieldId: 'field-region', selection: { mode: 'VALUES', exclude: false, values: ['West'] } }] : [],
        } });
        assert.equal(response.statusCode, 200, response.body);
        const summary = response.json<PulseForkPlanSummary>();
        assert.equal(creates.length, scenario.sends);
        assert.equal(summary.created, scenario.sends);
        assert.equal(summary.existing, 0, 'A shared newly created destination did not already exist.');
        assert.equal(summary.results.length, sources.size);
        assert.equal(summary.results.filter(result => result.sharedWithSourceMetricId).length, sources.size - scenario.sends);
      } finally { await app.close(); }
    }
  } finally { globalThis.fetch = originalFetch; clearSession(); }
});


for (const concurrent of [false, true]) test(`dimension browser handle survives fact renewal through filtered create, concurrent=${concurrent}`, async () => {
  const originalFetch = globalThis.fetch, originalNow = Date.now; let now = originalNow(); Date.now = () => now;
  let version = 1, metricReads = 0, definitionReads = 0, metadataReads = 0, writes = 0;
  const calls: string[] = [], created: Array<Record<string, any>> = [];
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }), renewing = new Promise<void>(resolve => { started = resolve; });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push(url.pathname);
    if (url.pathname.endsWith('/metrics/source')) {
      metricReads++;
      if (version === 2 && concurrent) { started(); await held; }
      return Response.json({ metric: { id: 'source', definition_id: 'definition', specification: { filters: [], preserved: { version } } } });
    }
    if (url.pathname.endsWith('/definitions/definition')) { definitionReads++; return Response.json({ definition: { metadata: { id: 'definition' }, specification: { datasource: { id: 'datasource-1' } }, extension_options: { allowed_dimensions: ['Region', version === 1 ? 'OldOnly' : 'NewOnly'] } } }); }
    if (url.pathname.endsWith('/datasources/datasource-1')) return Response.json({ datasource: { id: 'datasource-1', name: 'Orders' } });
    if (url.pathname.endsWith('/read-metadata')) { metadataReads++; return Response.json({ data: ['Region', version === 1 ? 'OldOnly' : 'NewOnly'].map(fieldName => ({ fieldName, dataType: 'STRING', fieldRole: 'DIMENSION' })) }); }
    if (url.pathname.endsWith('/query-datasource')) { const body = JSON.parse(String(init?.body)); return Response.json({ data: body.query.fields[0].function === 'COUNTD' ? [[version]] : [[version === 1 ? 'West' : 'East']] }); }
    if (url.pathname.endsWith('/metrics:getOrCreate')) { writes++; created.push(JSON.parse(String(init?.body))); return Response.json({ is_metric_created: true, metric: { id: 'destination' } }); }
    throw new Error(`Unexpected fake endpoint ${url.pathname}`);
  };
  const app = Fastify(); registerPulseRoutes(app);
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
  try {
    const fields = await post('/api/pulse/dimensions', { sourceMetricIds: ['source'] });
    assert.equal(fields.statusCode, 200, fields.body);
    const handle = fields.json().sourceContextId;
    const input = { sourceMetricIds: ['source'], sourceContextId: handle, fieldId: 'Region' };
    const initialCount = await post('/api/pulse/dimensions/count', input), initialValues = await post('/api/pulse/dimensions/values', input);
    assert.equal(initialCount.json().count, 1); assert.deepEqual(initialValues.json().values.map((row: { value: string }) => row.value), ['West']);
    version = 2; now += 61_000; const beforeRenewal = calls.length;
    let count, values;
    if (concurrent) {
      const counting = post('/api/pulse/dimensions/count', input); const counted = counting.then(response => response);
      await renewing;
      const listing = post('/api/pulse/dimensions/values', input); const listed = listing.then(response => response);
      await new Promise(resolve => setImmediate(resolve)); assert.equal(metricReads, 2);
      release(); [count, values] = await Promise.all([counted, listed]);
    } else { count = await post('/api/pulse/dimensions/count', input); values = await post('/api/pulse/dimensions/values', input); }
    assert.equal(count.statusCode, 200, count.body); assert.equal(values.statusCode, 200, values.body);
    assert.equal(count.json().count, 2); assert.deepEqual(values.json().values.map((row: { value: string }) => row.value), ['East']);
    assert.equal(calls.length - beforeRenewal, 6, 'One shared source, definition, datasource, metadata renewal and two fresh answer queries.');
    assert.deepEqual([metricReads, definitionReads, metadataReads], [2, 2, 2]);
    const warmStart = calls.length;
    const renewedFields = await post('/api/pulse/dimensions', { sourceMetricIds: ['source'], sourceContextId: handle });
    assert.equal(renewedFields.json().sourceContextId, handle);
    assert.deepEqual(renewedFields.json().fields.map((field: { name: string }) => field.name).sort(), ['NewOnly', 'Region']);
    assert.equal((await post('/api/pulse/dimensions/count', { ...input, fieldId: 'OldOnly' })).statusCode, 422);
    await post('/api/pulse/dimensions/count', input); await post('/api/pulse/dimensions/values', input);
    assert.equal(calls.length, warmStart, 'Fresh answers and field eligibility stay local.');
    const request = { version: 1, context: { connectionId: 'fixture', serverUrl: session.serverUrl, siteId: session.siteId, datasourceLuid: 'datasource-1' }, sourceMetricIds: ['source'], sourceContextId: handle, timeframe: { key: 'LAST_30_DAYS' }, clauses: [{ fieldId: 'Region', selection: { mode: 'VALUES', exclude: false, values: ['East'] } }] };
    const result = await post('/api/pulse/metrics/fork', request);
    assert.equal(result.statusCode, 200, result.body); assert.equal(result.json().created, 1);
    assert.equal(calls.length - warmStart, 2, 'Healthy filtered create remains one validation query and one write.');
    assert.equal(created[0]!.specification.preserved.version, 2);
    assert.deepEqual(created[0]!.specification.filters[0].categorical_values, [{ string_value: 'East' }]);
    const stale = await post('/api/pulse/metrics/fork', { ...request, clauses: [{ fieldId: 'Region', selection: { mode: 'VALUES', exclude: false, values: ['West'] } }] });
    assert.equal(stale.json().failed, 1); assert.equal(writes, 1, 'Expired values cannot pass fresh filtered validation.');
    assert.equal(calls.length - warmStart, 3);
  } finally { release(); globalThis.fetch = originalFetch; Date.now = originalNow; await app.close(); clearSession(); }
});
