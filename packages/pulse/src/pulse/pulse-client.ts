interface PulseDefinitionResponse { definition?: { metadata?: { id?: string; name?: string } } }
import { isDeepStrictEqual } from 'node:util';
import { metricIdentityConflict } from './metric-facts.js';
import type { TableauSession } from '@pulse-metric-studio/core';
import { TableauError,TableauMutationStoppedError,TABLEAU_MUTATION_TIMEOUT_MS,TableauMutationPacer,tableauMutationProgress,TableauResponseSizeError,apiPath,deleteReq,getJson,isPastEndError,postJson,logTableauEvent,withTableauOperation } from '@pulse-metric-studio/core';
import { boundedProviderDiagnostic,type PulseProviderDiagnostic } from './provider-diagnostics.js';
import { pulseOperationErrorMessage } from './operation-errors.js';

/**
 * Pulse REST wrapper (`/api/-/pulse`). Contract recovered from the working
 * Juju implementation and pinned here once (ledger C5).
 */

const PULSE = '/api/-/pulse';

const CREATE_DEFINITION_HEADERS = {
  contentType: 'application/vnd.tableau.metricqueryservice.v1.CreateDefinitionRequest+json',
  accept: 'application/vnd.tableau.metricqueryservice.v1.CreateDefinitionResponse+json',
} as const;

export interface PulseDefinition {
  metadata?: { id?: string; name?: string; description?: string };
  specification?: {
    datasource?: { id?: string };
    basic_specification?: {
      measure?: { field?: string; aggregation?: string };
      time_dimension?: { field?: string };
    };
  };
  metric_specification?: Record<string, unknown>;
  extension_options?: { allowed_dimensions?: string[] };
}

export interface PulseExactMetric {
  metadata?: { id?: string; name?: string };
  id?: string;
  is_default?: boolean;
  site_id?: string;
  site?: { id?: string };
  definition_id?: string;
  definition?: { metadata?: { id?: string } };
  specification_reference?: { definition_id?: string };
  specification?: Record<string, unknown>;
  metric_specification?: Record<string, unknown>;
}

export interface PulseMetricInventory {
  metrics: PulseExactMetric[];
  truncated: boolean;
  diagnostic?: PulseProviderDiagnostic;
  conflictingMetricIds?: string[];
  /** Ownership evidence only. These rows cannot enter the displayed inventory. */
  cutoffMetrics?: Array<{ metricId: string; isDefault: boolean | null }>;
  /** Preserve a terminal local limit while retaining a useful partial prefix for inventory views. */
  responseSizeExceeded?: true;
}

export async function createDefinition(
  session: TableauSession,
  payload: Record<string, unknown>,
): Promise<{ definitionId: string | null; raw: PulseDefinitionResponse }> {
  const data = await postJson<PulseDefinitionResponse>(session, `${PULSE}/definitions`, payload, CREATE_DEFINITION_HEADERS);
  return { definitionId: data?.definition?.metadata?.id ?? null, raw: data };
}

export interface PulseDefinitionInventory {
  definitions: PulseDefinition[];
  truncated: boolean;
}

export async function listDefinitionsInventory(
  session: TableauSession,
  maxPages = 200,
): Promise<PulseDefinitionInventory> {
  const definitions: PulseDefinition[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    let path = `${PULSE}/definitions?page_size=100`;
    if (pageToken) path += `&page_token=${encodeURIComponent(pageToken)}`;
    const data = await getJson<{ definitions?: PulseDefinition[]; next_page_token?: string | null }>(session, path);
    if (!Array.isArray(data?.definitions)) {
      throw new TableauError('Pulse definitions response requires a definitions array', 502, boundedJson(data));
    }
    definitions.push(...data.definitions);
    pageToken = typeof data.next_page_token === 'string' && data.next_page_token ? data.next_page_token : null;
    if (!pageToken) return { definitions, truncated: false };
  }
  return { definitions, truncated: pageToken !== null };
}

export async function listDefinitions(session: TableauSession, maxPages = 200): Promise<PulseDefinition[]> {
  return (await listDefinitionsInventory(session, maxPages)).definitions;
}

export async function getPulseDefinition(session: TableauSession, definitionId: string, maxResponseBytes?: number): Promise<PulseDefinition> {
  const data = await getJson<unknown>(
    session,
    `${PULSE}/definitions/${encodeURIComponent(definitionId)}`,
    undefined, undefined, maxResponseBytes,
  );
  const candidate = isRecord(data) && isRecord(data.definition) ? data.definition : data;
  if (!isRecord(candidate)) throw unsupportedContract('definition', data);
  return candidate as PulseDefinition;
}

export async function getPulseMetric(session: TableauSession, metricId: string, maxResponseBytes?: number): Promise<PulseExactMetric> {
  const data = await getJson<unknown>(
    session,
    `${PULSE}/metrics/${encodeURIComponent(metricId)}`,
    undefined, undefined, maxResponseBytes,
  );
  const candidate = isRecord(data) && isRecord(data.metric) ? data.metric : data;
  if (!isRecord(candidate)) throw unsupportedContract('metric', data);
  return candidate as PulseExactMetric;
}

// Either alias can carry the whole specification. A second, distinct value is also evidence.
function inventorySpecifications(metric: PulseExactMetric) {
  const { specification, metric_specification: alternate } = metric;
  return [specification === undefined ? alternate : specification, alternate === undefined ? specification : alternate];
}

const METRIC_CONFLICT = 'Pulse metric inventory contains conflicting records for the same metric.';

export async function listMetricsInventory(
  session: TableauSession,
  definitionId: string,
  limits: { maxPages?: number; maxItems?: number } = {},
): Promise<PulseMetricInventory> {
  // Keep ambiguous IDs in the page and item accounting, but never return either row.
  const metrics = new Map<string, PulseExactMetric>();
  const conflictingMetricIds = new Set<string>();
  const tokens = new Set<string>();
  const maxPages = Math.max(1, Math.trunc(limits.maxPages ?? 200));
  const maxItems = Math.max(1, Math.trunc(limits.maxItems ?? 100000));
  let token = '';
  let advertisedTotal = 0;
  const partial = (reason: string | PulseProviderDiagnostic): PulseMetricInventory => ({
    metrics: [...metrics].filter(([id]) => !conflictingMetricIds.has(id)).map(([, metric]) => metric), truncated: true,
    diagnostic: typeof reason === 'string' ? { message: reason } : reason,
    ...(conflictingMetricIds.size ? { conflictingMetricIds: [...conflictingMetricIds] } : {}),
  });
  for (let page = 0; page < maxPages; page++) {
    let data: unknown;
    try {
      const query = new URLSearchParams({ page_size: '100' });
      if (token) query.set('page_token', token);
      data = await getJson<unknown>(session, `${PULSE}/definitions/${encodeURIComponent(definitionId)}/metrics?${query}`);
    } catch (error) {
      if ((error instanceof TableauError && error.kind === 'auth') || page === 0) throw error;
      return { ...partial(boundedProviderDiagnostic(error)), ...(error instanceof TableauResponseSizeError ? { responseSizeExceeded: true as const } : {}) };
    }
    if (!isRecord(data) || !Array.isArray(data.metrics)) return partial('Pulse metric inventory page requires a metrics array.');
    // After the first defect, the rest of this page can disprove retained rows but cannot add any.
    let pageFailure: string | undefined;
    if (data.total_available !== undefined) {
      if (!Number.isSafeInteger(data.total_available) || (data.total_available as number) < 0)
        pageFailure = 'Pulse metric inventory has an invalid total.';
      else advertisedTotal = Math.max(advertisedTotal, data.total_available as number);
    }
    let progressed = false;
    const beyondCutoff = new Map<string, PulseExactMetric>();
    for (const record of data.metrics) {
      if (!isRecord(record)) {
        pageFailure ??= 'Pulse metric inventory contains a malformed record.';
        continue;
      }
      const metadata = isRecord(record.metadata) ? record.metadata : undefined;
      const alias = stringValue(metadata?.id);
      const id = stringValue(record.id) || alias;
      if (!id) {
        pageFailure ??= 'Pulse metric inventory contains a record without an identifier.';
        continue;
      }
      const previous = metrics.get(id) ?? beyondCutoff.get(id);
      if (!previous && metrics.size >= maxItems) pageFailure ??= 'Pulse metric inventory exceeds the local item limit.';
      // Even a previously disputed ID can introduce a conflicting alias.
      const conflict = metricIdentityConflict(record, id, definitionId, session.siteId);
      const duplicateConflict = previous && (previous.is_default !== record.is_default
        || !isDeepStrictEqual(inventorySpecifications(previous), inventorySpecifications(record)));
      if (conflict || duplicateConflict) {
        const before = conflictingMetricIds.size;
        conflictingMetricIds.add(id);
        if (alias) conflictingMetricIds.add(alias);
        if (conflictingMetricIds.size !== before) progressed = true;
      }
      if (previous) continue;
      if (pageFailure) {
        beyondCutoff.set(id, record);
        continue;
      }
      metrics.set(id, record);
      progressed = true;
    }
    if (pageFailure) return {
      ...partial(pageFailure),
      ...(beyondCutoff.size ? { cutoffMetrics: Array.from(beyondCutoff, ([metricId, metric]) => ({
        metricId, isDefault: typeof metric.is_default === 'boolean' ? metric.is_default : null,
      })) } : {}),
    };
    const next = data.next_page_token;
    if (next === undefined || next === null || next === '') {
      if (conflictingMetricIds.size) return partial(METRIC_CONFLICT);
      if (advertisedTotal > metrics.size)
        return partial('Pulse metric inventory ended before its advertised total or has an invalid total.');
      // Exhaustion of the continuation protocol establishes completion, even when no total is supplied.
      return { metrics: [...metrics.values()], truncated: false };
    }
    if (typeof next !== 'string' || !next.trim() || tokens.has(next) || !progressed)
      return partial('Pulse metric inventory has an invalid or repeated continuation.');
    tokens.add(next);
    token = next;
  }
  return partial('Pulse metric inventory exceeds the local page limit.');
}

/** Callers requiring a complete list must not silently consume a partial prefix. */
export async function listMetricsForDefinition(session: TableauSession, definitionId: string): Promise<PulseExactMetric[]> {
  const inventory = await listMetricsInventory(session, definitionId);
  if (inventory.truncated) {
    if (inventory.conflictingMetricIds?.length) throw new PulseContractError(METRIC_CONFLICT);
    if (inventory.responseSizeExceeded) throw new TableauResponseSizeError();
    const diagnostic = inventory.diagnostic;
    if (diagnostic?.status !== undefined)
      throw new TableauError(diagnostic.message, diagnostic.status, diagnostic.detail ?? '', diagnostic.kind ?? 'http', diagnostic.providerCode);
    throw new PulseContractError(diagnostic?.message ?? 'Pulse metric inventory is incomplete.');
  }
  return inventory.metrics;
}

/**
 * Resolve the default metric created for a fresh definition.
 * Tableau creates it asynchronously (ledger A3), so poll briefly before giving up.
 */
export async function resolveDefaultMetricId(
  session: TableauSession,
  definitionId: string,
  attempts = 6,
): Promise<string | null> {
  let lastFailure: unknown;
  const scan: DefaultMetricScan = { inspected: new Map(), missingDetails: new Map() };
  const siteId = session.siteId;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(1200 * i);
    try {
      const metrics = await listMetricsForDefinition(session, definitionId);
      const id = await findDefaultMetric(session, metrics, definitionId, siteId, scan);
      if (id) return id;
      // A healthy list clears old failures except for missing details still awaiting a retry.
      lastFailure = [...scan.missingDetails.values()].at(-1);
    } catch (e) {
      const retryable = e instanceof TableauError && !(e instanceof PulseContractError) && !(e instanceof TableauResponseSizeError)
        && e.kind !== 'auth' && (e.kind === 'network' || [404, 408, 429].includes(e.status) || e.status >= 500);
      if (!retryable) throw e;
      lastFailure = e;
    }
  }
  if (lastFailure !== undefined) throw lastFailure;
  return null;
}

// Bound detail requests even when a large inventory omits every default flag.
const DEFAULT_METRIC_DETAILS_PER_POLL = 5;
interface DefaultMetricScan {
  inspected: Map<string, 'pending' | 'checked' | 'variant'>;
  missingDetails: Map<string, TableauError>;
}

function assertPublicationMetric(metric: PulseExactMetric, id: string, definitionId: string, siteId: string): void {
  if (!(metric.id || metric.metadata?.id) || metricIdentityConflict(metric, id, definitionId, siteId) ||
      (metric.is_default !== undefined && typeof metric.is_default !== 'boolean')) {
    throw new PulseContractError('Tableau did not return the requested metric identity.');
  }
}

async function findDefaultMetric(
  session: TableauSession,
  metrics: PulseExactMetric[],
  definitionId: string,
  siteId: string,
  { inspected, missingDetails }: DefaultMetricScan,
): Promise<string | null> {
  // Track all IDs before any detail read can interrupt this poll.
  const defaults = new Map<string, PulseExactMetric>();
  const unflagged = new Map<string, PulseExactMetric>();
  for (const metric of metrics) {
    const id = stringValue(metric.id ?? metric.metadata?.id);
    assertPublicationMetric(metric, id, definitionId, siteId);
    if (metric.is_default === false) {
      inspected.set(id, 'variant');
      continue;
    }
    if (!inspected.has(id)) inspected.set(id, 'pending');
    if (metric.is_default) defaults.set(id, metric);
    else unflagged.set(id, metric);
  }
  if (defaults.size > 1) {
    missingDetails.clear();
    return null;
  }
  const explicit = defaults.size === 1;
  const candidates = explicit ? defaults : unflagged;
  for (const id of missingDetails.keys()) if (!candidates.has(id)) missingDetails.delete(id);
  let reads = 0;
  let deferred = false;
  for (const [id, candidate] of candidates) {
    let timeframe = publicationTimeframe(candidate);
    if (timeframe === 'filtered' || (!explicit && candidates.size > 1 && timeframe === 'other')) {
      inspected.set(id, 'variant');
      missingDetails.delete(id);
      continue;
    }

    const state = inspected.get(id);
    if (!explicit && state !== 'pending') continue;
    let detail: PulseExactMetric | undefined;
    if (!explicit || timeframe === 'incomplete') {
      if (reads >= DEFAULT_METRIC_DETAILS_PER_POLL) {
        // Later list rows can still exclude a previously missing candidate.
        deferred = true;
        continue;
      }
      reads++;
      // Reinsert a repeated miss at the end so polling reports the latest provider diagnostic.
      missingDetails.delete(id);
      try {
        detail = await getPulseMetric(session, id);
      } catch (error) {
        // Only an explicit default can revisit a variant. A failed read cannot undo its exclusion.
        if (state === 'variant' || !(error instanceof TableauError) || error.kind !== 'http' || error.status !== 404) throw error;
        missingDetails.set(id, error);
        inspected.set(id, 'checked');
        continue;
      }
      assertPublicationMetric(detail, id, definitionId, siteId);
      timeframe = publicationTimeframe(candidate, detail);
      if (detail.is_default === false || timeframe === 'filtered') {
        inspected.set(id, 'variant');
        continue;
      }
    }
    const confirmed = candidate.is_default === true || detail?.is_default === true;
    if (timeframe === 'incomplete') {
      if (confirmed) throw new PulseContractError('Tableau did not provide the default metric timeframe.');
      inspected.set(id, 'checked');
      continue;
    }
    if (timeframe === 'other') {
      if (!confirmed && candidates.size > 1) {
        inspected.set(id, 'variant');
        continue;
      }
      throw new UnexpectedDefaultMetricError(
        'Tableau created the definition, but its initial metric is not month-to-date. Open it in Pulse to review its timeframe.',
      );
    }
    // A missing flag is usable only with fresh details for the sole ID seen throughout.
    if (confirmed || inspected.size === 1) return id;
    inspected.set(id, 'checked');
  }
  // Keep scan progress across the read limit, then refresh unresolved candidates.
  if (!deferred) {
    for (const [id, state] of inspected) if (state === 'checked') inspected.set(id, 'pending');
  }
  return null;
}

class UnexpectedDefaultMetricError extends Error {}

/** A successful HTTP read with an unusable provider contract cannot establish pending visibility. */
export class PulseContractError extends TableauError {
  constructor(message: string, body = '') { super(message, 502, body); }
}

// Publication creates an unfiltered metric. Neither response shape may hide a filter or a contradictory period.
function publicationTimeframe(...metrics: PulseExactMetric[]) {
  const fields = { granularity: '', range: '' };
  let complete = false;
  for (const spec of metrics.flatMap(metric => [metric.specification, metric.metric_specification])) {
    if (spec === undefined) continue;
    if (!isRecord(spec) || (spec.filters !== undefined && !Array.isArray(spec.filters)))
      throw new PulseContractError('Tableau returned an invalid metric specification.');
    if (Array.isArray(spec.filters) && spec.filters.length) return 'filtered';
    const period = spec.measurement_period;
    if (period === undefined) continue;
    if (!isRecord(period)) throw new PulseContractError('Tableau returned an invalid measurement period.');
    for (const key of ['granularity', 'range'] as const) {
      if (period[key] === undefined) continue;
      const value = stringValue(period[key]);
      if (!value || (fields[key] && fields[key] !== value))
        throw new PulseContractError('Tableau returned invalid or conflicting metric timeframes.');
      fields[key] = value;
    }
    if (period.granularity !== undefined && period.range !== undefined) complete = true;
  }
  if (!complete) return 'incomplete';
  return fields.granularity === 'GRANULARITY_BY_MONTH' && fields.range === 'RANGE_CURRENT_PARTIAL'
    ? 'month-to-date' : 'other';
}

export interface ForkResult {
  metricId: string | null;
  created: boolean;
  raw: unknown;
}

/**
 * Create an exact metric through the one pinned Pulse get-or-create envelope.
 */
export async function getOrCreatePulseMetric(
  session: TableauSession,
  input: { definitionId: string; specification: Record<string, unknown> },
): Promise<ForkResult & { metricApiName?: string }> {
  const body = {
    definition_id: input.definitionId,
    specification: input.specification,
  };
  const data = await withTableauOperation('get_or_create', () => postJson<any>(session, `${PULSE}/metrics:getOrCreate`, body, {
    accept: 'application/vnd.tableau.metricqueryservice.v1.GetOrCreateMetricResponse+json',
    contentType: 'application/vnd.tableau.metricqueryservice.v1.GetOrCreateMetricRequest+json',
    timeoutMs: TABLEAU_MUTATION_TIMEOUT_MS,
  }));
  const created = requireMetricCreatedFlag(data);
  const metricId = data?.metric?.metadata?.id ?? data?.metric?.id ?? null;
  logTableauEvent({ event: 'tableau.get_or_create', metricId, isMetricCreated: created });
  return {
    metricId,
    metricApiName: data?.metric?.metadata?.name ?? data?.metric?.name,
    created,
    raw: data,
  };
}

export const getOrCreateDimensionalMetric = getOrCreatePulseMetric;

export async function forkMetricToTimeframe(
  session: TableauSession,
  input: { definitionId: string; specification: Record<string, unknown> },
): Promise<ForkResult & { metricApiName?: string }> {
  return getOrCreatePulseMetric(session, input);
}

function requireMetricCreatedFlag(data: unknown): boolean {
  const value = data && typeof data === 'object'
    ? (data as Record<string, unknown>).is_metric_created
    : undefined;
  if (typeof value !== 'boolean') {
    throw new TableauError(
      'Pulse get-or-create response requires a Boolean is_metric_created field',
      502,
      '',
    );
  }
  return value;
}

export async function queryPulseDimensionValues(
  session: TableauSession,
  input: {
    datasourceLuid: string;
    fieldName: string;
    rowLimit: number;
    /** Optional server-side substring (contains) filter for search-required mode. */
    contains?: string;
    /** Optional explicit value set filter, used to validate selected values. */
    matchValues?: string[];
  },
): Promise<Array<[string | null]>> {
  const filters = buildValueFilters(input.fieldName, input);
  const data = await postJson<{ data?: unknown[]; error?: unknown }>(
    session,
    '/api/v1/vizql-data-service/query-datasource',
    {
      datasource: { datasourceLuid: input.datasourceLuid },
      query: {
        fields: [{ fieldCaption: input.fieldName, sortPriority: 1, sortDirection: 'ASC' }],
        ...(filters ? { filters } : {}),
      },
      options: {
        disaggregate: false,
        interpretFieldCaptionsAsFieldNames: true,
        returnFormat: 'ARRAYS',
        rowLimit: input.rowLimit,
        returnServerSentEvents: false,
      },
    },
    { timeoutMs: 30_000 },
  );
  if (hasVdsError(data?.error)) {
    throw new TableauError('VDS distinct-value query returned an error', 502, JSON.stringify(data.error).slice(0, 500));
  }
  if (!Array.isArray(data?.data)) {
    throw new TableauError('VDS distinct-value query returned no data array', 502, JSON.stringify(data?.error ?? '').slice(0, 500));
  }
  const invalidRow = data.data.findIndex((row) => (
    !Array.isArray(row)
    || row.length !== 1
    || (typeof row[0] !== 'string' && row[0] !== null)
  ));
  if (invalidRow >= 0) {
    throw new TableauError(
      'VDS distinct-value query returned an unsupported row shape',
      502,
      boundedJson(data.data[invalidRow]),
    );
  }
  return data.data as Array<[string | null]>;
}

function buildValueFilters(
  fieldName: string,
  input: { contains?: string; matchValues?: string[] },
): Array<Record<string, unknown>> | undefined {
  const field = { fieldCaption: fieldName };
  if (input.matchValues && input.matchValues.length > 0) {
    return [{ field, filterType: 'SET', values: input.matchValues, exclude: false }];
  }
  if (input.contains) {
    return [{ field, filterType: 'MATCH', contains: input.contains, exclude: false }];
  }
  return undefined;
}

export async function queryPulseDimensionDistinctCount(
  session: TableauSession,
  input: { datasourceLuid: string; fieldName: string },
): Promise<number> {
  const data = await postJson<{ data?: unknown[]; error?: unknown }>(
    session,
    '/api/v1/vizql-data-service/query-datasource',
    {
      datasource: { datasourceLuid: input.datasourceLuid },
      query: {
        fields: [{ fieldCaption: input.fieldName, function: 'COUNTD' }],
      },
      options: {
        disaggregate: false,
        interpretFieldCaptionsAsFieldNames: true,
        returnFormat: 'ARRAYS',
        returnServerSentEvents: false,
      },
    },
    { timeoutMs: 30_000 },
  );
  if (hasVdsError(data?.error)) {
    throw new TableauError('VDS distinct-count query returned an error', 502, JSON.stringify(data.error).slice(0, 500));
  }
  const rows = data?.data;
  const cell = Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0]) && rows[0].length === 1
    ? rows[0][0]
    : undefined;
  const count = typeof cell === 'number' ? cell : typeof cell === 'string' ? Number(cell) : NaN;
  if (!Number.isFinite(count) || count < 0) {
    throw new TableauError(
      'VDS distinct-count query returned an unsupported result shape',
      502,
      boundedJson(rows),
    );
  }
  return Math.trunc(count);
}

function hasVdsError(error: unknown): boolean {
  if (error === null || error === undefined || error === '') return false;
  if (Array.isArray(error)) return error.length > 0;
  if (typeof error === 'object') return Object.keys(error as Record<string, unknown>).length > 0;
  return true;
}

// -- subscriptions ------------------------------------------------------------

export type PulseFollowerType = 'USER' | 'GROUP' | 'UNKNOWN';

export interface SubscriptionRecord {
  metricId?: string;
  id?: string;
  follower: {
    id: string;
    type: PulseFollowerType;
    name?: string;
  };
}

// Limits count Tableau rows. Keep competing claims together until all pages
// for one metric can be reconciled.
type SubscriptionRow = SubscriptionRecord & { otherClaims?: SubscriptionRecord[] };

// A rejected page can disprove a known relationship but cannot confirm one.
export class SubscriptionPageError extends PulseContractError {
  constructor(message: string, readonly claims: SubscriptionRow[]) { super(message); }
}

export function normalizeSubscriptionEnvelope(data: unknown, expectedMetricId?: string): SubscriptionRow[] {
  const records = subscriptionRows(data);
  if (records instanceof PulseContractError) throw records;
  const rows: SubscriptionRow[] = [];
  let diagnostic: string | undefined;
  for (const [index, record] of records.entries()) {
    try {
      const [first, ...otherClaims] = normalizeSubscriptionRecord(record, index, expectedMetricId);
      rows.push(otherClaims.length ? { ...first!, otherClaims } : first!);
    } catch (error) {
      if (!(error instanceof PulseContractError)) throw error;
      diagnostic ??= error.message;
      if (!isRecord(record)) continue;
      for (const metricId of new Set(subscriptionMetricIds(record).map(stringValue))) {
        if (!metricId) continue;
        for (const id of subscriptionIdentifiers(record)) {
          if (id) rows.push({ metricId, id, follower: { id: '', type: 'UNKNOWN' } });
        }
      }
    }
  }
  if (diagnostic) throw new SubscriptionPageError(diagnostic, rows);
  return rows;
}

/** A write response can confirm individual recipients even when another row is unusable. */
function subscriptionConfirmations(data: unknown, metricId: string): { records: SubscriptionRecord[]; diagnostic?: string } {
  const rows = subscriptionRows(data);
  if (rows instanceof PulseContractError) return { records: [], diagnostic: rows.message };
  const records: SubscriptionRecord[] = [];
  const rejectedIds = new Set<string>();
  let diagnostic: string | undefined;
  for (const [index, row] of rows.entries()) {
    try {
      records.push(...normalizeSubscriptionRecord(row, index, metricId));
    } catch (error) {
      if (!(error instanceof PulseContractError)) throw error;
      diagnostic ??= error.message;
      // A malformed row still contradicts a confirmation for the same subscription.
      if (isRecord(row)) for (const id of subscriptionIdentifiers(row)) rejectedIds.add(id);
    }
  }
  const trusted = records.filter(row => !row.id || !rejectedIds.has(row.id));
  return { records: reconcileSubscriptionFollowers(trusted), diagnostic };
}

export interface SubscriptionPage { subscriptions: SubscriptionRow[]; nextPageToken: string | null }
export async function listSubscriptionPage(session: TableauSession, input: { metricId?: string; userId?: string; pageToken?: string }): Promise<SubscriptionPage> {
  const query = new URLSearchParams({ page_size: '100' });
  if (input.metricId) query.set('metric_id', input.metricId);
  if (input.userId) query.set('user_id', input.userId);
  if (input.pageToken) query.set('page_token', input.pageToken);
  const data = await withTableauOperation('subscriptions', () => getJson<unknown>(session, `${PULSE}/subscriptions?${query}`));
  const subscriptions = normalizeSubscriptionEnvelope(data, input.metricId);
  const next = isRecord(data) ? data.next_page_token : undefined;
  if (next !== undefined && next !== '' && (typeof next !== 'string' || !next.trim()))
    throw new SubscriptionPageError('Pulse follower inventory has an invalid continuation.', subscriptions);
  if (!input.metricId && subscriptions.some(record => !record.metricId))
    throw new SubscriptionPageError('Site subscriptions require metric identifiers.', subscriptions);
  return { subscriptions, nextPageToken: typeof next === 'string' && next ? next : null };
}

export class SubscriptionInventoryLimitError extends TableauError {
  constructor(limit: 'record' | 'page') {
    super(`Pulse follower inventory is partial at the local ${limit} limit.`, 502);
  }
}

export async function listSubscriptionsForMetric(session: TableauSession, metricId: string): Promise<SubscriptionRecord[]> {
  const subscriptions: SubscriptionRecord[] = [], tokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await listSubscriptionPage(session, { metricId, pageToken });
    if (subscriptions.length + result.subscriptions.length > 2000) throw new SubscriptionInventoryLimitError('record');
    subscriptions.push(...result.subscriptions);
    logTableauEvent({ event: 'tableau.subscriptions_page', metricId, page: page + 1, recordCount: result.subscriptions.length, hasNextPage: Boolean(result.nextPageToken) });
    if (!result.nextPageToken) return reconcileSubscriptionFollowers(subscriptions);
    if (tokens.has(result.nextPageToken) || !result.subscriptions.length) throw new PulseContractError('Pulse follower inventory has an invalid continuation.');
    if (subscriptions.length >= 2000) throw new SubscriptionInventoryLimitError('record');
    tokens.add(result.nextPageToken); pageToken = result.nextPageToken;
  }
  throw new SubscriptionInventoryLimitError('page');
}

export interface SubscriptionWriteTarget {
  metricId: string;
  targetId: string;
  targetType: 'USER' | 'GROUP';
}
export interface SubscriptionWriteResult {
  sent?: boolean;
  throttle?: import('@pulse-metric-studio/shared').TableauThrottleMetadata;
  metricId: string;
  targetId: string;
  targetType?: 'USER' | 'GROUP';
  ok: boolean;
  alreadyExists: boolean;
  unknown?: boolean;
  error?: string;
}
export class SubscriptionBatchInterrupted extends TableauError {
  readonly throttle?: import('@pulse-metric-studio/shared').TableauThrottleMetadata;
  readonly failed: { metricId: string; targetId: string };
  /** The job stopped during submission or while confirming a submitted write. */
  readonly stoppedBy: TableauMutationStoppedError | undefined;
  constructor(
    cause: TableauError,
    public readonly completed: SubscriptionWriteResult[],
    failed: { metricId: string; targetId: string },
    public readonly failedTargets: SubscriptionWriteTarget[] = [],
    public readonly phase: 'submission' | 'confirmation' = 'submission',
  ) {
    super(cause.message, cause.status, cause.bodySnippet, cause.kind, cause.providerCode, cause.providerInfo, cause.sent);
    this.stoppedBy = cause instanceof TableauMutationStoppedError ? cause : undefined;
    if ('throttle' in cause) this.throttle = (cause as TableauError & { throttle: import('@pulse-metric-studio/shared').TableauThrottleMetadata }).throttle;
    this.failed = failed;
  }
}

/** Local request-size bound, not a claimed Tableau provider limit. */
export const SUBSCRIPTION_REQUEST_LIMIT = 200;
export async function batchCreateSubscriptions(session: TableauSession, items: SubscriptionWriteTarget[]): Promise<SubscriptionWriteResult[]> {
  const results: SubscriptionWriteResult[] = [];
  const pacer = new TableauMutationPacer();
  let reported = 0;
  const report = () => { tableauMutationProgress.completed(results.length - reported); reported = results.length; };
  const byMetric = new Map<string, SubscriptionWriteTarget[]>();
  for (const item of items) {
    const group = byMetric.get(item.metricId) ?? [];
    if (!group.some((entry) => entry.targetType === item.targetType && entry.targetId === item.targetId)) group.push(item);
    byMetric.set(item.metricId, group);
  }
  for (const [metricId, recipients] of byMetric) {
    for (let offset = 0; offset < recipients.length; offset += SUBSCRIPTION_REQUEST_LIMIT) {
      report();
      const batch = recipients.slice(offset, offset + SUBSCRIPTION_REQUEST_LIMIT);
      let records: SubscriptionRecord[];
      let confirmationDiagnostic: string | undefined;
      let alreadyExists = false;
      try {
        const data = await pacer.send(() => postJson<unknown>(session, `${PULSE}/subscriptions:batchCreate`, {
          metric_id: metricId,
          followers: batch.map((item) => item.targetType === 'GROUP' ? { group_id: item.targetId } : { user_id: item.targetId }),
        }, {
          contentType: 'application/vnd.tableau.pulse.subscriptionservice.v1.BatchCreateSubscriptionsRequest+json',
          accept: 'application/vnd.tableau.pulse.subscriptionservice.v1.BatchCreateSubscriptionsResponse+json',
          timeoutMs: TABLEAU_MUTATION_TIMEOUT_MS,
        }));
        ({ records, diagnostic: confirmationDiagnostic } = subscriptionConfirmations(data, metricId));
      } catch (error) {
        if (error instanceof TableauError && error.status === 429) throw new SubscriptionBatchInterrupted(error, results, batch[0]!, batch);
        if (!(error instanceof TableauError) || error.kind === 'auth' || error.kind === 'network' || error.status >= 500) {
          const cause = error instanceof TableauError ? error : new TableauError('Subscription batch outcome is unknown.', 502);
          throw new SubscriptionBatchInterrupted(cause, results, batch[0]!, batch);
        }
        if (isAlreadyFollowedError(error) && batch.length === 1) {
          results.push({ ...batch[0]!, ok: true, alreadyExists: true });
          continue;
        }
        if (error.status === 409) {
          // A conflict says nothing about the other submitted identities. Read evidence, never replay writes.
          try { records = await listSubscriptionsForMetric(session, metricId); alreadyExists = true; }
          catch (verificationError) {
            if (verificationError instanceof TableauError && (verificationError.kind === 'auth' || verificationError.status === 429 || verificationError.sent === false))
              throw new SubscriptionBatchInterrupted(verificationError, results, batch[0]!, batch, 'confirmation');
            records = [];
          }
        } else {
          results.push(...batch.map((item) => ({ ...item, ok: false, alreadyExists: false, error: pulseOperationErrorMessage(error, 'follow', [session.token]) })));
          continue;
        }
      }
      const identities = new Set(records.map((record) => `${record.follower.type}\u0000${record.follower.id}`));
      for (const item of batch) {
        const confirmed = identities.has(`${item.targetType}\u0000${item.targetId}`);
        results.push({ ...item, ok: confirmed, alreadyExists: confirmed && alreadyExists,
          ...(!confirmed ? { unknown: true, error: [confirmationDiagnostic, 'Tableau did not confirm this submitted recipient. Check follow state before retrying.'].filter(Boolean).join(' ') } : {}),
        });
      }
    }
  }
  report();
  return results;
}

export async function batchCreateGroupSubscriptions(session: TableauSession, items: Array<{ metricId: string; groupId: string }>): Promise<SubscriptionWriteResult[]> {
  return (await batchCreateSubscriptions(session, items.map((item) => ({ metricId: item.metricId, targetId: item.groupId, targetType: 'GROUP' })))).map(({ targetType: _type, ...result }) => result);
}
export async function batchCreateUserSubscriptions(session: TableauSession, items: Array<{ metricId: string; userId: string }>): Promise<SubscriptionWriteResult[]> {
  return (await batchCreateSubscriptions(session, items.map((item) => ({ metricId: item.metricId, targetId: item.userId, targetType: 'USER' })))).map(({ targetType: _type, ...result }) => result);
}

function isAlreadyFollowedError(error: unknown): boolean {
  if (!(error instanceof TableauError) || error.status !== 409) return false;
  return /subscription\s+already\s+exists\s+for\s+this\s+follower/i.test(error.bodySnippet);
}

export async function deleteSubscription(session: TableauSession, subscriptionId: string): Promise<void> {
  await deleteReq(session, `${PULSE}/subscriptions/${encodeURIComponent(subscriptionId)}`);
}

/**
 * Local bound on metric IDs per follower-count GET; it is not a documented Tableau limit.
 * The IDs travel in the query string, and 100 UUIDs with separators keep the request
 * line near 4 KB, comfortably inside the 8 KB request-line ceilings common to proxies.
 */
export const FOLLOWER_COUNT_BATCH_LIMIT = 100;

/**
 * Extra sends allowed per original batch while halving a rejected batch.
 * Isolating one rejected ID in a full batch costs two sends per halving level,
 * 2 * ceil(log2(100)) = 14, so one stale ID never costs its neighbours their counts.
 * The budget is fixed so several rejected IDs cannot multiply requests; metrics
 * still unresolved when it runs out keep the rejection as their diagnostic.
 */
export const FOLLOWER_COUNT_SPLIT_SENDS_PER_BATCH = 14;

/** Statuses where the batch itself, not the service, was refused, so smaller batches can succeed. */
const SPLITTABLE_FOLLOWER_COUNT_STATUSES = new Set([400, 414]);

export interface FollowerCountBatchResult {
  countsByMetricId: Record<string, number>;
  errorsByMetricId: Record<string, PulseProviderDiagnostic>;
}

export function normalizeFollowerCountEnvelope(data: unknown): Record<string, number> {
  if (!isRecord(data)) throw unsupportedContract('follower-count', data);
  const candidate = Object.hasOwn(data, 'follower_counts')
    ? data.follower_counts
    : Object.hasOwn(data, 'counts')
      ? data.counts
      : undefined;
  if (!Array.isArray(candidate)) throw unsupportedContract('follower-count', data);
  const counts: Record<string, number> = {};
  for (const [index, entry] of candidate.entries()) {
    if (!isRecord(entry)) throw unsupportedContract(`follower-count record ${index}`, entry);
    const metricId = stringValue(entry.metric_id ?? entry.metricId ?? entry.id);
    const rawCount = entry.follower_count ?? entry.followerCount ?? entry.count;
    const count = typeof rawCount === 'number' ? rawCount : Number.NaN;
    if (!metricId || !Number.isInteger(count) || count < 0) {
      throw unsupportedContract(`follower-count record ${index}`, entry);
    }
    counts[metricId] = count;
  }
  return counts;
}

export async function batchGetFollowerCounts(
  session: TableauSession,
  metricIds: string[],
): Promise<FollowerCountBatchResult> {
  const uniqueMetricIds = [...new Set(metricIds.map((metricId) => String(metricId).trim()).filter(Boolean))];
  const result: FollowerCountBatchResult = { countsByMetricId: {}, errorsByMetricId: {} };
  const settle = (batch: string[], outcome: unknown) => {
    if (!(outcome instanceof Error)) {
      const counts = outcome as Record<string, number>;
      for (const metricId of batch) {
        if (Object.hasOwn(counts, metricId)) result.countsByMetricId[metricId] = counts[metricId]!;
        else result.errorsByMetricId[metricId] = {
          message: 'Tableau omitted this metric from the follower-count response.',
        };
      }
      return;
    }
    const diagnostic = boundedProviderDiagnostic(outcome);
    for (const metricId of batch) result.errorsByMetricId[metricId] = diagnostic;
  };
  for (let index = 0; index < uniqueMetricIds.length; index += FOLLOWER_COUNT_BATCH_LIMIT) {
    const batch = uniqueMetricIds.slice(index, index + FOLLOWER_COUNT_BATCH_LIMIT);
    // Breadth-first halving spends the fixed budget evenly across rejected groups.
    const queue: Array<{ batch: string[]; depth: number }> = [{ batch, depth: 0 }];
    let splitSends = 0;
    while (queue.length) {
      const next = queue.shift()!;
      const outcome = await sendFollowerCountBatch(session, next.batch, next.depth);
      const splittable = outcome instanceof TableauError && SPLITTABLE_FOLLOWER_COUNT_STATUSES.has(outcome.status) && next.batch.length > 1;
      if (!splittable || splitSends >= FOLLOWER_COUNT_SPLIT_SENDS_PER_BATCH) { settle(next.batch, outcome); continue; }
      const middle = Math.ceil(next.batch.length / 2);
      for (const half of [next.batch.slice(0, middle), next.batch.slice(middle)]) {
        if (splitSends < FOLLOWER_COUNT_SPLIT_SENDS_PER_BATCH) { splitSends++; queue.push({ batch: half, depth: next.depth + 1 }); }
        else settle(half, outcome);
      }
    }
  }
  return result;
}

/** One provider send. Returns counts, or the recoverable error; authentication failures always throw. */
async function sendFollowerCountBatch(session: TableauSession, batch: string[], splitDepth: number): Promise<Record<string, number> | Error> {
  let data: unknown;
  try {
    const query = new URLSearchParams({ metric_ids: batch.join(',') });
    data = await getJson<unknown>(session,
      `${PULSE}/subscriptions:batchGetMetricFollowerCounts?${query}`,
      'application/vnd.tableau.pulse.subscriptionservice.v1.BatchGetMetricFollowerCountsResponse+json');
  } catch (error) {
    const providerError = error instanceof TableauError ? error : undefined;
    logTableauEvent({
      event: 'tableau.follower_counts', batchSize: batch.length, splitDepth,
      status: providerError && providerError.status >= 100 ? providerError.status : null,
      ...(providerError?.providerCode ? { providerCode: providerError.providerCode } : {}),
    });
    if (providerError?.kind === 'auth') throw error;
    return error instanceof Error ? error : new Error(String(error));
  }
  logTableauEvent({ event: 'tableau.follower_counts', batchSize: batch.length, status: 200, splitDepth });
  try { return normalizeFollowerCountEnvelope(data); }
  catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

export async function getTableauUserName(session: TableauSession, userId: string): Promise<string | null> {
  const data = await getJson<unknown>(
    session,
    `/api/${session.apiVersion}/sites/${encodeURIComponent(session.siteId)}/users/${encodeURIComponent(userId)}`,
  );
  if (!isRecord(data) || !isRecord(data.user)) throw unsupportedContract('user detail', data);
  const name = stringValue(data.user.name ?? data.user.fullName);
  if (!name) throw unsupportedContract('user detail', data);
  return name;
}

const GROUP_LIST_PAGE_SIZE = 1000;
const USER_LIST_PAGE_SIZE = 1000;

/**
 * List every group on the current site (paginated). Tableau REST has no "query
 * single group by id" endpoint - a `GET .../groups/{id}` returns 405 - so
 * callers that need a name-by-id lookup build an id->name map from this listing
 * once. There is no server-side name filter: REST API 3.27 rejects the `has`
 * operator on the `name` key (400065), so the follow-target picker filters the
 * full inventory locally instead.
 */
export async function listTableauGroups(
  session: TableauSession,
): Promise<Array<{ id: string; name: string }>> {
  return listTableauDirectory(session, 'group', GROUP_LIST_PAGE_SIZE);
}

/**
 * List every site user as a follow target (paginated until the directory is
 * exhausted - a short page or a past-end error). There is no page cap: the whole
 * directory is always returned so the picker can offer every user. There is no
 * server-side name filter - REST API 3.27 rejects `name:has:` (400065) - so the
 * picker filters the full inventory locally.
 */
export async function listTableauUsers(
  session: TableauSession,
  opts: { pageSize?: number } = {},
): Promise<Array<{ id: string; name: string }>> {
  const pageSize = Math.max(1, Math.trunc(opts.pageSize ?? USER_LIST_PAGE_SIZE));
  return listTableauDirectory(session, 'user', pageSize);
}

async function listTableauDirectory(
  session: TableauSession,
  kind: 'group' | 'user',
  pageSize: number,
): Promise<Array<{ id: string; name: string }>> {
  const plural = kind + 's';
  const entries: Array<{ id: string; name: string }> = [];
  let pageNumber = 1;
  for (;;) {
    let data: unknown;
    try {
      data = await getJson<unknown>(
        session,
        apiPath(session, `/sites/${encodeURIComponent(session.siteId)}/${plural}?pageSize=${pageSize}&pageNumber=${pageNumber}`),
      );
    } catch (error) {
      if (isPastEndError(error)) break;
      throw error;
    }
    const records = restCollectionRecords(data, plural, kind);
    for (const record of records) {
      const id = stringValue(record.id ?? record.luid);
      const name = stringValue(kind === 'user' ? record.fullName ?? record.name : record.name);
      if (id && name) entries.push({ id, name });
      else if (kind === 'group') throw unsupportedContract('group directory record', record);
    }
    if (records.length < pageSize) break; // short page: the directory is exhausted
    pageNumber++;
  }
  return entries;
}

/** Read `{ [plural]: { [singular]: [...] } }` or the flat `{ [singular]: [...] }` REST envelope. */
function restCollectionRecords(data: unknown, plural: string, singular: string): Record<string, unknown>[] {
  if (!isRecord(data)) throw unsupportedContract(`${plural} listing`, data);
  let raw: unknown;
  if (Object.hasOwn(data, plural)) {
    const container = data[plural];
    raw = isRecord(container) ? container[singular] : container;
  } else if (Object.hasOwn(data, singular)) {
    raw = data[singular];
  } else {
    throw unsupportedContract(`${plural} listing`, data);
  }
  if (raw == null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((value, index) => {
    if (!isRecord(value)) throw unsupportedContract(`${singular} record ${index}`, value);
    return value;
  });
}

function subscriptionRows(data: unknown): unknown[] | PulseContractError {
  if (Array.isArray(data)) return data;
  if (!isRecord(data)) return unsupportedContract('subscription', data);
  if (Object.hasOwn(data, 'subscriptions')) {
    const subscriptions = data.subscriptions;
    if (Array.isArray(subscriptions)) return subscriptions;
    if (isRecord(subscriptions) && Object.hasOwn(subscriptions, 'subscription')) {
      return subscriptionLeaf(subscriptions.subscription, 'subscriptions.subscription');
    }
    return unsupportedContract('subscriptions', subscriptions);
  }
  if (Object.hasOwn(data, 'subscription')) return subscriptionLeaf(data.subscription, 'subscription');
  return unsupportedContract('subscription', data);
}

function subscriptionLeaf(value: unknown, label: string): unknown[] | PulseContractError {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) return [value];
  return unsupportedContract(label, value);
}

// Preserve one result per Tableau row so applying a scan limit cannot split
// related claims or promote a later row into an earlier duplicate's slot.
export function reconcileSubscriptionRows(rows: SubscriptionRow[]): SubscriptionRow[] {
  const first = new Map<string, SubscriptionRecord['follower']>();
  const disputed = new Set<string>();
  for (const { id, follower, otherClaims } of rows) {
    // Extra claims only exist when a single row contradicts itself.
    for (const claim of otherClaims ?? []) if (claim.id) disputed.add(claim.id);
    if (!id) continue;
    const prior = first.get(id);
    if (!prior) first.set(id, follower);
    else if (prior.id !== follower.id || prior.type !== follower.type) disputed.add(id);
  }
  return rows.map(row => row.id && disputed.has(row.id)
    ? { ...row, follower: { id: row.follower.id, type: 'UNKNOWN' } }
    : row);
}

// Mutations need every disputed recipient and only one DELETE per confirmed ID.
function reconcileSubscriptionFollowers(rows: SubscriptionRow[]): SubscriptionRecord[] {
  const seen = new Set<string>();
  return reconcileSubscriptionRows(rows).flatMap(({ otherClaims, ...row }) => {
    if (otherClaims) return [row, ...otherClaims];
    if (row.id && row.follower.type !== 'UNKNOWN') {
      if (seen.has(row.id)) return [];
      seen.add(row.id);
    }
    return [row];
  });
}

function subscriptionIdentifiers(record: Record<string, unknown>): Set<string> {
  const subscriptionIds = new Set(
    [record.id, record.subscription_id, firstRecord(record.subscription)?.id]
      .filter(value => value != null).map(stringValue),
  );
  if (!subscriptionIds.size && record.subscriber_id && record.follower) subscriptionIds.add(stringValue(record.subscriber_id));
  return subscriptionIds;
}

function subscriptionMetricIds(record: Record<string, unknown>): unknown[] {
  const metric = firstRecord(record.metric);
  return [record.metric_id, firstRecord(record.subscription)?.metric_id, metric?.id, firstRecord(metric?.metadata)?.id];
}

function normalizeSubscriptionRecord(record: unknown, index: number, expectedMetricId?: string): SubscriptionRecord[] {
  if (!isRecord(record)) throw unsupportedContract(`subscription record ${index}`, record);
  const nestedSubscription = isRecord(record.subscription) ? record.subscription : undefined;
  const followers = subscriptionFollowers(record, nestedSubscription, index);
  const subscriptionIds = subscriptionIdentifiers(record);
  const ids = subscriptionMetricIds(record);
  const metricId = expectedMetricId ?? stringValue(ids.find(value => value !== undefined));
  if (ids.some(value => value !== undefined && (!metricId || stringValue(value) !== metricId))) {
    throw new PulseContractError('Pulse subscription has conflicting or invalid metric identity.');
  }
  const [id] = subscriptionIds;
  const identity = metricId ? { metricId } : {};
  if (subscriptionIds.size > 1 || subscriptionIds.has('')) {
    // Each claimed ID can collide with another row on a later page.
    return [...subscriptionIds].flatMap(id => followers.map(follower => ({
      ...identity, id, follower: { id: follower.id, type: 'UNKNOWN' as const },
    })));
  }
  return followers.map(follower => ({ ...identity, ...(id ? { id } : {}), follower }));
}

// Retain each disputed ID as unknown so an unrelated recipient remains usable.
function subscriptionFollowers(
  record: Record<string, unknown>,
  subscription: Record<string, unknown> | undefined,
  index: number,
): SubscriptionRecord['follower'][] {
  const types = new Set<string>();
  const unboundTypes = new Set<string>();
  const ids = new Set<string>();
  let name = '';
  const addIds = (type: PulseFollowerType | undefined, ...values: unknown[]) => {
    const provided = values.filter(value => value != null);
    for (const value of provided) ids.add(stringValue(value));
    if (provided.length && type) types.add(type);
    return provided.length > 0;
  };
  const envelopes = [record.follower, subscription?.follower, record.subscriber, record.subject];
  for (const follower of [
    ...envelopes, record.user, record.group,
    hasDirectFollowerIdentity(record) ? record : undefined,
  ]) {
    if (!isRecord(follower)) continue;
    const user = firstRecord(follower.user);
    const group = firstRecord(follower.group);
    const hasUser = addIds('USER', follower.user_id, follower.userId, user?.id, user?.luid);
    const hasGroup = addIds('GROUP', follower.group_id, follower.groupId, group?.id, group?.luid);
    // The outer id belongs to the subscription itself.
    const hasGeneric = addIds(undefined, follower.follower_id, follower.followerId, follower !== record ? follower.id : undefined, follower.luid);
    const bound = hasUser || hasGroup || hasGeneric;
    // Follower envelopes can contradict a typed ID elsewhere in this row.
    // A sibling user or group without its own ID provides no evidence.
    if (!bound && !envelopes.includes(follower)) continue;
    if (follower === record.user) types.add('USER');
    if (follower === record.group) types.add('GROUP');
    for (const subject of [follower, user, group]) {
      if (!subject || (subject !== follower && subject.id == null && subject.luid == null)) continue;
      for (const value of [subject.type, subject.subjectType, subject.kind]) {
        if (value != null) (bound ? types : unboundTypes).add(stringValue(value).toUpperCase());
      }
      if (bound) name ||= stringValue(subject.name ?? subject.fullName);
    }
  }
  const malformed = ids.delete('');
  if (!ids.size) throw unsupportedContract(`subscription follower ${index}`, record);
  if (malformed || ids.size > 1) return Array.from(ids, id => ({ id, type: 'UNKNOWN' }));
  const [id] = ids;
  if (types.size) for (const type of unboundTypes) types.add(type);
  const [kind] = types;
  const type = types.size === 1 && (kind === 'USER' || kind === 'GROUP') ? kind : 'UNKNOWN';
  return [{ id, type, ...(name ? { name } : {}) }];
}

function firstRecord(...values: unknown[]): Record<string, unknown> | undefined {
  return values.find(isRecord);
}

function hasDirectFollowerIdentity(record: Record<string, unknown>): boolean {
  return [
    'follower_id',
    'followerId',
    'user_id',
    'userId',
    'group_id',
    'groupId',
  ].some((key) => record[key] != null || (Object.hasOwn(record, key) && record.luid != null));
}

function unsupportedContract(label: string, data: unknown): PulseContractError {
  return new PulseContractError(
    `Unsupported Pulse ${label} response shape`,
    boundedJson(data),
  );
}

function boundedJson(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 800);
  } catch {
    return String(value).slice(0, 800);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// -- deletes ------------------------------------------------------------------

export async function deleteMetric(session: TableauSession, metricId: string): Promise<void> {
  await deleteReq(session, `${PULSE}/metrics/${encodeURIComponent(metricId)}`);
}

export async function deleteDefinition(session: TableauSession, definitionId: string): Promise<void> {
  await deleteReq(session, `${PULSE}/definitions/${encodeURIComponent(definitionId)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
