import { createPortal } from "react-dom";
import {
  activeEditor,
  canRetryPublication,
  contextMatches,
  previewIsStale,
  remainingFields,
  useAuthor,
} from "../author/controller";
import { useConnection } from "../connections/controller";
import { useActivity } from "../activity/controller";
import { PublicationResult } from "../author/PublicationResult";
import { BusyLabel, Modal } from "./ui";
import { sessionOwnerKey } from "../shell/session-events";
import { JobProgress } from "../jobs/JobProgress";

export function PublishSection({
  onActivity,
  visible = true,
}: {
  onActivity: () => void;
  visible?: boolean;
}) {
  const entry = useAuthor(activeEditor);
  const session = useConnection((state) => state.session);
  const latestReceipt = useActivity((state) =>
    entry?.receipt ? state.receiptById[entry.receipt.id] : undefined,
  );
  if (!entry || (session && entry.publicationOwner && sessionOwnerKey(entry.publicationOwner) !== sessionOwnerKey(session))) return null;
  const connected = contextMatches(entry.record.context, session);
  const preview = entry.preview?.hidden ? null : entry.preview;
  const hasSelection =
    Object.values(entry.document.metrics).some((metric) => metric.active) &&
    Object.values(entry.document.slicers).some((slicer) => slicer.active);
  const stale = previewIsStale(entry);
  const receipt = latestReceipt ?? entry.receipt;
  const groupUnavailable = (preview?.followMode ?? entry.document.followMode) === "group" && session?.groupCreation?.state !== "allowed";
  const checking = entry.publicationRecovery === "checking";
  const unconfirmed = Boolean(entry.pendingPublication) && (!entry.publishBusy || checking);
  const retryable = canRetryPublication(entry);
  const recoveryActions = (
    <>
      <button className="btn" disabled={entry.publishBusy || !connected}
        onClick={() => void useAuthor.getState().checkPublication("retire", entry.record.id)}>
        Retire if unsubmitted
      </button>
      <button className="btn primary" disabled={entry.publishBusy} aria-label="Check publication result"
        onClick={() => void useAuthor.getState().checkPublication("check", entry.record.id)}>
        <BusyLabel busy={checking} idle="Check publication result" active="Checking..." />
      </button>
    </>
  );
  return (
    <section
      className="pulse-publication-settings"
      id="publish-panel"
      aria-label="Publication settings"
    >
      <div className="panel-body">
        <div className="publish-bar">
          {visible &&
            document.getElementById("pulse-header-actions") &&
            createPortal(
              <button
                className="btn primary"
                disabled={
                  entry.previewBusy ||
                  entry.publishBusy ||
                  (unconfirmed && !entry.preview) ||
                  (!unconfirmed && (!connected || groupUnavailable || !hasSelection || entry.saveStatus === "conflict"))
                }
                onClick={() => void useAuthor.getState().reviewPublication()}
                aria-label={unconfirmed ? "Review unconfirmed publication" : "Review publication"}
                title={
                  unconfirmed ? undefined : groupUnavailable ? "Choose Follow me or No follow, or verify group creation permission." : !hasSelection
                    ? "Select at least one metric and one slicer to publish."
                    : undefined
                }
              >
                <BusyLabel busy={entry.previewBusy} idle={unconfirmed ? "Review submission" : "Publish"} active="Preparing..." />
              </button>,
              document.getElementById("pulse-header-actions")!,
            )}
        </div>
        {!connected && (
          <p className="section-hint">Connect to Tableau to publish.</p>
        )}
        {entry.publishError && !preview && (
          <p className="warning-banner" role="alert">
            {entry.publishError}
          </p>
        )}
        {entry.pendingPublication && !preview && <>
          <p role="status">{entry.publishNotice ?? "Check the saved publication request for its result."}</p>
          <JobProgress job={entry.publishJob} onCancel={() => void useAuthor.getState().cancelPublish()} />
          {!entry.preview && recoveryActions}
        </>}
        {receipt && !entry.pendingPublication && !entry.receiptOpen && !preview && <button className="btn" onClick={() => useAuthor.getState().showReceipt()}>Last publication results</button>}
        {receipt && entry.receiptOpen && visible && (
          <PublicationResult
            key={receipt.id}
            receipt={receipt}
            notice={entry.publishNotice}
            onReviewRemaining={connected && !entry.pendingPublication && !entry.publishBusy && [...remainingFields(receipt)].some(id => Object.hasOwn(entry.document.metrics, id))
              ? () => void useAuthor.getState().reviewRemaining() : undefined}
            onClose={() => useAuthor.getState().closeReceipt()}
            onActivity={() => { useAuthor.getState().closeReceipt(); onActivity(); }}
          />
        )}
      </div>
      {preview && visible && (
        <Modal
          title={unconfirmed ? "Unconfirmed publication" : "Review publication"}
          onClose={
            entry.publishBusy
              ? undefined
              : () => useAuthor.getState().closePreview()
          }
          actions={
            <>
              {!entry.pendingPublication && (
                <button
                  className="btn"
                  disabled={entry.publishBusy}
                  onClick={() => useAuthor.getState().closePreview()}
                >
                  Cancel
                </button>
              )}
              {(!unconfirmed || retryable) && (
                <button
                  className={unconfirmed ? "btn" : "btn primary"}
                  disabled={
                    !connected ||
                    entry.publishBusy ||
                    groupUnavailable ||
                    stale ||
                    preview.issues.length > 0 ||
                    preview.metrics.length === 0
                  }
                  onClick={() => void useAuthor.getState().publishReviewed(unconfirmed ? "retry" : undefined)}
                  aria-label={unconfirmed ? "Retry publication" : "Publish reviewed draft"}
                >
                  <BusyLabel busy={entry.publishBusy} idle={unconfirmed ? "Retry publication" : "Publish metrics"} active="Publishing..." />
                </button>
              )}
              {unconfirmed && recoveryActions}
            </>
          }
        >
          <p>
            <strong>{preview.datasourceName}</strong>
          </p>
          <p className="section-hint">
            {new URL(preview.context.serverUrl).hostname}
          </p>
          <p>
            {unconfirmed ? "The submission requested" : "This creates"} {preview.metrics.length} metric{" "}
            {preview.metrics.length === 1 ? "definition" : "definitions"} in
            Tableau Pulse.
          </p>
          <ul className="result-list">
            {preview.metrics.map((metric, index) => (
              <li key={`${metric.fieldId}-${index}`}>
                <strong>{metric.name}</strong>
                <p>
                  {(
                    {
                      SUM: "Sum",
                      AVG: "Average",
                      MIN: "Minimum",
                      MAX: "Maximum",
                      COUNT: "Count",
                      COUNT_DISTINCT: "Distinct count",
                      MEDIAN: "Median",
                      USER: "Calculated value",
                    } as Record<string, string>
                  )[metric.aggregation] ?? metric.aggregation}{" "}
                  of {metric.fieldLabel} -{" "}
                  {metric.timeDimensionLabel || "Date field required"}
                  {metric.cumulative ? " - cumulative" : ""}
                </p>
                <p>
                  Slicers:{" "}
                  {metric.slicers.map((field) => field.fieldLabel).join(", ") ||
                    "None"}
                </p>
                {metric.description && <p>{metric.description}</p>}
              </li>
            ))}
          </ul>
          {preview.followMode === "group" && (
            <p>
              Digest group requested
              {preview.digestAudience ? ` for ${preview.digestAudience}` : ""}.
            </p>
          )}
          {preview.followMode === "group" && groupUnavailable && (!unconfirmed || retryable) && <p className="warning-banner" role="alert">
            {session?.groupCreation?.message ?? "Group creation permission is not verified."} Close this review and choose Follow me or No follow, or verify group creation permission.
          </p>}
          {preview.followMode === "self" && <p>Follow these metrics as {preview.selfRecipient?.name ?? "the publishing Tableau account"}.
            {!preview.selfRecipient?.name && preview.selfRecipient?.id && <> Account: <code>{preview.selfRecipient.id}</code>.</>}
          </p>}
          {preview.followMode === "none" && <p>Publish these metrics without following them.</p>}
          {preview.issues.length > 0 && (
            <div className="warning-banner" role="alert">
              <h3>Resolve these issues before publishing</h3>
              <ul>
                {preview.issues.map((issue, index) => (
                  <li key={`${issue.field}-${index}`}>{issue.message}</li>
                ))}
              </ul>
            </div>
          )}
          {stale && (
            <p className="warning-banner" role="alert">
              {entry.pendingPublication
                ? "Your configuration changed. Check this submission or retire it if unsubmitted before reviewing the current metrics."
                : "Your configuration changed. Close this review and publish again to review the current metrics."}
            </p>
          )}
          {entry.publishError && <p className="warning-banner" role="alert">{entry.publishError}</p>}
          {entry.publishNotice && <p role="status">{entry.publishNotice}</p>}
          {retryable && (
            <p className="warning-banner" role="alert">
              Retrying can create these definitions in Tableau using the original review.
              {!connected && " Reconnect to check this submission."}
            </p>
          )}
          {entry.publishBusy && !checking && !entry.publishJob?.throttled && (
            <p role="status">
              Publishing metrics. Results will appear in Activity.
            </p>
          )}
          {entry.publishBusy && (
            <JobProgress
              job={entry.publishJob}
              onCancel={() => void useAuthor.getState().cancelPublish()}
            />
          )}
        </Modal>
      )}
    </section>
  );
}
