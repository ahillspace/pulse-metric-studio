import { randomUUID } from "node:crypto";
import {
  getFieldCatalog,
  getJson,
  apiPath,
  sanitizeProviderMessage,
  TableauError,
  getGroupCreationAccess,
  getSessionContext,
  tableauMutationProgress,
  TableauMutationPacer,
  TableauMutationNotSentError,
  TableauMutationStoppedError,
  withTableauWriteCheck,
  type TableauSession,
} from "@pulse-metric-studio/core";
import {
  isPulseDuplicateDefinition,
  reconcilePulseMetric,
  validatePulseDocument,
  type DatasourceCatalog,
  type PublishPulseDraftRequest,
  type PulseDefinitionSummary,
  type PulseDiagnostic,
  type PulseDraftRecord,
  type PulsePublishItemReceipt,
  type PulsePublicationAttempt,
  type PulsePublishPlan,
  type PulsePublishReceipt,
  type PulseFollowReceipt,
  type PulseSelfRecipient,
} from "@pulse-metric-studio/shared";
import {
  buildCreatePayloads,
  validateSelection,
} from "../adapters/tableau/serializer.js";
import { emptyFollowReceipt } from "../persistence/migrations.js";
import {
  activePublishRuns,
  PulseRepository,
} from "../persistence/repository.js";
import { addUserToGroup, ensureGroup, deleteGroup, GroupLookupError } from "../pulse/groups.js";
import {
  batchCreateGroupSubscriptions,
  batchCreateUserSubscriptions,
  SubscriptionBatchInterrupted,
  createDefinition,
  deleteDefinition,
  resolveDefaultMetricId,
} from "../pulse/pulse-client.js";
import { requirePulseOwner, verifyExpectedSession, type ExpectedSessionOwner } from "./context.js";
import { PulseApplicationError } from "./errors.js";
import { fingerprint } from "./fingerprint.js";
import { invalidatePulseDefinitionInventory } from "./inventory.js";
import { pulseOperationDiagnostic, pulseOperationErrorMessage, type PulseOperation } from '../pulse/operation-errors.js';

export interface PublishDependencies {
  catalog(
    session: TableauSession,
    datasourceLuid: string,
  ): Promise<DatasourceCatalog>;
  create: typeof createDefinition;
  resolve: typeof resolveDefaultMetricId;
  ensureGroup: typeof ensureGroup;
  addMember: typeof addUserToGroup;
  subscribe: typeof batchCreateGroupSubscriptions;
  subscribeUser: typeof batchCreateUserSubscriptions;
  groupCreationAccess: typeof getGroupCreationAccess;
  deleteDefinition: typeof deleteDefinition;
  deleteGroup: typeof deleteGroup;
  currentUser(session: TableauSession): Promise<string>;
}
export async function currentPulseCatalog(
  session: TableauSession,
  datasourceLuid: string,
): Promise<DatasourceCatalog> {
  return getFieldCatalog(session, datasourceLuid, undefined, { refresh: true });
}
const defaultDependencies: PublishDependencies = {
  catalog: currentPulseCatalog,
  create: createDefinition,
  resolve: resolveDefaultMetricId,
  ensureGroup,
  addMember: addUserToGroup,
  subscribe: batchCreateGroupSubscriptions,
  subscribeUser: batchCreateUserSubscriptions,
  groupCreationAccess: getGroupCreationAccess,
  deleteDefinition,
  deleteGroup,
  currentUser: async (session) => {
    const result = await getJson<{ user?: { id?: string; luid?: string } }>(
      session,
      apiPath(session, "/users/current"),
    );
    return result.user?.id ?? result.user?.luid ?? "";
  },
};

/** A metric the publication never sent because it stopped first. */
export const PUBLICATION_STOPPED_METRIC = "Not sent: the publication stopped before this metric.";
/** A follow the publication never sent because it stopped first. */
export const PUBLICATION_STOPPED_FOLLOW = "Not sent: the publication stopped before this follow.";
/** A digest group step the publication never sent because it stopped first. */
export const PUBLICATION_STOPPED_STEP = "Not sent: the publication stopped before this step.";

/**
 * A publication operation after admission: a receipt that already answers it,
 * or the owning session and the run that sends its Tableau writes.
 */
export type PulsePublicationCommand =
  | { receipt: PulsePublishReceipt }
  | { session: TableauSession; existingJobId: string }
  | { session: TableauSession; jobId?: string; run(): Promise<PulsePublishReceipt> };

// Session generations start over on process restart. A review belongs to one launch.
const launchId = randomUUID();

function publishRequestHash(draftId: string, request: PublishPulseDraftRequest): string {
  return fingerprint({
    draftId,
    expectedRevision: request.expectedRevision,
    previewFingerprint: request.previewFingerprint,
  });
}

/** Tableau never received this write, so it has no effect to report or undo. */
function unsent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "sent" in error && error.sent === false);
}

function guardedWrite<T>(check: () => void, work: () => Promise<T>): Promise<T> {
  return withTableauWriteCheck(() => {
    try {
      check();
    } catch (error) {
      if (error instanceof PulseApplicationError) throw new TableauMutationNotSentError(error.message);
      throw error;
    }
  }, work);
}

function definitiveRejection(error: unknown): boolean {
  return error instanceof TableauError && [400, 401, 403, 422, 429].includes(error.status);
}

function deletionStatusAfterError(
  error: unknown,
  previous: PulsePublishItemReceipt["undoStatus"] | undefined,
): "deleted" | "failed" | "unknown" {
  const locallyRefused = unsent(error);
  if (!locallyRefused && error instanceof TableauError && error.status === 404) return "deleted";
  // Rejecting this request provides no evidence about an earlier lost response.
  if (previous === "unknown") return "unknown";
  return locallyRefused || definitiveRejection(error) ? "failed" : "unknown";
}

export function digestGroupName(
  datasourceName: string,
  audience: string,
): string {
  return `pmStudio - ${datasourceName} - ${audience}`;
}

function diagnostic(error: unknown, operation: PulseOperation = 'publish', session?: TableauSession): PulseDiagnostic {
  return {
    ...pulseOperationDiagnostic(error, operation, session ? [session.token] : []),
    ...(error instanceof PulseApplicationError ? { code: error.code } : {}),
  };
}

function followFailureStatus(error: unknown): "not_attempted" | "failed" | "unknown" {
  if (unsent(error)) return "not_attempted";
  if (error instanceof GroupLookupError || definitiveRejection(error)) return "failed";
  return error instanceof TableauError && (error.kind === "auth" || error.status === 404) ? "failed" : "unknown";
}

function definitionSummary(
  draft: PulseDraftRecord,
  catalog: DatasourceCatalog,
  fieldId: string,
): PulseDefinitionSummary {
  const metric = reconcilePulseMetric(
    catalog,
    draft.document.metrics[fieldId]!,
  );
  return {
    version: 1,
    fieldId: metric.fieldId,
    fieldLabel: metric.fieldLabel,
    aggregation: metric.aggregation,
    timeDimensionFieldId: metric.timeDimensionFieldId,
    timeDimensionLabel:
      catalog.timeDimensions.find(
        (field) => field.id === metric.timeDimensionFieldId,
      )?.label ?? "",
    temporality: metric.temporality,
    cumulative: metric.cumulative,
    slicers: Object.values(draft.document.slicers)
      .filter((slicer) => slicer.active)
      .map(({ fieldId, fieldLabel }) => ({ fieldId, fieldLabel })),
  };
}

export class PulsePublishService {
  private readonly dependencies: PublishDependencies;
  private readonly undoInFlight = new Set<string>();
  private readonly resolvedUsers = new WeakMap<object, string>();
  constructor(
    private readonly repository = new PulseRepository(),
    dependencies: Partial<PublishDependencies> = {},
  ) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  private async prepare(draftId: string, revision: number) {
    const draft = this.repository.assertRevision(draftId, revision);
    const session = requirePulseOwner(draft.context);
    const initialUserId = session.userId;
    const capturedContext = getSessionContext(session);
    const assertOwner = () => {
      requirePulseOwner(draft.context, session);
      if (session.userId !== initialUserId || getSessionContext(session) !== capturedContext)
        throw new PulseApplicationError('tableau_context_changed', 'The Tableau account changed. Review this publication again.', 409);
    };
    let capturedUserId = this.knownUser(session);
    if (!capturedUserId && draft.document.followMode !== 'self') {
      capturedUserId = await this.dependencies.currentUser(session);
      assertOwner();
      if (capturedUserId) this.resolvedUsers.set(capturedContext!, capturedUserId);
    }
    const mode = draft.document.followMode;
    if (!capturedUserId?.trim())
      throw new PulseApplicationError('tableau_user_unavailable', 'Reconnect to Tableau to identify the publishing account.', 401);
    const selfRecipient: PulseSelfRecipient | undefined = mode === 'self' ? { id: capturedUserId, ...(session.userName ? { name: session.userName } : {}) } : undefined;
    const catalog = await this.dependencies.catalog(
      session,
      draft.context.datasourceLuid,
    );
    assertOwner();
    const groupAccess = mode === 'group' ? this.dependencies.groupCreationAccess(session) : undefined;
    const assertGroupAccess = () => {
      assertOwner();
      if (mode !== 'group') return;
      const access = this.dependencies.groupCreationAccess(session);
      if (access.state !== 'allowed')
        throw new PulseApplicationError('tableau_group_creation_unavailable', access.message, access.state === 'denied' ? 403 : 409, { groupCreation: access });
    };
    this.repository.assertRevision(draftId, revision);
    if (catalog.datasourceLuid !== draft.context.datasourceLuid)
      throw new PulseApplicationError(
        "catalog_context_mismatch",
        "The returned catalog belongs to a different datasource.",
        409,
      );
    const metrics = Object.fromEntries(
      Object.entries(draft.document.metrics).map(([id, metric]) => [
        id,
        reconcilePulseMetric(catalog, metric),
      ]),
    );
    const input = { metrics, slicers: draft.document.slicers, catalog };
    const issues = [
      ...validatePulseDocument(draft.document, catalog),
      ...validateSelection(input),
      ...(groupAccess && groupAccess.state !== 'allowed' ? [{ field: 'followMode', message: groupAccess.message }] : []),
    ];
    const uniqueIssues = [
      ...new Map(
        issues.map((issue) => [`${issue.field}\0${issue.message}`, issue]),
      ).values(),
    ];
    const payloads = uniqueIssues.length ? [] : buildCreatePayloads(input);
    const summaries = Object.entries(draft.document.metrics)
      .filter(([, metric]) => metric.active)
      .map(([fieldId, metric]) => ({
        ...definitionSummary(draft, catalog, fieldId),
        name: metric.name,
        description: metric.description,
      }));
    const previewFingerprint = fingerprint({
      serializerVersion: 2,
      context: draft.context,
      payloads,
      followMode: mode,
      authenticatedOwner: { connectionId: capturedContext?.connectionId, serverUrl: session.serverUrl, siteId: session.siteId, userId: capturedUserId, sessionGeneration: capturedContext?.generation, launchId },
      selfTarget: selfRecipient?.id,
      audience: draft.document.digestAudience,
    });
    const plan: PulsePublishPlan = {
      draftId,
      revision,
      context: draft.context,
      datasourceName: draft.datasourceName,
      previewFingerprint,
      metrics: summaries,
      digestAudience: draft.document.digestAudience,
      followMode: mode,
      ...(selfRecipient ? { selfRecipient } : {}),
      issues: uniqueIssues,
    };
    return { draft, session, userId: capturedUserId, payloads, plan, assertGroupAccess, assertOwner };
  }
  async preview(draftId: string, revision: number): Promise<PulsePublishPlan> {
    return (await this.prepare(draftId, revision)).plan;
  }

  private knownUser(session: TableauSession): string {
    return session.userId || this.resolvedUsers.get(getSessionContext(session)!) || '';
  }
  private actor(draft: PulseDraftRecord): { session: TableauSession; user: string } {
    const session = requirePulseOwner(draft.context);
    const user = this.knownUser(session);
    if (!user) throw new PulseApplicationError('tableau_user_unavailable', 'Reconnect to identify the publishing account.', 401);
    return { session, user };
  }
  attempt(draftId: string, commandId?: string): PulsePublicationAttempt | null {
    const { user } = this.actor(this.repository.getDraft(draftId));
    return this.repository.publicationAttempt(draftId, user, commandId);
  }
  /** First handshake commits the reviewed identity, without starting a job or contacting Tableau. */
  prepareAttempt(draftId: string, request: PublishPulseDraftRequest): PulsePublicationAttempt {
    const draft = this.repository.getDraft(draftId);
    const { user } = this.actor(draft);
    const hash = publishRequestHash(draftId, request);
    const stage = this.repository.commandStage(request.commandId, hash);
    if (!stage) this.repository.prepareCommand(draft, user, request, hash);
    const attempt = this.repository.publicationAttempt(draftId, user, request.commandId);
    if (!attempt) throw new PulseApplicationError('publish_command_unavailable', 'This command has been retired or belongs to a different account.', 409);
    return attempt;
  }
  abandon(draftId: string, request: PublishPulseDraftRequest): PulsePublicationAttempt {
    const { user } = this.actor(this.repository.getDraft(draftId));
    const hash = publishRequestHash(draftId, request);
    const stage = this.repository.commandStage(request.commandId, hash);
    const message = 'This publication command is retired. Review a new plan before publishing.';
    if (!stage || stage === 'retired') {
      if (!stage) this.repository.retireCommand(request.commandId, hash);
      return { draftId, request, state: 'rejected', message };
    }
    const attempt = this.repository.publicationAttempt(draftId, user, request.commandId);
    if (!attempt) throw new PulseApplicationError('publish_command_unavailable', 'This publication belongs to a different account.', 409);
    if (attempt.state !== 'prepared') return attempt;
    this.repository.rejectCommand(request.commandId, message);
    return { ...attempt, state: 'rejected', message };
  }
  publish(draftId: string, request: PublishPulseDraftRequest, owner?: ExpectedSessionOwner): PulsePublicationCommand {
    const id = request.commandId;
    const stage = this.repository.commandStage(id, publishRequestHash(draftId, request));
    // Historical replay is read-only. It works offline and after draft deletion.
    if (stage === 'admitted') return { receipt: this.repository.getReceipt(id) };
    if (stage === 'retired') throw new PulseApplicationError('publish_command_retired', 'This publication was cleared and cannot be repeated.', 409);
    verifyExpectedSession(owner);
    const attempt = this.prepareAttempt(draftId, request);
    const session = requirePulseOwner(this.repository.getDraft(draftId).context);
    if (attempt.state === 'preparing' && attempt.jobId) return { session, existingJobId: attempt.jobId };
    if (attempt.state !== 'prepared') throw new PulseApplicationError('publish_command_rejected', attempt.message ?? 'Review a new plan before publishing.', 409);
    this.repository.startCommand(id);
    activePublishRuns.add(id);
    return { session, jobId: id, run: async () => {
      try {
        await this.execute(draftId, request);
      } catch (error) {
        // Conditional update: after admission the receipt and its write-ahead evidence win.
        this.repository.rejectCommand(id, error instanceof PulseApplicationError ? error.message : 'Publication preparation failed. Review again.');
        throw error;
      } finally {
        activePublishRuns.delete(id);
      }
      return this.repository.getReceipt(id);
    } };
  }

  private async execute(draftId: string, request: PublishPulseDraftRequest): Promise<void> {
    const { draft, session, userId, payloads, plan, assertGroupAccess, assertOwner } = await this.prepare(
      draftId,
      request.expectedRevision,
    );
    assertGroupAccess();
    if (plan.issues.length)
      throw new PulseApplicationError(
        "publish_validation_failed",
        "Correct the draft before publishing.",
        422,
        { issues: plan.issues },
      );
    if (request.previewFingerprint !== plan.previewFingerprint)
      throw new PulseApplicationError(
        "publish_preview_changed",
        "The reviewed publication changed. Review a new preview before publishing.",
        409,
      );
    const items: PulsePublishItemReceipt[] = plan.metrics.map(
      ({ name, description: _description, ...summary }, itemIndex) => ({
        itemIndex,
        name,
        summary,
        definitionId: null,
        metricId: null,
        creationStatus: "not_attempted",
        resolutionStatus: null,
        diagnostic: null,
        undoStatus: null,
        undoDiagnostic: null,
      }),
    );
    const follow = emptyFollowReceipt(draft.document.followMode, items.length, plan.selfRecipient);
    // No await separates this current permission/owner check, admission, and the first write.
    assertGroupAccess();
    this.repository.admit({
      id: request.commandId,
      digestAudience: plan.digestAudience,
      siteContentUrl: session.siteContentUrl,
      items,
      follow,
    });
    await guardedWrite(() => {
      assertGroupAccess();
      this.repository.checkRevision(draftId, request.expectedRevision);
    }, async () => {
      // The job reports one step per metric created and one per follow requested.
      tableauMutationProgress.total(items.length + follow.subscriptions.length);
      // Creates, the digest group, and its membership share one pacer, so they
      // reach Tableau as one paced sequence of writes.
      const pacer = new TableauMutationPacer();
      let authenticationFailed = false;
      // Set once a write was never sent: the publication sends nothing after it.
      let stopped = false;
      let subscriptionsSettled = false;
      for (const item of items) {
        if (stopped || authenticationFailed) {
          if (stopped) {
            item.diagnostic = { message: PUBLICATION_STOPPED_METRIC };
            this.repository.saveItem(request.commandId, item);
          }
          tableauMutationProgress.completed();
          continue;
        }
        assertOwner();
        item.creationStatus = "unknown";
        this.repository.saveItem(request.commandId, item);
        let created: Awaited<ReturnType<typeof createDefinition>>;
        try {
          created = await pacer.send(() => this.dependencies.create(
            session,
            payloads[item.itemIndex]!,
          ));
        } catch (error) {
          if (unsent(error)) {
            stopped = true;
            item.creationStatus = "not_attempted";
            item.diagnostic = error instanceof TableauMutationNotSentError
              ? { message: error instanceof TableauMutationStoppedError ? PUBLICATION_STOPPED_METRIC : error.message }
              : diagnostic(error, 'publish', session);
          } else {
            item.diagnostic = diagnostic(error, 'publish', session);
            if (definitiveRejection(error) || isPulseDuplicateDefinition(item.diagnostic.status, item.diagnostic.providerCode))
              item.creationStatus = "not_created";
            authenticationFailed = error instanceof TableauError && error.kind === "auth";
          }
          this.repository.saveItem(request.commandId, item);
          tableauMutationProgress.completed();
          continue;
        } finally {
          // Both a lost response and a successful create awaiting its ID check can change inventory.
          if (item.creationStatus === "unknown") invalidatePulseDefinitionInventory(session);
        }
        if (!created.definitionId) {
          item.diagnostic = {
            message:
              "Tableau returned no definition identifier. Inspect Tableau before retrying this item.",
          };
          this.repository.saveItem(request.commandId, item);
          tableauMutationProgress.completed();
          continue;
        }
        item.definitionId = created.definitionId;
        item.creationStatus = "created";
        item.resolutionStatus = "pending";
        item.undoStatus = "pending";
        // A persistence exception leaves the loop immediately, before optional remote effects.
        this.repository.saveItem(request.commandId, item);
        try {
          assertOwner();
          item.metricId = await this.dependencies.resolve(
            session,
            created.definitionId,
          );
          item.resolutionStatus = item.metricId ? "resolved" : "pending";
        } catch (error) {
          if (unsent(error)) {
            // The metric exists; the publication stopped before confirming it.
            stopped = true;
          } else {
            item.resolutionStatus = "failed";
            item.diagnostic = diagnostic(error, 'visibility', session);
            authenticationFailed =
              error instanceof TableauError && error.kind === "auth";
          }
        }
        this.repository.saveItem(request.commandId, item);
        tableauMutationProgress.completed();
      }
      if (
        !stopped &&
        !authenticationFailed &&
        follow.mode === 'group' &&
        items.some((item) => item.creationStatus === "created")
      ) {
        assertGroupAccess();
        const name = digestGroupName(
          draft.datasourceName,
          draft.document.digestAudience,
        );
        follow.group = { status: "unknown", name };
        this.repository.saveFollow(request.commandId, follow);
        let group: Awaited<ReturnType<typeof ensureGroup>> | null = null;
        try {
          group = await pacer.send(() => this.dependencies.ensureGroup(session, name));
        } catch (error) {
          const status = followFailureStatus(error);
          stopped = status === "not_attempted";
          follow.group = {
            status,
            name,
            error: stopped ? PUBLICATION_STOPPED_STEP : pulseOperationErrorMessage(error, 'group', [session.token]),
          };
        }
        if (group)
          follow.group = {
            status: group.existedBefore ? "reused" : "created",
            id: group.id,
            name: group.name,
          };
        this.repository.saveFollow(request.commandId, follow);
        if (group) {
          assertOwner();
          follow.membership = { status: "unknown" };
          this.repository.saveFollow(request.commandId, follow);
          try {
            await pacer.send(() => this.dependencies.addMember(session, group.id, userId));
            follow.membership = { status: "created" };
          } catch (error) {
            const status = followFailureStatus(error);
            stopped = status === "not_attempted";
            authenticationFailed = error instanceof TableauError && error.kind === "auth";
            follow.membership = {
              status,
              error: stopped ? PUBLICATION_STOPPED_STEP : pulseOperationErrorMessage(error, 'membership', [session.token]),
            };
          }
          this.repository.saveFollow(request.commandId, follow);
          if (!authenticationFailed && !stopped) {
            subscriptionsSettled = true;
            ({ authenticationFailed, stopped } = await this.subscribeConfirmedMetrics(session, request.commandId, follow, items, { kind: 'GROUP', id: group.id }, assertOwner));
          }
        }
      }
      if (!stopped && !authenticationFailed && follow.mode === 'self' && plan.selfRecipient && items.some((item) => item.creationStatus === 'created')) {
        subscriptionsSettled = true;
        ({ stopped } = await this.subscribeConfirmedMetrics(session, request.commandId, follow, items, { kind: 'USER', id: plan.selfRecipient.id }, assertOwner));
      }
      if (stopped) {
        for (const subscription of follow.subscriptions)
          if (subscription.status === 'not_attempted' && !subscription.error) subscription.error = PUBLICATION_STOPPED_FOLLOW;
        this.repository.saveFollow(request.commandId, follow);
      }
      if (!subscriptionsSettled) tableauMutationProgress.completed(follow.subscriptions.length);
      this.repository.finish(request.commandId);
    });
  }

  /**
   * Tableau accepts the followers for one metric per request. Checkpoint that
   * unit before and after its write. The job's pacer spans all these calls.
   */
  private async subscribeConfirmedMetrics(
    session: TableauSession,
    commandId: string,
    follow: PulseFollowReceipt,
    items: PulsePublishItemReceipt[],
    target: { kind: 'USER' | 'GROUP'; id: string },
    assertOwner: () => void,
  ): Promise<{ authenticationFailed: boolean; stopped: boolean }> {
    for (const subscription of follow.subscriptions) {
      const item = items[subscription.itemIndex]!;
      if (item.creationStatus !== 'created' || !item.metricId) {
        subscription.status = 'skipped';
        subscription.error = item.resolutionStatus === 'failed' && item.diagnostic?.message
          ? `Default metric confirmation failed: ${item.diagnostic.message}`
          : 'No confirmed default metric is available.';
        this.repository.saveFollow(commandId, follow);
        tableauMutationProgress.completed();
        continue;
      }
      assertOwner();
      subscription.metricId = item.metricId;
      subscription.status = 'unknown';
      this.repository.saveFollow(commandId, follow);
      try {
        const results = target.kind === 'USER'
          ? await this.dependencies.subscribeUser(session, [{ metricId: item.metricId, userId: target.id }])
          : await this.dependencies.subscribe(session, [{ metricId: item.metricId, groupId: target.id }]);
        const result = results.find(row => row.metricId === item.metricId && row.targetId === target.id);
        subscription.status = result?.ok ? result.alreadyExists ? 'reused' : 'created' : result && !result.unknown ? 'failed' : 'unknown';
        if (result?.error) subscription.error = sanitizeProviderMessage(result.error);
      } catch (error) {
        const confirmation = error instanceof SubscriptionBatchInterrupted && error.phase === 'confirmation';
        const stopped = unsent(error);
        const authenticationFailed = error instanceof TableauError && error.kind === 'auth';
        // A failed confirmation read cannot rule out the preceding write.
        subscription.status = confirmation ? 'unknown' : followFailureStatus(error);
        subscription.error = stopped && !confirmation ? PUBLICATION_STOPPED_FOLLOW : pulseOperationErrorMessage(error, 'follow', [session.token]);
        this.repository.saveFollow(commandId, follow);
        tableauMutationProgress.completed(follow.subscriptions.length - subscription.itemIndex);
        return { authenticationFailed, stopped };
      }
      this.repository.saveFollow(commandId, follow);
    }
    return { authenticationFailed: false, stopped: false };
  }
  private receiptActor(id: string, context: NonNullable<PulsePublishReceipt['context']>, captured?: TableauSession): TableauSession {
    const session = requirePulseOwner(context, captured);
    const user = this.knownUser(session);
    if (!user || user !== this.repository.publicationUser(id))
      throw new PulseApplicationError('tableau_context_changed', 'Reconnect as the publishing account to change this publication.', 409);
    return session;
  }
  /** Claims a receipt for one operation, or refuses while another is running. */
  private claim(id: string): void {
    if (activePublishRuns.has(id) || this.undoInFlight.has(id))
      throw new PulseApplicationError(
        "publication_busy",
        "Wait for the current operation to finish.",
        409,
      );
    this.undoInFlight.add(id);
  }
  /**
   * Admits deleting the exact group a publication created. A group already
   * deleted answers with its receipt; otherwise the deletion runs as a job.
   */
  deleteCreatedGroup(
    id: string,
    approvedGroupId: string,
  ): PulsePublicationCommand {
    const receipt = this.repository.getReceipt(id);
    const group = receipt.follow.group;
    if (
      !receipt.context ||
      group.status !== "created" ||
      !group.id ||
      group.id !== approvedGroupId
    )
      throw new PulseApplicationError(
        "publication_group_not_owned",
        "Only the exact group created by this publication can be deleted.",
        409,
      );
    const context = receipt.context;
    const groupId = group.id;
    const session = this.receiptActor(id, context);
    this.claim(id);
    if (group.deletion?.status === "deleted") {
      this.undoInFlight.delete(id);
      return { receipt };
    }
    return { session, run: async () => {
      try {
        tableauMutationProgress.total(1);
        const previous = group.deletion;
        // Persist uncertainty before sending the deletion. Reopening never replays it.
        group.deletion = { status: "unknown" };
        this.repository.saveFollow(id, receipt.follow);
        try {
          await guardedWrite(() => this.receiptActor(id, context, session), () => this.dependencies.deleteGroup(session, groupId));
          group.deletion = { status: "deleted" };
        } catch (error) {
          if (error instanceof TableauMutationNotSentError) {
            // Stopping the job leaves the earlier outcome unchanged.
            if (previous) group.deletion = previous;
            else delete group.deletion;
          } else {
            const status = deletionStatusAfterError(error, previous?.status);
            group.deletion = status === "deleted" ? { status } : {
              status, message: pulseOperationErrorMessage(error, 'group-delete', [session.token]),
            };
          }
        }
        this.repository.saveFollow(id, receipt.follow);
        tableauMutationProgress.completed();
        return this.repository.getReceipt(id);
      } finally {
        this.undoInFlight.delete(id);
      }
    } };
  }
  /** Admits undoing a publication; its definition deletes run as a job. */
  undo(id: string): PulsePublicationCommand {
    const receipt = this.repository.getReceipt(id);
    if (!receipt.context)
      throw new PulseApplicationError(
        "receipt_owner_unknown",
        "This historical receipt has no verified owner and cannot authorize undo.",
        409,
      );
    const context = receipt.context;
    const session = this.receiptActor(id, context);
    this.claim(id);
    return { session, run: async () => {
      try {
        const eligible = receipt.items.filter(
          (item) =>
            item.creationStatus === "created" &&
            item.definitionId &&
            item.undoStatus !== "deleted",
        );
        tableauMutationProgress.total(eligible.length);
        const pacer = new TableauMutationPacer();
        for (const item of eligible) {
          requirePulseOwner(context, session);
          const previous = { undoStatus: item.undoStatus, undoDiagnostic: item.undoDiagnostic };
          item.undoStatus = "unknown";
          this.repository.saveItem(id, item);
          try {
            await guardedWrite(() => this.receiptActor(id, context, session), () => pacer.send(() => this.dependencies.deleteDefinition(session, item.definitionId!)));
            item.undoStatus = "deleted";
            item.undoDiagnostic = null;
          } catch (error) {
            if (error instanceof TableauMutationNotSentError) {
              // Stopping the job leaves the earlier outcome unchanged.
              Object.assign(item, previous);
            } else {
              item.undoStatus = deletionStatusAfterError(error, previous.undoStatus);
              item.undoDiagnostic =
                item.undoStatus === "deleted" ? null : diagnostic(error, 'delete', session);
            }
            if (unsent(error)) {
              this.repository.saveItem(id, item);
              break;
            }
          }
          this.repository.saveItem(id, item);
          invalidatePulseDefinitionInventory(session);
          tableauMutationProgress.completed();
        }
        return this.repository.getReceipt(id);
      } finally {
        this.undoInFlight.delete(id);
      }
    } };
  }
}
