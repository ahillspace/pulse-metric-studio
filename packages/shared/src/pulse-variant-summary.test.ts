import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PulseVariantSummarySchema } from './pulse-contracts.js';

const primary = {
  sourceMetricId: 'a', definitionId: 'definition', metricId: 'destination', status: 'created',
  requestedSpecification: { filters: [{ field: 'SKU' }] },
};
const alias = {
  sourceMetricId: 'b', definitionId: 'definition', metricId: 'destination', status: 'created',
  sharedWithSourceMetricId: primary.sourceMetricId,
};
const summary = { attempted: 2, created: 1, existing: 0, failed: 0, pendingVisibility: 0 };

test('shared variant specifications resolve by source ID in any order and accept expanded receipts', () => {
  const decoded = PulseVariantSummarySchema.parse({ ...summary, results: [alias, primary] });
  assert.deepEqual(decoded.results[0]?.requestedSpecification, primary.requestedSpecification);
  assert.deepEqual(PulseVariantSummarySchema.parse(decoded), decoded);
});

test('rejected destinations can share the request even without an assigned metric ID', () => {
  const failed = { metricId: undefined, status: 'failed', creationStatus: 'failed' };
  const decoded = PulseVariantSummarySchema.parse({
    ...summary, created: 0, failed: 1, results: [{ ...primary, ...failed }, { ...alias, ...failed }],
  });
  assert.deepEqual(decoded.results[1]?.requestedSpecification, primary.requestedSpecification);
});

test('missing or ambiguous variant specifications cannot be resolved from another destination', () => {
  for (const results of [
    [{ ...primary, requestedSpecification: undefined }, alias],
    [primary, { ...alias, sharedWithSourceMetricId: 'unknown' }],
    [primary, { ...alias, metricId: 'other' }],
    [primary, { ...alias, definitionId: 'other' }],
    [primary, { ...primary, metricId: 'other' }, alias],
    [primary, alias, { ...alias, sourceMetricId: 'c', sharedWithSourceMetricId: 'b' }],
  ]) {
    assert.equal(PulseVariantSummarySchema.safeParse({ ...summary, results }).success, false);
  }
});
