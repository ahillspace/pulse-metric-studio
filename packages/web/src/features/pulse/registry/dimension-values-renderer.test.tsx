import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { DimensionalFork } from "../components/DimensionalFork";
import type { PulseDimensionValuePage } from "../dimensional-filter";
import { pulseDimensionalForkApi } from "../dimensional-fork-api";
import type { StagedDimensionClause } from "../fork-plan";
import { deferred, session } from "../testing/fixtures";

function page(...labels: string[]): PulseDimensionValuePage {
  return {
    fieldId: "region",
    values: labels.map((value) => ({ key: value.toLowerCase(), label: value, value })),
    truncated: false,
  };
}

async function openRegionPicker(t: TestContext, values: typeof pulseDimensionalForkApi.values) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const globals = new Map(["window", "IS_REACT_ACT_ENVIRONMENT"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  t.mock.method(pulseDimensionalForkApi, "fields", async () => ({
    fields: [{ id: "region", name: "Region", label: "Region", role: "dimension", dataType: "string", providerReference: {} }],
  }));
  t.mock.method(pulseDimensionalForkApi, "count", async () => ({ fieldId: "region", count: 2000 }));
  t.mock.method(pulseDimensionalForkApi, "values", values);
  let reason: string | null = null;
  function Picker() {
    const [clauses, setClauses] = React.useState<StagedDimensionClause[]>([]);
    return (
      <DimensionalFork
        sources={[{ id: "metric", label: "Sales" }]}
        context={{ owner: session }}
        clauses={clauses}
        onChange={setClauses}
        onEditingState={(next) => { reason = next; }}
        onCompatibilityResolved={() => {}}
      />
    );
  }
  // Match createRoot's batching of updates from a completed read.
  const options = { unstable_isConcurrent: true, createNodeMock: () => null };
  await act(async () => { view = create(<Picker />, options); });
  const button = (label: string) => view.root.find((node) =>
    node.type === "button" && node.children.join("").startsWith(label));
  await act(async () => { button("Add filters").props.onClick(); });
  await act(async () => {
    view.root.findByProps({ "aria-label": "Dimension field" }).props.onChange({ target: { value: "region" } });
  });
  const search = () => view.root.findByProps({ "aria-label": "Search dimension values" });
  return {
    button, search,
    type: (value: string) => act(async () => { search().props.onChange({ target: { value } }); }),
    checkboxes: () => view.root.findAllByProps({ type: "checkbox" }),
    clauses: (): StagedDimensionClause[] => view.root.findByType(DimensionalFork).props.clauses,
    reason: () => reason,
  };
}

test("Select all matches cannot stage the previous query during debounce or a pending read", async (t) => {
  const east = deferred<PulseDimensionValuePage>();
  const picker = await openRegionPicker(t, async (_ids, _field, query) =>
    query === "West" ? page("West") : east.promise);
  const select = () => picker.button("Select all matches");

  await picker.type("West");
  await act(async () => { t.mock.timers.tick(250); });
  assert.equal(select().props.disabled, false);
  assert.equal(picker.checkboxes().length, 1);

  await picker.type("East");
  assert.equal(select().props.disabled, true);
  assert.equal(picker.checkboxes().length, 0);
  await act(async () => { t.mock.timers.tick(250); });
  assert.equal(select().props.disabled, true);
  assert.equal(picker.checkboxes().length, 0);

  await act(async () => { east.resolve(page("East")); });
  assert.equal(select().props.disabled, false);
  await act(async () => { select().props.onClick(); });
  assert.deepEqual(picker.clauses()[0].values, page("East").values);
  assert.equal(picker.reason(), null);
});

test("Load all excludes competing searches and releases variant creation after selection", async (t) => {
  const all = deferred<PulseDimensionValuePage>();
  const reads: string[] = [];
  const picker = await openRegionPicker(t, async (_ids, _field, query, options) => {
    reads.push(options?.all ? "all" : query);
    return all.promise;
  });
  await act(async () => { picker.button("Load all").props.onClick(); });
  if (!picker.search().props.disabled) await picker.type("East");
  await act(async () => { all.resolve(page("East", "West")); });
  await act(async () => { t.mock.timers.tick(250); });
  assert.equal(picker.search().props.disabled, false);
  await picker.type("West");
  assert.equal(picker.checkboxes().length, 1);
  await act(async () => { picker.checkboxes()[0].props.onChange(); });
  assert.equal(picker.reason(), null);
  assert.deepEqual(picker.clauses()[0].values, page("West").values);
  assert.deepEqual(reads, ["all"]);
});

test("search is available again after a failed Load all", async (t) => {
  const picker = await openRegionPicker(t, async (_ids, _field, query, options) => {
    if (options?.all) throw new Error("Load all failed");
    return page(query);
  });
  await act(async () => { picker.button("Load all").props.onClick(); });
  assert.equal(picker.reason(), "Filter values could not load.");
  assert.equal(picker.search().props.disabled, false);
  await picker.type("East");
  await act(async () => { t.mock.timers.tick(250); });
  await act(async () => { picker.button("Select all matches").props.onClick(); });
  assert.equal(picker.reason(), null);
  assert.deepEqual(picker.clauses()[0].values, page("East").values);
});
