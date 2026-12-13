import { useTestBrowserSession } from '../../../../test/browser-session';
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { DimensionalFork } from "../components/DimensionalFork";
import { pulseDimensionalForkApi } from "../dimensional-fork-api";
import { ExistingMetrics } from "../components/ExistingMetrics";
import { createAuthorController, useAuthor } from "../author/controller";
import { useConnection } from "../connections/controller";
import { registryScopeKey, useRegistry } from "./controller";
import { pulseApi } from "../api/client";
import { decodeVariantResponse, registryApi, type RegistryApi } from "../api/registry";
import { unavailableFollowState } from "../follow-state";
import { applyInventoryPatch } from "./inventory-patch";
import { MetricPreview } from "./MetricPreview";
import { catalog, deferred, draft, inventory, session } from "../testing/fixtures";

async function setup(t: import("node:test").TestContext, id = "a") {
  const globals = new Map(["document", "window", "HTMLElement"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "document", { configurable: true, value: { activeElement: null, addEventListener() {}, removeEventListener() {} } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: class {} });
  const originalAuthor = useAuthor.getState(), originalConnection = useConnection.getState(), originalRegistry = useRegistry.getState();
  const record = draft(id);
  const local = createAuthorController({ readDraft: async () => record } as any, async () => ({ catalog: catalog(id) }), () => session);
  await local.getState().openDraft(id);
  useAuthor.setState({ activeId: id, entries: local.getState().entries });
  useConnection.setState({ session });
  useRegistry.getState().setContext(record.context, id, session);
  let renderer: ReactTestRenderer | undefined;
  t.after(() => {
    act(() => renderer?.unmount()); local.getState().dispose();
    useAuthor.setState(originalAuthor, true); useConnection.setState(originalConnection, true); useRegistry.setState(originalRegistry, true);
    for (const [key, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  });
  return { mount: async (visible = false) => { await act(async () => { renderer = create(<ExistingMetrics visible={visible} />); }); return renderer!; } };
}

useTestBrowserSession();

for (const kind of ["follow", "fork"] as const) test(`Manager keeps terminated ${kind} results inspectable only for the disconnected draft`, async (t) => {
  const id = `expired-${kind}`;
  const fixture = await setup(t, id);
  const clearContext = () => useRegistry.getState().setContext(null, id, null);
  // Exercise both orders of the shell's context effect and the controller's receipt handling.
  window.dispatchEvent = (event) => {
    if (event.type === "pulse-session-expired") {
      useConnection.getState().expireSession((event as CustomEvent).detail);
      if (kind === "follow") clearContext();
    }
    return true;
  };
  const ids = ["confirmed", "uncertain", "unsent"];
  const receipt = kind === "follow" ? {
    terminated: true,
    results: ids.map((metricId, i) => ({ metricId, targetId: "user", targetKind: "USER", ok: i === 0,
      status: ["followed", "unknown", "not_attempted"][i] })),
  } : {
    terminated: true, attempted: 2, created: 1, existing: 0, failed: 1, pendingVisibility: 0,
    results: ids.map((sourceMetricId, i) => ({ sourceMetricId, requestedSpecification: {},
      status: i === 0 ? "created" : "failed", creationStatus: ["created", "unknown", "not_attempted"][i] })),
  };
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(globalThis, "fetch", async () => Response.json(receipt));
  const keys = new EventTarget();
  Object.assign(document, { addEventListener: keys.addEventListener.bind(keys), removeEventListener: keys.removeEventListener.bind(keys) });
  const renderer = await fixture.mount(false);
  await act(async () => {
    if (kind === "follow") await useRegistry.getState().follow(kind, ids.map(metricId => ({ metricId, target: { id: "user", kind: "USER" } })), [], []);
    else await useRegistry.getState().fork({ version: 1, sourceMetricIds: ids, clauses: [] }, new Map());
    if (kind === "fork") clearContext();
  });
  assert.equal(useConnection.getState().session, null);
  assert.equal(useRegistry.getState().inventory, null);
  const dialogs = () => renderer.root.findAllByProps({ role: "dialog" });
  const assertHidden = () => {
    assert.equal(dialogs().length, 0, "the hidden Manager must not mount a results dialog");
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    act(() => { keys.dispatchEvent(escape); });
    assert.equal(escape.defaultPrevented, false);
    assert.equal(Object.keys(useRegistry.getState().outcomes).length, 1, "Escape on another screen keeps unread results");
  };
  assertHidden();
  act(() => renderer.update(<ExistingMetrics visible />));
  assert.equal(dialogs().length, 1);
  act(() => renderer.update(<ExistingMetrics visible={false} />));
  assertHidden();
  act(() => renderer.update(<ExistingMetrics visible />));
  assert.equal(dialogs().length, 1);
  const details = dialogs()[0].findByProps({ className: "result-list" }).findAllByType("li");
  assert.equal(details.length, 3);
  assert.ok(details[0].children.includes(kind === "follow" ? "followed" : "created"));
  assert.ok(details[1].children.includes(kind === "follow" ? "outcome unknown" : "creation outcome unknown"));
  assert.ok(details[2].children.includes("not sent"));
  const entry = useAuthor.getState().entries[id];
  act(() => useAuthor.setState({ entries: { [id]: { ...entry, record: draft("other") } } }));
  assert.equal(dialogs().length, 0, "another local draft must not inherit the receipt");
  act(() => useAuthor.setState({ entries: { [id]: entry } }));
  assert.equal(dialogs().length, 1);
  if (kind === "follow") {
    act(() => dialogs()[0].findAllByType("button").find(button => button.children.includes("Done"))!.props.onClick());
    assert.equal(dialogs().length, 0);
    assert.equal(Object.keys(useRegistry.getState().outcomes).length, 0);
  } else {
    const replacement = { ...session, userId: "another-user", sessionGeneration: 2 };
    act(() => useConnection.setState({ session: replacement }));
    assert.equal(dialogs().length, 0, "replacement session hides the receipt before the shell effect");
    act(() => useRegistry.getState().setContext(null, id, replacement));
    act(() => { useConnection.setState({ session: null }); clearContext(); });
    assert.equal(dialogs().length, 0, "disconnecting the replacement cannot restore the previous owner's receipt");
  }
});

test("Manager shows continuation only while the unresolved metric is expanded", async (t) => {
  const fixture = await setup(t, "follow-demand");
  const followState = unavailableFollowState(["metric"], "Fixture page budget exhausted");
  followState.availabilityByMetricId!.metric.canLoadMore = true;
  followState.coverage = { status: "partial", canLoadMore: true };
  useRegistry.setState({ inventory: inventory(), followState, loading: false, followLoading: false });
  const renderer = await fixture.mount();
  const loadMore = () => renderer.root.findAll(node => node.type === "button" && node.children.includes("Load more followers"));
  assert.equal(loadMore().length, 0);
  act(() => renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick());
  assert.equal(loadMore().length, 1);
  act(() => renderer.root.findAll(node => node.type === "button" && node.children.includes("Collapse all"))[0].props.onClick());
  assert.equal(loadMore().length, 0);
});

test("same-view removal clears active follow continuation without inspecting added rows", async (t) => {
  const fixture = await setup(t, "follow-demand-removal");
  const source = { ...inventory(), viewId: "stable-view", revision: 1 };
  const calls: string[] = [];
  t.mock.method(registryApi, "inventory", async () => source);
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followState", async (ids: string[], detail = true) => {
    calls.push(`${detail ? "details" : "counts"}:${ids.join(",")}`);
    const state = unavailableFollowState(ids, "Fixture page budget exhausted");
    for (const availability of Object.values(state.availabilityByMetricId!)) {
      availability.relationshipStatus = detail ? "unavailable" : "not_requested";
      if (detail) availability.canLoadMore = true;
    }
    return { ...state, groupContextUnavailable: false, selectedGroupId: null, userFollowerIdsByMetricId: {}, groupFollowerIdsByMetricId: {}, availabilityByMetricId: state.availabilityByMetricId! };
  });
  await useRegistry.getState().load();
  const renderer = await fixture.mount(true);
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  const loadMore = () => renderer.root.findAll(node => node.type === "button" && node.children.includes("Load more followers"));
  assert.equal(loadMore().length, 1);
  const replacement = { ...source.definitions[0].metrics[0], metricId: "new", name: "New variant" };
  const changed = applyInventoryPatch(source, {
    version: 1, baseSnapshotId: source.snapshotId, snapshotId: "removed-and-added", viewId: "stable-view", revision: 2,
    removedMetricIds: ["metric"], removedDefinitionIds: [], upserts: [{ definitionId: source.definitions[0].definitionId, metric: replacement }],
  });
  await act(async () => { useRegistry.setState({ inventory: changed }); });
  assert.deepEqual(calls, ["counts:metric", "details:metric"], "removal never enrolls a locally added row for automatic inspection");
  assert.equal(loadMore().length, 0, "removed metrics cannot keep Load more visible through retained evidence");
});

test("Manager retains explicit continuation retry after an IPC failure until a completed response", async (t) => {
  const fixture = await setup(t, "follow-continuation-retry");
  let details = 0;
  let counts = 0;
  t.mock.method(registryApi, "inventory", async () => inventory());
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes("/api/tableau/throttle")) return Response.json({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null });
    const { metricIds: ids, detail } = JSON.parse(init!.body as string);
    if (detail && ++details === 2) throw new TypeError("Simulated recoverable IPC failure");
    if (!detail) counts++;
    const state = unavailableFollowState(ids, "Fixture page budget exhausted");
    const completed = detail && details === 3;
    state.followerCountsByMetricId = detail ? {} : { metric: 7 };
    for (const availability of Object.values(state.availabilityByMetricId!)) {
      availability.status = completed ? "available" : "partial";
      availability.relationshipStatus = !detail ? "not_requested" : completed ? "available" : "partial";
      availability.followerIdsStatus = !detail ? "not_requested" : completed ? "available" : "partial";
      availability.followerCountStatus = detail ? "not_requested" : "available";
      if (detail) availability.canLoadMore = !completed;
    }
    state.userFollowsByMetricId = detail ? { metric: true } : {};
    return Response.json({ ...state, selectedGroupId: null, groupContextUnavailable: false });
  });
  await useRegistry.getState().load();
  const renderer = await fixture.mount(true);
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  const loadMore = () => renderer.root.findAll(node => node.type === "button" && node.children.includes("Load more followers"));
  assert.equal(loadMore().length, 1);
  await act(async () => { await loadMore()[0].props.onClick(); });
  assert.equal(details, 2, "a failed continuation does not automatically retry");
  assert.equal(useRegistry.getState().followState?.availabilityByMetricId?.metric.relationshipStatus, "unavailable");
  assert.equal(useRegistry.getState().followState?.userFollowsByMetricId.metric, undefined, "failed reads cannot retain confirmed relationships");
  assert.equal(useRegistry.getState().followState?.followerCountsByMetricId.metric, 7);
  assert.equal(loadMore().length, 1, "the current nonterminal cursor remains explicitly retryable");
  assert.equal(loadMore()[0].props.disabled, false);
  await act(async () => { await loadMore()[0].props.onClick(); });
  assert.equal(loadMore().length, 0, "completion clears the retry hint");
  assert.equal(details, 3);
  assert.equal(counts, 1, "valid counts do not need another request");
  assert.equal(useRegistry.getState().followState?.followerCountsByMetricId.metric, 7);
});

test("enabled Manager Refresh shows new metrics before old follower enrichment finishes", async (t) => {
  const fixture = await setup(t, "manual-refresh");
  const oldFollowers = deferred<Awaited<ReturnType<RegistryApi["followState"]>>>();
  const enriching = deferred<void>();
  const followers = (metricId: string, count: number): Awaited<ReturnType<RegistryApi["followState"]>> => ({
    ...unavailableFollowState([metricId], "test"), selectedGroupId: null, groupContextUnavailable: false,
    groupFollowerIdsByMetricId: {}, userFollowerIdsByMetricId: {}, availabilityByMetricId: {}, followerCountsByMetricId: { [metricId]: count },
  });
  let reads = 0;
  t.mock.method(registryApi, "inventory", async () => inventory(++reads === 1 ? "old" : "new"));
  t.mock.method(registryApi, "followState", async (ids: string[]) => {
    if (ids.includes("old")) { enriching.resolve(); return oldFollowers.promise; }
    return followers("new", 7);
  });
  const initial = useRegistry.getState().ensureLoaded();
  await enriching.promise;
  try {
    assert.equal(useRegistry.getState().loading, false);
    assert.equal(useRegistry.getState().followLoading, true);
    const renderer = await fixture.mount();
    const button = renderer.root.findByProps({ "aria-label": "Refresh metrics" });
    assert.equal(button.props.disabled, false, "Refresh is enabled while only follower data is pending");
    await act(async () => { button.props.onClick(); await new Promise<void>((resolve) => setImmediate(resolve)); });
    assert.equal(reads, 2, "the enabled Refresh button requests replacement inventory immediately");
    assert.equal(useRegistry.getState().inventory?.snapshotId, "snapshot-new");
    assert.ok(renderer.root.findAll((node) => node.type === "button" && node.children.includes("new")).length);
    assert.equal(renderer.root.findAll((node) => node.type === "button" && node.children.includes("old")).length, 0);
    const replacement = structuredClone(useRegistry.getState().followState);
    await act(async () => { oldFollowers.resolve(followers("old", 99)); await initial; });
    assert.deepEqual(useRegistry.getState().followState, replacement);
    assert.equal(useRegistry.getState().inventory?.snapshotId, "snapshot-new");
  } finally { oldFollowers.resolve(followers("old", 0)); await initial; }
});

test("permission metadata refresh retains the mounted Manager preview scope", async (t) => {
  const fixture = await setup(t);
  const existing = inventory();
  existing.definitions[0].name = "Revenue";
  existing.definitions[0].metrics[0].name = "Monthly revenue";
  useRegistry.setState({ inventory: existing, loading: false, busy: null });
  const held = deferred<Response>();
  t.mock.method(globalThis, "fetch", async () => held.promise);
  const renderer = await fixture.mount();
  act(() => renderer.root.findAll((node) => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick());
  act(() => renderer.root.findByProps({ "aria-label": "Preview Monthly revenue" }).props.onClick());
  const scope = renderer.root.findByType(MetricPreview).props.state.scope;
  assert.ok(scope);
  act(() => useConnection.setState({ session: { ...session, groupCreation: { state: "allowed", reasonCode: "verified", message: "Available" } } }));
  assert.equal(renderer.root.findByType(MetricPreview).props.state.scope, scope, "access metadata does not cancel an existing preview");
  act(() => useConnection.setState({ session: { ...session, sessionGeneration: 2 } }));
  assert.equal(renderer.root.findAllByType(MetricPreview).length, 0, "a replacement owner invalidates the preview");
  await act(async () => { held.resolve(Response.json({ error: "Fixture preview completed after the owner changed." }, { status: 503 })); await new Promise<void>((resolve) => setImmediate(resolve)); });
});


test("Manager keeps unrelated previews but closes a deleted metric and discards its pending refresh", async (t) => {
  const fixture = await setup(t, "preview-deletion");
  const source = { ...inventory(), revision: 1, viewId: "stable-view" };
  source.definitions[0].metrics[0].name = "Revenue";
  source.definitions.push(inventory("other").definitions[0]);
  const image = { metricId: "metric", definitionId: "definition-metric", name: "Revenue", imageDataUrl: "data:image/png;base64,aW1hZ2U=", generatedAt: 1 };
  const held = deferred<Response>();
  let requests = 0;
  t.mock.method(registryApi, "inventory", async () => source);
  t.mock.method(registryApi, "followState", async () => ({ ...completeReadState(), selectedGroupId: null }));
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(globalThis, "fetch", async () => ++requests === 1 ? Response.json(image) : held.promise);
  const renderer = await fixture.mount(true);
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  await act(async () => { renderer.root.findByProps({ "aria-label": "Preview Revenue" }).props.onClick(); });
  const patch = (revision: number, removedMetricIds: string[]) => {
    const current = useRegistry.getState().inventory!;
    act(() => useRegistry.setState({ inventory: applyInventoryPatch(current, {
      version: 1, baseSnapshotId: current.snapshotId, snapshotId: `patch-${revision}`, viewId: source.viewId, revision,
      removedMetricIds, removedDefinitionIds: [], upserts: [],
    }) }));
  };
  patch(2, ["other"]);
  assert.equal(renderer.root.findByType("img").props.src, image.imageDataUrl);
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Refresh"))[0].props.onClick(); });
  assert.equal(requests, 2);
  patch(3, ["metric"]);
  assert.equal(renderer.root.findAllByType(MetricPreview).length, 0);
  await act(async () => { held.resolve(Response.json(image)); });
  assert.equal(useRegistry.getState().pendingProviderOperations, 0);
  assert.equal(renderer.root.findAllByType(MetricPreview).length, 0);
  act(() => useRegistry.setState({ inventory: { ...source, revision: 4, snapshotId: "new-snapshot" } }));
  assert.equal(renderer.root.findAllByType(MetricPreview).length, 0, "a later inventory cannot revive the deleted preview");
});

test("a late variant job rejection leaves the replacement session's dialog and timeframe intact", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = "variant-session-change";
  const fixture = await setup(t, id);
  const host = { nodeType: 1, children: [], createNodeMock: () => null };
  Object.assign(document, { getElementById: () => host });
  t.mock.method(registryApi, "inventory", async () => inventory());
  t.mock.method(registryApi, "followState", async () => completeReadState());
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  const timeframes: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("/api/pulse/jobs/old?"))
      return Response.json({ error: "The Tableau session changed." }, { status: 409 });
    timeframes.push(JSON.parse(String(init.body)).timeframe.key);
    if (timeframes.length === 1) return Response.json({ job: {
      id: "old", kind: "fork", state: "running", total: 1, completed: 0,
      throttled: false, retryAt: null, serverTime: 0, stopReason: null,
    } }, { status: 202 });
    return Response.json({ attempted: 1, created: 1, existing: 0, failed: 0, pendingVisibility: 0,
      results: [{ sourceMetricId: "metric", metricId: "new", status: "created", creationStatus: "created", requestedSpecification: {} }] });
  });
  const { root } = await fixture.mount(true);
  const timeframe = { "aria-label": "Variant timeframe" };
  const open = (value: string) => {
    act(() => root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
    const button = root.find(node => node.type === "button" && node.children.includes("Create variants"));
    assert.equal(button.props.disabled, false);
    act(() => button.props.onClick());
    act(() => root.findByProps(timeframe).props.onChange({ target: { value } }));
  };
  const submit = () => act(async () => {
    const button = root.findByProps({ className: "btn primary" });
    assert.equal(button.props.disabled, false);
    button.props.onClick();
  });

  open("YEAR_TO_DATE");
  await submit();
  assert.equal(useRegistry.getState().job?.kind, "fork");
  const replacement = { ...session, sessionGeneration: 2 };
  await act(async () => {
    useConnection.setState({ session: replacement });
    await useRegistry.getState().activateContext(draft(id).context, id, replacement);
  });
  assert.equal(root.findAllByProps(timeframe).length, 0);
  open("QUARTER_TO_DATE");
  await act(async () => { t.mock.timers.tick(1000); });
  const oldReceipt = useRegistry.getState().outcomes[registryScopeKey(draft(id).context, session)];
  assert.equal(oldReceipt.items[0].status, "unknown");
  assert.match(oldReceipt.items[0].detail ?? "", /The Tableau session changed/);
  assert.equal(useRegistry.getState().results, null);
  assert.equal(root.findByProps(timeframe).props.value, "QUARTER_TO_DATE");

  await submit();
  assert.deepEqual(timeframes, ["YEAR_TO_DATE", "QUARTER_TO_DATE"]);
  assert.equal(useRegistry.getState().results?.items[0].status, "created");
  assert.equal(root.findAllByProps(timeframe).length, 0);
  assert.ok(root.findByProps({ role: "dialog" }).findByProps({ className: "result-list" }));
});

test("mounted Manager preserves expansion and selection without demanding new relationships after a create patch", async (t) => {
  const fixture = await setup(t, "local-create-patch");
  const source = { ...inventory(), revision: 1, viewId: "create-view" };
  const calls: string[] = [];
  t.mock.method(registryApi, "inventory", async () => { calls.push("inventory"); return source; });
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followState", async (ids: string[], detail = true) => {
    calls.push(`${detail ? "details" : "counts"}:${ids.join(",")}`);
    return { ...unavailableFollowState(ids, "fixture"), selectedGroupId: null,
      followerCountsByMetricId: detail ? {} : { metric: 7 }, userFollowsByMetricId: detail ? { metric: true } : {},
      availabilityByMetricId: Object.fromEntries(ids.map(id => [id, { status: "available", relationshipStatus: detail ? "available" : "not_requested", followerIdsStatus: detail ? "available" : "not_requested", followerCountStatus: detail ? "not_requested" : "available", diagnostics: [] }])) };
  });
  t.mock.method(registryApi, "fork", async () => {
    calls.push("create");
    return { attempted: 1, created: 1, existing: 0, failed: 0, pendingVisibility: 0,
      results: [{ sourceMetricId: "metric", metricId: "new", status: "created", creationStatus: "created", requestedSpecification: {} }],
      inventoryPatch: { version: 1, baseSnapshotId: source.snapshotId, snapshotId: "created", viewId: "create-view", revision: 2,
        upserts: [{ definitionId: "definition-metric", metric: { ...source.definitions[0].metrics[0], metricId: "new", name: "New variant", isDefault: null } }], removedMetricIds: [], removedDefinitionIds: [] } };
  });
  await useRegistry.getState().load();
  const renderer = await fixture.mount(true);
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  act(() => renderer.root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
  assert.deepEqual(calls, ["inventory", "counts:metric", "details:metric"]);
  await act(async () => { await useRegistry.getState().fork({ version: 1, sourceMetricIds: ["metric"], timeframe: { key: "MTD" }, clauses: [] }, new Map()); });
  assert.deepEqual(calls, ["inventory", "counts:metric", "details:metric", "create"]);
  assert.ok(renderer.root.findAll(node => node.type === "button" && node.props["aria-expanded"] === true).length);
  assert.ok(renderer.root.findAll(node => node.type === "span" && node.children.includes("1 selected")).length);
  assert.equal(useRegistry.getState().followState?.followerCountsByMetricId.new, undefined);
  assert.equal(useRegistry.getState().followState?.followerCountsByMetricId.metric, 7);
});

test("buffered pending deletion displays local cooldown inside its dialog and retains selection", async (t) => {
  const now = Date.now() + 2_000;
  t.mock.method(Date, "now", () => now);
  const fixture = await setup(t, "pending-cooldown");
  const source = inventory();
  useRegistry.setState({ inventory: source, followState: unavailableFollowState(["metric"], "fixture"), loading: false,
    deletePlan: { context: draft("pending-cooldown").context, snapshotId: source.snapshotId, metricIds: ["metric"], definitionIds: [], allowIncompleteInventory: false, previewFingerprint: "reviewed", warnings: [], targets: [] },
    busy: "delete", cooldown: null });
  let polls = 0;
  t.mock.method(registryApi, "throttle", async () => { polls++; return { throttled: true, retryAt: 36_000, serverTime: 0, reason: "throttle" }; });
  const renderer = await fixture.mount();
  assert.equal(polls, 1, "banner appearance does not immediately repoll the local endpoint");
  const dialogs = renderer.root.findAll(node => node.props.role === "dialog");
  assert.equal(dialogs.length, 1);
  assert.ok(dialogs[0].findAll(node => node.type === "p" && node.children.includes("Tableau is limiting requests. Waiting about 36 seconds.")).length);
  assert.equal(renderer.root.findByProps({ "aria-label": "Delete definition metric" }).props.disabled, true);
});


test("selecting ordinary variants for deletion never broadens to a definition or loads followers", async (t) => {
  const fixture = await setup(t, "variant-delete-selection");
  const source = inventory(); source.definitions[0].metrics[0].isDefault = false;
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  let previews = 0;
  t.mock.method(registryApi, "followState", async () => { throw new Error("Selection and deletion review must not fetch relationships"); });
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) => {
    previews++; assert.deepEqual(input.metricIds, ["metric"]); assert.deepEqual(input.definitionIds, []);
    return { ...input, previewFingerprint: "exact", warnings: [], targets: [] };
  });
  const renderer = await fixture.mount();
  act(() => renderer.root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Delete selected"))[0].props.onClick(); });
  assert.equal(previews, 1);
  assert.equal(useRegistry.getState().followState, null);
});


function regionalInventory() {
  const source = inventory();
  const definition = source.definitions[0];
  definition.metrics = ["East", "West"].map((region, index) => ({
    ...definition.metrics[0], metricId: `variant-${index}`, name: "Revenue",
    isScoped: true, scopedState: "filtered",
    filters: [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: region }] }],
  }));
  return source;
}

test("a Follow retry identifies which same-name regional metric was unsent", async (t) => {
  const fixture = await setup(t, "regional-follow");
  const source = regionalInventory();
  const metrics = source.definitions[0].metrics;
  metrics[0].filters = [{ field: "Today", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: " " }] }];
  metrics.push({ ...metrics[0], metricId: "literal", name: "Revenue - Month to date", timeframeLabel: "Today", filters: [] });
  useRegistry.getState().invalidateTargets();
  t.after(() => useRegistry.getState().invalidateTargets(session));
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  t.mock.method(registryApi, "followTargets", async () => ({ targets: [], errors: [] }));
  t.mock.method(registryApi, "followState", async () => completeReadState());
  const follow = t.mock.method(registryApi, "follow", async (_context: unknown, operations: Parameters<RegistryApi["follow"]>[1]) => ({
    results: operations.map(({ metricId, target }) => ({
      metricId, targetId: target.id, targetKind: target.kind, status: "failed", ok: false, sent: metricId !== "variant-1",
    })),
  }));
  const renderer = await fixture.mount();
  act(() => renderer.root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
  await act(async () => { renderer.root.find(node => node.type === "button" && node.children.includes("Follow / Unfollow")).props.onClick(); });
  act(() => renderer.root.findByProps({ role: "option" }).props.onMouseDown({ preventDefault() {} }));
  const submit = (label: string) => act(async () => {
    const button = renderer.root.find(node => node.type === "button" && node.findAllByType("span").some(span => span.children.includes(label)));
    button.props.onClick();
  });
  await submit("Follow");
  const rows = renderer.root.findByProps({ "aria-label": "Subscription results" }).findAllByType("li");
  const labels = rows.map(row => row.findByType("strong").children.join(""));
  assert.equal(new Set(labels).size, 3);
  const marked = rows.filter(row => row.children.some(text => typeof text === "string" && text.includes("Included in retry")));
  assert.equal(marked.length, 1);
  assert.equal(marked[0].findByType("strong").children.join(""), "Revenue - Region: West - Month to date");
  await submit("Retry 1 unsent");
  assert.deepEqual(follow.mock.calls.map(call => call.arguments[1].map(op => op.metricId).sort()), [
    ["literal", "variant-0", "variant-1"], ["variant-1"],
  ]);
});

test("Manager distinguishes filtered siblings when selecting and reviewing just one of them", async (t) => {
  const fixture = await setup(t, "regional-deletion");
  const source = regionalInventory();
  const definition = source.definitions[0];
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  const preview = t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) => ({
    ...input, previewFingerprint: "regional-plan", warnings: [],
    targets: input.metricIds.map(id => ({
      kind: "metric", id, name: "Revenue", definitionId: definition.definitionId,
      inventoryComplete: true, affectedMetricIds: [id],
    })),
  }));
  const renderer = await fixture.mount();
  const button = (text: string) => renderer.root.find(node => node.type === "button" && node.children.includes(text));
  act(() => button("Expand all").props.onClick());
  const names = renderer.root.findAllByProps({ className: "pulse-metric-name" });
  assert.match(names[0].children.join(""), /Region: East/);
  assert.match(names[1].children.join(""), /Region: West/);
  const west = renderer.root.find(node => node.type === "input" && node.props["aria-label"]?.includes("Region: West"));
  act(() => west.props.onChange({ target: { checked: true } }));
  await act(async () => { button("Delete selected").props.onClick(); });
  assert.equal(preview.mock.callCount(), 1);
  assert.deepEqual(useRegistry.getState().deletePlan?.metricIds, ["variant-1"]);
  const review = renderer.root.findByProps({ role: "dialog" });
  const text = review.findByProps({ className: "pulse-deletion-name" }).children.join("");
  assert.match(text, /Revenue.*Month to date.*Region: West/);
  assert.doesNotMatch(text, /East/);

  act(() => useRegistry.setState({ inventory: { ...source, snapshotId: "replacement" } }));
  const replaced = renderer.root.findByProps({ role: "dialog" });
  assert.deepEqual(replaced.findByProps({ className: "pulse-deletion-name" }).children, ["Revenue"],
    "a replacement inventory cannot supply filters for the reviewed snapshot");
  assert.deepEqual(replaced.findByType("code").children, ["variant-1"],
    "the reviewed metric remains identifiable when its filter summary is no longer available");
});

test("Manager distinguishes a generated review label from a literal metric name across selections", async (t) => {
  const fixture = await setup(t, "literal-deletion");
  const source = inventory();
  const definition = source.definitions[0];
  const base = definition.metrics[0];
  definition.metrics = [
    { ...base, metricId: "month", name: "Sales" },
    { ...base, metricId: "year", name: "Sales", timeframeLabel: "Year to date" },
    { ...base, metricId: "literal", name: "Sales - Month to date", timeframeLabel: "Quarter to date" },
  ];
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) => ({
    ...input, previewFingerprint: "literal-plan", warnings: [],
    targets: input.metricIds.map(id => ({
      kind: "metric", id, name: definition.metrics.find(metric => metric.metricId === id)!.name,
      definitionId: definition.definitionId, inventoryComplete: true, affectedMetricIds: [id],
    })),
  }));
  const renderer = await fixture.mount();
  const button = (text: string) => renderer.root.find(node => node.type === "button" && node.children.includes(text));
  act(() => button("Expand all").props.onClick());
  const labels = (className: string) => renderer.root.findAllByProps({ className }).map(node => node.children.join(""));
  assert.deepEqual(labels("pulse-metric-name"), ["Sales - ID month", "Sales", "Sales - Month to date - ID literal"]);
  const check = (label: string) => renderer.root.findByProps({ "aria-label": `Select ${label}` }).props.onChange({ target: { checked: true } });
  for (const ids of [["month"], ["literal"], ["literal", "month"]]) {
    if (ids.includes("month")) act(() => check("Sales - ID month - Month to date"));
    if (ids.includes("literal")) act(() => check("Sales - Month to date - ID literal - Quarter to date"));
    await act(async () => { button("Delete selected").props.onClick(); });
    const plan = useRegistry.getState().deletePlan!;
    assert.deepEqual(plan.metricIds, ids);
    assert.deepEqual(plan.definitionIds, []);
    assert.equal(plan.previewFingerprint, "literal-plan");
    assert.deepEqual(labels("pulse-deletion-name"), ids.map(id => `Sales - Month to date - ID ${id}`));
    act(() => button("Cancel").props.onClick());
    act(() => button("Clear").props.onClick());
  }
});

test("Manager distinguishes identical selection labels even when their review text differs", async (t) => {
  const fixture = await setup(t, "literal-scope");
  const source = inventory();
  const definition = source.definitions[0];
  const scoped = {
    ...definition.metrics[0], isScoped: true, scopedState: "filtered" as const,
    filters: [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: "West" }] }],
  };
  definition.metrics = [
    { ...scoped, metricId: "month", name: "Sales" },
    { ...scoped, metricId: "year", name: "Sales", timeframeLabel: "Year to date" },
    { ...scoped, metricId: "literal", name: "Sales - Region: West" },
  ];
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  const renderer = await fixture.mount();
  act(() => renderer.root.findByProps({ className: "pulse-expand-button" }).props.onClick());
  const choices = renderer.root.findAll(node => node.type === "input" && node.props["aria-label"]?.startsWith("Select Sales"));
  assert.deepEqual(choices.map(node => node.props["aria-label"]), [
    "Select Sales - Region: West - ID month - Month to date",
    "Select Sales - Region: West - Year to date",
    "Select Sales - Region: West - ID literal - Month to date",
  ]);
});

test("sibling selection distinguishes values whose spaces collapse in the rendered row", async (t) => {
  const fixture = await setup(t, "city-variants");
  const source = inventory();
  const definition = source.definitions[0];
  definition.metrics = ["New York", "New  York", "New York", "New Haven"].map((city, index) => ({
    ...definition.metrics[0], metricId: `city-${index}`, name: index === 2 ? "Total\tSales" : "Total Sales",
    isScoped: true, scopedState: "filtered",
    filters: [{ field: "City", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: city }] }],
  }));
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  const renderer = await fixture.mount();
  act(() => renderer.root.findByProps({ className: "pulse-expand-button" }).props.onClick());
  const labels = renderer.root.findAllByProps({ className: "pulse-metric-name" }).map(node => node.children.join(""));
  assert.deepEqual(labels.map(text => text.replace(/\s+/g, " ")), [
    "Total Sales - City: New York - ID city-0",
    "Total Sales - City: New York - ID city-1",
    "Total Sales - City: New York - ID city-2",
    "Total Sales - City: New Haven",
  ]);
  assert.match(labels[1], /New  York/, "the original member text is preserved");
});

test("a refresh completing during deletion review cannot relabel the unnamed target", async (t) => {
  const fixture = await setup(t, "unnamed-regional-deletion");
  const source = inventory();
  const definition = source.definitions[0];
  definition.name = "Revenue";
  const filters = (region: string) => [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: region }] }];
  definition.metrics = ["East", "West"].map((region, index) => ({
    ...definition.metrics[0], metricId: `variant-${index}`, name: `variant-${index}`,
    isScoped: true, scopedState: "filtered", filters: filters(region),
  }));
  const next = structuredClone(source);
  next.snapshotId = "replacement";
  next.definitions[0].metrics[1].filters = filters("North");
  const pending = deferred<typeof source>();
  t.mock.method(registryApi, "inventory", async () => pending.promise);
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followState", async () => completeReadState());
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) => ({
    ...input, previewFingerprint: "unnamed-plan", warnings: [],
    targets: input.metricIds.map(id => ({ kind: "metric", id, name: id, definitionId: definition.definitionId,
      inventoryComplete: true, affectedMetricIds: [id] })),
  }));
  useRegistry.setState({ inventory: source, followState: null, loading: false });
  const renderer = await fixture.mount();
  const dialog = () => renderer.root.findByProps({ role: "dialog" });
  const reviewed = () => dialog().findByProps({ className: "pulse-deletion-name" }).children.join("");
  act(() => renderer.root.findByProps({ className: "pulse-expand-button" }).props.onClick());
  const west = renderer.root.find(node => node.type === "input" && node.props["aria-label"]?.includes("Region: West"));
  act(() => west.props.onChange({ target: { checked: true } }));
  let refresh!: Promise<void>;
  await act(async () => { refresh = useRegistry.getState().refresh(); });
  try {
    const remove = renderer.root.find(node => node.type === "button" && node.children.includes("Delete selected"));
    assert.equal(remove.props.disabled, false);
    await act(async () => { remove.props.onClick(); });
    assert.match(reviewed(), /Revenue.*Region: West/);
  } finally {
    await act(async () => { pending.resolve(next); await refresh; });
  }
  assert.equal(useRegistry.getState().inventory?.snapshotId, "replacement");
  assert.equal(useRegistry.getState().deletePlan?.snapshotId, source.snapshotId);
  assert.equal(reviewed(), "Metric name unavailable");
  assert.deepEqual(dialog().findByType("code").children, ["variant-1"]);
});

test("deferred expansion cannot inspect a new row when pre-create counts finish later", async (t) => {
  const fixture = await setup(t, "deferred-expansion-create");
  const source = { ...inventory(), revision: 1, viewId: "pending-count-view" };
  const counts = deferred<Awaited<ReturnType<RegistryApi["followState"]>>>();
  const detailIds: string[][] = [];
  t.mock.method(registryApi, "inventory", async () => source);
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followState", async (ids: string[], detail = true) => {
    if (!detail) return counts.promise;
    detailIds.push(ids);
    return { ...unavailableFollowState(ids, "fixture"), selectedGroupId: null };
  });
  t.mock.method(registryApi, "fork", async () => ({ attempted: 1, created: 1, existing: 0, failed: 0, pendingVisibility: 0,
    results: [{ sourceMetricId: "metric", metricId: "new", status: "created", creationStatus: "created", requestedSpecification: {} }],
    inventoryPatch: { version: 1, baseSnapshotId: source.snapshotId, snapshotId: "new-snapshot", viewId: source.viewId, revision: 2,
      upserts: [{ definitionId: "definition-metric", metric: { ...source.definitions[0].metrics[0], metricId: "new" } }], removedMetricIds: [], removedDefinitionIds: [] } }));
  const loading = useRegistry.getState().load();
  await new Promise<void>(resolve => setImmediate(resolve));
  const renderer = await fixture.mount(true);
  act(() => renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick());
  await act(async () => { await useRegistry.getState().fork({ version: 1, sourceMetricIds: ["metric"], clauses: [] }, new Map()); });
  assert.deepEqual(detailIds, []);
  const summary: Awaited<ReturnType<RegistryApi["followState"]>> = {
    userFollowsByMetricId: {}, groupFollowsByMetricId: {},
    userFollowerIdsByMetricId: {}, groupFollowerIdsByMetricId: {},
    selectedGroupId: null, groupContextUnavailable: false, errors: [],
    availabilityByMetricId: { metric: { status: "partial", relationshipStatus: "not_requested", followerIdsStatus: "not_requested", followerCountStatus: "available", diagnostics: [] } },
    followerCountsByMetricId: { metric: 7 },
  };
  await act(async () => { counts.resolve(summary); await loading; });
  assert.deepEqual(detailIds, [["metric"]]);
  assert.equal(useRegistry.getState().followState?.availabilityByMetricId?.new?.relationshipStatus, "not_requested");
});


test("a fast sent throttle failure keeps its banner in results and disables another create", async (t) => {
  const now = Date.now() + 6_000;
  t.mock.method(Date, "now", () => now);
  const fixture = await setup(t, "receipt-cooldown");
  t.mock.method(registryApi, "inventory", async () => inventory());
  t.mock.method(registryApi, "followState", async () => ({ ...completeReadState(), selectedGroupId: null }));
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: now, reason: null }));
  t.mock.method(registryApi, "fork", async () => decodeVariantResponse({ ok: false, status: 502 }, {
    attempted: 1, created: 0, existing: 0, failed: 1, pendingVisibility: 0, sent: true,
    throttle: { retryAt: now + 40_000, serverTime: now, reason: "throttle", sent: true },
    results: [{ sourceMetricId: "metric", status: "failed", creationStatus: "failed", sent: true, requestedSpecification: {}, error: "HTTP 429" }],
  }));
  const renderer = await fixture.mount(true);
  act(() => renderer.root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
  await act(async () => { await useRegistry.getState().fork({ version: 1, sourceMetricIds: ["metric"], clauses: [] }, new Map()); });
  const dialog = renderer.root.findAll(node => node.props.role === "dialog")[0];
  assert.ok(dialog.findAll(node => node.type === "p" && node.children.includes("Tableau is limiting requests. Waiting about 40 seconds.")).length);
  assert.ok(renderer.root.findAll(node => node.type === "button" && node.children.includes("Create variants"))[0].props.disabled);
  assert.ok(renderer.root.findAll(node => node.type === "span" && node.children.includes("1 selected")).length);
  assert.equal(useRegistry.getState().busy, null);
  assert.match(useRegistry.getState().results?.summary ?? "", /Tableau is limiting requests/);
});

for (const [index, kind] of ["inventory", "follow details", "follow targets", "followers"].entries()) test(`pending ${kind} acquires shared cooldown in the mounted Manager`, async (t) => {
  const now = Date.now() + 20_000 + index * 2_000;
  t.mock.method(Date, "now", () => now);
  const fixture = await setup(t, `read-cooldown-${index}`);
  useRegistry.setState({ inventory: inventory(), followState: null, busy: null, cooldown: null, loading: false });
  const held = deferred<any>();
  let polls = 0;
  t.mock.method(registryApi, "throttle", async () => { polls++; return { throttled: true, retryAt: now + 36_000, serverTime: now, reason: "throttle" }; });
  t.mock.method(registryApi, "followState", async () => ({ ...completeReadState(), selectedGroupId: null }));
  t.mock.method(registryApi, "inventory", async () => kind === "inventory" ? held.promise : inventory());
  t.mock.method(registryApi, "followTargets", async () => held.promise);
  t.mock.method(registryApi, "followers", async () => held.promise);
  if (kind === "follow details") t.mock.method(registryApi, "followState", async () => held.promise);
  const renderer = await fixture.mount();
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = kind === "inventory" ? useRegistry.getState().refresh()
      : kind === "follow details" ? useRegistry.getState().ensureFollowState(["metric"])
      : kind === "follow targets" ? useRegistry.getState().loadTargets(true)
      : useRegistry.getState().loadFollowers(["metric"]);
  });
  assert.ok(useRegistry.getState().pendingProviderOperations > 0);
  assert.equal(polls, 1, "a pending read starts local status observation without a write");
  assert.equal(useRegistry.getState().cooldown?.remainingSeconds, 36);
  assert.equal(renderer.root.findAll(node => node.type === "button" && node.children.includes("Create variants"))[0].props.disabled, true);
  await act(async () => {
    held.resolve(kind === "inventory" ? inventory() : kind === "follow targets" ? { targets: [], errors: [] } : kind === "followers" ? { details: [] } : { ...completeReadState(), selectedGroupId: null });
    await pending;
  });
  assert.equal(useRegistry.getState().pendingProviderOperations, 0);
});

function completeReadState() {
  return { userFollowsByMetricId: {}, groupFollowsByMetricId: {}, followerCountsByMetricId: {}, availabilityByMetricId: {}, errors: [] };
}

test("a fast partial read after an unthrottled poll gets one trailing observation without idle polling", async (t) => {
  let now = Date.now() + 40_000;
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = await setup(t, "trailing-read-cooldown");
  useRegistry.setState({ inventory: inventory(), followState: null, busy: null, cooldown: null, loading: false });
  const held = deferred<Awaited<ReturnType<RegistryApi["followTargets"]>>>();
  let throttled = false;
  const polls: number[] = [];
  t.mock.method(registryApi, "throttle", async () => { polls.push(now); return { throttled, retryAt: throttled ? now + 30_000 : null, serverTime: now, reason: throttled ? "throttle" : null }; });
  t.mock.method(registryApi, "followTargets", async () => held.promise);
  const renderer = await fixture.mount();
  let pending!: Promise<unknown>;
  await act(async () => { pending = useRegistry.getState().loadTargets(true); });
  assert.equal(polls.length, 1);
  assert.equal(useRegistry.getState().cooldown, null);
  await act(async () => { throttled = true; held.resolve({ targets: [], errors: ["Provider read failed after the first status response"] }); await pending; });
  assert.equal(useRegistry.getState().pendingProviderOperations, 0);
  assert.equal(polls.length, 1, "completion must respect the status read frequency limit");
  await act(async () => { now += 999; t.mock.timers.tick(999); });
  assert.equal(polls.length, 1);
  await act(async () => { now += 1; t.mock.timers.tick(1); });
  assert.equal(polls.length, 2);
  assert.equal(useRegistry.getState().cooldown?.remainingSeconds, 30);
  assert.ok(renderer.root.findAll(node => node.type === "p" && node.children.includes("Tableau is limiting requests. Waiting about 30 seconds.")).length);
  await act(async () => { throttled = false; now += 1000; t.mock.timers.tick(1000); });
  assert.equal(useRegistry.getState().cooldown, null);
  const settled = polls.length;
  await act(async () => { now += 5000; t.mock.timers.tick(5000); });
  assert.equal(polls.length, settled, "idle Manager work must not keep polling local status");
});


for (const [index, stage] of ["fields", "count", "values"].entries()) test(`pending dimension ${stage} exposes the shared cooldown`, async (t) => {
  const now = Date.now() + 60_000 + index * 2_000;
  t.mock.method(Date, "now", () => now);
  const fixture = await setup(t, `dimension-read-${index}`);
  useRegistry.setState({ inventory: inventory(), followState: null, busy: null, cooldown: null, loading: false });
  const held = deferred<any>();
  const fields = { fields: [{ id: "region", name: "Region", label: "Region", dataType: "STRING", table: "Orders" }], sourceContextId: "opaque" };
  let polls = 0;
  t.mock.method(registryApi, "throttle", async () => { polls++; return { throttled: true, retryAt: now + 40_000, serverTime: now, reason: "throttle" }; });
  t.mock.method(pulseDimensionalForkApi, "fields", async () => stage === "fields" ? held.promise : fields);
  t.mock.method(pulseDimensionalForkApi, "count", async () => stage === "count" ? held.promise : { count: 2 });
  t.mock.method(pulseDimensionalForkApi, "values", async () => held.promise);
  const manager = await fixture.mount();
  let dimension!: ReactTestRenderer;
  await act(async () => { dimension = create(<DimensionalFork sources={[{ id: "metric", label: "Revenue" }]} clauses={[]} context={{ owner: session }} onChange={() => {}} onEditingState={() => {}} onCompatibilityResolved={() => {}} />); });
  t.after(() => act(() => dimension.unmount()));
  await act(async () => { dimension.root.findAll(node => node.type === "button" && node.children.includes("Add filters"))[0].props.onClick(); });
  if (stage !== "fields") await act(async () => { dimension.root.findByProps({ "aria-label": "Dimension field" }).props.onChange({ target: { value: "region" } }); });
  assert.ok(useRegistry.getState().pendingProviderOperations > 0);
  assert.equal(polls, 1, "sequential read stages share the same bounded status cadence");
  assert.ok(manager.root.findAll(node => node.type === "p" && node.children.includes("Tableau is limiting requests. Waiting about 40 seconds.")).length);
  assert.equal(manager.root.findAll(node => node.type === "button" && node.children.includes("Create variants"))[0].props.disabled, true);
  await act(async () => { held.resolve(stage === "fields" ? fields : stage === "count" ? { count: 2000 } : { values: [], truncated: false }); });
  assert.equal(useRegistry.getState().pendingProviderOperations, 0);
});

for (const [index, operation] of ["show", "refresh"].entries()) test(`card preview ${operation} acquires local cooldown while its provider request is pending`, async (t) => {
  let now = Date.now() + 100_000 + index * 2_000;
  t.mock.method(Date, "now", () => now);
  const fixture = await setup(t, `preview-cooldown-${index}`);
  useRegistry.setState({ inventory: inventory(), followState: null, busy: null, cooldown: null, loading: false });
  const held = deferred<Response>();
  let previews = 0, polls = 0;
  let limited = operation === "show";
  const image = { metricId: "metric", definitionId: "definition-metric", name: "Revenue", imageDataUrl: "data:image/png;base64,aW1hZ2U=", generatedAt: 1 };
  t.mock.method(globalThis, "fetch", async () => ++previews === 1 && operation === "refresh" ? Response.json(image) : held.promise);
  t.mock.method(registryApi, "throttle", async () => { polls++; return { throttled: limited, retryAt: limited ? now + 36_000 : null, serverTime: now, reason: limited ? "throttle" : null }; });
  const renderer = await fixture.mount();
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  await act(async () => { renderer.root.findByProps({ title: "Preview metric" }).props.onClick(); });
  if (operation === "refresh") {
    assert.equal(useRegistry.getState().cooldown, null);
    await act(async () => { limited = true; now += 1000; void renderer.root.findByType(MetricPreview).props.state.refresh(); });
  }
  try {
    assert.equal(useRegistry.getState().pendingProviderOperations, 1);
    assert.ok(polls > 0, "preview work must acquire the shared local cooldown without a mutation");
    assert.equal(useRegistry.getState().cooldown?.remainingSeconds, 36);
    assert.ok(renderer.root.findAll(node => node.type === "p" && node.children.includes("Tableau is limiting requests. Waiting about 36 seconds.")).length);
    assert.equal(renderer.root.findAll(node => node.type === "button" && node.children.includes("Create variants"))[0].props.disabled, true);
  } finally {
    await act(async () => { held.resolve(Response.json(image)); await new Promise<void>(resolve => setImmediate(resolve)); });
  }
});

test("a fast terminal card preview after the first unthrottled status gets a trailing cooldown observation", async (t) => {
  let now = Date.now() + 110_000;
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = await setup(t, "fast-preview-cooldown");
  useRegistry.setState({ inventory: inventory(), followState: null, busy: null, cooldown: null, loading: false });
  const held = deferred<Response>();
  let limited = false;
  const polls: number[] = [];
  t.mock.method(globalThis, "fetch", async () => held.promise);
  t.mock.method(registryApi, "throttle", async () => { polls.push(now); return { throttled: limited, retryAt: limited ? now + 40_000 : null, serverTime: now, reason: limited ? "throttle" : null }; });
  const renderer = await fixture.mount();
  await act(async () => { renderer.root.findAll(node => node.type === "button" && node.children.includes("Expand all"))[0].props.onClick(); });
  await act(async () => { renderer.root.findByProps({ title: "Preview metric" }).props.onClick(); });
  assert.equal(polls.length, 1, "the preview must first observe an unthrottled provider status");
  assert.equal(useRegistry.getState().cooldown, null);
  await act(async () => { limited = true; held.resolve(Response.json({ error: "Provider limited preview" }, { status: 429 })); await new Promise<void>(resolve => setImmediate(resolve)); });
  assert.equal(renderer.root.findByType(MetricPreview).props.state.loading, false);
  await act(async () => { now += 1000; t.mock.timers.tick(1000); });
  assert.equal(useRegistry.getState().cooldown?.remainingSeconds, 40);
  assert.ok(polls.length >= 1);
  assert.ok(polls.slice(1).every((time, index) => time - polls[index] >= 1000));
});

for (const [index, kind] of ["fork", "delete", "follow", "unfollow"].entries()) test(`pending ${kind} in A keeps owner cooldown observation after navigating to warm B`, async (t) => {
  let now = Date.now() + 120_000 + index * 10_000;
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = `mutation-owner-a-${index}`, b = `mutation-owner-b-${index}`;
  const fixture = await setup(t, a);
  const held = deferred<any>();
  let limited = false;
  const polls: number[] = [];
  t.mock.method(registryApi, "inventory", async () => inventory());
  t.mock.method(registryApi, "followState", async () => ({ ...completeReadState(), selectedGroupId: null }));
  t.mock.method(registryApi, "throttle", async () => { polls.push(now); return { throttled: limited, retryAt: limited ? now + 45_000 : null, serverTime: now, reason: limited ? "throttle" : null }; });
  t.mock.method(registryApi, "fork", async () => held.promise);
  t.mock.method(registryApi, "follow", async () => held.promise);
  t.mock.method(registryApi, "unfollow", async () => held.promise);
  t.mock.method(pulseApi, "delete", async () => held.promise);
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) => ({ ...input, previewFingerprint: "reviewed", targets: [{ kind: "metric", id: "metric", name: "metric", definitionId: "definition-metric", inventoryComplete: true, affectedMetricIds: ["metric"] }], warnings: [] }));
  useRegistry.getState().setContext(draft(b).context, b, session);
  await useRegistry.getState().load();
  useRegistry.getState().setContext(draft(a).context, a, session);
  await useRegistry.getState().load();
  const renderer = await fixture.mount();
  await act(async () => { t.mock.timers.tick(0); });
  if (kind === "delete") await act(async () => { await useRegistry.getState().previewDelete(["metric"], []); });
  let mutation!: Promise<unknown>;
  await act(async () => {
    mutation = kind === "fork" ? useRegistry.getState().fork({ version: 1, sourceMetricIds: ["metric"], clauses: [] }, new Map())
      : kind === "delete" ? useRegistry.getState().executeDelete()
      : useRegistry.getState().follow(kind as "follow" | "unfollow", [{ metricId: "metric", target: { kind: "USER", id: "user" } }], [], []);
  });
  await act(async () => {
    const entry = useAuthor.getState().entries[a];
    useAuthor.setState({ activeId: b, entries: { ...useAuthor.getState().entries, [b]: { ...entry, record: draft(b) } } });
    useRegistry.getState().setContext(draft(b).context, b, session);
  });
  assert.equal(useRegistry.getState().busy, null, "presentation busy belongs to the visible datasource");
  try {
    const prior = polls.length;
    await act(async () => { limited = true; now += 1000; t.mock.timers.tick(1000); });
    assert.ok(polls.length > prior, "owner work must continue status observation after navigation clears presentation busy");
    assert.equal(useRegistry.getState().cooldown?.remainingSeconds, 45);
    assert.equal(renderer.root.findAll(node => node.type === "button" && node.children.includes("Create variants"))[0].props.disabled, true);
  } finally {
    await act(async () => {
      held.resolve(kind === "fork" ? { attempted: 0, created: 0, existing: 0, failed: 0, pendingVisibility: 0, results: [] }
        : kind === "delete" ? { definitionsDeleted: 0, metricsDeleted: 0, failures: [], outcomes: [] } : { results: [] });
      await mutation;
    });
  }
  assert.equal(useRegistry.getState().busy, null);
  assert.ok(Object.keys(useRegistry.getState().outcomes).some(key => key.includes(a)), "the pending mutation receipt remains attached to its original datasource");
});

for (const review of [false, true]) test(`an ordinary follow receipt arrives after returning to its datasource ${review ? "during deletion review" : "without another switch"}`, async (t) => {
  const id = `late-follow-${review}`;
  const { renderer, returnToDatasource, navigate, held } = await pendingFollow(t, id, "unknown", "first");
  const dialogs = () => renderer.root.findAllByProps({ role: "dialog" });
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) =>
    ({ ...input, previewFingerprint: "review", targets: [], warnings: [] }));
  try {
    await returnToDatasource();
    if (review) await act(async () => { renderer.root.findByProps({ "aria-label": "Delete definition metric" }).props.onClick(); });
  } finally {
    await act(async () => { held.resolve(); });
  }
  if (review) {
    assert.equal(dialogs().length, 1);
    act(() => dialogs()[0].find(node => node.type === "button" && node.children.includes("Cancel")).props.onClick());
  }
  assert.equal(dialogs().length, 1);
  assert.ok(dialogs()[0].findByProps({ className: "result-list" }).findByType("li").children.includes("outcome unknown"));
  act(() => dialogs()[0].find(node => node.type === "button" && node.children.includes("Done")).props.onClick());
  await navigate("other");
  await navigate(id);
  assert.equal(dialogs().length, 0);
});

async function pendingFollow(t: import("node:test").TestContext, id: string, status: "unknown" | "not_attempted", attempt: "first" | "retry") {
  const heldAttempt = attempt === "first" ? 1 : 2;
  const fixture = await setup(t, id);
  const held = deferred<void>();
  const targets: string[] = [];
  useRegistry.getState().invalidateTargets();
  t.after(() => useRegistry.getState().invalidateTargets(session));
  t.mock.method(registryApi, "inventory", async () => inventory());
  t.mock.method(registryApi, "throttle", async () => ({ throttled: false, retryAt: null, serverTime: Date.now(), reason: null }));
  t.mock.method(registryApi, "followState", async () => completeReadState());
  t.mock.method(registryApi, "followTargets", async () => ({
    targets: [{ id: "later", kind: "GROUP", name: "Later group" }], errors: [],
  }));
  t.mock.method(registryApi, "follow", async (_context: unknown, operations: Parameters<RegistryApi["follow"]>[1]) => {
    targets.push(...operations.map(operation => operation.target.id));
    if (targets.length === heldAttempt) await held.promise;
    const outcome = targets.length < heldAttempt ? "not_attempted" : targets.length === heldAttempt ? status : "followed";
    return { results: operations.map(({ metricId, target }) => ({
      metricId, targetId: target.id, targetKind: target.kind, status: outcome,
      sent: outcome !== "not_attempted", ok: outcome === "followed",
    })) };
  });
  const renderer = await fixture.mount(true);
  const current = useAuthor.getState().entries[id];
  const navigate = (destination: string) => act(async () => {
    const record = draft(destination);
    useAuthor.setState({ entries: { [id]: { ...current, record } } });
    useRegistry.getState().setContext(record.context, destination, session);
  });
  const action = (label: string) => renderer.root.find(node => node.type === "button" &&
    node.findAllByType("span").some(span => span.children.includes(label)));
  const selectTarget = async (index: number) => {
    act(() => renderer.root.findByProps({ "aria-label": "Select displayed metrics" }).props.onChange({ target: { checked: true } }));
    await act(async () => { renderer.root.findByType("section").find(node => node.type === "button" && node.children.includes("Follow / Unfollow")).props.onClick(); });
    act(() => renderer.root.findAllByProps({ role: "option" })[index].props.onMouseDown({ preventDefault() {} }));
  };
  await selectTarget(0);
  await act(async () => { action("Follow").props.onClick(); });
  if (attempt === "retry") await act(async () => { action("Retry 1 unsent").props.onClick(); });
  const returnToDatasource = async () => {
    await navigate("other");
    await navigate(id);
    if (attempt === "retry") act(() => renderer.root.findByProps({ role: "dialog" }).findByProps({ "aria-label": "Close dialog" }).props.onClick());
  };
  return { renderer, returnToDatasource, navigate, selectTarget, action, targets, held };
}

for (const status of ["unknown", "not_attempted"] as const) test(`a late ${status} subscription retry leaves a new Follow dialog and its selection intact`, async (t) => {
  const { renderer, returnToDatasource, selectTarget, action, targets, held } = await pendingFollow(t, `retry-${status}`, status, "retry");
  try {
    await returnToDatasource();
    await selectTarget(1);
    assert.ok(renderer.root.findByProps({ "aria-label": "Remove Later group" }));
  } finally {
    await act(async () => { held.resolve(); });
  }
  assert.equal(renderer.root.findAllByProps({ "aria-label": "Remove Later group" }).length, 1);
  const earlier = renderer.root.findByProps({ "aria-label": "Earlier subscription results" });
  assert.ok(earlier.findByType("li").children.includes(status === "unknown" ? "outcome unknown" : "not sent"));
  assert.equal(action("Follow").props.disabled, false);
  await act(async () => { action("Follow").props.onClick(); });
  assert.deepEqual(targets, [session.userId, session.userId, "later"]);
  assert.equal(useRegistry.getState().results?.items[0].status, "created");
});

for (const dialog of ["Followers", "Review deletion"] as const) test(`a late subscription receipt waits for ${dialog} to close and needs its own Escape`, async (t) => {
  const { renderer, returnToDatasource, held } = await pendingFollow(t, `retry-${dialog}`, "unknown", "retry");
  const keys = new EventTarget();
  const dialogs = () => renderer.root.findAllByProps({ role: "dialog" });
  const escape = () => act(() => { keys.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" })); });
  t.mock.method(registryApi, "followers", async () => ({ details: [] }));
  t.mock.method(pulseApi, "previewDelete", async (input: Parameters<typeof pulseApi.previewDelete>[0]) =>
    ({ ...input, previewFingerprint: "review", targets: [], warnings: [] }));
  try {
    await returnToDatasource();
    Object.assign(document, { addEventListener: keys.addEventListener.bind(keys), removeEventListener: keys.removeEventListener.bind(keys) });
    const label = dialog === "Followers" ? "View followers for metric" : "Delete definition metric";
    await act(async () => { renderer.root.findByProps({ "aria-label": label }).props.onClick(); });
    assert.equal(dialogs().length, 1);
  } finally {
    await act(async () => { held.resolve(); });
  }
  assert.equal(dialogs().length, 1, "only the active dialog should handle Escape");
  assert.equal(useRegistry.getState().results?.items[0].status, "unknown");
  escape();
  assert.equal(dialogs().length, 1);
  const row = dialogs()[0].findByProps({ className: "result-list" }).findByType("li");
  assert.ok(row.children.includes("outcome unknown"));
  escape();
  assert.equal(dialogs().length, 0);
});
