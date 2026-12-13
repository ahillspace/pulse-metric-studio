import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { PULSE_TEXT_LIMITS, type PulsePublicationAttempt } from "@pulse-metric-studio/shared";
import { catalog, deferred, draft, receipt, session } from "../testing/fixtures";
import { pulseApi } from "../api/client";
import { PublishSection } from "../components/PublishSection";
import { ChatPanel } from "../components/ChatPanel";
import { useConnection } from "../connections/controller";
import { MetricTable } from "./MetricTable";
import { ProposalReview } from "./ProposalReview";
import { createAuthorController, useAuthor, type DraftEditor } from "./controller";
import { summarizeProposal } from "./proposal-summary";
import { clampAssistantWidth } from "../shell/ResizableAssistant";
import {
  filterDatasourceChoices,
  datasourcePopoverLayout,
  resolveDatasourceListKey,
} from "../datasource-picker-actions";

test("checking an unconfirmed result reads the saved attempt and only an explicit retry can publish", async (t) => {
  const originalAuthor = useAuthor.getState();
  const originalConnection = useConnection.getState();
  const globals = ["document", "window", "HTMLElement"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let view: ReactTestRenderer | undefined;
  t.after(() => {
    act(() => view?.unmount());
    useAuthor.setState(originalAuthor, true);
    useConnection.setState(originalConnection, true);
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Object.defineProperty(globalThis, "document", { configurable: true, value: Object.assign(new EventTarget(), { getElementById: () => null }) });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: class {} });
  const record = draft();
  const writes: string[] = [], reads: string[] = [];
  let saved: PulsePublicationAttempt | null = null;
  const finished = deferred<ReturnType<typeof receipt>>();
  const local = createAuthorController({
    ...pulseApi,
    readDraft: async () => record,
    preview: async (draftId, revision) => ({
      draftId, revision, context: record.context, datasourceName: "A", previewFingerprint: "reviewed",
      metrics: [{ ...receipt().items[0].summary, name: "Sales", description: "" }],
      digestAudience: "", followMode: "none", issues: [],
    }),
    preparePublication: async (draftId, request) => saved = { draftId, request, state: "prepared" },
    readPublication: async (_draftId, _owner, commandId) => {
      if (commandId) reads.push(commandId);
      return saved;
    },
    watchPublication: async (id, _owner, observe) => {
      observe({ id, kind: "publish", state: "running", total: 3, completed: 1, throttled: true, retryAt: 60000, serverTime: 0, stopReason: null });
      return finished.promise;
    },
    publish: async (_id, { commandId }) => {
      writes.push(commandId);
      if (writes.length > 1) return { ...receipt(commandId), publishing: true, finishedAt: null };
      throw new Error("Lost response");
    },
  }, async () => ({ catalog: catalog() }), () => session);
  await local.getState().openDraft(record.id);
  await local.getState().reviewPublication();
  useAuthor.setState(local.getState(), true);
  const unsubscribe = local.subscribe((state) => useAuthor.setState(state, true));
  t.after(() => { unsubscribe(); local.getState().dispose(); });
  useConnection.setState({ session });
  act(() => { view = create(<PublishSection onActivity={() => {}} />); });
  const click = async (label: string) => {
    const button = view!.root.findByProps({ "aria-label": label });
    assert.ok(!button.props.disabled, label);
    await act(async () => { button.props.onClick(); });
  };
  await click("Publish reviewed draft");
  await click("Check publication result");
  assert.equal(writes.length, 1);
  assert.deepEqual(reads, [writes[0], writes[0]], "the lost response and the explicit check both look up the original attempt");
  assert.match(JSON.stringify(view!.toJSON()), /Retrying can create/);
  await click("Close dialog");
  assert.equal(view!.root.findAllByProps({ role: "dialog" }).length, 0);
  await act(async () => { await local.getState().openDraft(record.id, true); });
  assert.equal(view!.root.findAllByProps({ role: "dialog" }).length, 0, "reloading the saved attempt keeps the review closed");
  await act(async () => { await local.getState().reviewPublication(); });
  assert.equal(view!.root.findAllByProps({ role: "dialog" }).length, 1, "Review submission reopens the review");
  await click("Check publication result");
  await click("Retry publication");
  assert.deepEqual(writes, [writes[0], writes[0]]);
  assert.equal(local.getState().entries.a.pendingPublication?.commandId, writes[0], "the original request is still running");
  assert.equal(view!.root.findAllByProps({ "aria-label": "Retry publication" }).length, 0);
  await click("Close dialog");

  const request = local.getState().entries.a.pendingPublication!;
  saved = { draftId: record.id, request, state: "admitted", jobId: request.commandId,
    receipt: { ...receipt(request.commandId), publishing: true, finishedAt: null } };
  let recovery: Promise<void>;
  await act(async () => { recovery = local.getState().openDraft(record.id); });
  assert.equal(view!.root.findAllByProps({ role: "dialog" }).length, 0, "monitoring a running job leaves the dialog closed");
  assert.match(JSON.stringify(view!.toJSON()), /Cancel remaining/);
  await act(async () => { finished.resolve(receipt(request.commandId)); await recovery; });
  assert.equal(view!.root.findAllByProps({ role: "dialog" }).length, 0, "a background result does not interrupt the editor");
  assert.match(JSON.stringify(view!.toJSON()), /Last publication results/);
  assert.equal(writes.length, 2);
});

test("oversized assistant text stays editable and blocks both Send and form submission", async (t) => {
  const originalAuthor = useAuthor.getState();
  const originalConnection = useConnection.getState();
  const local = createAuthorController({ ...pulseApi, readDraft: async () => draft(), readPublication: async () => null },
    async () => ({ catalog: catalog() }), () => session);
  let view: ReactTestRenderer | undefined;
  t.after(() => {
    act(() => view?.unmount());
    useAuthor.setState(originalAuthor, true);
    useConnection.setState(originalConnection, true);
    local.getState().dispose();
  });
  await local.getState().openDraft("a");
  const requests: string[] = [];
  useAuthor.setState({ activeId: "a", entries: local.getState().entries,
    requestProposal: async (message) => { requests.push(message); } });
  useConnection.setState({ session });
  act(() => { view = create(<ChatPanel />); });
  const composer = () => view!.root.findByProps({ "aria-label": "Message metric assistant" });
  const send = () => view!.root.findByProps({ type: "submit" });
  const submit = () => view!.root.findByType("form").props.onSubmit({ preventDefault() {} });
  const text = "x".repeat(PULSE_TEXT_LIMITS.conversation + 1);
  act(() => composer().props.onChange({ target: { value: text } }));
  assert.equal(send().props.disabled, true);
  assert.equal(composer().props.value, text);
  assert.equal(composer().props["aria-invalid"], true);
  assert.equal(view!.root.findByProps({ role: "alert" }).props.id, composer().props["aria-describedby"]);
  submit();
  assert.equal(requests.length, 0);
  act(() => composer().props.onChange({ target: { value: "  Shorter request  " } }));
  assert.equal(send().props.disabled, false);
  assert.equal(view!.root.findAllByProps({ role: "alert" }).length, 0);
  submit();
  assert.deepEqual(requests, ["Shorter request"]);
});

test("slicer selection keeps font weight stable despite later legacy active styles", () => {
  const css = readFileSync(new URL("../workflows.css", import.meta.url), "utf8");
  const chip = css.match(/\.pulse-app \.pill \{([^}]+)\}/)?.[1];
  assert.ok(chip);
  assert.match(chip, /max-width:\s*100%;/);
  assert.match(chip, /white-space:\s*nowrap;/);
  assert.match(chip, /text-overflow:\s*ellipsis;/);
  for (const state of ["active", "inactive"]) {
    const declaration = css.match(new RegExp(`\\.pulse-app \\.pill\\.${state} \\{([^}]+)\\}`))?.[1];
    assert.ok(declaration, `Explicit higher-specificity ${state} selector`);
    assert.match(declaration, /font-weight:\s*400\s*;/);
  }
});

test("long source names stay on one line with space reserved for metadata access", () => {
  const css = readFileSync(new URL("../workflows.css", import.meta.url), "utf8");
  const declaration = css.match(/\.pulse-source-field-name \{([^}]+)\}/)?.[1];
  const labelWrapper = css.match(/\.pulse-source-field-label \{([^}]+)\}/)?.[1];
  assert.ok(declaration);
  assert.ok(labelWrapper);
  assert.match(labelWrapper, /display:\s*inline-flex;/);
  assert.match(labelWrapper, /max-width:\s*calc\(100% - 32px\);/);
  assert.match(declaration, /min-width:\s*0;/);
  assert.match(declaration, /white-space:\s*nowrap;/);
  assert.match(declaration, /text-overflow:\s*ellipsis;/);
  const label = "Closed Opportunity Monthly Goal for Enterprise Customers Across All Regions";
  const markup = renderToStaticMarkup(
    <MetricTable fields={[{ id: "Sales", label, dimension: false }]} metrics={{}} catalog={null} onToggle={() => {}} onChange={() => {}} />,
  );
  assert.ok(markup.includes(`<span class="pulse-source-field-name" title="${label}">${label}</span>`));
  assert.ok(markup.includes(`aria-label="Field details for ${label}"`));
});

test("all available datasources remain browsable without a search, including beyond sixty", () => {
  const sources = Array.from({ length: 150 }, (_, index) => ({
    name: `Source ${index + 1}`,
    projectName: "Sales",
    luid: String(index),
  }));
  assert.equal(filterDatasourceChoices(sources, "").length, 150);
  assert.equal(filterDatasourceChoices(sources, " ").length, 150);
  assert.deepEqual(resolveDatasourceListKey("End", 0, sources.length), {
    type: "move",
    index: 149,
  });
  assert.equal(filterDatasourceChoices(sources, "Source 150")[0].luid, "149");
  assert.equal(filterDatasourceChoices(sources, "sales").length, 150);
});

test("metric settings are inline, with labeled controls and a keyboard-focusable horizontal region", () => {
  const source = catalog();
  const record = draft();
  const markup = renderToStaticMarkup(
    <MetricTable
      fields={[
        {
          id: "Sales",
          label: "Sales",
          dimension: false,
          field: source.measures[0],
        },
      ]}
      metrics={record.document.metrics}
      catalog={source}
      onToggle={() => {}}
      onChange={() => {}}
    />,
  );
  for (const label of [
    "Metric name",
    "Aggregation",
    "Time field",
    "Description",
    "Format",
    "Sentiment",
    "Data mode",
    "Cumulative",
    "Minimum granularity",
  ]) {
    assert.ok(markup.includes(`aria-label="${label} for Sales"`), label);
  }
  assert.match(markup, /tabindex="0" role="region"/);
  assert.match(markup, /Source field/);
  assert.doesNotMatch(markup, /role="dialog"/);
});

test("metric columns put core settings before description and display source names directly", () => {
  const source = catalog();
  const record = draft();
  record.document.metrics.Sales.name = "Revenue";
  record.document.metrics.Sales.locks = ["name"];
  source.measures[0].formula = "SUM([Sales])";
  const markup = renderToStaticMarkup(
    <MetricTable
      fields={[{ id: "Sales", label: "Sales", dimension: false, field: source.measures[0] }]}
      metrics={record.document.metrics}
      catalog={source}
      onToggle={() => {}}
      onChange={() => {}}
    />,
  );
  const headings = [...markup.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((match) => match[1]);
  assert.deepEqual(headings, [
    "Metric", "Calculation", "Date field", "Format", "Sentiment", "Data mode",
    "Cumulative", "Minimum granularity", "Description", "Source field",
  ]);
  assert.match(markup, /value="Revenue"/);
  assert.match(markup, /<span class="pulse-source-field-name" title="Sales">Sales<\/span><\/span><details/);
  assert.match(markup, /aria-label="Field details for Sales"/);
  assert.match(markup, /SUM\(\[Sales\]\)/);
  assert.match(markup, /Protected from assistant changes: name/);
  assert.doesNotMatch(markup, /<small>Sales<\/small>/);
});

test("unselected and selected metrics use the same single-line name structure", () => {
  const source = catalog();
  const record = draft();
  for (const metrics of [{}, record.document.metrics]) {
    const markup = renderToStaticMarkup(
      <MetricTable
        fields={[{ id: "Sales", label: "Sales", dimension: false, field: source.measures[0] }]}
        metrics={metrics}
        catalog={source}
        onToggle={() => {}}
        onChange={() => {}}
      />,
    );
    assert.doesNotMatch(markup, /<small>/);
    assert.match(markup, /aria-label="Metric name for Sales"/);
    assert.match(markup, /<span class="pulse-source-field-name" title="Sales">Sales<\/span>/);
    assert.equal((markup.match(/<th scope="row">/g) ?? []).length, 1);
    assert.equal((markup.match(/<td(?: class="[^"]*")?>/g) ?? []).length, 9);
  }
});

test("unavailable field warning stays beside the source name without adding a metric-name line", () => {
  const markup = renderToStaticMarkup(
    <MetricTable fields={[{ id: "Sales", label: "Sales", dimension: false }]} metrics={draft().document.metrics} catalog={catalog()} onToggle={() => {}} onChange={() => {}} />,
  );
  const nameCell = markup.match(/<th scope="row">([^]*?)<\/th>/)?.[1];
  assert.ok(nameCell);
  assert.doesNotMatch(nameCell, /Unavailable/);
  assert.match(markup, /<span class="pulse-source-field-label"><span class="pulse-source-field-name" title="Sales">Sales<\/span><span class="pulse-field-unavailable">Unavailable<\/span><\/span>/);
});

test("metric summary groups added, removed, and changed measures and filters", () => {
  const before = draft().document;
  const after = structuredClone(before);
  after.metrics.Sales.name = "Revenue";
  after.metrics.Quantity = {
    ...after.metrics.Sales,
    fieldId: "Quantity",
    fieldLabel: "Quantity",
    name: "Quantity",
  };
  before.metrics.Profit = {
    ...before.metrics.Sales,
    fieldId: "Profit",
    fieldLabel: "Profit",
    name: "Profit",
  };
  after.slicers.Region.active = false;
  after.slicers.Category = {
    fieldId: "Category",
    fieldLabel: "Category",
    active: true,
  };
  assert.deepEqual(summarizeProposal(before, after), {
    measures: [
      { id: "Sales", name: "Revenue", status: "Changed" },
      { id: "Profit", name: "Profit", status: "Removed" },
      { id: "Quantity", name: "Quantity", status: "Added" },
    ],
    filters: [
      { id: "Region", name: "Region", status: "Removed" },
      { id: "Category", name: "Category", status: "Added" },
    ],
  });
  assert.deepEqual(summarizeProposal(after, structuredClone(after)), {
    measures: [],
    filters: [],
  });
});

test("assistant resizing stays within readable bounds", () => {
  assert.equal(clampAssistantWidth(50), 280);
  assert.equal(clampAssistantWidth(340), 340);
  assert.equal(clampAssistantWidth(1000), 520);
  assert.equal(clampAssistantWidth(500, 360), 360);
  assert.equal(clampAssistantWidth(340, 240), 240);
});

test("wide datasource choices remain inside a narrow viewport", () => {
  const layout = datasourcePopoverLayout(640, 170);
  assert.equal(layout.width, 490);
  assert.ok(170 + layout.left + layout.width <= 624);
  assert.ok(170 + layout.left >= 16);
  assert.equal(datasourcePopoverLayout(390, 170).width, 358);
});

test("assistant response shows an expanded grouped diff with collapsed details and resulting metrics", () => {
  const document = draft().document;
  const entry = {
    document,
    proposalBase: document,
    catalog: catalog(),
    proposal: {
      baseRevision: 1,
      candidateDocument: document,
      assistantMessage: "Review",
      changes: [],
    },
  } as unknown as DraftEditor;
  const markup = renderToStaticMarkup(<ProposalReview entry={entry} />);
  assert.match(markup, /<details open="" class="pulse-proposal-diff">/);
  assert.match(markup, /<details class="pulse-proposal-detail">/);
  assert.match(markup, /<details class="pulse-proposal-result">/);
  assert.ok(
    markup.indexOf("Measures and filters") <
      markup.indexOf("Review all changes"),
  );
  assert.ok(
    markup.indexOf("Review all changes") <
      markup.indexOf("Review resulting metrics"),
  );
});

test("protection metadata alone does not appear as a metric change", () => {
  const before = draft().document;
  const after = structuredClone(before);
  after.metrics.Sales.locks = ["name"];
  assert.deepEqual(summarizeProposal(before, after), {
    measures: [],
    filters: [],
  });
});

test("proposal review shows the same preserved manual edits that acceptance applies", () => {
  const base = draft().document;
  const candidate = structuredClone(base);
  candidate.metrics.Sales.name = "Assistant revenue";
  const current = structuredClone(base);
  current.metrics.Sales.name = "Manual revenue";
  current.metrics.Sales.locks = ["name"];
  const entry = {
    document: current,
    proposalBase: base,
    proposalEpoch: 0,
    configurationEpoch: 0,
    catalog: catalog(),
    proposal: { baseRevision: 1, candidateDocument: candidate, assistantMessage: "Renamed", changes: [] },
  } as unknown as DraftEditor;
  const markup = renderToStaticMarkup(<ProposalReview entry={entry} />);
  assert.match(markup, /Manual revenue/);
  assert.doesNotMatch(markup, /Assistant revenue/);
  assert.match(markup, /Your newer or protected edits are kept/);
  assert.match(markup, /Review all changes \(0\)/);
});
