import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create } from "react-test-renderer";
import type { PulseDeletePlan } from "@pulse-metric-studio/shared";
import { ExistingMetrics } from "../components/ExistingMetrics";
import { useAuthor, type DraftEditor } from "../author/controller";
import { useConnection } from "../connections/controller";
import { createRegistryController, useRegistry } from "./controller";
import { unavailableFollowState } from "../follow-state";
import { draft, inventory, session } from "../testing/fixtures";

function reviewFixture(t: TestContext) {
  const originalAuthor = useAuthor.getState();
  const originalConnection = useConnection.getState();
  const originalRegistry = useRegistry.getState();
  t.after(() => {
    useAuthor.setState(originalAuthor, true);
    useConnection.setState(originalConnection, true);
    useRegistry.setState(originalRegistry, true);
  });
  // Use current Zustand snapshots in SSR, preserving the production components
  // and label resolvers while exercising an older inventory and a newer plan.
  t.mock.method(React, "useSyncExternalStore", <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot());
  const record = draft();
  const entry: DraftEditor = {
    record, document: record.document, sequence: 0, savedSequence: 0,
    saveStatus: "saved", saveError: null, catalog: null,
    catalogLoading: false, catalogError: null, proposal: null,
    proposalSequence: 0, proposalBase: null, configurationEpoch: 0,
    proposalEpoch: 0, proposalNotice: null, proposalBusy: false,
    proposalMessage: "", proposalError: null, composer: "", preview: null,
    previewSequence: 0, previewBusy: false, publishBusy: false,
    publishError: null, pendingPublication: null, receiptOpen: false, publicationOwner: null, publishJob: null, publishNotice: null, receipt: null,
  };
  useAuthor.setState({ activeId: record.id, entries: { [record.id]: entry } });
  useConnection.setState({ session });
  const cached = inventory("cached-month");
  cached.definitions[0].name = "Cached Revenue Definition";
  cached.definitions[0].metrics[0].name = "Cached Monthly Revenue";
  cached.definitions[0].metrics.push({
    ...cached.definitions[0].metrics[0], metricId: "cached-region",
    name: "Cached Regional Revenue",
    filters: [{ field: "Region", categorical_values: [{ string_value: "West" }] }],
  });
  const individual = inventory("individual").definitions[0];
  individual.name = "Cached Bookings Definition";
  individual.metrics[0].name = "Cached Bookings";
  cached.definitions.push(individual);
  useRegistry.setState({
    context: record.context, inventory: cached, followState: null,
    loading: false, busy: null, deleteLoading: false, deleteError: null,
    deleteOverridable: false, results: null,
  });
  return (targets: PulseDeletePlan["targets"]) => {
    const plan: PulseDeletePlan = {
      snapshotId: cached.snapshotId,
      context: record.context, metricIds: targets.filter((item) => item.kind === "metric").map((item) => item.id),
      definitionIds: targets.filter((item) => item.kind === "definition").map((item) => item.id),
      allowIncompleteInventory: true, previewFingerprint: "fresh-plan-fingerprint",
      targets, warnings: ["Some follower counts are unavailable."],
    };
    const snapshot = structuredClone(plan);
    useRegistry.setState({ deletePlan: plan });
    const html = renderToStaticMarkup(<ExistingMetrics />);
    const start = html.indexOf('class="overlay-backdrop pulse-deletion-review"');
    assert.ok(start >= 0, "the actual Manager renders the deletion review");
    assert.deepEqual(useRegistry.getState().deletePlan, snapshot, "rendering preserves the reviewed IDs and fingerprint");
    return html.slice(start);
  };
}

test("denied cached deletion leaves one usable results dialog without reopening review", async (t) => {
  reviewFixture(t);
  const browserGlobals = ["window", "document", "HTMLElement"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { activeElement: null }) });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: class {} });
  t.after(() => {
    for (const [key, descriptor] of browserGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const cached = useRegistry.getState().inventory!;
  const context = draft().context;
  const calls: string[] = [];
  const local = createRegistryController({
    inventory: async () => { calls.push("inventory"); return cached; },
    followState: async (ids: string[]) => { calls.push("counts"); return unavailableFollowState(ids, "unavailable"); },
  } as any, {
    previewDelete: async (input) => { calls.push("cached-preview"); return { ...input, previewFingerprint: "cached", warnings: [],
      targets: [{ kind: "metric", id: "cached-month", name: "Cached Monthly Revenue", definitionId: "definition-cached-month", inventoryComplete: true, affectedMetricIds: ["cached-month"] }] }; },
    delete: async (input) => {
      assert.deepEqual(input.metricIds, ["cached-month"]); assert.deepEqual(input.definitionIds, []);
      calls.push("DELETE cached-month");
      return { definitionsDeleted: 0, metricsDeleted: 0, failures: ["This account cannot delete the selected metric."],
        outcomes: [{ metricId: "cached-month", status: "failed", error: "This account cannot delete the selected metric." }] };
    },
  });
  local.getState().setContext(context, "A", session); await local.getState().load();
  useRegistry.setState(local.getState(), true);
  const unsubscribe = local.subscribe(state => useRegistry.setState(state, true)); t.after(unsubscribe);
  await local.getState().previewDelete(["cached-month"], []);
  assert.deepEqual(calls, ["inventory", "counts", "cached-preview"]);
  await local.getState().executeDelete();
  const render = () => renderToStaticMarkup(<ExistingMetrics />);
  const html = render();
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /Review deletion/);
  assert.match(html, /Delete results/); assert.match(html, /This account cannot delete the selected metric/);
  assert.match(html, /<button class="btn primary" type="button">Done<\/button>/);
  let view!: ReturnType<typeof create>;
  act(() => { view = create(<ExistingMetrics visible={false} />); });
  const assertHidden = () => {
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    act(() => { document.dispatchEvent(escape); });
    assert.equal(escape.defaultPrevented, false, "another screen owns Escape while Manager is hidden");
    assert.equal(view.root.findAllByProps({ role: "dialog" }).length, 0);
    assert.equal(local.getState().results?.title, "Delete results");
  };
  assertHidden();
  act(() => view.update(<ExistingMetrics visible />));
  assert.equal(view.root.findAllByProps({ role: "dialog" }).length, 1);
  act(() => view.update(<ExistingMetrics visible={false} />));
  assertHidden();
  act(() => view.update(<ExistingMetrics visible />));
  act(() => view.root.findAll((node) => node.type === "button" && node.children.includes("Done"))[0].props.onClick());
  act(() => view.unmount());
  assert.doesNotMatch(render(), /role="dialog"|Review deletion|Delete results/);
  assert.deepEqual(calls, ["inventory", "counts", "cached-preview", "DELETE cached-month"], "selected deletion does not reload inventory or counts");
});

test("Manager deletion review uses fresh names for renamed resources and a sibling absent from cached inventory", (t) => {
  const render = reviewFixture(t);
  const html = render([
    {
      kind: "definition", id: "definition-cached-month", name: "Renamed Revenue Definition",
      definitionId: "definition-cached-month", inventoryComplete: true,
      affectedMetricIds: ["cached-month", "cached-region", "new-enterprise"],
      affectedMetrics: [
        { id: "cached-month", name: "Renamed Monthly Revenue", followerCount: 5 },
        { id: "cached-region", name: "Renamed Regional Revenue", followerCount: 0 },
        { id: "new-enterprise", name: "New Enterprise", followerCount: null },
      ],
    },
    {
      kind: "metric", id: "individual", name: "Renamed Bookings", definitionId: "definition-individual",
      inventoryComplete: true, affectedMetricIds: ["individual"],
      affectedMetrics: [{ id: "individual", name: "Renamed Bookings", followerCount: null }],
    },
  ]);
  assert.match(html, /<strong class="pulse-deletion-name">Renamed Revenue Definition<\/strong>/);
  assert.match(html, /<strong class="pulse-deletion-name">Renamed Bookings<\/strong>/);
  for (const name of ["Renamed Monthly Revenue", "Renamed Regional Revenue", "New Enterprise"]) {
    assert.ok(html.includes(name), name);
  }
  assert.doesNotMatch(html, /Cached|Month to date|Region: West|name unavailable|Exact (?:metric|definition) ID/);
  assert.match(html, /definition and its 3 metrics/);
  assert.match(html, /5 followers/);
  assert.match(html, /0 followers/);
  assert.equal((html.match(/Followers unavailable/g) ?? []).length, 2);
  assert.match(html, /Some follower counts are unavailable/);
  assert.match(html, /Delete reviewed resources/);
});

test("deletion review wraps long names so their distinguishing suffixes stay visible", (t) => {
  const render = reviewFixture(t);
  const prefix = "MonthlyEnterpriseRevenue".repeat(5);
  const html = render(useRegistry.getState().inventory!.definitions.map(({ definitionId, metrics }, index) => ({
    kind: "definition", id: definitionId, definitionId, name: prefix + (index ? "South" : "North"),
    inventoryComplete: true, affectedMetricIds: metrics.map(metric => metric.metricId),
    affectedMetrics: metrics.map((metric, child) => ({
      id: metric.metricId, name: prefix + (child ? "West" : "East"), followerCount: 2,
    })),
  })));
  for (const suffix of ["North", "South", "East", "West"]) {
    assert.ok(html.includes(`class="pulse-deletion-name">${prefix}${suffix}<`));
  }
  const css = readFileSync(new URL("../workflows.css", import.meta.url), "utf8");
  const name = css.match(/\.pulse-deletion-review \.pulse-deletion-name\s*\{([^}]+)\}/)?.[1];
  assert.ok(name);
  assert.match(name, /white-space:\s*normal;/);
  assert.match(name, /overflow-wrap:\s*anywhere;/);
});

test("review distinguishes a fallback and a literal name without labeling another definition's metric", (t) => {
  const render = reviewFixture(t);
  const definitions = useRegistry.getState().inventory!.definitions;
  const [sales, other] = definitions;
  sales.name = "Sales";
  sales.metrics[0].name = sales.metrics[0].metricId;
  sales.metrics[1].name = "Sales - Month to date";
  sales.metrics.push({ ...sales.metrics[1], metricId: "literal-id", name: "Sales - Month to date - ID cached-month" });
  other.metrics[0].name = "Sales - Month to date";
  const html = render(definitions.map(({ definitionId, name, metrics }) => ({
    kind: "definition", id: definitionId, definitionId, name,
    inventoryComplete: true, affectedMetricIds: metrics.map(metric => metric.metricId),
    affectedMetrics: metrics.map(metric => ({ id: metric.metricId, name: metric.name, followerCount: 1 })),
  })));
  assert.deepEqual([...html.matchAll(/<span class="pulse-deletion-name">([^<]+)<\/span>/g)].map(match => match[1]), [
    "Sales - Month to date - ID cached-month",
    "Sales - Month to date - ID cached-region",
    "Sales - Month to date - ID cached-month - ID literal-id",
    "Sales - Month to date",
  ]);
});

test("named definition children retain exact identities when their filter summaries collide", (t) => {
  const render = reviewFixture(t);
  const definition = useRegistry.getState().inventory!.definitions[0];
  for (const [index, metric] of definition.metrics.entries()) {
    metric.name = "Revenue";
    metric.filters = [
      { field: "State", operator: "OPERATOR_EQUAL",
        categorical_values: ["Iowa", "Ohio", "Texas", index ? "Utah" : "Vermont"].map(string_value => ({ string_value })) },
      { field: "Region", operator: "UNKNOWN", categorical_values: [{ string_value: "West" }] },
      { field: "Category", categorical_values: [{ string_value: { value: "unsupported" } }] },
    ];
  }
  const html = render([{
    kind: "definition", id: definition.definitionId, name: definition.name,
    definitionId: definition.definitionId, inventoryComplete: true,
    affectedMetricIds: definition.metrics.map(metric => metric.metricId),
    affectedMetrics: definition.metrics.map(metric => ({ id: metric.metricId, name: metric.name, followerCount: null })),
  }]);
  assert.match(html, /Revenue[^<]*State: Iowa, Ohio, Texas \+1 more[^<]*cached-month/);
  assert.match(html, /Revenue[^<]*State: Iowa, Ohio, Texas \+1 more[^<]*cached-region/);
  assert.doesNotMatch(html, /West|\[object Object\]/);
});

test("review identifies a single sibling when its city displays like another city", (t) => {
  const render = reviewFixture(t);
  const definition = useRegistry.getState().inventory!.definitions[0];
  for (const [index, metric] of definition.metrics.entries()) {
    metric.name = "Revenue";
    metric.filters = [{ field: "City", operator: "OPERATOR_EQUAL",
      categorical_values: [{ string_value: index ? "New  York" : "New York" }] }];
  }
  const id = definition.metrics[1].metricId;
  const html = render([{
    kind: "metric", id, name: "Revenue", definitionId: definition.definitionId,
    inventoryComplete: true, affectedMetricIds: [id],
  }]);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /Revenue - Month to date - City: New York - ID cached-region/);
  assert.doesNotMatch(text, /cached-month/);
});

test("unnamed siblings show their distinct timeframes and keep exact ID disclosures", (t) => {
  const render = reviewFixture(t);
  const definition = useRegistry.getState().inventory!.definitions[0];
  definition.name = "Revenue";
  for (const [index, metric] of definition.metrics.entries()) {
    metric.name = metric.metricId;
    metric.timeframeLabel = index ? "Year to date" : "Month to date";
    metric.filters = [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: "West" }] }];
  }
  const html = render([{
    kind: "definition", id: definition.definitionId, name: definition.name,
    definitionId: definition.definitionId, inventoryComplete: true,
    affectedMetricIds: definition.metrics.map(metric => metric.metricId),
    affectedMetrics: definition.metrics.map(metric => ({ id: metric.metricId, name: metric.metricId, followerCount: null })),
  }]);
  assert.match(html, /Revenue - Month to date - Region: West/);
  assert.match(html, /Revenue - Year to date - Region: West/);
  assert.equal((html.match(/Exact metric ID/g) ?? []).length, 2);
});

test("review does not borrow a fallback name from another parent or snapshot", (t) => {
  const render = reviewFixture(t);
  const cached = useRegistry.getState().inventory!;
  const id = "cached-region";
  const metric = render([{
    kind: "metric", id, name: id, definitionId: "other-parent",
    inventoryComplete: true, affectedMetricIds: [id],
  }]);
  assert.match(metric, /Metric name unavailable/);
  assert.doesNotMatch(metric, /Cached Regional Revenue|Region: West/);
  useRegistry.setState({ inventory: { ...cached, snapshotId: "other-snapshot" } });
  const definitionId = cached.definitions[0].definitionId;
  const definition = render([{
    kind: "definition", id: definitionId, name: definitionId, definitionId,
    inventoryComplete: true, affectedMetricIds: [id], affectedMetrics: [{ id, name: id, followerCount: 7 }],
  }]);
  assert.match(definition, /Definition name unavailable/);
  assert.match(definition, /Metric name unavailable/);
  assert.match(definition, /7 followers/);
  assert.match(definition, /Exact definition ID/);
  assert.match(definition, /Exact metric ID/);
});

test("after inventory replacement the named definition and children disclose their reviewed IDs", (t) => {
  const render = reviewFixture(t);
  const replacement = inventory("new");
  useRegistry.setState({ inventory: replacement });
  const definitionId = "definition-cached-month";
  const ids = ["cached-month", "cached-region"];
  const html = render([{
    kind: "definition", id: definitionId, name: "Sales", definitionId,
    inventoryComplete: true, affectedMetricIds: ids,
    affectedMetrics: ids.map(id => ({ id, name: "Revenue", followerCount: 1 })),
  }]);
  assert.match(html, /<strong class="pulse-deletion-name">Sales<\/strong>/);
  assert.deepEqual([...html.matchAll(/<code>([^<]+)<\/code>/g)].map(match => match[1]), [definitionId, ...ids]);
});

test("Manager deletion review discloses exact IDs for missing plan names, including cached fallbacks and unknown resources", (t) => {
  const render = reviewFixture(t);
  const rawUuid = "00000000-0000-4000-8000-000000000004";
  for (const name of [() => "", () => "   ", () => rawUuid, (id: string) => id]) {
    const html = render([
      {
        kind: "definition", id: "definition-cached-month", name: name("definition-cached-month"),
        definitionId: "definition-cached-month", inventoryComplete: false,
        affectedMetricIds: ["cached-month", "cached-region", "unknown-child"],
        affectedMetrics: ["cached-month", "cached-region", "unknown-child"].map((id) => ({ id, name: name(id), followerCount: null })),
      },
      {
        kind: "metric", id: "unknown-metric", name: name("unknown-metric"), definitionId: null,
        inventoryComplete: false, affectedMetricIds: ["unknown-metric"],
      },
      {
        kind: "definition", id: "unknown-definition", name: name("unknown-definition"), definitionId: "unknown-definition",
        inventoryComplete: false, affectedMetricIds: [],
      },
    ]);
    assert.match(html, /<strong class="pulse-deletion-name">Cached Revenue Definition<\/strong>/);
    assert.match(html, /Cached Monthly Revenue - Month to date/);
    assert.match(html, /Cached Regional Revenue - Region: West/);
    assert.match(html, /<strong class="pulse-deletion-name">Metric name unavailable<\/strong>/);
    assert.match(html, /<strong class="pulse-deletion-name">Definition name unavailable<\/strong>/);
    const disclosures = [...html.matchAll(/<details class="pulse-deletion-id"><summary>Exact (metric|definition) ID<\/summary><code>([^<]+)<\/code><\/details>/g)];
    assert.deepEqual(disclosures.map((match) => [match[1], match[2]]), [
      ["definition", "definition-cached-month"], ["metric", "cached-month"],
      ["metric", "cached-region"], ["metric", "unknown-child"],
      ["metric", "unknown-metric"], ["definition", "unknown-definition"],
    ]);
    const primaryText = html.replace(/<details class="pulse-deletion-id">.*?<\/details>/g, "").replace(/<[^>]*>/g, "");
    assert.doesNotMatch(primaryText, /cached-month|cached-region|unknown-child|unknown-metric|unknown-definition|e1f32575/);
    assert.equal((html.match(/Followers unavailable/g) ?? []).length, 3);
    assert.doesNotMatch(html, /0 followers|open=""/);
    assert.match(html, /inventory incomplete, 3 listed/);
    assert.match(html, /individual metric, deleted by ID/);
  }
});
