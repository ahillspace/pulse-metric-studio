import type { TableauSession } from "@pulse-metric-studio/core";
import {
  TableauError,
  TableauMutationPacer,
  TableauMutationStoppedError,
  TableauThrottleError,
  tableauMutationProgress,
  apiPath,
  getJson,
  isPastEndError,
  withTableauOperation,
} from "@pulse-metric-studio/core";
import type {
  PulseFollowOperation,
  PulseFollowOperationResult,
  PulseFollowState,
  PulseFollowTarget,
  PulseFollowTargets,
  PulseFollowersDetail,
} from "@pulse-metric-studio/shared";
import {
  boundedProviderDiagnostic,
  diagnosticMessage,
  type PulseProviderDiagnostic,
} from "../pulse/provider-diagnostics.js";
import {
  SubscriptionBatchInterrupted,
  SubscriptionInventoryLimitError,
  SUBSCRIPTION_REQUEST_LIMIT,
  type FollowerCountBatchResult,
  type SubscriptionRecord,
} from "../pulse/pulse-client.js";

import {
  canonicalFollowOperations,
  canonicalIds,
  deduplicateFollowers,
  followOperationKey,
  followOperationKeyParts,
  isRecord,
  mapWithConcurrency,
  operationResult,
  recordCollection,
  stringValue,
  touch,
} from "./registry-collections.js";
import {
  defaultDependencies,
  type SubscriptionDependencies,
} from "./registry-dependencies.js";
import { mutationMetadata } from './mutation-metadata.js';
import { pulseOperationErrorMessage } from '../pulse/operation-errors.js';
import { subscriptionCoverage, invalidateSubscriptionCoverage, readCoverageCounts } from './subscription-coverage.js';
import { sessionCacheKey } from './session-cache-key.js';
import { cachedUserGroupMemberships, clearUserGroupMemberships } from '../pulse/user-group-memberships.js';
const PROVIDER_CONCURRENCY = 5;
const NAME_CACHE_TTL_MS = 300000;
const MAX_NAME_CACHE_ENTRIES = 512;
export const FOLLOW_OPERATION_BATCH_LIMIT = SUBSCRIPTION_REQUEST_LIMIT;
interface NameCacheEntry {
  name: string | null;
  expiresAt: number;
}

const nameCache = new Map<string, NameCacheEntry>();
export type MetricAvailability =
  PulseFollowState["availabilityByMetricId"][string];

export type FollowStateResult = PulseFollowState;

export async function getFollowState(
  session: TableauSession,
  userId: string,
  userGroupIds: string[],
  metricIds: string[],
  options: { selectedGroupId?: string; groupContextUnavailable?: boolean; detail?: boolean; snapshotId?: string; continueCoverage?: boolean; personalOnly?: boolean; refresh?: boolean } = {},
  dependencies: SubscriptionDependencies = defaultDependencies,
): Promise<FollowStateResult> {
  const uniqueMetricIds = canonicalIds(metricIds);
  const selectedGroupId = String(options.selectedGroupId ?? "").trim();
  const result: FollowStateResult = {
    userFollowsByMetricId: {},
    groupFollowsByMetricId: {},
    groupFollowerIdsByMetricId: {},
    userFollowerIdsByMetricId: {},
    followerCountsByMetricId: {},
    availabilityByMetricId: {},
    selectedGroupId: selectedGroupId || null,
    groupContextUnavailable: options.groupContextUnavailable === true,
    errors: [],
  };
  if (uniqueMetricIds.length === 0) return result;

  let countResult: FollowerCountBatchResult = { countsByMetricId: {}, errorsByMetricId: {} };
  // Detail reads register their view before the audience count is fetched, so changes invalidate older pages.
  const readCounts = async () => {
    try {
      countResult = await withTableauOperation('follow_state', () => readCoverageCounts(session, uniqueMetricIds, dependencies));
    } catch (error) {
      if (error instanceof TableauError && error.kind === "auth") throw error;
      const message = diagnosticMessage(boundedProviderDiagnostic(error));
      countResult = {
        countsByMetricId: {},
        errorsByMetricId: Object.fromEntries(
          uniqueMetricIds.map((metricId) => [metricId, { message }]),
        ),
      };
    }
    return countResult.countsByMetricId;
  };
  if (options.detail === false) {
    await readCounts();
    Object.assign(result.followerCountsByMetricId, countResult.countsByMetricId);
    for (const metricId of uniqueMetricIds) {
      const error = countResult.errorsByMetricId[metricId];
      const countAvailable = !error && typeof countResult.countsByMetricId[metricId] === 'number';
      const diagnostics = error ? [error] : [];
      result.availabilityByMetricId[metricId] = {
        status: countAvailable ? 'partial' : 'unavailable',
        relationshipStatus: 'not_requested', followerIdsStatus: 'not_requested',
        followerCountStatus: countAvailable ? 'available' : 'unavailable', diagnostics,
      };
      result.errors.push(...diagnostics.map((diagnostic) => `${metricId}: ${diagnosticMessage(diagnostic)}`));
    }
    return result;
  }

  const loaded = await subscriptionCoverage(session, uniqueMetricIds, { ...options, readFollowerCounts: readCounts }, dependencies);
  Object.assign(result.followerCountsByMetricId, loaded.counts);
  const subscriptionResults = loaded.entries;
  result.coverage = loaded.coverage;

  const groupIds = new Set(
    selectedGroupId ? [selectedGroupId] : canonicalIds(userGroupIds),
  );
  for (const entry of subscriptionResults) {
    const diagnostics: PulseProviderDiagnostic[] = [];
    const countError = countResult.errorsByMetricId[entry.metricId];
    if (countError) diagnostics.push(countError);
    if (entry.diagnostic) diagnostics.push(entry.diagnostic);
    if (result.groupContextUnavailable)
      diagnostics.push({ message: "Tableau group context is unavailable." });
    const hasUnknownFollowerType =
      entry.subscriptions?.some(
        (subscription) => subscription.follower.type === "UNKNOWN",
      ) === true;
    if (hasUnknownFollowerType) {
      diagnostics.push({
        message:
          "Tableau returned a follower with an unsupported follower type.",
      });
    }

    if (entry.subscriptions) {
      const userFollows = entry.subscriptions.some(
        (subscription) =>
          subscription.follower.type === "USER" &&
          subscription.follower.id === userId,
      );
      const groupFollows = entry.subscriptions.some(
        (subscription) =>
          subscription.follower.type === "GROUP" &&
          groupIds.has(subscription.follower.id),
      );
      if (userFollows || (entry.complete && !hasUnknownFollowerType)) {
        result.userFollowsByMetricId[entry.metricId] = userFollows;
      }
      if (
        !options.personalOnly && !result.groupContextUnavailable &&
        (groupFollows || (entry.complete && !hasUnknownFollowerType))
      ) {
        result.groupFollowsByMetricId[entry.metricId] = groupFollows;
      }
      // Keep the direct subscription identities for managing followers. Group members
      // contribute to Tableau's separate audience count without becoming direct subscribers.
      if (!options.personalOnly) result.groupFollowerIdsByMetricId[entry.metricId] = [
        ...new Set(
          entry.subscriptions
            .filter((subscription) => subscription.follower.type === "GROUP")
            .map((subscription) => subscription.follower.id),
        ),
      ];
      result.userFollowerIdsByMetricId[entry.metricId] = [
        ...new Set(
          entry.subscriptions
            .filter((subscription) => subscription.follower.type === "USER")
            .map((subscription) => subscription.follower.id),
        ),
      ];
    }

    const subscriptionAvailable = entry.subscriptions !== null;
    const countAvailable = !countError && typeof result.followerCountsByMetricId[entry.metricId] === "number";
    const relationshipStatus: MetricAvailability["relationshipStatus"] =
      !subscriptionAvailable
        ? "unavailable"
        : result.groupContextUnavailable || hasUnknownFollowerType || !entry.complete || options.personalOnly
          ? "partial"
          : "available";
    const followerCountStatus: MetricAvailability["followerCountStatus"] =
      countAvailable ? "available" : "unavailable";
    const status: MetricAvailability["status"] =
      relationshipStatus === "available" && countAvailable
        ? "available"
        : relationshipStatus !== "unavailable" || countAvailable
          ? "partial"
          : "unavailable";
    result.availabilityByMetricId[entry.metricId] = {
      status,
      relationshipStatus,
      followerIdsStatus: !subscriptionAvailable ? "unavailable" : hasUnknownFollowerType || !entry.complete || options.personalOnly ? "partial" : "available",
      followerCountStatus,
      canLoadMore: entry.canLoadMore,
      diagnostics,
    };
    result.errors.push(
      ...diagnostics.map(
        (diagnostic) => `${entry.metricId}: ${diagnosticMessage(diagnostic)}`,
      ),
    );
  }
  return result;
}

export async function listUserGroupIds(
  session: TableauSession,
  userId: string,
): Promise<Array<{ id: string; name: string }>> {
  return cachedUserGroupMemberships(session, userId, () => loadUserGroupIds(session, userId));
}

async function loadUserGroupIds(session: TableauSession, userId: string): Promise<Array<{ id: string; name: string }>> {
  const out: Array<{ id: string; name: string }> = [];
  let pageNumber = 1;
  const pageSize = 1000;
  for (;;) {
    let data: unknown;
    try {
      data = await getJson<unknown>(
        session,
        apiPath(
          session,
          `/sites/${encodeURIComponent(session.siteId)}/users/${encodeURIComponent(userId)}/groups?pageSize=${pageSize}&pageNumber=${pageNumber}`,
        ),
      );
    } catch (error) {
      if (isPastEndError(error)) break;
      throw error;
    }
    if (!isRecord(data))
      throw new Error("Unsupported Tableau user-groups response shape.");
    let groupsRaw: unknown;
    if (Object.hasOwn(data, "groups")) {
      if (!isRecord(data.groups))
        throw new Error("Unsupported Tableau user-groups response shape.");
      groupsRaw = data.groups.group;
    } else if (Object.hasOwn(data, "group")) {
      groupsRaw = data.group;
    } else {
      throw new Error("Unsupported Tableau user-groups response shape.");
    }
    const groups = recordCollection(groupsRaw, "Tableau user-groups");
    out.push(
      ...groups.map((group) => {
        const id = stringValue(group.id ?? group.luid);
        const name = stringValue(group.name);
        if (!id || !name)
          throw new Error("Unsupported Tableau user-groups record shape.");
        return { id, name };
      }),
    );
    if (groups.length < pageSize) break;
    pageNumber++;
  }
  return out;
}

export type ListTarget = PulseFollowTarget;

export type FollowTargetOperation = PulseFollowOperation;

export type FollowTargetOperationStatus = PulseFollowOperationResult["status"];

export type FollowTargetOperationResult = PulseFollowOperationResult;

export function buildFollowTargets(
  groups: Array<{ id: string; name: string }>,
  users: Array<{ id: string; name: string }>,
): ListTarget[] {
  return [
    ...groups.map((group) => ({ ...group, kind: "GROUP" as const })),
    ...users.map((user) => ({ ...user, kind: "USER" as const })),
  ].sort((left, right) =>
    String(left.name ?? "").localeCompare(String(right.name ?? "")),
  );
}

export async function followTargets(
  session: TableauSession,
  input: { operations: FollowTargetOperation[] },
  dependencies: SubscriptionDependencies = defaultDependencies,
): Promise<FollowTargetOperationResult[]> {
  const operations = canonicalFollowOperations(input.operations);
  const affectedIds = operations.map(operation => operation.metricId);
  invalidateSubscriptionCoverage(session, affectedIds);
  try {
    const results = new Map<string, FollowTargetOperationResult>();
    const subscriptionsByMetricId = new Map<
      string,
      SubscriptionRecord[] | null
    >();
    const metricIds = [
      ...new Set(operations.map((operation) => operation.metricId)),
    ];

    try {
      await mapWithConcurrency(
        metricIds,
        PROVIDER_CONCURRENCY,
        async (metricId) => {
          try {
            subscriptionsByMetricId.set(
              metricId,
              await dependencies.listSubscriptions(session, metricId),
            );
          } catch (error) {
            if (error instanceof TableauError && (error.kind === "auth" || error.status === 429))
              throw error;
            subscriptionsByMetricId.set(metricId, null);
          }
        },
      );
    } catch (error) {
      if (error instanceof TableauError && error.status === 429) return operations.map(operation => throttleFollowResult(session, operation, error, false));
      if (!(error instanceof TableauError) || error.kind !== "auth") throw error;
      return operations.map((operation) => ({
        ...operationResult(
          operation,
          "not_attempted",
          false,
          "The Tableau session ended before subscriptions could be checked.",
        ),
        code: "authentication_required",
      }));
    }

    const pending = operations.filter((operation) => {
      const subscriptions = subscriptionsByMetricId.get(operation.metricId);
      const alreadyFollowed = subscriptions?.some(
        (subscription) =>
          subscription.follower.id === operation.target.id &&
          subscription.follower.type === operation.target.kind,
      );
      if (!alreadyFollowed) return true;
      results.set(
        followOperationKey(operation),
        { ...operationResult(operation, "already_followed", true), sent: false },
      );
      return false;
    });

    tableauMutationProgress.total(operations.length);
    tableauMutationProgress.completed(operations.length - pending.length);
    let terminated = false;
    let throttleError: TableauError | undefined;
    let stopError: TableauError | undefined;
    const kinds = dependencies.createSubscriptions ? ['MIXED'] as const : ['GROUP', 'USER'] as const;
    for (const kind of kinds) {
      if (terminated) break;
      const kindOperations = pending.filter(
        (operation) => kind === 'MIXED' || operation.target.kind === kind,
      );
      for (
        let index = 0;
        index < kindOperations.length;
        index += FOLLOW_OPERATION_BATCH_LIMIT
      ) {
        if (terminated) break;
        const batch = kindOperations.slice(
          index,
          index + FOLLOW_OPERATION_BATCH_LIMIT,
        );
        try {
          const created: import('../pulse/pulse-client.js').SubscriptionWriteResult[] =
            kind === 'MIXED'
              ? await dependencies.createSubscriptions!(session, batch.map((operation) => ({ metricId: operation.metricId, targetId: operation.target.id, targetType: operation.target.kind })))
              : kind === "GROUP"
              ? await dependencies.createGroupSubscriptions(
                  session,
                  batch.map((operation) => ({
                    metricId: operation.metricId,
                    groupId: operation.target.id,
                  })),
                )
              : await dependencies.createUserSubscriptions(
                  session,
                  batch.map((operation) => ({
                    metricId: operation.metricId,
                    userId: operation.target.id,
                  })),
                );
          const createdByKey = new Map(
            created.map((result) => [
              followOperationKeyParts(result.metricId, result.targetType ?? (kind === 'MIXED' ? 'USER' : kind), result.targetId),
              result,
            ]),
          );
          for (const operation of batch) {
            const createdResult = createdByKey.get(followOperationKey(operation));
            if (!createdResult) {
              results.set(
                followOperationKey(operation),
                operationResult(
                  operation,
                  "unknown",
                  false,
                  "Tableau returned no result for this metric and target.",
                ),
              );
            } else {
              results.set(followOperationKey(operation), followWriteResult(operation, createdResult));
              if (createdResult.throttle) { terminated = true; throttleError = new TableauThrottleError(createdResult.throttle); }
            }
          }
        } catch (error) {
          const message = pulseOperationErrorMessage(error, 'follow', [session.token]);
          if (error instanceof TableauMutationStoppedError || (error instanceof SubscriptionBatchInterrupted && error.stopped)) {
            // The job stopped while this batch waited to be sent; completed writes stay recorded.
            terminated = true; stopError = error instanceof SubscriptionBatchInterrupted ? error.stoppedBy! : error;
            for (const item of error instanceof SubscriptionBatchInterrupted ? error.completed : []) {
              const operation = batch.find(candidate => candidate.metricId === item.metricId && candidate.target.id === item.targetId && (!item.targetType || candidate.target.kind === item.targetType));
              if (operation) results.set(followOperationKey(operation), followWriteResult(operation, item));
            }
            break;
          }
          if (error instanceof TableauError && error.status === 429) {
            terminated = true; throttleError = error;
            const completed = error instanceof SubscriptionBatchInterrupted ? error.completed : [];
            for (const item of completed) {
              const operation = batch.find(candidate => candidate.metricId === item.metricId && candidate.target.id === item.targetId && (!item.targetType || candidate.target.kind === item.targetType));
              if (operation) results.set(followOperationKey(operation), followWriteResult(operation, item));
            }
            for (const operation of batch) {
              if (results.has(followOperationKey(operation))) continue;
              const submitted = !(error instanceof SubscriptionBatchInterrupted) || error.failedTargets.some(item => item.metricId === operation.metricId && item.targetId === operation.target.id && item.targetType === operation.target.kind);
              const confirmation = error instanceof SubscriptionBatchInterrupted && error.phase === 'confirmation';
              const result = throttleFollowResult(session, operation, error, submitted && (confirmation || error.sent !== false));
              if (submitted && confirmation) result.status = 'unknown';
              results.set(followOperationKey(operation), result);
            }
            break;
          }

          if (
            error instanceof SubscriptionBatchInterrupted ||
            (error instanceof TableauError && error.kind === "auth")
          ) {
            terminated = true;
            const completed =
              error instanceof SubscriptionBatchInterrupted
                ? error.completed
                : [];
            for (const item of completed) {
              const operation = batch.find(
                (candidate) =>
                  candidate.metricId === item.metricId &&
                  candidate.target.id === item.targetId &&
                  (!item.targetType || candidate.target.kind === item.targetType),
              );
              if (operation)
                results.set(
                  followOperationKey(operation),
                  operationResult(
                    operation,
                    item.ok
                      ? item.alreadyExists
                        ? "already_followed"
                        : "followed"
                      : item.unknown ? "unknown" : "failed",
                    item.ok,
                    item.error,
                  ),
                );
            }
            for (const operation of batch) {
              if (results.has(followOperationKey(operation))) continue;
              const submitted =
                error instanceof SubscriptionBatchInterrupted &&
                (error.failedTargets.length
                  ? error.failedTargets.some((item) => item.metricId === operation.metricId && item.targetId === operation.target.id && item.targetType === operation.target.kind)
                  : error.failed.metricId === operation.metricId && error.failed.targetId === operation.target.id);
              const authentication = error.kind === "auth";
              const writeRejected = authentication && (!(error instanceof SubscriptionBatchInterrupted) || error.phase === 'submission');
              results.set(followOperationKey(operation), {
                ...operationResult(
                  operation,
                  submitted
                    ? writeRejected
                      ? "failed"
                      : "unknown"
                    : "not_attempted",
                  false,
                  message,
                ),
                code: authentication
                  ? "authentication_required"
                  : "subscription_interrupted",
              });
            }
            break;
          }
          for (const operation of batch) {
            results.set(
              followOperationKey(operation),
              operationResult(operation, "failed", false, message),
            );
          }
        }
      }
    }

    return operations.map(
      (operation) =>
        results.get(followOperationKey(operation)) ??
        (stopError ? stoppedFollowResult(session, operation, stopError, 'follow') : throttleError ? throttleFollowResult(session, operation, throttleError, false) : operationResult(
          operation,
          terminated ? "not_attempted" : "failed",
          false,
          terminated
            ? "The batch stopped before this follow was sent."
            : "The follow operation did not produce a result.",
        )),
    );
  } finally { invalidateSubscriptionCoverage(session, affectedIds); }
}

export async function unfollowTargets(
  session: TableauSession,
  input: { operations: FollowTargetOperation[] },
  dependencies: SubscriptionDependencies = defaultDependencies,
): Promise<FollowTargetOperationResult[]> {
  const operations = canonicalFollowOperations(input.operations);
  const affectedIds = operations.map(operation => operation.metricId);
  invalidateSubscriptionCoverage(session, affectedIds);
  try {
    const results: FollowTargetOperationResult[] = [];
    const settle = (result: FollowTargetOperationResult) => { results.push(result); tableauMutationProgress.completed(); };
    const subscriptionsByMetricId = new Map<string, SubscriptionRecord[] | SubscriptionInventoryLimitError>();
    const pacer = new TableauMutationPacer();
    let terminated = false;
    let throttleError: TableauError | undefined;
    let stopError: TableauError | undefined;
    tableauMutationProgress.total(operations.length);
    for (const operation of operations) {
      if (terminated) {
        settle(
          stopError ? stoppedFollowResult(session, operation, stopError, 'unfollow') : throttleError ? throttleFollowResult(session, operation, throttleError, false) : operationResult(
            operation,
            "not_attempted",
            false,
            "The batch stopped before this unfollow was sent.",
          ),
        );
        continue;
      }
      let attempted = false;
      let completedDeletes = 0;
      try {
        let subscriptions = subscriptionsByMetricId.get(operation.metricId);
        if (!subscriptions) {
          try {
            subscriptions = await dependencies.listSubscriptions(session, operation.metricId);
          } catch (error) {
            if (!(error instanceof SubscriptionInventoryLimitError)) throw error;
            subscriptions = error;
          }
          subscriptionsByMetricId.set(operation.metricId, subscriptions);
        }
        if (subscriptions instanceof SubscriptionInventoryLimitError) {
          settle({ ...operationResult(operation, "failed", false, subscriptions.message), sent: false });
          continue;
        }
        const candidates = subscriptions.filter(
          ({ follower }) => follower.id === operation.target.id,
        );
        if (candidates.some(({ follower }) => follower.type === "UNKNOWN")) {
          settle({
            ...operationResult(
              operation,
              "failed",
              false,
              "Tableau returned a matching ID with an unsupported follower type. No subscriptions were removed for this target.",
            ),
            sent: false,
          });
          continue;
        }
        const matches = candidates.filter(
          ({ follower }) => follower.type === operation.target.kind,
        );
        if (!matches.length) {
          settle({ ...operationResult(operation, "not_followed", true), sent: false });
          continue;
        }
        if (matches.some((subscription) => !subscription.id)) {
          settle(
            { ...operationResult(
              operation,
              "failed",
              false,
              "A matching subscription has no deletable subscription identifier.",
            ), sent: false },
          );
          continue;
        }
        for (const subscription of matches) {
          await pacer.send(() => {
            attempted = true;
            return dependencies.deleteSubscription(session, subscription.id!);
          });
          completedDeletes++;
        }
        settle(operationResult(operation, "unfollowed", true));
      } catch (error) {
        if (error instanceof TableauMutationStoppedError) {
          terminated = true; stopError = error;
          settle(completedDeletes > 0
            ? { ...operationResult(operation, "failed", false, `Some of this target's subscriptions were removed. ${pulseOperationErrorMessage(error, 'unfollow', [session.token])}`), sent: true }
            : stoppedFollowResult(session, operation, error, 'unfollow'));
          continue;
        }
        if (error instanceof TableauError && error.status === 429) {
          terminated = true; throttleError = error;
          settle(throttleFollowResult(session, operation, error, completedDeletes > 0 || (attempted && error.sent !== false), 'unfollow'));
          continue;
        }
        const auth = error instanceof TableauError && error.kind === "auth";
        const unknown =
          attempted &&
          (!(error instanceof TableauError) ||
            error.kind === "network" ||
            error.status >= 500);
        terminated = auth || unknown;
        settle({
          ...operationResult(
            operation,
            unknown ? "unknown" : auth && !attempted ? "not_attempted" : "failed",
            false,
            pulseOperationErrorMessage(error, 'unfollow', [session.token]),
          ),
          ...mutationMetadata(error, !attempted),
          ...(auth
            ? { code: "authentication_required" }
            : unknown
              ? { code: "subscription_interrupted" }
              : {}),
        });
      }
    }
    return results;
  } finally { invalidateSubscriptionCoverage(session, affectedIds); }
}

function stoppedFollowResult(session: TableauSession, operation: FollowTargetOperation, error: TableauError, action: 'follow' | 'unfollow'): FollowTargetOperationResult {
  return { ...operationResult(operation, 'not_attempted', false, pulseOperationErrorMessage(error, action, [session.token])), sent: false, code: 'batch_stopped' };
}

function followWriteResult(operation: FollowTargetOperation, item: import('../pulse/pulse-client.js').SubscriptionWriteResult): FollowTargetOperationResult {
  return { ...operationResult(operation, item.ok ? item.alreadyExists ? 'already_followed' : 'followed' : item.sent === false ? 'not_attempted' : item.unknown ? 'unknown' : 'failed', item.ok, item.error), sent: item.sent ?? true, ...(item.throttle ? { throttle: item.throttle, code: 'tableau_throttled' } : {}) };
}
function throttleFollowResult(session: TableauSession, operation: FollowTargetOperation, error: TableauError, sent: boolean, action: 'follow' | 'unfollow' = 'follow'): FollowTargetOperationResult {
  const metadata = mutationMetadata(error, !sent);
  return { ...operationResult(operation, sent ? 'failed' : 'not_attempted', false, pulseOperationErrorMessage(error, action, [session.token])), sent, ...(metadata.throttle ? { throttle: { ...metadata.throttle, sent } } : {}), code: 'tableau_throttled' };
}

export type FollowersDetail = PulseFollowersDetail;

export async function getFollowersDetail(
  session: TableauSession,
  metricIds: string[],
  dependencies: SubscriptionDependencies = defaultDependencies,
): Promise<FollowersDetail[]> {
  const uniqueMetricIds = canonicalIds(metricIds);
  const loaded = await mapWithConcurrency(
    uniqueMetricIds,
    PROVIDER_CONCURRENCY,
    async (metricId) => {
      try {
        return {
          metricId,
          subscriptions: await dependencies.listSubscriptions(
            session,
            metricId,
          ),
        };
      } catch (error) {
        if (error instanceof TableauError && error.kind === "auth") throw error;
        return {
          metricId,
          subscriptions: null,
          diagnostic: boundedProviderDiagnostic(error),
        };
      }
    },
  );

  const followerKeys = new Map<
    string,
    { id: string; type: SubscriptionRecord["follower"]["type"]; name?: string }
  >();
  for (const entry of loaded) {
    for (const subscription of entry.subscriptions ?? []) {
      const follower = subscription.follower;
      followerKeys.set(`${follower.type}\u0000${follower.id}`, follower);
    }
  }
  const entries = [...followerKeys.entries()];
  const resolvedNames = new Map<
    string,
    { name: string; diagnostic?: PulseProviderDiagnostic }
  >();

  // Group names come from a single site-group listing (Tableau REST has no
  // query-single-group endpoint), resolved once and cached for every group
  // follower across the requested metrics.
  const groupIdsToResolve = [
    ...new Set(
      entries
        .filter(([, follower]) => !follower.name && follower.type === "GROUP")
        .map(([, follower]) => follower.id),
    ),
  ];
  let groupNames = new Map<string, string>();
  let groupResolutionDiagnostic: PulseProviderDiagnostic | undefined;
  if (groupIdsToResolve.length > 0) {
    try {
      groupNames = await cachedGroupNames(
        session,
        groupIdsToResolve,
        dependencies,
      );
    } catch (error) {
      if (error instanceof TableauError && error.kind === "auth") throw error;
      groupResolutionDiagnostic = boundedProviderDiagnostic(error);
    }
  }

  await mapWithConcurrency(
    entries,
    PROVIDER_CONCURRENCY,
    async ([key, follower]) => {
      if (follower.name && follower.type !== "UNKNOWN") {
        resolvedNames.set(key, { name: follower.name });
        return;
      }
      if (follower.type === "GROUP") {
        const name = groupNames.get(follower.id);
        if (name) {
          resolvedNames.set(key, { name });
        } else {
          resolvedNames.set(key, {
            name: follower.id,
            diagnostic: groupResolutionDiagnostic ?? {
              message: `Group ${follower.id} was not found in the site group listing.`,
            },
          });
        }
        return;
      }
      if (follower.type === "USER") {
        try {
          const name = await cachedUserName(session, follower.id, dependencies);
          resolvedNames.set(key, { name: name ?? follower.id });
        } catch (error) {
          if (error instanceof TableauError && (error.kind === "auth" || error.status === 429))
            throw error;
          resolvedNames.set(key, {
            name: follower.id,
            diagnostic: boundedProviderDiagnostic(error),
          });
        }
        return;
      }
      resolvedNames.set(key, {
        name: follower.name ?? follower.id,
        diagnostic: {
          message: `Follower ${follower.id} has an unsupported follower type.`,
        },
      });
    },
  );

  return loaded.map((entry) => {
    if (!entry.subscriptions) {
      const diagnostic = entry.diagnostic ?? {
        message: "Follower details are unavailable.",
      };
      return {
        metricId: entry.metricId,
        followers: [],
        status: "unavailable" as const,
        diagnostics: [diagnostic],
        errors: [diagnosticMessage(diagnostic)],
      };
    }
    const diagnostics: PulseProviderDiagnostic[] = [];
    const followers = entry.subscriptions.map((subscription) => {
      const follower = subscription.follower;
      const resolved = resolvedNames.get(
        `${follower.type}\u0000${follower.id}`,
      );
      if (resolved?.diagnostic) diagnostics.push(resolved.diagnostic);
      return {
        id: follower.id,
        name: resolved?.name ?? follower.name ?? follower.id,
        type: follower.type,
      };
    });
    return {
      metricId: entry.metricId,
      followers: deduplicateFollowers(followers),
      status:
        diagnostics.length > 0 ? ("partial" as const) : ("available" as const),
      diagnostics,
      errors: diagnostics.map(diagnosticMessage),
    };
  });
}

async function cachedUserName(
  session: TableauSession,
  userId: string,
  dependencies: SubscriptionDependencies,
): Promise<string | null> {
  const now = Date.now();
  const key = nameCacheKey(session, "USER", userId);
  const cached = nameCache.get(key);
  if (cached && cached.expiresAt > now) {
    touch(nameCache, key, cached);
    return cached.name;
  }
  const name = await dependencies.getUserName(session, userId);
  nameCache.set(key, { name, expiresAt: now + NAME_CACHE_TTL_MS });
  evictNameCache();
  return name;
}

/**
 * Resolve group ids to names, hitting the cache first and falling back to a
 * single site-group listing for the remaining ids. Returns only the ids that
 * resolved to a name; unknown ids are cached as misses so a follower that
 * vanished from the site does not re-list on every request.
 */
async function cachedGroupNames(
  session: TableauSession,
  groupIds: string[],
  dependencies: SubscriptionDependencies,
): Promise<Map<string, string>> {
  const now = Date.now();
  const resolved = new Map<string, string>();
  const missing: string[] = [];
  for (const id of groupIds) {
    const key = nameCacheKey(session, "GROUP", id);
    const cached = nameCache.get(key);
    if (cached && cached.expiresAt > now) {
      touch(nameCache, key, cached);
      if (cached.name) resolved.set(id, cached.name);
    } else {
      missing.push(id);
    }
  }
  if (missing.length > 0) {
    const groups = await dependencies.listGroups(session);
    const byId = new Map(groups.map((group) => [group.id, group.name]));
    for (const id of missing) {
      const name = byId.get(id) ?? null;
      nameCache.set(nameCacheKey(session, "GROUP", id), {
        name,
        expiresAt: now + NAME_CACHE_TTL_MS,
      });
      if (name) resolved.set(id, name);
    }
    evictNameCache();
  }
  return resolved;
}

function nameCacheKey(
  session: TableauSession,
  type: "USER" | "GROUP",
  id: string,
): string {
  return `${sessionCacheKey(session)}\u0000${type}\u0000${id}`;
}

function evictNameCache(): void {
  while (nameCache.size > MAX_NAME_CACHE_ENTRIES) {
    const oldest = nameCache.keys().next().value as string | undefined;
    if (!oldest) break;
    nameCache.delete(oldest);
  }
}

export type FollowTargetInventory = PulseFollowTargets;

/**
 * Merge the full site group and user inventory into a single follow-target list.
 * REST API 3.27 rejects server-side `name:has:` filtering (400065), so there is
 * no `search` here: the picker loads the whole inventory once and filters
 * locally. Both listings are exhaustive - the whole directory is always returned
 * so every group and user is selectable.
 */
export async function getFollowTargets(
  session: TableauSession,
  dependencies: SubscriptionDependencies = defaultDependencies,
): Promise<FollowTargetInventory> {
  const errors: string[] = [];
  const [groupsResult, usersResult] = await Promise.allSettled([
    dependencies.listGroups(session),
    dependencies.listUsers(session),
  ]);

  let groups: Array<{ id: string; name: string }> = [];
  if (groupsResult.status === "fulfilled") {
    groups = groupsResult.value;
  } else {
    rethrowIfAuth(groupsResult.reason);
    errors.push(
      `Group inventory unavailable: ${diagnosticMessage(boundedProviderDiagnostic(groupsResult.reason))}`,
    );
  }

  let users: Array<{ id: string; name: string }> = [];
  if (usersResult.status === "fulfilled") {
    users = usersResult.value;
  } else {
    rethrowIfAuth(usersResult.reason);
    errors.push(
      `User inventory unavailable: ${diagnosticMessage(boundedProviderDiagnostic(usersResult.reason))}`,
    );
  }

  return { targets: buildFollowTargets(groups, users), errors };
}

function rethrowIfAuth(error: unknown): void {
  if (error instanceof TableauError && error.kind === "auth") throw error;
}

export function clearSubscriptionCaches(): void {
  nameCache.clear();
  clearUserGroupMemberships();
}
