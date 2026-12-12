import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PulseFollowOperation } from "@pulse-metric-studio/shared";
import { registryApi } from "../api/registry";
import { unavailableFollowState } from "../follow-state";
import { useRegistry } from "../registry/controller";
import { RegistryResultsModal } from "../registry/views";
import { deferred, draft, session } from "../testing/fixtures";
import { FollowTargetModal } from "./FollowTargetModal";

for (const kind of ["follow", "unfollow"] as const) test(`${kind} retries only unsent subscriptions and retains all outcomes after reopening`, async (t) => {
  const globals = new Map(["document", "window", "HTMLElement"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "document", { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: class {} });
  const original = useRegistry.getState();
  let renderer: ReactTestRenderer;
  t.after(() => {
    act(() => renderer?.unmount());
    useRegistry.setState(original, true);
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const context = draft(kind).context;
  useRegistry.getState().setContext(context, kind, session);
  const metrics = ["Confirmed", "Uncertain", "Rejected", "Queued"].map(id => ({ id, label: id }));
  const sent: PulseFollowOperation[][] = [];
  const retryResponse = deferred<void>();
  const success = kind === "follow" ? "followed" : "unfollowed";
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followTargets", async () => ({ targets: [], errors: [] }));
  t.mock.method(registryApi, "followState", async (ids: string[]) => unavailableFollowState(ids, "Unavailable"));
  t.mock.method(registryApi, kind, async (_context: unknown, operations: PulseFollowOperation[]) => {
    sent.push(operations);
    if (sent.length === 2) await retryResponse.promise;
    return {
      results: operations.map(({ metricId, target }) => ({
        metricId, targetId: target.id, targetKind: target.kind,
        ...(metricId === "Uncertain" ? { status: "unknown", ok: false, sent: true, error: "Check Tableau" }
          : metricId === "Rejected" ? { status: "failed", ok: false, sent: true, error: "Forbidden" }
          : metricId === "Queued" && sent.length === 1 ? { status: "not_attempted", ok: false, sent: false }
          : { status: success, ok: true, sent: true }),
      })),
    };
  });

  const close = t.mock.fn();
  await act(async () => {
    renderer = create(<FollowTargetModal metrics={metrics} currentUserId={session.userId} onClose={close} />);
  });
  act(() => renderer.root.findByProps({ role: "option" }).props.onMouseDown({ preventDefault() {} }));
  const button = (label: RegExp) => renderer.root.find(node => node.type === "button" &&
    node.findAllByType("span").some(span => span.children.some(text => typeof text === "string" && label.test(text))));
  await act(async () => { button(kind === "follow" ? /^Follow$/ : /^Unfollow$/).props.onClick(); });
  const initialRows = renderer!.root.findByProps({ className: "result-list" }).findAllByType("li");
  assert.match(initialRows[1].children.join(""), /outcome unknown.*Check Tableau/);
  const retry = button(/^Retry 1 unsent$/).props.onClick;
  await act(async () => { retry(); retry(); });
  try {
    assert.equal(button(/^Retrying/).props.disabled, true);
    const pending = renderer!.root.findByProps({ className: "result-list" }).findAllByType("li");
    assert.match(pending[1].children.join(""), /outcome unknown.*Check Tableau/);
    assert.ok(pending[3].children.includes("pending"));
  } finally {
    await act(async () => { retryResponse.resolve(); });
  }
  assert.deepEqual(sent.map(batch => batch.map(op => op.metricId)), [["Confirmed", "Uncertain", "Rejected", "Queued"], ["Queued"]]);
  assert.equal(close.mock.callCount(), 1);
  act(() => renderer.unmount());
  const confirmed = kind === "follow" ? "created" : "removed";
  assert.deepEqual(useRegistry.getState().results!.items.map(item => item.status), [confirmed, "unknown", "failed", confirmed]);
  useRegistry.getState().setContext(draft("other").context, "Other", session);
  assert.equal(useRegistry.getState().results, null);
  useRegistry.getState().setContext(context, kind, session);
  act(() => { renderer = create(<RegistryResultsModal results={useRegistry.getState().results!} onDismiss={() => {}} />); });
  const rows = renderer!.root.findByProps({ className: "result-list" }).findAllByType("li");
  assert.equal(rows.length, 4);
  assert.ok(rows[0].children.includes(success));
  assert.match(rows[1].children.join(""), /outcome unknown.*Check Tableau/);
  assert.match(rows[2].children.join(""), /failed.*Forbidden/);
  assert.ok(rows[3].children.includes(success));
});

for (const kind of ["follow", "unfollow"] as const) test(`restored ${kind} retry shows pending progress without a success strip`, () => {
  const html = renderToStaticMarkup(<RegistryResultsModal results={{
    kind, title: "Subscription results", finishedAt: 1, summary: "Retrying unsent subscriptions.",
    items: [{ key: "retry", metricId: "sales", metricLabel: "Sales", targetId: "user", targetKind: "USER", targetLabel: "Alice", status: "pending" }],
  }} onDismiss={() => {}} />);
  assert.doesNotMatch(html, /outcome-strip-success|>Done<|now follows 0|unfollowed 0/);
  assert.match(html, /Alice[^<]*1 pending/);
});
