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
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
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
  await act(async () => { view = create(<Picker />); });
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
