import { getDb, type Db } from "@pulse-metric-studio/core";
import {
  emptyPulseDocument,
  pulseReceiptHasUncertainty,
  PulseDraftRecordSchema,
  PulseDraftSummarySchema,
  PulseListQuerySchema,
  PulseDraftListQuerySchema,
  PulsePublishReceiptSchema,
  PulsePublishReceiptSummarySchema,
  PulseWorkspaceDocumentV1Schema,
  type CreatePulseDraftRequest,
  type PulseDraftPage,
  type PulseDraftRecord,
  type PulseFollowReceipt,
  type PublishPulseDraftRequest,
  type PulsePublicationAttempt,
  type PulseListQuery,
  type PulseDraftListQuery,
  type PulsePublishItemReceipt,
  type PulsePublishReceipt,
  type PulseReceiptPage,
  type SavePulseDraftRequest,
} from "@pulse-metric-studio/shared";
import crypto from "node:crypto";
import { PulseApplicationError } from "../application/errors.js";
import { emptyFollowReceipt } from "./migrations.js";
import type { PublishItemRow, PublishRunRow, WorkspaceRow } from "./rows.js";

// Match MAX_RESPONSE in src-tauri/src/pulse_transport.rs for draft detail reads.
const MAX_DRAFT_RECORD_BYTES = 16 * 1024 * 1024;

export const activePublishRuns = new Set<string>();

type DraftMetadataRow = Omit<WorkspaceRow, "document_json">;

function draftMetadata(row: DraftMetadataRow) {
  return {
    id: row.id,
    context: {
      connectionId: row.connection_id,
      serverUrl: row.server_url,
      siteId: row.site_id,
      datasourceLuid: row.datasource_luid,
    },
    datasourceName: row.datasource_name,
    schemaVersion: row.schema_version,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}

function decodeDraft(row: WorkspaceRow): PulseDraftRecord {
  if (row.schema_version !== 1)
    throw new PulseApplicationError(
      "draft_schema_unsupported",
      "This draft requires a newer app.",
      409,
    );
  return PulseDraftRecordSchema.parse({
    ...draftMetadata(row),
    document: JSON.parse(row.document_json),
  });
}

type ReceiptMetadataRow = Omit<
  PublishRunRow,
  "request_hash" | "follow_receipt_json" | "draft_id" | "expected_revision" | "preview_fingerprint" | "stage" | "rejection"
>;

function receiptMetadata(row: ReceiptMetadataRow, hasUndoableItems: boolean) {
  const context =
    row.server_url && row.site_id
      ? {
          connectionId: row.connection_id,
          serverUrl: row.server_url,
          siteId: row.site_id,
          datasourceLuid: row.datasource_luid,
        }
      : null;
  const publishing = activePublishRuns.has(row.id);
  return {
    id: row.id,
    context,
    connectionId: row.connection_id,
    datasourceLuid: row.datasource_luid,
    datasourceName: row.datasource_name,
    digestAudience: row.digest_audience ?? undefined,
    siteContentUrl: row.site_content_url ?? undefined,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    publishing,
    interrupted: !publishing && row.finished_at === null,
    undoEligible: Boolean(context && row.user_id) && !publishing && hasUndoableItems,
  };
}

export class PulseRepository {
  constructor(private readonly database: () => Db = getDb) {
    this.database();
  }
  listDrafts(input: Partial<PulseDraftListQuery> = {}): PulseDraftPage {
    const { offset, limit, q, connectionId, serverUrl, siteId } =
      PulseDraftListQuerySchema.parse(input);
    const db = this.database();
    const search = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const where =
      "(datasource_name LIKE @search ESCAPE '\\' OR datasource_luid LIKE @search ESCAPE '\\' OR connection_id LIKE @search ESCAPE '\\') AND (@connectionId IS NULL OR connection_id=@connectionId) AND (@serverUrl IS NULL OR server_url=@serverUrl) AND (@siteId IS NULL OR site_id=@siteId)";
    const parameters = {
      search,
      connectionId: connectionId ?? null,
      serverUrl: serverUrl ?? null,
      siteId: siteId ?? null,
    };
    const { total } = db
      .prepare(`SELECT COUNT(*) AS total FROM pulse_workspaces WHERE ${where}`)
      .get(parameters) as { total: number };
    const rows = db
      .prepare(
        `SELECT id, connection_id, server_url, site_id, datasource_luid, datasource_name, schema_version, revision, updated_at FROM pulse_workspaces WHERE ${where} ORDER BY updated_at DESC, id LIMIT @limit OFFSET @offset`,
      )
      .all({ ...parameters, limit, offset }) as DraftMetadataRow[];
    const drafts = rows.map((row) =>
      PulseDraftSummarySchema.parse(draftMetadata(row)),
    );
    return { drafts, total, offset, limit };
  }
  getDraft(id: string): PulseDraftRecord {
    const row = this.database()
      .prepare("SELECT * FROM pulse_workspaces WHERE id=?")
      .get(id) as WorkspaceRow | undefined;
    if (!row)
      throw new PulseApplicationError(
        "draft_not_found",
        "Saved draft not found.",
        404,
      );
    return decodeDraft(row);
  }
  createDraft(input: CreatePulseDraftRequest): PulseDraftRecord {
    const { connectionId, serverUrl, siteId, datasourceLuid } = input.context;
    const old = this.database()
      .prepare(
        "SELECT * FROM pulse_workspaces WHERE connection_id=? AND server_url=? AND site_id=? AND datasource_luid=?",
      )
      .get(connectionId, serverUrl, siteId, datasourceLuid) as
      WorkspaceRow | undefined;
    if (old) return decodeDraft(old);
    const id = crypto.randomUUID();
    return this.writeDraft(id, (db) => {
      db.prepare("INSERT INTO pulse_workspaces VALUES(?,?,?,?,?,?,?,?,?,?)").run(
        id,
        connectionId,
        serverUrl,
        siteId,
        datasourceLuid,
        input.datasourceName,
        1,
        1,
        JSON.stringify(
          PulseWorkspaceDocumentV1Schema.parse(
            input.document ?? emptyPulseDocument(),
          ),
        ),
        Date.now(),
      );
    });
  }
  saveDraft(id: string, input: SavePulseDraftRequest): PulseDraftRecord {
    const document = PulseWorkspaceDocumentV1Schema.parse(input.document);
    return this.writeDraft(id, (db) => {
      const result = db
        .prepare(
          "UPDATE pulse_workspaces SET document_json=?, revision=revision+1, updated_at=? WHERE id=? AND revision=? AND schema_version=1",
        )
        .run(JSON.stringify(document), Date.now(), id, input.expectedRevision);
      if (!result.changes) this.revisionConflict(id);
    });
  }
  private writeDraft(id: string, write: (db: Db) => void): PulseDraftRecord {
    const db = this.database();
    return db.transaction(() => {
      write(db);
      // Include normalized fields and the saved context before committing the revision.
      const draft = this.getDraft(id);
      if (Buffer.byteLength(JSON.stringify(draft)) > MAX_DRAFT_RECORD_BYTES)
        throw new PulseApplicationError(
          "draft_too_large",
          "This draft exceeds the 16 MiB desktop limit. Reduce its size before saving.",
          413,
        );
      return draft;
    })();
  }
  deleteDraft(id: string, expectedRevision: number): void {
    const db = this.database();
    db.transaction(() => {
      if (!db.prepare("DELETE FROM pulse_workspaces WHERE id=? AND revision=?").run(id, expectedRevision).changes)
        this.revisionConflict(id);
      db.prepare(`INSERT INTO pulse_retired_commands(id,request_hash)
        SELECT id,request_hash FROM pulse_publish_runs WHERE draft_id=? AND stage<>'admitted'`).run(id);
      db.prepare("DELETE FROM pulse_publish_runs WHERE draft_id=? AND stage<>'admitted'").run(id);
    })();
  }
  private revisionConflict(id: string): never {
    const current = this.getDraft(id);
    throw new PulseApplicationError(
      "draft_revision_conflict",
      "This draft changed. Reload its latest revision before saving.",
      409,
      { currentRevision: current.revision },
    );
  }
  assertRevision(id: string, revision: number): PulseDraftRecord {
    const draft = this.getDraft(id);
    if (draft.revision !== revision) this.revisionConflict(id);
    return draft;
  }
  checkRevision(id: string, revision: number): void {
    if (!this.database().prepare('SELECT 1 FROM pulse_workspaces WHERE id=? AND revision=?').get(id, revision))
      this.revisionConflict(id);
  }
  findReceipt(id: string): PulsePublishReceipt | null {
    const row = this.database()
      .prepare("SELECT * FROM pulse_publish_runs WHERE id=? AND stage='admitted'")
      .get(id) as PublishRunRow | undefined;
    return row ? this.decodeReceipt(row) : null;
  }
  getReceipt(id: string): PulsePublishReceipt {
    const receipt = this.findReceipt(id);
    if (!receipt)
      throw new PulseApplicationError(
        "receipt_not_found",
        "Publication receipt not found.",
        404,
      );
    return receipt;
  }
  listReceipts(input: Partial<PulseListQuery> = {}): PulseReceiptPage {
    const { offset, limit, q } = PulseListQuerySchema.parse(input);
    const db = this.database();
    const search = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const where =
      "stage='admitted' AND (datasource_name LIKE @search ESCAPE '\\' OR datasource_luid LIKE @search ESCAPE '\\' OR connection_id LIKE @search ESCAPE '\\' OR id LIKE @search ESCAPE '\\')";
    const { total } = db
      .prepare(
        `SELECT COUNT(*) AS total FROM pulse_publish_runs WHERE ${where}`,
      )
      .get({ search }) as { total: number };
    type SummaryRow = ReceiptMetadataRow & {
      created_count: number;
      unknown_count: number;
      failed_count: number;
      unattempted_count: number;
      undo_count: number;
    };
    const rows = db
      .prepare(
        `
      WITH page AS (
        SELECT id, connection_id, server_url, site_id, user_id, datasource_luid, datasource_name, created_at, finished_at, digest_audience, site_content_url
        FROM pulse_publish_runs WHERE ${where}
        ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset
      )
      SELECT p.*,
        COALESCE(SUM(i.creation_status='created'),0) AS created_count,
        COALESCE(SUM(i.creation_status='unknown'),0) AS unknown_count,
        COALESCE(SUM(i.creation_status='not_created'),0) AS failed_count,
        COALESCE(SUM(i.creation_status='not_attempted'),0) AS unattempted_count,
        COALESCE(SUM(i.creation_status='created' AND (i.undo_status IS NULL OR i.undo_status<>'deleted')),0) AS undo_count
      FROM page p LEFT JOIN pulse_publish_items i ON i.run_id=p.id
      GROUP BY p.id ORDER BY p.created_at DESC, p.id DESC
    `,
      )
      .all({ search, limit, offset }) as SummaryRow[];
    const receipts = rows.map((row) =>
      PulsePublishReceiptSummarySchema.parse({
        ...receiptMetadata(row, row.undo_count > 0),
        createdCount: row.created_count,
        unknownCount: row.unknown_count,
        failedCount: row.failed_count,
        unattemptedCount: row.unattempted_count,
      }),
    );
    return { receipts, total, offset, limit };
  }
  /** Editor lookup is scoped separately from offline receipt history. */
  publicationAttempt(draftId: string, userId: string, commandId?: string): PulsePublicationAttempt | null {
    const row = this.database().prepare(`
      SELECT * FROM pulse_publish_runs WHERE draft_id=? AND user_id=? AND (? IS NULL OR id=?)
      ORDER BY rowid DESC LIMIT 1
    `).get(draftId, userId, commandId ?? null, commandId ?? null) as PublishRunRow | undefined;
    if (!row) return null;
    const running = activePublishRuns.has(row.id);
    const interrupted = row.stage === 'preparing' && !running;
    return {
      draftId,
      request: { commandId: row.id, expectedRevision: row.expected_revision!, previewFingerprint: row.preview_fingerprint! },
      state: interrupted ? 'rejected' : row.stage,
      ...(running ? { jobId: row.id } : {}),
      ...(row.stage === 'admitted' ? { receipt: this.decodeReceipt(row) } : {}),
      ...(row.rejection ? { message: row.rejection } : interrupted ? { message: 'Publication stopped before admission. Review again.' } : {}),
    };
  }
  /** Checks the key before any draft, session or permission lookup, including offline replay. */
  commandStage(id: string, hash: string): PublishRunRow['stage'] | 'retired' | null {
    const row = this.database().prepare(`
      SELECT stage,request_hash FROM pulse_publish_runs WHERE id=?
      UNION ALL SELECT 'retired',request_hash FROM pulse_retired_commands WHERE id=?
    `).get(id, id) as { stage: PublishRunRow['stage'] | 'retired'; request_hash: string | null } | undefined;
    if (row && row.request_hash !== hash)
      throw new PulseApplicationError('publish_command_conflict', 'This command ID belongs to a different publication request.', 409);
    return row?.stage ?? null;
  }
  prepareCommand(draft: PulseDraftRecord, userId: string, request: PublishPulseDraftRequest, hash: string): void {
    const db = this.database();
    const latest = this.publicationAttempt(draft.id, userId);
    if (latest && (latest.state === 'prepared' || latest.state === 'preparing' || latest.receipt?.publishing))
      throw new PulseApplicationError('publication_busy', 'Check the pending publication before starting another.', 409);
    db.prepare(`INSERT INTO pulse_publish_runs
      (id,request_hash,connection_id,server_url,site_id,user_id,datasource_luid,datasource_name,created_at,
       follow_receipt_json,draft_id,expected_revision,preview_fingerprint,stage)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared')`).run(
      request.commandId, hash, draft.context.connectionId, draft.context.serverUrl, draft.context.siteId,
      userId, draft.context.datasourceLuid, draft.datasourceName, Date.now(), JSON.stringify(emptyFollowReceipt()),
      draft.id, request.expectedRevision, request.previewFingerprint,
    );
  }
  startCommand(id: string): void {
    const claim = this.database().prepare("UPDATE pulse_publish_runs SET stage='preparing' WHERE id=? AND stage='prepared'").run(id);
    if (!claim.changes) throw new PulseApplicationError('publication_busy', 'The publication command was already handled.', 409);
  }
  rejectCommand(id: string, message: string): void {
    this.database().prepare("UPDATE pulse_publish_runs SET stage='rejected',rejection=? WHERE id=? AND stage IN ('prepared','preparing')").run(message,id);
  }
  retireCommand(id: string, hash: string | null): void {
    this.database().prepare('INSERT INTO pulse_retired_commands(id,request_hash) VALUES(?,?)').run(id, hash);
  }
  publicationUser(id: string): string | null {
    return this.database().prepare('SELECT user_id FROM pulse_publish_runs WHERE id=?').pluck().get(id) as string | null;
  }
  admit(input: {
    id: string;
    digestAudience: string;
    siteContentUrl: string;
    items: PulsePublishItemReceipt[];
    follow: PulseFollowReceipt;
  }): void {
    const db = this.database();
    db.transaction(() => {
      const claim = db.prepare(`UPDATE pulse_publish_runs SET stage='admitted',created_at=?,follow_receipt_json=?,digest_audience=?,site_content_url=?
        WHERE id=? AND stage='preparing' AND EXISTS (
          SELECT 1 FROM pulse_workspaces w WHERE w.id=pulse_publish_runs.draft_id AND w.revision=pulse_publish_runs.expected_revision
        )`).run(Date.now(), JSON.stringify(input.follow), input.digestAudience, input.siteContentUrl, input.id);
      if (!claim.changes) throw new PulseApplicationError('publish_command_conflict', 'This command can no longer be admitted.', 409);
      const insert = db.prepare(
        "INSERT INTO pulse_publish_items VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      );
      for (const item of input.items)
        insert.run(
          input.id,
          item.itemIndex,
          item.name,
          JSON.stringify(item.summary),
          null,
          null,
          "not_attempted",
          null,
          null,
          null,
          null,
        );
    })();
  }
  saveItem(runId: string, item: PulsePublishItemReceipt): void {
    this.database()
      .prepare(
        "UPDATE pulse_publish_items SET definition_id=?,metric_id=?,creation_status=?,resolution_status=?,diagnostic_json=?,undo_status=?,undo_diagnostic_json=? WHERE run_id=? AND item_index=?",
      )
      .run(
        item.definitionId,
        item.metricId,
        item.creationStatus,
        item.resolutionStatus,
        item.diagnostic ? JSON.stringify(item.diagnostic) : null,
        item.undoStatus,
        item.undoDiagnostic ? JSON.stringify(item.undoDiagnostic) : null,
        runId,
        item.itemIndex,
      );
  }
  saveFollow(id: string, follow: PulseFollowReceipt): void {
    this.database()
      .prepare("UPDATE pulse_publish_runs SET follow_receipt_json=? WHERE id=?")
      .run(JSON.stringify(follow), id);
  }
  finish(id: string): void {
    this.database()
      .prepare("UPDATE pulse_publish_runs SET finished_at=? WHERE id=?")
      .run(Date.now(), id);
  }
  clearReceipt(id: string): void {
    const receipt = this.getReceipt(id);
    if (pulseReceiptHasUncertainty(receipt))
      throw new PulseApplicationError(
        "receipt_uncertain",
        "Keep this receipt until uncertain outcomes are resolved.",
        409,
      );
    const db = this.database();
    db.transaction(() => {
      const hash = db.prepare('SELECT request_hash FROM pulse_publish_runs WHERE id=?').pluck().get(id) as string | null;
      this.retireCommand(id, hash);
      db.prepare('DELETE FROM pulse_publish_runs WHERE id=?').run(id);
    })();
  }
  archives(): {
    archivedRuns: number;
    backup: string;
  } {
    const db = this.database();
    const count = (sql: string) =>
      (db.prepare(sql).get() as { count: number }).count;
    return {
      archivedRuns: count("SELECT COUNT(*) AS count FROM runs"),
      backup:
        "Original publication runs and run_metrics are retained as read-only recovery archives. Legacy Pulse drafts have been removed.",
    };
  }
  private decodeReceipt(row: PublishRunRow): PulsePublishReceipt {
    const items = (
      this.database()
        .prepare(
          "SELECT * FROM pulse_publish_items WHERE run_id=? ORDER BY item_index",
        )
        .all(row.id) as PublishItemRow[]
    ).map((item) => ({
      itemIndex: item.item_index,
      name: item.name,
      summary: JSON.parse(item.definition_summary_json),
      definitionId: item.definition_id,
      metricId: item.metric_id,
      creationStatus: item.creation_status,
      resolutionStatus: item.resolution_status,
      diagnostic: item.diagnostic_json
        ? JSON.parse(item.diagnostic_json)
        : null,
      undoStatus: item.undo_status,
      undoDiagnostic: item.undo_diagnostic_json
        ? JSON.parse(item.undo_diagnostic_json)
        : null,
    }));
    const hasUndoableItems = items.some(
      (item) => item.creationStatus === "created" && item.undoStatus !== "deleted",
    );
    return PulsePublishReceiptSchema.parse({
      ...receiptMetadata(row, hasUndoableItems),
      items,
      follow: JSON.parse(row.follow_receipt_json),
      createdCount: items.filter((item) => item.creationStatus === "created")
        .length,
      unknownCount: items.filter((item) => item.creationStatus === "unknown")
        .length,
      failedCount: items.filter((item) => item.creationStatus === "not_created")
        .length,
      unattemptedCount: items.filter(
        (item) => item.creationStatus === "not_attempted",
      ).length,
    });
  }
}
