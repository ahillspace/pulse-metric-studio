import type { PulseVariantResult } from "@pulse-metric-studio/shared";

export type RegistryActionKind = "fork" | "follow" | "unfollow" | "delete";
export type RegistryActionStatus =
  | "created"
  | "existing"
  | "removed"
  | "not_followed"
  | "pending"
  | "failed"
  | "unknown"
  | "not_attempted";

export interface RegistryActionItem {
  key: string;
  metricId: string;
  metricLabel: string;
  targetLabel?: string;
  targetId?: string;
  targetKind?: "GROUP" | "USER";
  status: RegistryActionStatus;
  resultMetricId?: string;
  creationStatus?: PulseVariantResult["creationStatus"];
  sharedWithSourceMetricId?: string;
  reconciliationStatus?: PulseVariantResult["reconciliationStatus"];
  requestedSpecification?: unknown;
  detail?: string;
}

export interface RegistryActionResults {
  kind: RegistryActionKind;
  title: string;
  items: RegistryActionItem[];
  finishedAt: number;
  summary?: string;
}

/** Show a few backend explanations without replacing the per-resource outcomes. */
export function registryFailureMessages(results: RegistryActionResults) {
  const reasons = [...new Set(results.items.filter(item => ["failed", "unknown", "not_attempted"].includes(item.status))
    .map(item => item.detail?.trim()).filter((message): message is string => Boolean(message) && message !== results.summary?.trim())
    .map(message => message.length > 300 ? `${message.slice(0, 297)}...` : message))];
  return { messages: reasons.slice(0, 3), remaining: Math.max(0, reasons.length - 3) };
}

export interface ForkRegistryActionCounts {
  shared: number;
  creationFailed: number;
  notAttempted: number;
  unknown: number;
  created: number;
  existing: number;
  visible: number;
  pendingVisibility: number;
  failed: number;
}

export function registryActionCounts(
  items: RegistryActionItem[],
): Record<RegistryActionStatus, number> {
  const counts: Record<RegistryActionStatus, number> = {
    created: 0,
    existing: 0,
    removed: 0,
    not_followed: 0,
    pending: 0,
    failed: 0,
    unknown: 0,
    not_attempted: 0,
  };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

export function forkRegistryActionCounts(
  items: RegistryActionItem[],
): ForkRegistryActionCounts {
  const counts: ForkRegistryActionCounts = {
    shared: 0,
    creationFailed: 0,
    notAttempted: 0,
    unknown: 0,
    created: 0,
    existing: 0,
    visible: 0,
    pendingVisibility: 0,
    failed: 0,
  };
  for (const item of items) {
    if (item.sharedWithSourceMetricId) {
      counts.shared += 1;
      continue;
    }
    if (item.creationStatus === "not_attempted") {
      counts.notAttempted += 1;
      continue;
    }
    if (item.creationStatus === "unknown") {
      counts.unknown += 1;
      continue;
    }
    if (item.creationStatus === "failed" || (!item.creationStatus && item.status === "failed" && !item.resultMetricId)) {
      counts.creationFailed += 1;
      continue;
    }
    if (item.creationStatus === "created") counts.created += 1;
    if (item.creationStatus === "existing") counts.existing += 1;
    if (item.reconciliationStatus === "visible") counts.visible += 1;
    else if (item.reconciliationStatus === "pending_visibility")
      counts.pendingVisibility += 1;
    else if (item.reconciliationStatus === "failed" || item.status === "failed")
      counts.failed += 1;
  }
  return counts;
}

export function forkRegistryActionItem(
  result: PulseVariantResult,
  metricLabel: string,
  index: number,
): RegistryActionItem {
  const creationStatus =
    result.creationStatus ??
    (result.status === "created" || result.status === "existing"
      ? result.status
      : undefined);
  const reconciliationStatus =
    result.reconciliationStatus ??
    (result.status === "visible" ||
    result.status === "pending_visibility" ||
    result.status === "failed"
      ? result.status
      : undefined);
  const status: RegistryActionStatus =
    creationStatus === "created" || creationStatus === "existing" ? creationStatus
      : creationStatus === "unknown" ? "unknown"
        : creationStatus === "not_attempted" ? "not_attempted" : "failed";
  return {
    key: `fork:${result.sourceMetricId}:${result.metricId ?? index}`,
    metricId: result.sourceMetricId,
    metricLabel,
    status,
    ...(result.metricId ? { resultMetricId: result.metricId } : {}),
    ...(creationStatus ? { creationStatus } : {}),
    ...(result.sharedWithSourceMetricId ? { sharedWithSourceMetricId: result.sharedWithSourceMetricId } : {}),
    ...(reconciliationStatus ? { reconciliationStatus } : {}),
    ...(result.requestedSpecification !== undefined
      ? { requestedSpecification: result.requestedSpecification }
      : {}),
    ...(result.error ? { detail: result.error } : {}),
  };
}

export function registryActionLabel(
  kind: RegistryActionKind,
  item: RegistryActionItem,
  sharedSourceLabel?: string,
): string {
  if (kind === "fork") {
    const shared = item.sharedWithSourceMetricId ? `shared destination with ${sharedSourceLabel ?? item.sharedWithSourceMetricId}; ` : "";
    if (item.creationStatus === "not_attempted") return `${shared}not sent`;
    if (item.creationStatus === "unknown") return `${shared}creation outcome unknown`;
    if (item.creationStatus === "failed") return `${shared}creation rejected`;
    if (!item.creationStatus && !item.resultMetricId) return `${shared}creation failed`;
    const creation =
      item.creationStatus === "created"
        ? "created"
        : item.creationStatus === "existing"
          ? "already exists"
          : null;
    const reconciliation =
      item.reconciliationStatus === "visible"
        ? "visibility verified"
        : item.reconciliationStatus === "pending_visibility"
          ? "visibility pending"
          : item.reconciliationStatus === "failed"
              ? "visibility verification failed"
              : "reconciliation status unavailable";
    if (!item.reconciliationStatus) return `${shared}${creation ?? "outcome unknown"}`;
    return shared ? `${shared}${reconciliation}` : creation ? `${creation}; ${reconciliation}` : reconciliation;
  }
  if (item.status === "created")
    return kind === "follow" ? "followed" : "created";
  if (item.status === "existing")
    return kind === "follow" ? "already followed" : "already exists";
  if (item.status === "removed")
    return kind === "delete" ? "deleted" : "unfollowed";
  if (item.status === "not_followed") return "not followed";
  if (item.status === "pending") return "pending";
  if (item.status === "unknown") return "outcome unknown";
  if (item.status === "not_attempted") return "not sent";
  return "failed";
}

/**
 * Overall outcome of a batch of registry actions, for the results modal's
 * colored strip. A pending subscription is still awaiting a write result.
 * A created fork awaiting visibility already has its creation result.
 */
export function registryActionOutcome(
  items: RegistryActionItem[],
): "success" | "mixed" | "fail" | "pending" {
  if (items.some(item => item.status === "pending" && item.targetKind)) return "pending";
  if (items.length === 0) return "success";
  const failed = items.filter((item) =>
    ["failed", "unknown", "not_attempted"].includes(item.status),
  ).length;
  if (failed === 0) return "success";
  if (failed === items.length) return "fail";
  return "mixed";
}

export interface RegistryTargetSummary {
  targetId: string | undefined;
  targetKind: "GROUP" | "USER" | undefined;
  targetLabel: string;
  total: number;
  created: number;
  existing: number;
  removed: number;
  notFollowed: number;
  failed: number;
  unknown?: number;
  pending?: number;
  notAttempted?: number;
}

/**
 * Group follow/unfollow results by the target (a user or group) they acted on,
 * so the results modal can say "Group Sales now follows 13 of 13 metrics"
 * per target rather than listing every metric. Preserves first-seen order.
 */
export function summarizeRegistryTargets(items: RegistryActionItem[]) {
  const byTarget = new Map<string, RegistryTargetSummary>();
  const keyFor = (item: RegistryActionItem) => `${item.targetKind}\u0000${item.targetId}`;
  for (const item of items) {
    const targetLabel = item.targetLabel ?? "";
    const targetKey = keyFor(item);
    let summary = byTarget.get(targetKey);
    if (!summary) {
      summary = {
        targetId: item.targetId,
        targetKind: item.targetKind,
        targetLabel,
        total: 0,
        created: 0,
        existing: 0,
        removed: 0,
        notFollowed: 0,
        failed: 0,
      };
      byTarget.set(targetKey, summary);
    }
    summary.total += 1;
    if (item.status === "created") summary.created += 1;
    else if (item.status === "existing") summary.existing += 1;
    else if (item.status === "removed") summary.removed += 1;
    else if (item.status === "not_followed") summary.notFollowed += 1;
    else if (item.status === "failed") summary.failed += 1;
    else if (item.status === "pending") summary.pending = (summary.pending ?? 0) + 1;
    else if (item.status === "unknown")
      summary.unknown = (summary.unknown ?? 0) + 1;
    else if (item.status === "not_attempted")
      summary.notAttempted = (summary.notAttempted ?? 0) + 1;
  }
  const summaries = [...byTarget.values()];
  // The results views collapse whitespace. Keep the original name for display.
  const labelKey = (label: string) => label.normalize().replace(/\s+/g, " ").trim();
  const names = new Map<string, number>();
  const kinds = new Map<string, number>();
  for (const summary of summaries) {
    const name = labelKey(summary.targetLabel);
    names.set(name, (names.get(name) ?? 0) + 1);
    const key = `${summary.targetKind}\u0000${name}`;
    kinds.set(key, (kinds.get(key) ?? 0) + 1);
  }
  for (const summary of summaries) {
    const name = labelKey(summary.targetLabel);
    if ((names.get(name) ?? 0) < 2) continue;
    const repeatedKind = (kinds.get(`${summary.targetKind}\u0000${name}`) ?? 0) > 1;
    const typed = `${summary.targetKind === "GROUP" ? "Group" : "User"} ${summary.targetLabel}`;
    const identified = `${typed} (${summary.targetId})`;
    // A literal directory name can already include the type or even the ID suffix.
    let label = repeatedKind || names.has(labelKey(typed)) ? identified : typed;
    for (let n = 2; names.has(labelKey(label)); n++) label = `${identified} [${n}]`;
    names.set(labelKey(label), 1);
    summary.targetLabel = label;
  }
  return {
    summaries,
    labelFor: (item: RegistryActionItem) => byTarget.get(keyFor(item))?.targetLabel ?? item.targetLabel,
  };
}

/**
 * One-line, non-alarming headline for a single follow/unfollow target. Both
 * "newly followed" and "already followed" count as success (following is
 * idempotent), so a target already following some metrics never reads as a
 * failure. Only genuine errors are surfaced, in parentheses.
 */
export function registryTargetHeadline(
  kind: "follow" | "unfollow",
  summary: RegistryTargetSummary,
): string {
  const label = summary.targetLabel || "Target";
  const metricWord = (count: number) =>
    `${count} of ${summary.total} metric${summary.total === 1 ? "" : "s"}`;
  const extra: string[] = [];
  if (summary.pending) extra.push(`${summary.pending} pending`);
  if (summary.existing > 0) extra.push(`${summary.existing} already followed`);
  if (summary.notFollowed > 0) extra.push(`${summary.notFollowed} were not followed`);
  if (summary.failed > 0) extra.push(`${summary.failed} failed`);
  if (summary.unknown) extra.push(`${summary.unknown} outcomes unknown`);
  if (summary.notAttempted) extra.push(`${summary.notAttempted} not sent`);
  const count = kind === "follow" ? summary.created + summary.existing : summary.removed;
  const headline = summary.pending
    ? `${label} - ${metricWord(count)} confirmed`
    : `${label} ${kind === "follow" ? "now follows" : "unfollowed"} ${metricWord(count)}`;
  return `${headline}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}
