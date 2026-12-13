import { useEffect, useState } from "react";
import { nativeUpdates, shouldPrompt, subscribeUpdates, type UpdateEvents, type UpdateStatus } from "../../../desktop-updates";
import { Modal } from "../components/ui";

/** Reports the previous installer failure even if the new release check cannot finish. */
export function UpdateNotice({ events = nativeUpdates }: { events?: UpdateEvents }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [prompted, setPrompted] = useState<UpdateStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => subscribeUpdates(setStatus, events), [events]);
  useEffect(() => {
    if (!status) return;
    if (!status.availableVersion && !status.lastError) {
      setOpen(false);
      return;
    }
    const newError = status.lastError && status.lastError !== prompted?.lastError;
    if (!newError && !shouldPrompt(status, prompted?.availableVersion ?? null)) return;
    // A background modal would take focus and handle the same Escape as the editor.
    const promptWhenFree = () => {
      if (!open && document.querySelector('[role="dialog"]:not([hidden] *)')) return false;
      setPrompted(status);
      setOpen(true);
      return true;
    };
    if (promptWhenFree()) return;
    const observer = new MutationObserver(() => {
      if (promptWhenFree()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["hidden"] });
    return () => observer.disconnect();
  }, [status, prompted, open]);
  if (!status?.availableVersion) {
    if (!open || !status?.lastError) return null;
    return (
      <Modal title="The last update did not finish" onClose={() => setOpen(false)}>
        <p className="update-error" role="alert">{status.lastError}</p>
      </Modal>
    );
  }

  const apply = async () => {
    setApplying(true);
    setError(null);
    try {
      // The app closes through its usual close flow, which saves drafts first.
      await events.apply();
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setApplying(false);
    }
  };

  return (
    <>
      <UpdateButton version={status.availableVersion} onClick={() => { setError(null); setOpen(true); }} />
      {open && (
        <UpdateDialog
          status={status}
          applying={applying}
          error={error}
          onLater={() => setOpen(false)}
          onUpdate={() => void apply()}
        />
      )}
    </>
  );
}

export function UpdateButton({ version, onClick }: { version: string; onClick(): void }) {
  return (
    <button
      className="pulse-update-button"
      type="button"
      title={`Update to version ${version}`}
      aria-label={`Update Pulse Metric Studio to version ${version}`}
      onClick={onClick}
    >
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M10 3v10M6 9l4 4 4-4M4 16h12" />
      </svg>
      <span>Update to {version}</span>
    </button>
  );
}

export function UpdateDialog(props: {
  status: UpdateStatus;
  applying: boolean;
  error: string | null;
  onLater(): void;
  onUpdate(): void;
}) {
  const { status } = props;
  return (
    <Modal
      title="Update available"
      onClose={props.applying ? undefined : props.onLater}
      actions={<>
        <button className="btn" disabled={props.applying} onClick={props.onLater}>Later</button>
        <button className="btn primary" disabled={props.applying} onClick={props.onUpdate}>
          {props.applying ? "Closing..." : "Update now"}
        </button>
      </>}
    >
      <p>Pulse Metric Studio {status.availableVersion} is available. You have {status.currentVersion}.</p>
      <p>Updating saves your drafts, closes the app, installs the new version, and opens it again. This usually takes under a minute.</p>
      {status.lastError && <p className="update-error">The last update did not finish: {status.lastError}</p>}
      {props.error && <p className="update-error" role="alert">{props.error}</p>}
    </Modal>
  );
}
