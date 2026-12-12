import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PulseVariantRequestV1 } from "@pulse-metric-studio/shared";
import { pulseDimensionalForkApi } from "../dimensional-fork-api";
import { session } from "../testing/fixtures";
import { VariantDialog } from "./VariantDialog";

const metrics = ["West", "East"].map((region) => ({
  metricId: region, definitionId: "sales", name: "Sales",
  timeframeLabel: "Month to date", measurementPeriod: {},
  filters: [{ field: "Region", operator: "OPERATOR_EQUAL", categorical_values: [{ string_value: region }] }],
}));

async function openFilters(t: TestContext) {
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

  t.mock.method(pulseDimensionalForkApi, "fields", async () => ({
    fields: [{ id: "region", name: "Region", label: "Region", dataType: "STRING", table: "Orders" }],
  }));
  t.mock.method(pulseDimensionalForkApi, "count", async () => ({ fieldId: "region", count: 3 }));
  t.mock.method(pulseDimensionalForkApi, "values", async () => ({
    fieldId: "region", truncated: false,
    values: ["East", "North", "West"].map(value => ({ key: value, label: value, value })),
  }));
  const requests: PulseVariantRequestV1[] = [];
  const options = { unstable_isConcurrent: true, createNodeMock: host.createNodeMock };
  await act(async () => {
    view = create(<VariantDialog owner={session} metrics={metrics} selectedMetricIds={["West"]}
      busy={false} onClose={() => {}} onCreate={async request => { requests.push(request); }} />, options);
  });
  const root = view.root;
  await act(async () => {
    root.find(node => node.type === "button" && node.children.includes("Add filters")).props.onClick();
  });
  return {
    root,
    async submit() {
      const button = root.findByProps({ className: "btn primary" });
      assert.equal(button.props.disabled, false);
      await act(async () => { button.props.onClick(); });
      assert.equal(requests.length, 1);
      return requests[0];
    },
  };
}

for (const edit of ["inspect", "change"] as const) {
  test(`adding a source after using Edit to ${edit} an inherited filter preserves only intentional overrides`, async (t) => {
    const { root, submit } = await openFilters(t);
    await act(async () => { root.findByProps({ "aria-label": "Edit Region filter" }).props.onClick(); });
    const checkbox = (label: string) => root.findByProps({ "aria-label": "Dimension values" })
      .find(node => node.type === "span" && node.children.includes(label)).parent!.findByType("input");
    assert.equal(checkbox("West").props.checked, true);
    if (edit === "change") await act(async () => { checkbox("North").props.onChange(); });

    await act(async () => { root.findByType("details").props.onToggle({ currentTarget: { open: true } }); });
    const east = root.findByProps({ className: "pulse-variant-source-list" }).findAllByType("input")[1];
    await act(async () => { east.props.onChange({ target: { checked: true } }); });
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
