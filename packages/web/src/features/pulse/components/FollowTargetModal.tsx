import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { registryScopeKey, useRegistry } from "../registry/controller";
import {
  buildFollowTargetOperations,
  existingFollowTargets,
  followTargetItemKey,
  followTargetMatchesQuery,
  handleFollowTargetSelectionKey,
  mergeFollowTargetChoices,
  resolveCurrentUserFollowTarget,
  type FollowTargetChoice,
} from "../follow-target-actions";
import { registryActionLabel, registryActionOutcome, summarizeRegistryTargets } from "../registry-actions";
import { CooldownBanner, type RegistryCooldown } from "../registry/CooldownBanner";
import { JobProgress } from "../jobs/JobProgress";
import { BusyLabel, Modal } from "./ui";

type FollowTarget = FollowTargetChoice;

interface FollowTargetSearchKeyEvent {
  key: string;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export function consumeFollowTargetSearchEscape(
  event: FollowTargetSearchKeyEvent,
  query: string,
  clearQuery: () => void,
): boolean {
  if (event.key !== "Escape" || query.length === 0) return false;
  event.preventDefault();
  event.stopPropagation();
  clearQuery();
  return true;
}

interface FollowTargetModalProps {
  cooldown?: RegistryCooldown | null;
  metrics: Array<{ id: string; label: string }>;
  currentUserId: string;
  currentUserName?: string;
  onClose: () => void;
}

export function FollowTargetModal({
  cooldown,
  metrics,
  currentUserId,
  currentUserName,
  onClose,
}: FollowTargetModalProps) {
  const dialogId = useId();
  const mounted = useRef(false);
  const results = useRegistry((state) => state.results);
  const job = useRegistry((state) => state.job);
  const cancelJob = useRegistry((state) => state.cancelJob);
  const [targets, setTargets] = useState<FollowTarget[]>([]);
  const [selected, setSelected] = useState<FollowTarget[]>([]);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"follow" | "unfollow" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addingExisting, setAddingExisting] = useState(false);
  const [existingNotice, setExistingNotice] = useState<string | null>(null);
  const retryCount = results?.dialogId === dialogId ? results.retrying ?? results.unsent?.length : 0;
  const retry = retryCount && (results?.kind === "follow" || results?.kind === "unfollow")
    ? { kind: results.kind, count: retryCount, receipt: results }
    : null;
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const requestSeq = useRef(0);
  const existingRequest = useRef(0);
  const metricScope = JSON.stringify(metrics.map((metric) => metric.id));
  const contextScope = useRegistry((state) => registryScopeKey(state.context, state.owner));
  const currentScope = () => {
    const state = useRegistry.getState();
    return mounted.current && contextScope === registryScopeKey(state.context, state.owner);
  };

  useEffect(() => {
    existingRequest.current += 1;
    setAddingExisting(false);
    setExistingNotice(null);
    return () => { existingRequest.current += 1; };
  }, [metricScope, contextScope]);

  // Load the full site inventory ONCE (server-side search is unavailable on
  // this REST API version, so we filter locally). Latest-wins guards the
  // explicit "Refresh targets" reload and StrictMode's double-invoke. The
  // current user is KEPT in the inventory (not filtered out) so their real
  // username shows and stays searchable; the decoration happens at render.
  const loadTargets = async (refresh = false) => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const response = await useRegistry.getState().loadTargets(refresh);
      if (seq !== requestSeq.current) return;
      const next: FollowTarget[] = response.targets.map((target) => ({
        id: target.id,
        kind: target.kind,
        label: target.name ?? target.id,
      }));
      setTargets(next);
      setSelected((current) => mergeFollowTargetChoices(current, [], next));
      setError(response.errors.length > 0 ? response.errors.join(" ") : null);
    } catch (loadError) {
      if (seq !== requestSeq.current) return;
      setTargets([]);
      setError(
        loadError instanceof Error ? loadError.message : String(loadError),
      );
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadTargets();
    return () => {
      mounted.current = false;
      requestSeq.current += 1;
    };
  }, []);

  const addExisting = async () => {
    if (busy || addingExisting || loading || metrics.length === 0) return;
    const seq = ++existingRequest.current;
    const isCurrent = () => seq === existingRequest.current && currentScope();
    setAddingExisting(true);
    setExistingNotice(null);
    try {
      const state = await useRegistry.getState().refreshFollowState(
        [...new Set(metrics.map((metric) => metric.id))],
      );
      if (!isCurrent()) return;
      const existing = existingFollowTargets(metrics.map((metric) => metric.id), state);
      setSelected((current) => mergeFollowTargetChoices(current, existing.targets, targets));
      setExistingNotice(existing.incompleteMetricIds.length
        ? `Existing subscriber inventory is partial or unavailable for ${existing.incompleteMetricIds.length} selected metric${existing.incompleteMetricIds.length === 1 ? "" : "s"}. Only confirmed targets were added; some existing subscribers may be missing.${existing.diagnostics.length ? ` ${existing.diagnostics.join(" ")}` : ""}`
        : existing.targets.length
          ? "Existing subscriber targets added. Groups are added as groups, without expanding members."
          : "No existing subscriber targets found for the selected metrics.");
    } catch (error) {
      if (isCurrent()) setExistingNotice(`Existing subscriber inventory is unavailable. Existing selections were kept. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (isCurrent()) setAddingExisting(false);
    }
  };

  // Split out the current-user row (decorated with " (you)" and searchable by
  // their real name) from everyone else, synthesizing the row only when the
  // current user is absent from the fetched inventory.
  const currentUserSplit = useMemo(
    () =>
      resolveCurrentUserFollowTarget(targets, currentUserId, currentUserName),
    [targets, currentUserId, currentUserName],
  );

  // Local, case-insensitive substring filter. The current user is pinned first
  // and always shown while the query is empty (still subject to matching once
  // the user types).
  const filteredTargets = useMemo(() => {
    const matches = (target: FollowTarget) =>
      followTargetMatchesQuery(target, query);
    const selectedKeys = new Set(selected.map(targetKey));
    const { currentUser, others } = currentUserSplit;
    const pinned =
      currentUser &&
      !selectedKeys.has(targetKey(currentUser)) &&
      matches(currentUser)
        ? [currentUser]
        : [];
    return [
      ...pinned,
      ...others.filter(
        (target) => !selectedKeys.has(targetKey(target)) && matches(target),
      ),
    ];
  }, [selected, currentUserSplit, query]);

  useEffect(() => {
    setActiveIndex((current) =>
      Math.max(0, Math.min(current, filteredTargets.length - 1)),
    );
  }, [filteredTargets.length]);

  const selectTarget = (target: FollowTarget) => {
    setSelected((current) =>
      current.some((entry) => targetKey(entry) === targetKey(target))
        ? current
        : [...current, target],
    );
    setQuery("");
    setActiveIndex(0);
  };

  const moveActive = (nextIndex: number) => {
    if (filteredTargets.length === 0) return;
    const bounded = Math.max(
      0,
      Math.min(nextIndex, filteredTargets.length - 1),
    );
    setActiveIndex(bounded);
    optionRefs.current[bounded]?.scrollIntoView({ block: "nearest" });
  };

  const run = async (kind: "follow" | "unfollow") => {
    const registry = useRegistry.getState();
    if (!currentScope() || !metrics.length || (!retry && !selected.length) || busy || registry.busy || addingExisting || cooldown)
      return;
    setBusy(kind);
    setActionError(null);
    try {
      const request = retry ? { retry: retry.receipt } : buildFollowTargetOperations(metrics, selected);
      await registry.follow(kind, request, metrics, selected, dialogId);
      const receipt = useRegistry.getState().results;
      if (currentScope() && receipt?.dialogId === dialogId && !receipt.unsent?.length) onClose();
    } catch (error) {
      if (currentScope()) setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (currentScope()) setBusy(null);
    }
  };

  const progress = busy && job?.throttled
    ? <JobProgress job={job} onCancel={() => void cancelJob()} />
    : <CooldownBanner cooldown={cooldown} />;
  const failure = actionError && (
    <div className="dimension-fork-error" role="alert">
      Follow operation failed: {actionError}
    </div>
  );
  const earlier = results && results.dialogId !== dialogId && (results.kind === "follow" || results.kind === "unfollow")
    ? results : null;
  const recipients = results && (earlier || retry) && summarizeRegistryTargets(results.items);
  const retryKeys = retry && new Set(retry.receipt.unsent?.map(operation => followTargetItemKey(retry.kind, operation)));
  const resultList = results && recipients && (
    <ul className="result-list" aria-label={earlier ? "Earlier subscription results" : "Subscription results"}>
      {results.items.map(item => (
        <li key={item.key}>
          <strong>{item.metricLabel}</strong> - {recipients.labelFor(item)}:{" "}
          {registryActionLabel(results.kind, item)}
          {retryKeys?.has(item.key) && " - Included in retry"}
          {item.detail ? ` - ${item.detail}` : ""}
        </li>
      ))}
    </ul>
  );
  if (retry) return (
    <Modal
      title={retry.receipt.title}
      onClose={busy ? undefined : onClose}
      actions={<>
        <button className="btn" type="button" disabled={Boolean(busy)} onClick={onClose}>Close</button>
        <button className="btn primary" type="button" disabled={Boolean(busy || retry.receipt.retrying || cooldown)}
          onClick={() => void run(retry.kind)}>
          <BusyLabel busy={Boolean(retry.receipt.retrying)} idle={`Retry ${retry.count} unsent`} active="Retrying..." />
        </button>
      </>}
    >
      {progress}
      {!retry.receipt.retrying && (
        <p className="warning-banner" role="status">Retry sends only the unsent subscriptions marked "Included in retry".</p>
      )}
      {resultList}
      {failure}
    </Modal>
  );

  const listboxId = "pulse-follow-target-options";
  const activeOptionId = filteredTargets[activeIndex]
    ? `pulse-follow-target-${activeIndex}`
    : undefined;

  return (
    <Modal
      title={`Follow or unfollow ${metrics.length} selected metric${metrics.length === 1 ? "" : "s"}`}
      onClose={busy ? undefined : onClose}
      actions={
        <>
          <button
            className="btn"
            type="button"
            disabled={Boolean(busy)}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="btn"
            type="button"
            disabled={Boolean(busy) || Boolean(cooldown) || addingExisting || selected.length === 0}
            onClick={() => void run("unfollow")}
          >
            <BusyLabel busy={busy === "unfollow"} idle="Unfollow" active="Unfollowing..." />
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={Boolean(busy) || Boolean(cooldown) || addingExisting || selected.length === 0}
            onClick={() => void run("follow")}
          >
            <BusyLabel busy={busy === "follow"} idle="Follow" active="Following..." />
          </button>
        </>
      }
    >
      {progress}
      {earlier && (
        <details className="pulse-results-detail">
          <summary>Earlier {earlier.kind} results{registryActionOutcome(earlier.items) === "success" ? "" : " need attention"}</summary>
          {resultList}
        </details>
      )}
      <div className="pulse-follow-search-row">
        <label htmlFor="pulse-follow-search">Search users or groups</label>
        <div className="pulse-follow-search-control">
          <input
            id="pulse-follow-search"
            type="search"
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={listboxId}
            aria-expanded="true"
            aria-activedescendant={activeOptionId}
            autoComplete="off"
            value={query}
            disabled={Boolean(busy)}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (
                consumeFollowTargetSearchEscape(event, query, () =>
                  setQuery(""),
                )
              ) {
                return;
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActive(activeIndex + 1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActive(activeIndex - 1);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveActive(0);
              } else if (event.key === "End") {
                event.preventDefault();
                moveActive(filteredTargets.length - 1);
              } else if (
                handleFollowTargetSelectionKey(
                  event,
                  filteredTargets[activeIndex],
                  selectTarget,
                )
              ) {
                return;
              }
            }}
          />
          <button
            className="btn small"
            type="button"
            disabled={Boolean(busy) || Boolean(cooldown) || addingExisting}
            onClick={() => void loadTargets(true)}
          >
            Refresh targets
          </button>
          <button
            className="btn small"
            type="button"
            disabled={Boolean(busy) || Boolean(cooldown) || addingExisting || loading || metrics.length === 0}
            onClick={() => void addExisting()}
          >
            <BusyLabel busy={addingExisting} idle="Add existing" active="Loading existing..." />
          </button>
        </div>
      </div>

      {existingNotice && <div className="empty-note" role="status">{existingNotice}</div>}

      {selected.length > 0 && (
        <div
          className="pulse-target-pills"
          aria-label="Selected follow targets"
        >
          {selected.map((target) => (
            <span className="pulse-target-pill" key={targetKey(target)}>
              <span>
                {target.kind === "GROUP" ? "Group" : "User"}: {target.label}
              </span>
              <button
                type="button"
                aria-label={`Remove ${target.label}`}
                disabled={Boolean(busy)}
                onClick={() =>
                  setSelected((current) =>
                    current.filter(
                      (entry) => targetKey(entry) !== targetKey(target),
                    ),
                  )
                }
              >
                Remove
              </button>
            </span>
          ))}
        </div>
      )}

      <div
        className="pulse-follow-options"
        id={listboxId}
        role="listbox"
        aria-label="Available follow targets"
        aria-multiselectable="true"
        aria-busy={loading}
      >
        {loading && (
          <div className="empty-note" role="status">
            Loading follow targets...
          </div>
        )}
        {!loading &&
          filteredTargets.map((target, index) => (
            <div
              id={`pulse-follow-target-${index}`}
              key={targetKey(target)}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              className={`pulse-follow-option ${index === activeIndex ? "active" : ""}`}
              role="option"
              aria-selected="false"
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                selectTarget(target);
              }}
            >
              <span>{target.label}</span>
              <span>{target.kind === "GROUP" ? "Group" : "User"}</span>
            </div>
          ))}
        {!loading && filteredTargets.length === 0 && (
          <div className="empty-note">No matching targets.</div>
        )}
      </div>
      {error && (
        <div className="dimension-fork-error" role="alert">
          Follow target inventory is partial or unavailable: {error}
        </div>
      )}
      {failure}
    </Modal>
  );
}

function targetKey(target: FollowTarget): string {
  return `${target.kind}:${target.id}`;
}
