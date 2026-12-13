import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FilterDimensionFieldSchema } from './dimensional-fork.js';
import { PublishPulseDraftRequestSchema, PulseMetricVariantSchema } from './pulse-contracts.js';

test('inventory and dimension discovery accept omitted provider metadata', () => {
  const variant = {
    metricId: 'sales', name: 'Sales', timeframeLabel: 'Default',
    filters: [], specification: { custom: 'value' },
    isDefault: null, isScoped: false, scopedState: 'unknown',
  };
  assert.deepEqual(PulseMetricVariantSchema.parse(variant), variant);
  const field = { id: 'region', name: 'Region', label: 'Region', role: 'dimension', dataType: 'string' };
  assert.deepEqual(FilterDimensionFieldSchema.parse(field), { ...field, providerReference: undefined });
});

test('publish retries accept the original hexadecimal command ID format', () => {
  const request = {
    expectedRevision: 1, previewFingerprint: 'reviewed',
    commandId: '01234567-89ab-cdef-0123-456789abcdef',
  };
  assert.deepEqual(PublishPulseDraftRequestSchema.parse(request), request);
  assert.equal(PublishPulseDraftRequestSchema.safeParse({ ...request, commandId: 'invalid' }).success, false);
});
