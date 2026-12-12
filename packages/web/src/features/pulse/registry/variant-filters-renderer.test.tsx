import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PulseVariantRequestV1 } from "@pulse-metric-studio/shared";
import { pulseDimensionalForkApi } from "../dimensional-fork-api";
import { deferred, session } from "../testing/fixtures";
import { VariantDialog } from "./VariantDialog";

const metrics = ["West", "East"].map((region) => ({
  metricId: region, definitionId: "sales", name: "Sales",
  timeframeLabel: "Month to date", measurementPeriod: {},
  filters: [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: region }] }],
}));

const regionFields = {
  fields: [{ id: "region", name: "Region", label: "Region", dataType: "STRING", table: "Orders" }],
};

async function openFilters(
  t: TestContext,
  sources = metrics,
  count = async () => ({ fieldId: "region", count: 3 }),
  members = ["East", "North", "West"],
) {
  const host = { nodeType: 1, children: [], createNodeMock: () => null };
  const globals = new Map(["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), {
    activeElement: null, getElementById: () => host,
  }) });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: class {} });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  let view!: ReactTestRenderer;
  t.after(() => {
    act(() => view?.unmount());
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const fields = t.mock.method(pulseDimensionalForkApi, "fields", async () => regionFields);
  t.mock.method(pulseDimensionalForkApi, "count", count);
  t.mock.method(pulseDimensionalForkApi, "values", async () => ({
    fieldId: "region", truncated: false,
    values: members.map(value => ({ key: value, label: value, value })),
  }));
  const requests: PulseVariantRequestV1[] = [];
  const options = { unstable_isConcurrent: true, createNodeMock: host.createNodeMock };
  await act(async () => {
    view = create(<VariantDialog owner={session} metrics={sources} selectedMetricIds={["West"]}
      busy={false} onClose={() => {}} onCreate={async request => { requests.push(request); }} />, options);
  });
  const root = view.root;
  await act(async () => {
    root.find(node => node.type === "button" && node.children.includes("Add filters")).props.onClick();
  });
  return {
    root,
    fields,
    checkbox: (label: string) => root.findByProps({ "aria-label": "Dimension values" })
      .find(node => node.type === "span" && node.children.includes(label)).parent!.findByType("input"),
    selectSource: (id: string, checked: boolean) => act(async () => {
      const index = sources.findIndex(metric => metric.metricId === id);
      const source = root.findByProps({ className: "pulse-variant-source-list" }).findAllByType("input")[index];
      source.props.onChange({ target: { checked } });
    }),
    async submit() {
      const button = root.findByProps({ className: "btn primary" });
      assert.equal(button.props.disabled, false);
      await act(async () => { button.props.onClick(); });
      assert.equal(requests.length, 1);
      return requests[0];
    },
  };
}

for (const edit of ["inspect", "change", "restore"] as const) {
  test(`adding a source after using Edit to ${edit} an inherited filter preserves only intentional overrides`, async (t) => {
    const { root, checkbox, selectSource, submit } = await openFilters(t);
    await act(async () => { root.findByProps({ "aria-label": "Edit Region filter" }).props.onClick(); });
    assert.equal(checkbox("West").props.checked, true);
    if (edit !== "inspect") await act(async () => { checkbox("North").props.onChange(); });
    if (edit === "restore") {
      assert.ok(root.findByProps({ "aria-label": "Revert Region filter" }));
      await act(async () => { checkbox("North").props.onChange(); });
    }

    await act(async () => { root.findByType("details").props.onToggle({ currentTarget: { open: true } }); });
    await selectSource("East", true);
    await act(async () => {
      root.findByProps({ "aria-label": "Variant timeframe" }).props.onChange({ target: { value: "YEAR_TO_DATE" } });
    });

    const request = await submit();
    assert.deepEqual(request.sourceMetricIds, ["East", "West"]);
    assert.equal(request.timeframe?.key, "YEAR_TO_DATE");
    assert.deepEqual(request.clauses, edit === "change" ? [{
      fieldId: "region", selection: { mode: "VALUES", exclude: false, values: ["North", "West"] },
    }] : []);
    assert.deepEqual(root.findAllByType("li").map(node => node.children.join("")), edit === "change"
      ? ["Region: North, West", "Region: North, West"] : ["Region: West", "Region: East"]);
  });
}

test("choosing Exclude while the member count loads keeps the selected mode through submission", async (t) => {
  const count = deferred<{ fieldId: string; count: number }>();
  const unfiltered = { ...metrics[0], filters: [] };
  const { root, checkbox, submit } = await openFilters(t, [unfiltered], () => count.promise);
  await act(async () => {
    root.findByProps({ "aria-label": "Dimension field" }).props.onChange({ target: { value: "region" } });
  });

  const exclude = () => root.find(node => node.type === "span" && node.children.includes("Exclude selected"))
    .parent!.findByType("input");
  assert.ok(!exclude().props.disabled);
  await act(async () => { exclude().props.onChange(); });
  assert.equal(exclude().props.checked, true);
  assert.equal(root.findByProps({ className: "btn primary" }).props.disabled, true);

  await act(async () => { count.resolve({ fieldId: "region", count: 3 }); });
  await act(async () => { checkbox("West").props.onChange(); });
  const request = await submit();
  assert.deepEqual(request.clauses, [{
    fieldId: "region", selection: { mode: "VALUES", exclude: true, values: ["West"] },
  }]);
  assert.equal(exclude().props.checked, true);
});

for (const inspect of [false, true]) {
  test(`an explicit Region override survives switching sources ${inspect ? "with" : "without"} reopening Edit`, async (t) => {
    const { root, checkbox, selectSource, submit } = await openFilters(t);
    const edit = () => act(async () => { root.findByProps({ "aria-label": "Edit Region filter" }).props.onClick(); });
    await edit();
    await act(async () => { checkbox("East").props.onChange(); });
    await act(async () => { checkbox("West").props.onChange(); });

    await act(async () => { root.findByType("details").props.onToggle({ currentTarget: { open: true } }); });
    await selectSource("East", true);
    await selectSource("West", false);
    assert.ok(root.findByProps({ "aria-label": "Revert Region filter" }));
    if (inspect) {
      await edit();
      assert.equal(checkbox("East").props.checked, true);
    }

    await selectSource("West", true);
    await act(async () => {
      root.findByProps({ "aria-label": "Variant timeframe" }).props.onChange({ target: { value: "YEAR_TO_DATE" } });
    });
    const request = await submit();
    assert.deepEqual(request.sourceMetricIds, ["East", "West"]);
    assert.deepEqual(request.clauses, [{
      fieldId: "region", selection: { mode: "VALUES", exclude: false, values: ["East"] },
    }]);
    assert.deepEqual(root.findAllByType("li").map(node => node.children.join("")), ["Region: East", "Region: East"]);
  });
}

for (const outcome of ["compatible", "incompatible", "failed"] as const) {
  test(`variant preview waits for source filter compatibility (${outcome})`, async (t) => {
    const { root, fields, checkbox, selectSource } = await openFilters(t);
    const preview = root.findByProps({ "aria-label": "Variant preview" });
    const rows = () => preview.findAllByType("article").map(article =>
      article.findAll(node => node.type === "li" || node.type === "small").map(node => node.children.join("")),
    );
    await act(async () => { root.findByProps({ "aria-label": "Edit Region filter" }).props.onClick(); });
    await act(async () => { checkbox("East").props.onChange(); });
    await act(async () => { checkbox("West").props.onChange(); });
    assert.deepEqual(rows(), [["Region: East"]]);

    const lookup = deferred<typeof regionFields>();
    fields.mock.mockImplementation(() => lookup.promise);
    await selectSource("East", true);
    assert.deepEqual(rows(), [["Loading filter fields..."], ["Loading filter fields..."]]);
    assert.equal(root.findByProps({ className: "btn primary" }).props.disabled, true);

    if (outcome === "failed") {
      // Returning to the previous selection still needs a fresh field lookup.
      await selectSource("East", false);
      await act(async () => { lookup.reject(new Error("Fields unavailable")); });
      assert.deepEqual(rows(), [["Filter fields could not load."]]);
      assert.equal(root.findByProps({ className: "btn primary" }).props.disabled, true);
      return;
    }

    await act(async () => { lookup.resolve(outcome === "compatible" ? regionFields : { fields: [] }); });
    assert.deepEqual(rows(), outcome === "compatible"
      ? [["Region: East"], ["Region: East"]] : [["Region: West"], ["Region: East"]]);
    assert.equal(root.findByProps({ className: "btn primary" }).props.disabled, outcome === "incompatible");
  });
}

test("a mode chosen before a single-value field loads cannot override its inherited scope", async (t) => {
  const count = deferred<{ fieldId: string; count: number }>();
  const { root, submit } = await openFilters(t, metrics, () => count.promise, ["West"]);
  await act(async () => { root.findByProps({ "aria-label": "Edit Region filter" }).props.onClick(); });
  const exclude = root.find(node => node.type === "span" && node.children.includes("Exclude selected"))
    .parent!.findByType("input");
  await act(async () => { exclude.props.onChange(); });
  assert.equal(exclude.props.checked, true);

  await act(async () => { count.resolve({ fieldId: "region", count: 1 }); });
  assert.ok(root.findAllByProps({ role: "status" }).some(node =>
    node.children.join("").includes("has only one value")));
  assert.equal(root.findByProps({ className: "btn primary" }).props.disabled, true);
  await act(async () => {
    root.findByProps({ "aria-label": "Dimension field" }).props.onChange({ target: { value: "" } });
  });
  await act(async () => {
    root.findByProps({ "aria-label": "Variant timeframe" }).props.onChange({ target: { value: "YEAR_TO_DATE" } });
  });

  const request = await submit();
  assert.equal(request.timeframe?.key, "YEAR_TO_DATE");
  assert.deepEqual(request.clauses, []);
  assert.deepEqual(root.findAllByType("li").map(node => node.children.join("")), ["Region: West"]);
});
