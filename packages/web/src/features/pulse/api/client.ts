import {
  PulseDraftRecordSchema,
  TableauThrottleMetadataSchema,
  type TableauThrottleMetadata,
  PulseDraftPageSchema,
  PulseReceiptPageSchema,
  type PulseListQuery,
  type PulseDraftListQuery,
  PulseAuthorProposalSchema,
  PulsePublishPlanSchema,
  PulsePublicationAttemptSchema,
  PulsePublishReceiptSchema,
  PulseDeletePlanSchema,
  PulseDeleteResultSchema,
  type CreatePulseDraftRequest,
  type SavePulseDraftRequest,
  type PublishPulseDraftRequest,
  type PreparePulseDeleteRequest,
  type ExecutePulseDeleteRequest,
  type PulseWorkspaceDocumentV1,
} from "@pulse-metric-studio/shared";
import { captureSessionOwner, notifySessionExpired, ownedPulseUrl, type SessionOwner } from "../shell/session-events";
import { desktopFetch } from "../../../desktop-transport";
import { cancelMutationJob, mutationJobRequest, readMutationJob, type MutationJobResult, type MutationJobObserver } from "./mutation-jobs";

export class PulseApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown,
    public readonly throttle?: TableauThrottleMetadata,
  ) {
    super(message);
    this.name = "PulseApiError";
  }
}

export async function pulseRequest(
  url: string,
  method = "GET",
  body?: unknown,
): Promise<unknown> {
  const owner = captureSessionOwner();
  const response = await desktopFetch(url, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) notifySessionExpired(owner);
    throw pulseResponseError(response.status, data);
  }
  return data;
}

/** The error a failed Pulse API answer carries. */
export function pulseResponseError(status: number, data: unknown): PulseApiError {
  const record =
    data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const error =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : {};
  const message =
    typeof error.message === "string"
      ? error.message
      : typeof record.error === "string"
        ? record.error
        : typeof record.message === "string"
          ? record.message
          : `Request failed (${status})`;
  return new PulseApiError(
    message,
    status,
    typeof error.code === "string"
      ? error.code
      : typeof record.code === "string"
        ? record.code
        : undefined,
    error.details ?? record.details,
    TableauThrottleMetadataSchema.safeParse(record.throttle).success ? TableauThrottleMetadataSchema.parse(record.throttle) : undefined,
  );
}

function listUrl(
  resource: string,
  query: Partial<PulseDraftListQuery> = {},
): string {
  const params = new URLSearchParams({
    offset: String(query.offset ?? 0),
    limit: String(query.limit ?? 20),
  });
  if (query.q) params.set("q", query.q);
  for (const field of ["connectionId", "serverUrl", "siteId"] as const)
    if (query[field]) params.set(field, query[field]);
  return `/api/pulse/${resource}?${params}`;
}

/**
 * Sends a publication change that runs as a Tableau mutation job and answers
 * with its receipt once the job finishes.
 */
async function receiptJobRequest(path: string, body: unknown, observe?: MutationJobObserver, receiptId?: string) {
  const owner = captureSessionOwner();
  const result = await mutationJobRequest(path, body, owner, observe);
  if (receiptId && result.status === 404 && pulseResponseError(result.status, result.data).code === "job_not_found")
    return readReceipt(receiptId);
  return receiptFromJob(result, owner);
}

function receiptFromJob(result: MutationJobResult, owner: SessionOwner | null) {
  if (!result.ok) {
    if (result.status === 401) notifySessionExpired(owner);
    throw pulseResponseError(result.status, result.data);
  }
  return PulsePublishReceiptSchema.parse(result.data);
}

function attemptUrl(id: string, owner: SessionOwner, commandId?: string, abandon = false) {
  const prefix = `/api/pulse/drafts/${encodeURIComponent(id)}/publication-attempt`;
  return ownedPulseUrl(commandId ? `${prefix}/${encodeURIComponent(commandId)}${abandon ? "/abandon" : ""}` : prefix, owner);
}

const attemptResponse = (body: unknown) => PulsePublicationAttemptSchema.nullable().parse(
  (body as { attempt?: unknown } | null)?.attempt,
);

async function readReceipt(id: string) {
  return PulsePublishReceiptSchema.parse(await pulseRequest(`/api/pulse/receipts/${encodeURIComponent(id)}`));
}

export const pulseApi = {
  listDrafts: async (query: Partial<PulseDraftListQuery> = {}) =>
    PulseDraftPageSchema.parse(await pulseRequest(listUrl("drafts", query))),
  createDraft: async (input: CreatePulseDraftRequest) =>
    PulseDraftRecordSchema.parse(
      await pulseRequest("/api/pulse/drafts", "POST", input),
    ),
  readDraft: async (id: string) =>
    PulseDraftRecordSchema.parse(
      await pulseRequest(`/api/pulse/drafts/${encodeURIComponent(id)}`),
    ),
  saveDraft: async (id: string, input: SavePulseDraftRequest) =>
    PulseDraftRecordSchema.parse(
      await pulseRequest(
        `/api/pulse/drafts/${encodeURIComponent(id)}`,
        "PUT",
        input,
      ),
    ),
  deleteDraft: async (id: string, expectedRevision: number) => {
    await pulseRequest(
      `/api/pulse/drafts/${encodeURIComponent(id)}`,
      "DELETE",
      { expectedRevision },
    );
  },
  propose: async (
    id: string,
    baseRevision: number,
    message: string,
    document?: PulseWorkspaceDocumentV1,
  ) =>
    PulseAuthorProposalSchema.parse(
      await pulseRequest(
        `/api/pulse/drafts/${encodeURIComponent(id)}/proposals`,
        "POST",
        { baseRevision, message, document },
      ),
    ),
  preview: async (id: string, expectedRevision: number) =>
    PulsePublishPlanSchema.parse(
      await pulseRequest(
        `/api/pulse/drafts/${encodeURIComponent(id)}/publish-preview`,
        "POST",
        { expectedRevision },
      ),
    ),
  preparePublication: async (id: string, input: PublishPulseDraftRequest, owner: SessionOwner) =>
    attemptResponse(await pulseRequest(attemptUrl(id, owner), "POST", input)),
  readPublication: async (id: string, owner: SessionOwner, commandId?: string) =>
    attemptResponse(await pulseRequest(attemptUrl(id, owner, commandId))),
  abandonPublication: async (id: string, input: PublishPulseDraftRequest, owner: SessionOwner) =>
    attemptResponse(await pulseRequest(attemptUrl(id, owner, input.commandId, true), "POST", input)),
  watchPublication: async (jobId: string, owner: SessionOwner, observe: MutationJobObserver) =>
    receiptFromJob(await readMutationJob(jobId, owner, observe), owner),
  publish: (id: string, input: PublishPulseDraftRequest, observe?: MutationJobObserver) =>
    receiptJobRequest(`/api/pulse/drafts/${encodeURIComponent(id)}/publish`, input, observe),
  listReceipts: async (query: Partial<PulseListQuery> = {}) =>
    PulseReceiptPageSchema.parse(
      await pulseRequest(listUrl("receipts", query)),
    ),
  readReceipt,
  undo: (id: string, observe?: MutationJobObserver) =>
    receiptJobRequest(`/api/pulse/receipts/${encodeURIComponent(id)}/undo`, {}, observe, id),
  deletePublicationGroup: (id: string, groupId: string, observe?: MutationJobObserver) =>
    receiptJobRequest(`/api/pulse/receipts/${encodeURIComponent(id)}/delete-group`, { groupId }, observe, id),
  /** Stops sending a running publication job's remaining writes. */
  cancelJob: (id: string, owner: SessionOwner | null = captureSessionOwner()) => cancelMutationJob(id, owner),
  previewDelete: async (input: PreparePulseDeleteRequest) =>
    PulseDeletePlanSchema.parse(
      await pulseRequest("/api/pulse/registry/delete-preview", "POST", input),
    ),
  delete: async (input: ExecutePulseDeleteRequest, observe?: MutationJobObserver) => {
    const owner = captureSessionOwner();
    const result = await mutationJobRequest("/api/pulse/registry/delete", input, null, observe);
    if (!result.ok) {
      if (result.status === 401) notifySessionExpired(owner);
      throw pulseResponseError(result.status, result.data);
    }
    return PulseDeleteResultSchema.parse(result.data);
  },
};
export type PulseApi = typeof pulseApi;
