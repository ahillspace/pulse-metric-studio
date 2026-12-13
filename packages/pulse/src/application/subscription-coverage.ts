import { getSessionContext, isSessionCurrent, TableauError, type TableauSession } from '@pulse-metric-studio/core';
import { PULSE_FOLLOW_DETAIL_BATCH_LIMIT } from '@pulse-metric-studio/shared';
import { PulseContractError, SubscriptionPageError, reconcileSubscriptionRows, type FollowerCountBatchResult, type SubscriptionRecord } from '../pulse/pulse-client.js';
import type { SubscriptionDependencies } from './registry-dependencies.js';
import { getInventoryView } from './inventory-snapshots.js';
import { PulseApplicationError } from './errors.js';
import { mapWithConcurrency } from './registry-collections.js';

/**
 * Subscription calls one follow-detail request may send: one discovery page plus two pages for each metric
 * in a full client batch. It is derived from the shared batch bound so the client and server always agree and
 * a full batch completes in one request. It is a local work bound, not a Tableau limit; larger demands stop
 * with an explicit Load more instead of growing the request.
 */
export const SUBSCRIPTION_CALLS_PER_REQUEST = 1 + 2 * PULSE_FOLLOW_DETAIL_BATCH_LIMIT;
/**
 * Targeted subscription reads in flight for one request. Small and fixed so one batch cannot crowd out other
 * Tableau work; the client runs only a few detail requests at once and the shared request gate caps the total.
 */
export const SUBSCRIPTION_READ_CONCURRENCY = 5;

interface TargetCoverage { records: SubscriptionRecord[]; overflow?: SubscriptionRecord[]; complete: boolean; token?: string; seen: Set<string>; pages: number; scanned: number; version: number; demanded: boolean; terminal?: boolean; pending?: Promise<void>; error?: unknown }
interface ViewCoverage {
  scope: 'site' | 'user'; metricIds: Set<string>; siteEligible: Set<string>; site: TargetCoverage; discovered: boolean; discovery?: Promise<void>;
  targeted: Map<string, TargetCoverage>; invalidated: Set<string>;
}
interface CoverageStore {
  owner: ReturnType<typeof getSessionContext>;
  coordinates: string;
  views: Map<string, ViewCoverage>;
  counts: Map<string, { value?: number; sequence: number; readers: number }>;
}
let countReadSequence = 0;
const stores = new WeakMap<TableauSession, Map<object, CoverageStore>>();
/** A count that started before a mutation or refresh cannot replace the newer observation. */
const epochs = new WeakMap<TableauSession, Map<string, number>>();
function fresh(): TargetCoverage { return { records: [], complete: false, seen: new Set(), pages: 0, scanned: 0, version: 0, demanded: false }; }
function stopAtLimit(target: TargetCoverage): void {
  target.terminal = true;
  target.error = new Error('Follower list stopped at the local safety limit. Showing the followers found so far.');
}
function discardSubscriptionEvidence(view: ViewCoverage, id: string): void {
  view.invalidated.add(id);
  const target = view.targeted.get(id);
  if (target) target.version++;
  view.targeted.delete(id);
}

function coverageStore(session: TableauSession, dependencies: SubscriptionDependencies): CoverageStore {
  const owner = getSessionContext(session), coordinates = JSON.stringify([session.serverUrl, session.siteId, session.userId]);
  const sessionStores = stores.get(session) ?? new Map<object, CoverageStore>();
  stores.set(session, sessionStores);
  let store = sessionStores.get(dependencies);
  if (!store || store.owner !== owner || store.coordinates !== coordinates) {
    store = { owner, coordinates, views: new Map(), counts: new Map() };
    sessionStores.set(dependencies, store);
  }
  return store;
}

// Counts order simultaneous requests even before the first view exists. Keep them only while a read or view needs them.
function pruneCounts(store: CoverageStore, ids: Iterable<string>): void {
  const views = [...store.views.values()];
  for (const id of ids) {
    if (store.counts.get(id)?.readers === 0 && !views.some(view => view.metricIds.has(id))) store.counts.delete(id);
  }
}

export function invalidateSubscriptionCoverage(session: TableauSession, metricIds: string[]): void {
  const counter = epochs.get(session) ?? new Map<string, number>(); epochs.set(session, counter);
  for (const id of metricIds) counter.set(id, (counter.get(id) ?? 0) + 1);
  for (const store of stores.get(session)?.values() ?? []) for (const id of metricIds) {
    const count = store.counts.get(id);
    if (count) delete count.value;
    for (const view of store.views.values()) discardSubscriptionEvidence(view, id);
  }
}
const MORE_FOLLOWERS = 'More followers to load. Select Load more followers to continue.';
const CHANGED_WHILE_LOADING = 'Followers changed while loading. Select Load more followers to read them again.';
function ownerFence(session: TableauSession) {
  const owner = getSessionContext(session);
  const { serverUrl, siteId, userId } = session;
  return () => getSessionContext(session) === owner && (!owner || isSessionCurrent(session))
    && session.serverUrl === serverUrl && session.siteId === siteId && session.userId === userId;
}

/** Audience counts measure people, including group members. A change makes older subscription pages stale. */
export async function readCoverageCounts(session: TableauSession, metricIds: string[], dependencies: SubscriptionDependencies): Promise<FollowerCountBatchResult> {
  const epoch = (id: string) => epochs.get(session)?.get(id) ?? 0;
  const started = new Map(metricIds.map(id => [id, epoch(id)]));
  const current = ownerFence(session);
  const sequence = ++countReadSequence;
  const store = coverageStore(session, dependencies);
  for (const id of started.keys()) {
    const observation = store.counts.get(id) ?? { sequence: 0, readers: 0 };
    observation.readers++;
    store.counts.set(id, observation);
  }
  try {
    const result = await dependencies.followerCounts(session, metricIds);
    if (!current()) throw new Error('The Tableau session changed while follower counts were loading.');
    const countsByMetricId: Record<string, number> = {};
    const errorsByMetricId = { ...result.errorsByMetricId };
    for (const [id, count] of Object.entries(result.countsByMetricId)) {
      if (started.get(id) !== epoch(id)) {
        errorsByMetricId[id] = { message: CHANGED_WHILE_LOADING };
        continue;
      }
      const observation = store.counts.get(id)!;
      if (observation.sequence > sequence && observation.value !== undefined) {
        countsByMetricId[id] = observation.value;
        continue;
      }
      if (observation.value !== count) {
        for (const view of store.views.values()) {
          if (!view.metricIds.has(id)) continue;
          // Pages begun in this view after the count arrives will already reflect its new baseline.
          if (view.targeted.has(id) || view.site.pages > 0 || view.site.pending) {
            discardSubscriptionEvidence(view, id);
          }
        }
      }
      countsByMetricId[id] = count;
      observation.value = count;
      observation.sequence = sequence;
    }
    return { countsByMetricId, errorsByMetricId };
  } finally {
    for (const id of started.keys()) store.counts.get(id)!.readers--;
    pruneCounts(store, started.keys());
  }
}

/** Subscription pagination establishes relationship coverage independently of the audience count. */
export async function subscriptionCoverage(session: TableauSession, metricIds: string[], options: { snapshotId?: string; continueCoverage?: boolean; personalOnly?: boolean; refresh?: boolean; readFollowerCounts?: () => Promise<Record<string, number>> }, dependencies: SubscriptionDependencies): Promise<{ counts: Record<string, number>; entries: Array<{ metricId: string; subscriptions: SubscriptionRecord[] | null; complete: boolean; canLoadMore: boolean; diagnostic?: { message: string } }>; coverage: { status: 'available' | 'partial' | 'unavailable'; canLoadMore: boolean } }> {
  // An explicit refresh treats these metrics as changed: retained evidence is dropped, older reads are fenced,
  // and unrelated metrics keep their coverage.
  if (options.refresh) invalidateSubscriptionCoverage(session, metricIds);
  const sessionCurrent = ownerFence(session);
  const store = coverageStore(session, dependencies);
  const inventory = options.snapshotId ? getInventoryView(session, options.snapshotId) : undefined;
  const key = inventory?.viewId ?? 'legacy';
  let view = store.views.get(key);
  if (!view) {
    const ids = inventory?.metricIds ?? metricIds;
    view = { scope: options.personalOnly ? 'user' : 'site', metricIds: new Set(ids), siteEligible: new Set(ids), site: fresh(), discovered: false, targeted: new Map(), invalidated: new Set() };
    store.views.set(key, view);
    if (store.views.size > 8) {
      const [oldKey, oldView] = store.views.entries().next().value!;
      store.views.delete(oldKey);
      pruneCounts(store, oldView.metricIds);
    }
  }
  if (inventory) {
    if (metricIds.some(id => !inventory.metricIds.includes(id))) throw new Error('Requested subscriptions do not belong to the retained datasource inventory.');
    const previousIds = view.metricIds;
    view.metricIds = new Set(inventory.metricIds);
    const inView = (record: SubscriptionRecord) => record.metricId && view!.metricIds.has(record.metricId);
    view.site.records = view.site.records.filter(inView);
    view.site.overflow = view.site.overflow?.filter(inView);
    const removedIds = [...previousIds].filter(id => !view!.metricIds.has(id));
    if (removedIds.length) pruneCounts(store, removedIds);
    for (const id of view.targeted.keys()) if (!view.metricIds.has(id)) view.targeted.delete(id);
  } else for (const id of metricIds) view.metricIds.add(id);
  const epochOf = (id: string) => epochs.get(session)?.get(id) ?? 0;
  const countEpochs = new Map(metricIds.map(id => [id, epochOf(id)]));
  const captured = view;
  const assertCurrentView = () => {
    if (!sessionCurrent()) throw new Error('The Tableau session changed while followers were loading.');
    if (store.views.get(key) !== captured)
      throw new PulseApplicationError('follower_view_expired', 'This follower view expired while loading. Load the followers again.', 409);
  };
  const counts = options.readFollowerCounts ? await options.readFollowerCounts() : {};
  assertCurrentView();
  let calls = 0, halted = false;
  const canSend = () => { assertCurrentView(); if (halted || calls >= SUBSCRIPTION_CALLS_PER_REQUEST) return false; calls++; return true; };
  async function page(target: TargetCoverage, metricId?: string): Promise<void> {
    if (target.pending) return target.pending;
    if (target.complete || target.terminal || target.pages >= 20 || target.scanned >= 2000 || !canSend()) return;
    const version = target.version;
    const relevant = (record: SubscriptionRecord) => metricId || (record.metricId && captured.metricIds.has(record.metricId) && !captured.invalidated.has(record.metricId));
    target.pending = (async () => {
      try {
        if (!dependencies.listSubscriptionPage) {
          if (!metricId) return;
          const records = await dependencies.listSubscriptions(session, metricId);
          assertCurrentView();
          if (version === target.version) {
            target.records = records.slice(0, 2000); target.scanned = target.records.length; target.complete = records.length <= 2000; target.pages++;
            if (!target.complete) stopAtLimit(target);
          }
          return;
        }
        const result = await dependencies.listSubscriptionPage(session, { ...(metricId ? { metricId } : {}), ...(captured.scope === 'user' && !metricId ? { userId: session.userId } : {}), ...(target.token ? { pageToken: target.token } : {}) });
        assertCurrentView();
        if (version !== target.version) return;
        if (result.nextPageToken && (target.seen.has(result.nextPageToken) || !result.subscriptions.length)) {
          target.overflow = result.subscriptions.filter(relevant);
          target.error = new Error('Tableau returned an invalid follower page token, so the list stopped.');
          target.token = undefined; target.terminal = true; return;
        }
        const remaining = 2000 - target.scanned;
        const scanned = result.subscriptions.slice(0, remaining);
        target.pages++; target.scanned += scanned.length; target.error = undefined;
        target.records.push(...scanned.filter(relevant));
        if (result.subscriptions.length > remaining) {
          // The rest of this received page can disprove an earlier claim, never
          // establish a positive. Only keyed rows can affect another subscription.
          target.overflow = result.subscriptions.slice(remaining).filter(row => relevant(row) && (row.id || row.otherClaims));
          target.token = undefined; stopAtLimit(target); return;
        }
        if (!result.nextPageToken) { target.complete = true; target.token = undefined; return; }
        target.seen.add(result.nextPageToken); target.token = result.nextPageToken;
        if (target.scanned >= 2000 || target.pages >= 20) stopAtLimit(target);
      } catch (error) {
        if (error instanceof TableauError && error.kind === 'auth') throw error;
        assertCurrentView();
        if (version === target.version) {
          if (error instanceof SubscriptionPageError) {
            if (!metricId) target.overflow = error.claims.filter(relevant);
            target.error = new PulseContractError(error.message);
          } else target.error = error;
          if (error instanceof PulseContractError) {
            target.terminal = true;
            target.token = undefined;
          }
        }
      }
    })().finally(() => { target.pending = undefined; });
    return target.pending;
  }
  const siteRows = (metricId: string) => view!.site.records.filter(record => record.metricId === metricId);
  // A new count, mutation, or refresh may discard a target while its page is in flight.
  const chosen = new Map<string, TargetCoverage>();
  if (!view.discovered) {
    if (!view.discovery) view.discovery = page(view.site).finally(() => { view!.discovered = true; view!.discovery = undefined; });
    await view.discovery;
  }
  if (options.continueCoverage && dependencies.listSubscriptionPage) while (view.site.token && !view.site.complete && calls < SUBSCRIPTION_CALLS_PER_REQUEST && view.site.pages < 20) {
    const previous = view.site.pages; await page(view.site); if (view.site.error || previous === view.site.pages) break;
  }
  const qualified = (view.scope === 'site' && dependencies.siteNegativeCoverageQualified === true) || (view.scope === 'user' && options.personalOnly === true);
  const siteCovered = (metricId: string) => qualified && view!.site.complete && view!.siteEligible.has(metricId) && !view!.invalidated.has(metricId);
  let round: Array<{ metricId: string; target: TargetCoverage }> = [];
  for (const metricId of metricIds) {
    if (siteCovered(metricId)) continue;
    let target = view.targeted.get(metricId);
    if (!target) { target = fresh(); view.targeted.set(metricId, target); }
    chosen.set(metricId, target);
    if (!target.complete && ((!target.demanded && !target.error) || target.pending || options.continueCoverage)) {
      target.demanded = true; round.push({ metricId, target });
    }
  }
  // Breadth first: every demanded metric gets its next page before any metric gets another, so a budget stop is fair.
  while (round.length && !halted && calls < SUBSCRIPTION_CALLS_PER_REQUEST) {
    const progressed = await mapWithConcurrency(round, SUBSCRIPTION_READ_CONCURRENCY, async ({ metricId, target }) => {
      const previous = target.pages;
      try { await page(target, metricId); } catch (error) { halted = true; throw error; }
      return previous !== target.pages && !target.error && !target.complete && Boolean(target.token);
    });
    round = round.filter(({ metricId, target }, index) => progressed[index] && view!.targeted.get(metricId) === target);
  }
  const entries = [];
  for (const metricId of metricIds) {
    if (siteCovered(metricId)) {
      entries.push({ metricId, subscriptions: reconcileSubscriptionRows(siteRows(metricId)), complete: true, canLoadMore: false }); continue;
    }
    // A mutation touched this metric after its evidence was chosen, so that evidence cannot be reported.
    const target = chosen.get(metricId);
    if (!target || view.targeted.get(metricId) !== target) {
      entries.push({ metricId, subscriptions: null, complete: false, canLoadMore: true, diagnostic: { message: CHANGED_WHILE_LOADING } }); continue;
    }
    // Incomplete direct reads can use site evidence. A later malformed page
    // disqualifies site positives without erasing contradictions already seen.
    const useSite = !target.complete && !view.invalidated.has(metricId);
    const site = useSite ? siteRows(metricId) : [];
    const admitted = target.records.length + (view.site.error instanceof PulseContractError ? 0 : site.length);
    const boundary = useSite ? view.site.overflow?.filter(record => record.metricId === metricId) ?? [] : [];
    const records = target.error instanceof PulseContractError ? [] : reconcileSubscriptionRows([
      ...target.records, ...site, ...(target.overflow ?? []), ...boundary,
    ]).slice(0, Math.min(2000, admitted));
    const hasEvidence = target.complete || records.length > 0;
    const canLoadMore = !target.complete && !target.terminal && target.pages < 20 && target.scanned < 2000;
    entries.push({ metricId, subscriptions: hasEvidence ? records : null, complete: target.complete, canLoadMore, ...(!target.complete ? { diagnostic: { message: target.error instanceof Error ? target.error.message : MORE_FOLLOWERS } } : {}) });
  }
  assertCurrentView();
  const complete = entries.every(entry => entry.complete);
  const canLoadMore = entries.some(entry => entry.canLoadMore);
  const currentCounts: Record<string, number> = {};
  for (const [id, count] of Object.entries(counts)) {
    if (countEpochs.get(id) === epochOf(id)) currentCounts[id] = store.counts.get(id)?.value ?? count;
  }
  return { entries, counts: currentCounts, coverage: { status: complete ? 'available' : entries.some(entry => entry.subscriptions) ? 'partial' : 'unavailable', canLoadMore } };
}
