import type { PulseExactMetric } from './pulse-client.js';

export function metricDefinitionId(metric: PulseExactMetric): string {
  const nestedMetadata = metric.definition?.metadata;
  return String(
    metric.definition_id
    ?? metric.specification_reference?.definition_id
    ?? nestedMetadata?.id
    ?? '',
  ).trim();
}

/** Check each explicit alias before choosing display fields or substituting reviewed values. */
export function metricIdentityConflict(metric: PulseExactMetric, metricId: string, definitionId: string, siteId: string): string | undefined {
  const conflicts = (expected: string, aliases: unknown[]) => aliases.some(alias => alias !== undefined && alias !== expected);
  if (conflicts(metricId, [metric.id, metric.metadata?.id])) return 'metric';
  if (conflicts(definitionId, [metric.definition_id, metric.specification_reference?.definition_id, metric.definition?.metadata?.id])) return 'definition';
  if (conflicts(siteId, [metric.site_id, metric.site?.id])) return 'site';
}

export function metricSpecification(metric: PulseExactMetric): Record<string, unknown> | null {
  const candidate = metric.specification ?? metric.metric_specification;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : null;
}
