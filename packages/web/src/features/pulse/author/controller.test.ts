import assert from "node:assert/strict";
import test from "node:test";
import {
  applyPulseProposal,
  OpsSchema,
  PULSE_TEXT_LIMITS,
  type PulseAuthorProposal,
  type PulseDraftRecord,
  type PulsePublishPlan,
  type PulsePublicationAttempt,
  type PublishPulseDraftRequest,
  type PulseMutationJobStatus,
} from "@pulse-metric-studio/shared";
import {
  createAuthorController,
  activeEditor,
  canRetryPublication,
  proposalIsStale,
  previewIsStale,
} from "./controller";
import { PulseApiError } from "../api/client";
import { registryApi } from "../api/registry";
import { createRegistryController } from "../registry/controller";
import {
  catalog,
  deferred,
  draft,
  inventory,
  receipt,
  session,
} from "../testing/fixtures";

function fixture(
  overrides: Record<string, unknown> = {},
  currentSession: () => typeof session | null = () => session,
  onInventoryChanged?: Parameters<typeof createAuthorController>[5],
) {
  const records = new Map([
    ["a", draft("a")],
    ["b", draft("b")],
  ]);
  const transport = {
    listDrafts: async () => ({
      drafts: [...records.values()],
      total: records.size,
      offset: 0,
      limit: 10,
    }),
    createDraft: async (input: { context: { datasourceLuid: string } }) =>
      records.get(input.context.datasourceLuid)!,
    readDraft: async (id: string) => structuredClone(records.get(id)!),
    saveDraft: async (
      id: string,
      input: {
        expectedRevision: number;
        document: PulseDraftRecord["document"];
      },
    ) => {
      const previous = records.get(id)!;
      if (previous.revision !== input.expectedRevision)
        throw new PulseApiError(
          "Draft changed",
          409,
          "draft_revision_conflict",
        );
      const next = {
        ...previous,
        document: structuredClone(input.document),
        revision: previous.revision + 1,
      };
      records.set(id, next);
      return next;
    },
    deleteDraft: async (id: string) => {
      records.delete(id);
    },
    propose: async (
      id: string,
      baseRevision: number,
    ): Promise<PulseAuthorProposal> => ({
      baseRevision,
      candidateDocument: {
        ...records.get(id)!.document,
        digestAudience: "Suggested",
      },
      assistantMessage: "Suggested audience",
      changes: [
        { field: "digestAudience", message: "Set audience to Suggested" },
      ],
    }),
    preview: async (
      id: string,
      revision: number,
    ): Promise<PulsePublishPlan> => ({
      draftId: id,
      revision,
      context: records.get(id)!.context,
      datasourceName: id,
      previewFingerprint: "reviewed",
      metrics: [
        { ...receipt().items[0].summary, name: "Sales", description: "" },
      ],
      digestAudience: "",
      followMode: "none",
      issues: [],
    }),
    preparePublication: async (draftId: string, request: PublishPulseDraftRequest): Promise<PulsePublicationAttempt> => ({ draftId, request, state: "prepared" }),
    readPublication: async (): Promise<PulsePublicationAttempt | null> => null,
    abandonPublication: async (): Promise<PulsePublicationAttempt | null> => null,
    watchPublication: async (id: string) => receipt(id),
    publish: async (_id: string, request: PublishPulseDraftRequest) => receipt(request.commandId),
    readReceipt: async (id: string) => receipt(id),
    cancelJob: async (): Promise<never> => { throw new Error("No publication is running."); },
    ...overrides,
  };
  const store = createAuthorController(
    transport,
    async (id) => ({ catalog: catalog(id) }),
    currentSession,
    () => {},
    60_000,
    onInventoryChanged,
  );
  return { store, records, transport };
}

test("closing saves every edited draft before autosave runs", async (t) => {
  const { store, records } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("Audience A");
  await store.getState().openDraft("b");
  store.getState().setAudience("Audience B");
  assert.equal(records.get("a")!.document.digestAudience, "");
  assert.equal(records.get("b")!.document.digestAudience, "");

  await store.getState().prepareClose();

  assert.equal(records.get("a")!.document.digestAudience, "Audience A");
  assert.equal(records.get("b")!.document.digestAudience, "Audience B");
  assert.equal(store.getState().closeStatus, "ready");
  store.getState().setAudience("Too late");
  assert.equal(activeEditor(store.getState())!.document.digestAudience, "Audience B");
});

test("manual metric and slicer edits preserve field names that match object properties", async (t) => {
  const { store, records } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const metadata = catalog();
  metadata.measures = ["constructor", "toString", "__proto__"].map((id) => ({ ...metadata.measures[0], id, name: id, label: id, caption: id }));
  metadata.dimensions = [{ ...metadata.dimensions[0], id: "__proto__", name: "__proto__", label: "Prototype", caption: "Prototype" }];
  store.setState((state) => ({ entries: { ...state.entries, a: { ...state.entries.a, catalog: metadata } } }));
  store.getState().clearConfiguration();
  for (const measure of metadata.measures) {
    store.getState().toggleMetric(measure.id);
    store.getState().updateMetric(measure.id, { name: `Metric ${measure.id}` });
  }
  store.getState().toggleSlicer("__proto__");
  await store.getState().flush();

  const saved = records.get("a")!.document;
  for (const measure of metadata.measures) {
    assert.equal(Object.hasOwn(saved.metrics, measure.id), true);
    assert.equal(saved.metrics[measure.id].name, `Metric ${measure.id}`);
    assert.equal(saved.metrics[measure.id].active, true);
  }
  assert.equal(Object.hasOwn(saved.slicers, "__proto__"), true);
  assert.equal(saved.slicers.__proto__.active, true);
  assert.equal(Object.getPrototypeOf(saved.metrics), Object.prototype);
});

test("closing waits for an assistant response and saves its conversation", async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store, records, transport } = fixture();
  t.after(() => store.getState().dispose());
  const proposal = await transport.propose("a", 1);
  transport.propose = () => pending.promise;
  await store.getState().openDraft("a");
  const request = store.getState().requestProposal("Suggest an audience");
  let closed = false;
  const close = store.getState().prepareClose().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);

  pending.resolve(proposal);
  await request;
  await close;

  assert.equal(records.get("a")!.document.chat.at(-1)?.content, "Suggested audience");
  assert.equal(store.getState().entries.a.savedSequence, store.getState().entries.a.sequence);
});

test("a failed close save preserves edits and permits a later retry", async (t) => {
  const { store, records, transport } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("Keep this audience");
  const save = transport.saveDraft;
  transport.saveDraft = async () => { throw new Error("Disk full"); };

  await assert.rejects(store.getState().prepareClose(), /Disk full/);
  assert.equal(store.getState().closeStatus, "open");
  assert.equal(activeEditor(store.getState())!.document.digestAudience, "Keep this audience");
  assert.equal(records.get("a")!.document.digestAudience, "");

  transport.saveDraft = save;
  await store.getState().prepareClose();
  assert.equal(records.get("a")!.document.digestAudience, "Keep this audience");
});

test("cancelling close releases a pending assistant wait without approving a later close", async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store, transport } = fixture();
  t.after(() => store.getState().dispose());
  const proposal = await transport.propose("a", 1);
  transport.propose = () => pending.promise;
  await store.getState().openDraft("a");
  const request = store.getState().requestProposal("Suggest an audience");
  const cancelled = store.getState().prepareClose();
  const rejected = assert.rejects(cancelled, /Closing cancelled/);
  store.getState().cancelClose();
  await rejected;
  assert.equal(store.getState().closeStatus, "open");

  const close = store.getState().prepareClose();
  pending.resolve(proposal);
  await request;
  await close;
  assert.equal(store.getState().closeStatus, "ready");
});

test("discarding after a failed close requires an explicit close mode", async (t) => {
  let writes = 0;
  const { store, records } = fixture({ saveDraft: async () => {
    writes++;
    throw new Error("Service unavailable");
  } });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("Unsaved audience");
  await assert.rejects(store.getState().prepareClose(), /Service unavailable/);
  assert.equal(store.getState().closeStatus, "open");

  await store.getState().prepareClose("discard");

  assert.equal(writes, 1);
  assert.equal(store.getState().closeStatus, "ready");
  assert.equal(records.get("a")!.document.digestAudience, "");
  assert.equal(activeEditor(store.getState())!.document.digestAudience, "Unsaved audience");
});

test("assistant continues from current edits when local saving fails and preserves discarded conversation", async (t) => {
  let received: any;
  const { store } = fixture({
    saveDraft: async () => {
      throw new Error("Disk full");
    },
    propose: async (
      _id: string,
      revision: number,
      _message: string,
      document: any,
    ) => {
      received = document;
      return {
        baseRevision: revision,
        candidateDocument: { ...document, digestAudience: "Proposal" },
        assistantMessage: "Proposed audience",
        changes: [],
      };
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().updateMetric("Sales", { name: "Manual name" });
  await store.getState().requestProposal("Suggest a refinement");
  assert.equal(received?.metrics.Sales.name, "Manual name");
  assert.ok(received.metrics.Sales.locks.includes("name"));
  store.getState().discardProposal();
  assert.equal(activeEditor(store.getState())?.document.chat.length, 2);
  assert.match(
    activeEditor(store.getState())?.document.chat[1].content ?? "",
    /Proposed audience/,
  );
  assert.equal(activeEditor(store.getState())?.saveStatus, "error");
  await store.getState().requestProposal("Refine the discarded suggestion");
  assert.equal(received.chat.length, 2);
  assert.match(received.chat[1].proposalContext, /Proposal/);
});

test("clearing the assistant chat removes the conversation and pending proposal but keeps metric edits", async (t) => {
  let received: any;
  const { store } = fixture({
    propose: async (_id: string, revision: number, _message: string, document: any) => {
      received = document;
      return { baseRevision: revision, candidateDocument: { ...document, digestAudience: "Proposal" }, assistantMessage: "Proposed audience", changes: [] };
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().updateMetric("Sales", { name: "Manual name" });
  await store.getState().requestProposal("Suggest a refinement");
  store.getState().clearChat();
  const entry = activeEditor(store.getState());
  assert.equal(entry?.document.chat.length, 0);
  assert.equal(entry?.proposal, null);
  assert.equal(entry?.document.metrics.Sales.name, "Manual name");
  await store.getState().requestProposal("Start over");
  assert.equal(received.chat.length, 0);
});

test("a lost publication response refreshes its attempted datasource without clearing uncertainty", async (t) => {
  const pending = deferred<ReturnType<typeof receipt>>();
  const invalidated: PulseDraftRecord["context"][] = [];
  const { store } = fixture({ publish: () => pending.promise }, () => session, (context) => invalidated.push(context));
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  const publishing = store.getState().publishReviewed();
  await store.getState().openDraft("b");
  pending.reject(new Error("Response lost"));
  await publishing;
  assert.deepEqual(invalidated, [draft("a").context]);
  assert.ok(store.getState().entries.a.pendingPublication);
  assert.match(store.getState().entries.a.publishError ?? "", /unconfirmed/);
  assert.equal(store.getState().entries.a.receipt, null);
});

for (const [groupStatus, replaceOwner] of [["created", false], ["unknown", true], ["reused", false]] as const) {
  test(`a delayed publication receipt with group ${groupStatus} refreshes only the original owner's Manager data`, async (t) => {
    let owner = session;
    let complete = false;
    let reviewingFinal = false;
    const final = deferred<void>();
    let writes = 0;
    let invalidations = 0;
    const context = draft().context;
    const manager = createRegistryController({
      ...registryApi,
      throttle: undefined,
      inventory: async () => inventory(complete ? "published" : "early"),
      followState: async () => ({
        selectedGroupId: null, groupContextUnavailable: false, availabilityByMetricId: {},
        userFollowerIdsByMetricId: {}, groupFollowerIdsByMetricId: {}, followerCountsByMetricId: {},
        userFollowsByMetricId: {}, groupFollowsByMetricId: {}, errors: [],
      }),
      followTargets: async () => ({
        targets: [{ id: "group", kind: "GROUP", name: complete ? "Updated" : "Original" }], errors: [],
      }),
    });
    manager.getState().setContext(context, "A", owner);
    let request: PublishPulseDraftRequest;
    const { store, transport } = fixture({
      publish: async (_id: string, input: PublishPulseDraftRequest) => {
        request = input;
        writes++;
        throw new Error("Response timed out");
      },
      readPublication: async (draftId: string, _owner: unknown, commandId?: string) => {
        if (!commandId) return null;
        assert.equal(commandId, request.commandId);
        if (reviewingFinal) await final.promise;
        const result = receipt(commandId);
        result.follow.mode = "group";
        result.follow.requested = true;
        result.follow.group = { status: groupStatus, id: "group" };
        return { draftId, request, state: "admitted", receipt: complete ? result : { ...result, publishing: true, finishedAt: null } };
      },
    }, () => owner, (context, publisher, directoryChanged) => {
      invalidations++;
      if (directoryChanged) manager.getState().invalidateTargets(publisher);
      void manager.getState().invalidate(context, publisher);
    });
    t.after(() => store.getState().dispose());
    const preview = transport.preview;
    transport.preview = async (id, revision) => ({ ...await preview(id, revision), followMode: "group" });
    await store.getState().openDraft("a");
    await store.getState().reviewPublication();
    await store.getState().publishReviewed();
    await manager.getState().ensureLoaded();
    await manager.getState().loadTargets();
    await store.getState().checkPublication("check");
    assert.equal(invalidations, 1, "only the timeout has triggered a refresh");
    assert.equal(manager.getState().inventory?.snapshotId, "snapshot-early");
    const groupName = async () => (await manager.getState().loadTargets()).targets[0].name;
    reviewingFinal = true;
    const check = store.getState().checkPublication("check");
    if (replaceOwner) {
      owner = { ...session, userId: "other", sessionGeneration: 2 };
      await manager.getState().activateContext(context, "A", owner);
      await manager.getState().loadTargets();
      await store.getState().openDraft("a", true);
    }
    complete = true;
    final.resolve();
    await check;
    assert.equal(writes, 1);
    assert.equal(invalidations, 2, "the terminal receipt triggered another refresh");
    if (replaceOwner) {
      assert.equal(activeEditor(store.getState())?.receipt, null, "the replacement account cannot see the earlier receipt in Author");
      await manager.getState().ensureLoaded();
      assert.equal(manager.getState().inventory?.snapshotId, "snapshot-early");
      assert.equal(await groupName(), "Original");
      await manager.getState().activateContext(context, "A", session);
    }
    await manager.getState().ensureLoaded();
    assert.equal(manager.getState().inventory?.snapshotId, "snapshot-published");
    assert.equal(await groupName(), groupStatus === "reused" ? "Original" : "Updated");
  });
}

test("publication invalidates once after a receipt, but not when no request was sent", async (t) => {
  let connected: typeof session | null = session;
  const invalidated: PulseDraftRecord["context"][] = [];
  const { store } = fixture({}, () => connected, (context) => invalidated.push(context));
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.deepEqual(invalidated, [draft("a").context]);
  assert.equal(activeEditor(store.getState())?.receiptOpen, true, "direct publication opens its results");
  await store.getState().reviewPublication();
  connected = null;
  await store.getState().publishReviewed();
  assert.equal(invalidated.length, 1);
  assert.equal(activeEditor(store.getState())?.pendingPublication, null);
});

test("startup restoration scopes its first page to the active connection owner", async (t) => {
  let requested: Record<string, unknown> = {};
  const { store } = fixture({
    listDrafts: async (query: Record<string, unknown>) => {
      requested = query;
      return { drafts: [draft("a")], total: 1, offset: 0, limit: 10 };
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().loadDrafts();
  assert.equal(requested.connectionId, session.connectionId);
  assert.equal(requested.serverUrl, session.serverUrl);
  assert.equal(requested.siteId, session.siteId);
  assert.equal(activeEditor(store.getState())?.record.id, "a");
});

test("local drafts open, edit, save, and preserve conversation timestamps without authentication", async (t) => {
  const { store, records } = fixture({}, () => null);
  t.after(() => store.getState().dispose());
  records.get("a")!.document.chat = [
    { role: "user", content: "Original", ts: 42 },
  ];
  await store.getState().loadDrafts();
  await store.getState().openDraft("a");
  store.getState().setAudience("Offline audience");
  await store.getState().flush();
  assert.equal(records.get("a")?.document.digestAudience, "Offline audience");
  assert.equal(records.get("a")?.document.chat[0].ts, 42);
  assert.equal(activeEditor(store.getState())?.saveStatus, "saved");
});

test("a save acknowledgment preserves newer edits and serializes the next revision", async (t) => {
  const first = deferred<PulseDraftRecord>();
  const writes: Array<{
    expectedRevision: number;
    document: PulseDraftRecord["document"];
  }> = [];
  const { store } = fixture({
    saveDraft: async (_id: string, input: (typeof writes)[number]) => {
      writes.push(input);
      return writes.length === 1
        ? first.promise
        : { ...draft(), revision: 3, document: input.document };
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("First");
  const saving = store.getState().flush();
  store.getState().setAudience("Second");
  first.resolve({ ...draft(), revision: 2, document: writes[0].document });
  await saving;
  assert.deepEqual(
    writes.map((input) => [
      input.expectedRevision,
      input.document.digestAudience,
    ]),
    [
      [1, "First"],
      [2, "Second"],
    ],
  );
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "Second",
  );
});

test("queued saves retain their owner after navigation and do not overwrite another draft", async (t) => {
  const { store, records } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("A audience");
  await store.getState().openDraft("b");
  store.getState().setAudience("B audience");
  await Promise.all([store.getState().flush("a"), store.getState().flush("b")]);
  assert.equal(records.get("a")?.document.digestAudience, "A audience");
  assert.equal(records.get("b")?.document.digestAudience, "B audience");
  assert.equal(store.getState().activeId, "b");
});

test("failed saves retain the buffer and can retry; conflicts require review", async (t) => {
  const { store, records, transport } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  let failure = true;
  const original = transport.saveDraft;
  transport.saveDraft = async (...args) => {
    if (failure) throw new Error("Disk unavailable");
    return original(...args);
  };
  store.getState().setAudience("Keep this");
  await assert.rejects(store.getState().flush(), /Disk unavailable/);
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "Keep this",
  );
  failure = false;
  await store.getState().flush();
  records.set("a", {
    ...records.get("a")!,
    revision: records.get("a")!.revision + 1,
  });
  store.getState().setAudience("Local conflict");
  await assert.rejects(store.getState().flush(), /Draft changed/);
  assert.equal(activeEditor(store.getState())?.saveStatus, "conflict");
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "Local conflict",
  );
});

test("an older draft load cannot replace a newer navigation selection", async (t) => {
  const pending = deferred<PulseDraftRecord>();
  const { store } = fixture({
    readDraft: (id: string) =>
      id === "a" ? pending.promise : Promise.resolve(draft(id)),
  });
  t.after(() => store.getState().dispose());
  const a = store.getState().openDraft("a");
  await store.getState().openDraft("b");
  pending.resolve(draft("a"));
  await a;
  assert.equal(store.getState().activeId, "b");
});

test("assistant suggestions are not applied until accepted and saved", async (t) => {
  const { store, records } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().requestProposal("Suggest an audience");
  assert.equal(activeEditor(store.getState())?.document.digestAudience, "");
  assert.equal(records.get("a")?.document.chat.length, 2);
  const beforeAccept = records.get("a")!.revision;
  await store.getState().acceptProposal();
  assert.equal(records.get("a")?.document.digestAudience, "Suggested");
  assert.equal(records.get("a")?.revision, beforeAccept + 1);
});

test("manual edits after proposal start preserve current values without invalidating the candidate", async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const proposing = store.getState().requestProposal("Suggest");
  await Promise.resolve();
  store.getState().setAudience("Manual");
  pending.resolve({
    baseRevision: 1,
    candidateDocument: { ...draft().document, digestAudience: "Stale" },
    assistantMessage: "Stale",
    changes: [],
  });
  await proposing;
  assert.equal(proposalIsStale(activeEditor(store.getState())!), false);
  await store.getState().acceptProposal();
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "Manual",
  );
});

test("clear while a proposal is pending cannot restore removed metrics", async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const proposing = store.getState().requestProposal("Suggest");
  await Promise.resolve();
  store.getState().clearConfiguration();
  const candidate = draft().document;
  candidate.metrics.New = {
    ...candidate.metrics.Sales!,
    fieldId: "New",
    fieldLabel: "New",
  };
  pending.resolve({
    baseRevision: 1,
    candidateDocument: candidate,
    assistantMessage: "Older suggestion",
    changes: [],
  });
  await proposing;
  await store.getState().acceptProposal();
  assert.deepEqual(activeEditor(store.getState())?.document.metrics, {});
});

test("oversized assistant input preserves the conversation, pending proposal and editable draft", async (t) => {
  const { store, records, transport } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().requestProposal("Suggest an audience");
  const before = activeEditor(store.getState())!;
  const propose = t.mock.method(transport, "propose");
  const save = t.mock.method(transport, "saveDraft");
  const message = "x".repeat(PULSE_TEXT_LIMITS.conversation + 1);
  store.getState().setComposer(message);
  await store.getState().requestProposal(message);
  const entry = activeEditor(store.getState())!;
  assert.equal(propose.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(entry.composer, message);
  assert.match(entry.proposalError ?? "", /shorten/i);
  assert.equal(entry.proposal, before.proposal);
  assert.equal(entry.document, before.document);
  assert.equal(entry.sequence, before.sequence);
  store.getState().setAudience("Still editable");
  await store.getState().flush();
  assert.equal(records.get("a")?.document.digestAudience, "Still editable");
});

test("an assistant message at the trimmed size limit is saved and sent", async (t) => {
  const { store, records, transport } = fixture();
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const propose = t.mock.method(transport, "propose");
  const message = "x".repeat(PULSE_TEXT_LIMITS.conversation);
  store.getState().setComposer(` ${message} `);
  await store.getState().requestProposal(` ${message} `);
  assert.equal(propose.mock.callCount(), 1);
  assert.equal(activeEditor(store.getState())?.composer, "");
  assert.equal(records.get("a")?.document.chat[0].content.length, message.length);
});

test('a sent message clears the composer before the assistant responds', async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  store.getState().setComposer('  Suggest an audience  ');
  const sending = store.getState().requestProposal('Suggest an audience');
  try {
    const entry = activeEditor(store.getState());
    assert.equal(entry?.proposalBusy, true);
    assert.equal(entry?.composer, '');
    assert.equal(entry?.document.chat.at(-1)?.content, 'Suggest an audience');
  } finally {
    pending.resolve({
      baseRevision: 1,
      candidateDocument: draft().document,
      assistantMessage: 'Suggested audience',
      changes: [],
    });
    await sending;
  }
});

test('a failed sent request keeps its message in the transcript without restoring the composer', async (t) => {
  const { store } = fixture({ propose: async () => { throw new Error('Provider unavailable'); } });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  const message = '  Add customer count and Region\nKeep existing metrics.  ';
  store.getState().setComposer(message);
  await store.getState().requestProposal(message.trim());
  assert.equal(activeEditor(store.getState())?.composer, '');
  assert.equal(activeEditor(store.getState())?.document.chat.at(-1)?.content, message.trim());
  assert.equal(activeEditor(store.getState())?.proposalBusy, false);
  assert.match(activeEditor(store.getState())?.proposalError ?? '', /Provider unavailable/);
});

test('a programmatic draft request preserves an unsent composer message', async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  store.getState().setComposer('Keep this message for later');
  const sending = store.getState().requestProposal('Generate a draft');
  try {
    assert.equal(activeEditor(store.getState())?.composer, 'Keep this message for later');
  } finally {
    pending.resolve({ baseRevision: 1, candidateDocument: draft().document, assistantMessage: 'Draft', changes: [] });
    await sending;
  }
  assert.equal(activeEditor(store.getState())?.composer, 'Keep this message for later');
});

test('a request rejected before sending preserves the composer and conversation', async (t) => {
  const { store } = fixture({}, () => null);
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  store.getState().setComposer('  Suggest an audience  ');
  await store.getState().requestProposal('Suggest an audience');
  const entry = activeEditor(store.getState());
  assert.equal(entry?.composer, '  Suggest an audience  ');
  assert.equal(entry?.document.chat.length, 0);
  assert.match(entry?.proposalError ?? '', /Connect to this draft/);
});

test('a failed pending request preserves newer typing and ignores another submission while busy', async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  let submissions = 0;
  const { store } = fixture({ propose: () => { submissions += 1; return pending.promise; } });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  store.getState().setComposer('First request');
  const sending = store.getState().requestProposal('First request');
  store.getState().setComposer('Next request still being written');
  await store.getState().requestProposal('Next request still being written');
  assert.equal(submissions, 1);
  assert.equal(activeEditor(store.getState())?.composer, 'Next request still being written');
  pending.reject(new Error('Provider unavailable'));
  await sending;
  assert.equal(activeEditor(store.getState())?.composer, 'Next request still being written');
  assert.equal(activeEditor(store.getState())?.document.chat.length, 1);
});

test("a late assistant response preserves the next message being composed", async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setComposer("First request");
  const proposing = store.getState().requestProposal("First request");
  store.getState().setComposer("Next request still being written");
  pending.resolve({
    baseRevision: 1,
    candidateDocument: draft().document,
    assistantMessage: "Suggestion",
    changes: [],
  });
  await proposing;
  assert.equal(
    activeEditor(store.getState())?.composer,
    "Next request still being written",
  );
});

test('a late assistant response preserves newly typed text identical to the sent message', async (t) => {
  const pending = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => pending.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft('a');
  store.getState().setComposer('Suggest an audience');
  const sending = store.getState().requestProposal('Suggest an audience');
  store.getState().setComposer('Suggest an audience');
  pending.resolve({ baseRevision: 1, candidateDocument: draft().document, assistantMessage: 'Suggestion', changes: [] });
  await sending;
  assert.equal(activeEditor(store.getState())?.composer, 'Suggest an audience');
});

test("late proposal success and failure stay attached to their originating draft", async (t) => {
  const a = deferred<PulseAuthorProposal>();
  const b = deferred<PulseAuthorProposal>();
  const { store } = fixture({
    propose: (id: string) => (id === "a" ? a.promise : b.promise),
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const pa = store.getState().requestProposal("A");
  await store.getState().openDraft("b");
  const pb = store.getState().requestProposal("B");
  a.reject(new Error("A failed"));
  await pa;
  assert.equal(activeEditor(store.getState())?.proposalBusy, true);
  assert.equal(activeEditor(store.getState())?.proposalError, null);
  b.resolve({
    baseRevision: 1,
    candidateDocument: draft("b").document,
    assistantMessage: "B",
    changes: [],
  });
  await pb;
  assert.equal(activeEditor(store.getState())?.proposal?.assistantMessage, "B");
});

test("failed initial proposal remains retryable", async (t) => {
  let fail = true;
  const { store } = fixture({
    propose: async () => {
      if (fail) throw new Error("Provider unavailable");
      return {
        baseRevision: 1,
        candidateDocument: draft().document,
        assistantMessage: "Ready",
        changes: [],
      };
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().requestProposal("Generate");
  assert.equal(activeEditor(store.getState())?.proposalBusy, false);
  fail = false;
  await store.getState().requestProposal("Generate");
  assert.equal(
    activeEditor(store.getState())?.proposal?.assistantMessage,
    "Ready",
  );
});

test("saved revision is reviewed and local edits invalidate publication", async (t) => {
  let published = 0;
  const { store } = fixture({
    publish: async () => {
      published++;
      return receipt();
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  store.getState().setAudience("Reviewed");
  await store.getState().reviewPublication();
  assert.equal(activeEditor(store.getState())?.preview?.revision, 2);
  store.getState().setAudience("Newer");
  assert.equal(previewIsStale(activeEditor(store.getState())!), true);
  await store.getState().publishReviewed();
  assert.equal(published, 0);
});

test("reconnecting recovers the dismissed publication and refreshes inventory without opening its receipt", async (t) => {
  let owner = session;
  let request: PublishPulseDraftRequest | undefined;
  const invalidations: number[] = [];
  const { store } = fixture({
    publish: async (_id: string, input: PublishPulseDraftRequest) => {
      request = input;
      return { ...receipt(input.commandId), publishing: true, finishedAt: null };
    },
    readPublication: async (draftId: string, _owner: unknown, commandId?: string) => {
      if (!request) return null;
      if (commandId) assert.equal(commandId, request.commandId);
      return { draftId, request, state: "admitted", receipt: receipt(request.commandId) };
    },
  }, () => owner, (_context, publisher) => invalidations.push(publisher!.sessionGeneration));
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  store.getState().closePreview();
  const commandId = activeEditor(store.getState())!.pendingPublication!.commandId;
  owner = { ...session, sessionGeneration: 2 };
  await store.getState().checkPublication("recover");
  const entry = activeEditor(store.getState())!;
  assert.equal(entry.preview, null, "the previous session's review no longer authorizes a write");
  assert.equal(entry.pendingPublication, null);
  assert.equal(entry.receipt?.id, commandId);
  assert.equal(entry.receiptOpen, false);
  assert.deepEqual(invalidations, [1, 2]);
  store.getState().showReceipt();
  await store.getState().checkPublication("recover");
  assert.equal(activeEditor(store.getState())?.receiptOpen, true, "a background check leaves an open receipt alone");
  assert.deepEqual(invalidations, [1, 2], "reading history does not invalidate inventory again");
});

test("checking a receipt keeps an unresolved command until its result is available, even offline", async (t) => {
  let connected: typeof session | null = session;
  let writes = 0;
  const reads: string[] = [];
  const { store, transport } = fixture({
    publish: async () => { writes++; throw new Error("Lost response"); },
    readReceipt: async (id: string) => {
      reads.push(id);
      if (reads.length === 1) throw new Error("Read failed");
      if (reads.length === 2) return { ...receipt(id), publishing: true, finishedAt: null };
      return receipt(id);
    },
  }, () => connected);
  t.after(() => store.getState().dispose());
  const prepare = t.mock.method(transport, "preparePublication");
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  const commandId = activeEditor(store.getState())!.pendingPublication?.commandId;
  assert.ok(commandId);
  connected = null;
  for (const message of [/Read failed/, /in progress/]) {
    await store.getState().checkPublication("check");
    const entry = activeEditor(store.getState())!;
    assert.equal(entry.pendingPublication?.commandId, commandId);
    assert.match(entry.publishError ?? entry.publishNotice ?? "", message);
    assert.equal(entry.receiptOpen, false);
    if (entry.receipt) assert.equal(entry.receipt.publishing, true);
    connected = session;
    await store.getState().publishReviewed("retry");
    assert.equal(prepare.mock.callCount(), 1, "a failed read or running receipt cannot authorize a retry");
    connected = null;
  }
  await store.getState().checkPublication("check");
  assert.equal(writes, 1);
  assert.deepEqual(reads, [commandId, commandId, commandId]);
  assert.equal(activeEditor(store.getState())?.receiptOpen, true, "an explicit check opens its results");
  assert.equal(activeEditor(store.getState())?.receipt?.id, commandId);
  assert.equal(activeEditor(store.getState())?.pendingPublication, null);
  assert.equal(activeEditor(store.getState())?.preview, null);
});

test("a missing attempt permits only an explicit retry of the original review", async (t) => {
  let connected: typeof session | null = session;
  const writes: PublishPulseDraftRequest[] = [];
  const { store, transport } = fixture({
    publish: async (_id: string, request: PublishPulseDraftRequest) => {
      writes.push(structuredClone(request));
      if (writes.length === 1) throw new Error("Lost response");
      return receipt(request.commandId);
    },
  }, () => connected);
  t.after(() => store.getState().dispose());
  const prepare = t.mock.method(transport, "preparePublication");
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  await store.getState().publishReviewed("retry");
  assert.equal(writes.length, 1, "the unresolved command needs a check");
  await store.getState().checkPublication("check");
  await store.getState().publishReviewed();
  assert.equal(writes.length, 1, "an ordinary Publish cannot retry");
  connected = null;
  await store.getState().publishReviewed("retry");
  assert.equal(prepare.mock.callCount(), 1, "a retry cannot start while disconnected");
  connected = session;
  await store.getState().publishReviewed("retry");
  assert.deepEqual(writes, [writes[0], writes[0]]);
  assert.equal(activeEditor(store.getState())?.receipt?.id, writes[0].commandId);
});

test("a mismatched receipt and a stale preview cannot release an unconfirmed command", async (t) => {
  const writes: PublishPulseDraftRequest[] = [];
  let lookup: PulsePublicationAttempt | null = null;
  const { store } = fixture({
    publish: async (_id: string, request: PublishPulseDraftRequest) => {
      writes.push(request);
      throw new Error("Lost response");
    },
    readPublication: async () => lookup,
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  lookup = { draftId: "a", request: writes[0], state: "admitted", receipt: receipt("different") };
  await store.getState().checkPublication("check");
  assert.match(activeEditor(store.getState())?.publishError ?? "", /different publication/);
  assert.equal(activeEditor(store.getState())?.receipt, null);
  await store.getState().publishReviewed("retry");
  lookup = { draftId: "a", request: writes[0], state: "prepared" };
  await store.getState().checkPublication("check");
  store.getState().setAudience("Changed");
  await store.getState().publishReviewed("retry");
  assert.equal(writes.length, 1);
  assert.deepEqual(activeEditor(store.getState())?.pendingPublication, writes[0]);
});

test("checking an uncertain publication reads the original receipt without another dispatch", async (t) => {
  const commands: string[] = [];
  let saved: PulsePublicationAttempt | null = null;
  let available = false;
  const { store } = fixture({
    readPublication: async () => available ? saved : null,
    preparePublication: async (draftId: string, request: PublishPulseDraftRequest) =>
      saved = { draftId, request, state: "prepared" },
    publish: async (_id: string, input: { commandId: string }) => {
      commands.push(input.commandId);
      if (commands.length === 1) throw new Error("Response lost");
      return receipt();
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.match(
    activeEditor(store.getState())?.publishError ?? "",
    /unconfirmed/,
  );
  available = true;
  Object.assign(saved!, { state: "admitted", receipt: receipt(commands[0]) });
  await store.getState().checkPublication("check");
  assert.equal(commands.length, 1);
  assert.equal(activeEditor(store.getState())?.receipt?.id, commands[0]);
});

for (const granularity of ["DAY", "WEEK", "MONTH", "QUARTER", "YEAR"]) {
  for (const alias of [granularity, `GRANULARITY_BY_${granularity}`]) {
    test(`reviewed candidate preserves ${alias} through domain application and save`, async (t) => {
      const candidate = applyPulseProposal(
        draft().document,
        [
          OpsSchema.parse({
            op: "MODIFY_METRIC",
            fieldId: "Sales",
            minGranularity: alias,
          }),
        ],
        catalog(),
      );
      const { store, records } = fixture({
        propose: async () => ({
          baseRevision: 1,
          candidateDocument: candidate,
          changes: [],
          assistantMessage: "Granularity",
        }),
      });
      t.after(() => store.getState().dispose());
      await store.getState().openDraft("a");
      await store.getState().requestProposal("Change granularity");
      await store.getState().acceptProposal();
      assert.equal(
        records.get("a")?.document.metrics.Sales.minGranularity,
        granularity,
      );
    });
  }
}

test("explicit manual locks, cumulative rules, and date choices survive reviewed operations", () => {
  const document = draft().document;
  document.metrics.Sales.timeDimensionFieldId = "Ship Date";
  document.metrics.Sales.temporality = "LATEST";
  document.metrics.Sales.locks = ["timeDimensionFieldId"];
  for (const operation of ["ADD_METRIC", "MODIFY_METRIC"] as const) {
    const next = applyPulseProposal(
      document,
      [
        {
          op: operation,
          fieldId: "Sales",
          timeDimensionFieldId: "Order Date",
          cumulative: true,
        },
      ],
      catalog(),
    );
    assert.equal(next.metrics.Sales.timeDimensionFieldId, "Ship Date");
    assert.equal(next.metrics.Sales.cumulative, false);
    const percent = applyPulseProposal(
      document,
      [
        {
          op: operation,
          fieldId: "Sales",
          cumulative: true,
          format: "PERCENT",
        },
      ],
      catalog(),
    );
    assert.equal(percent.metrics.Sales.cumulative, false);
  }
});

test("uncertain publication checks the original reviewed command after edits and disconnection", async (t) => {
  let connected: typeof session | null = session;
  const commands: PublishPulseDraftRequest[] = [];
  const { store } = fixture(
    {
      readPublication: async (_id: string, _owner: unknown, commandId?: string) => {
        if (!connected || connected.sessionGeneration === 1) return null;
        assert.equal(commandId, commands[0].commandId);
        return { draftId: "a", request: commands[0], state: "admitted", receipt: receipt(commandId) };
      },
      publish: async (_id: string, input: PublishPulseDraftRequest) => {
        commands.push(input);
        if (commands.length === 1) throw new Error("Lost response");
        return receipt();
      },
    },
    () => connected,
  );
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  store.getState().setAudience("New unsaved edits");
  connected = null;
  store.getState().closePreview();
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.equal(commands.length, 1);
  connected = { ...session, sessionGeneration: 2 };
  await store.getState().checkPublication("check");
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "New unsaved edits",
  );
  assert.equal(activeEditor(store.getState())?.receipt?.id, commands[0].commandId);
});

test("a reload response cannot overwrite edits made while the saved version was loading", async (t) => {
  const read = deferred<PulseDraftRecord>();
  let reload = false;
  const { store } = fixture({
    readDraft: async (id: string) => (reload ? read.promise : draft(id)),
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  reload = true;
  const loading = store.getState().openDraft("a", true);
  await Promise.resolve();
  store.getState().setAudience("New edit");
  read.resolve(draft());
  await loading;
  assert.equal(
    activeEditor(store.getState())?.document.digestAudience,
    "New edit",
  );
  assert.match(store.getState().error ?? "", /edits were kept/);
});

test("catalog refreshes ignore older responses and source changes", async (t) => {
  const first = deferred<{ catalog: ReturnType<typeof catalog> }>();
  const newer = deferred<{ catalog: ReturnType<typeof catalog> }>();
  let calls = 0;
  const { transport } = fixture();
  const store = createAuthorController(
    transport,
    async (id) => {
      if (id === "b") return { catalog: catalog("b") };
      return ++calls === 1 ? first.promise : newer.promise;
    },
    () => session,
    () => {},
    60_000,
  );
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const refreshing = store.getState().refreshCatalog("a", true);
  newer.resolve({ catalog: { ...catalog("a"), datasourceName: "Newest" } });
  await refreshing;
  first.resolve({ catalog: { ...catalog("a"), datasourceName: "Old" } });
  await Promise.resolve();
  assert.equal(store.getState().entries.a.catalog?.datasourceName, "Newest");
  await store.getState().openDraft("b");
  assert.equal(activeEditor(store.getState())?.record.id, "b");
  assert.equal(activeEditor(store.getState())?.catalog?.datasourceLuid, "b");
});

for (const [status, code] of [[401, "tableau_connection_required"], [409, "tableau_context_changed"]] as const) {
  test(`publication keeps its original command after ${code} interrupts a write`, async (t) => {
    let connected: typeof session | null = session;
    const writes: PublishPulseDraftRequest[] = [];
    const { store } = fixture({
      publish: async (_id: string, request: PublishPulseDraftRequest) => {
        writes.push(request);
        connected = null;
        throw new PulseApiError("Tableau connection changed.", status, code);
      },
      readPublication: async (draftId: string, _owner: unknown, commandId?: string) => {
        if (!writes.length) return null;
        if (commandId) assert.equal(commandId, writes[0].commandId);
        return { draftId, request: writes[0], state: "admitted",
          receipt: { ...receipt(writes[0].commandId), finishedAt: null, interrupted: true } };
      },
    }, () => connected);
    t.after(() => store.getState().dispose());
    await store.getState().openDraft("a");
    await store.getState().reviewPublication();
    await store.getState().publishReviewed();
    assert.deepEqual(activeEditor(store.getState())?.pendingPublication, writes[0]);
    assert.match(activeEditor(store.getState())?.publishError ?? "", /unconfirmed/);
    store.getState().closePreview();
    connected = { ...session, sessionGeneration: 2 };
    await store.getState().openDraft("a", true);
    const result = activeEditor(store.getState())?.receipt;
    assert.equal(result?.interrupted, true);
    assert.equal(result?.createdCount, 1);
    assert.equal(writes.length, 1);
  });
}

test("durable rejection before admission clears approval retry state without losing edits", async (t) => {
  let attempt: PulsePublicationAttempt | null = null;
  const { store } = fixture({
    preparePublication: async (draftId: string, request: PublishPulseDraftRequest) =>
      attempt = { draftId, request, state: "prepared" },
    readPublication: async () => attempt && { ...attempt, state: "rejected", message: "Saved draft changed; review again" },
    publish: async () => {
      throw new PulseApiError(
        "Saved draft changed; review again",
        409,
        "draft_revision_conflict",
      );
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.equal(activeEditor(store.getState())?.pendingPublication, null);
  assert.match(
    activeEditor(store.getState())?.publishError ?? "",
    /review again/,
  );
  store.getState().closePreview();
  assert.equal(activeEditor(store.getState())?.preview, null);
});

test("reloading a saved draft invalidates a pending assistant candidate", async (t) => {
  const proposal = deferred<PulseAuthorProposal>();
  const { store } = fixture({ propose: () => proposal.promise });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  const pending = store.getState().requestProposal("Original instruction");
  await Promise.resolve();
  await store.getState().openDraft("a", true);
  proposal.resolve({
    baseRevision: 1,
    candidateDocument: {
      ...draft().document,
      digestAudience: "Old suggestion",
    },
    changes: [],
    assistantMessage: "Old",
  });
  await pending;
  assert.equal(activeEditor(store.getState())?.proposal, null);
  assert.equal(activeEditor(store.getState())?.proposalBusy, false);
});

test("follow mode edits autosave, retain audience protection, and invalidate reviewed publication", async (t) => {
  let sends = 0;
  const f = fixture({ publish: async () => { sends++; return receipt(); },
    preview: async (id: string, revision: number): Promise<PulsePublishPlan> => ({ draftId: id, revision, context: f.records.get(id)!.context,
      datasourceName: "A", previewFingerprint: `${revision}:${f.records.get(id)!.document.followMode}`, metrics: [], digestAudience: "Preserved",
      followMode: f.records.get(id)!.document.followMode, selfRecipient: { id: session.userId }, issues: [] }) });
  const saved = deferred<PulseDraftRecord>();
  const auto = createAuthorController({ ...f.transport, saveDraft: async (id, input) => {
    const result = await f.transport.saveDraft(id, input);
    if (result.document.followMode === "self") saved.resolve(result);
    return result;
  } }, async (id) => ({ catalog: catalog(id) }), () => session, () => {}, 0);
  t.after(() => { auto.getState().dispose(); f.store.getState().dispose(); });
  await auto.getState().openDraft("a");
  auto.getState().setAudience("Preserved"); auto.getState().setAudienceLocked(true); auto.getState().setFollowMode("group");
  await auto.getState().flush(); await auto.getState().reviewPublication();
  const before = activeEditor(auto.getState())!.preview!.previewFingerprint;
  auto.getState().setFollowMode("self");
  assert.equal(previewIsStale(activeEditor(auto.getState())!), true);
  await auto.getState().publishReviewed(); assert.equal(sends, 0);
  const record = await saved.promise;
  assert.equal(record.document.followMode, "self");
  assert.equal(record.document.digestAudience, "Preserved");
  assert.equal(record.document.digestAudienceLocked, true);
  await auto.getState().reviewPublication();
  assert.notEqual(activeEditor(auto.getState())!.preview!.previewFingerprint, before);
});

test("accepting an assistant suggestion cannot replace a newer manual follow mode", async (t) => {
  const response = deferred<PulseAuthorProposal>();
  const f = fixture({ propose: () => response.promise });
  t.after(() => f.store.getState().dispose());
  await f.store.getState().openDraft("a");
  const request = f.store.getState().requestProposal("Suggest a metric");
  await new Promise(resolve => setImmediate(resolve));
  f.store.getState().setFollowMode("none");
  response.resolve({ baseRevision: 1, candidateDocument: { ...f.records.get("a")!.document, followMode: "group", digestAudience: "Suggested" }, changes: [], assistantMessage: "Suggested" });
  await request; await f.store.getState().acceptProposal();
  assert.equal(activeEditor(f.store.getState())!.document.followMode, "none");
});

test("same-owner permission metadata refresh does not discard an already requested catalog", async (t) => {
  let owner = session;
  let reads = 0;
  const held = deferred<{ catalog: ReturnType<typeof catalog> }>();
  const f = fixture();
  const store = createAuthorController(f.transport, async () => { reads++; return held.promise; }, () => owner);
  t.after(() => { store.getState().dispose(); f.store.getState().dispose(); });
  const opening = store.getState().openDraft("a");
  await new Promise(resolve => setImmediate(resolve));
  owner = { ...session, groupCreation: { state: "allowed", reasonCode: "verified", message: "Group creation is available." } };
  const loaded = new Promise<void>((resolve) => {
    const unsubscribe = store.subscribe((state) => {
      if (!state.entries.a.catalogLoading) { unsubscribe(); resolve(); }
    });
  });
  held.resolve({ catalog: catalog("a") });
  await opening; await loaded;
  assert.equal(reads, 1);
  assert.equal(activeEditor(store.getState())?.catalog?.datasourceLuid, "a");
});

function publishJobStatus(overrides: Partial<PulseMutationJobStatus> = {}): PulseMutationJobStatus {
  return { id: "publish-job", kind: "publish", state: "running", total: 4, completed: 1, throttled: true, retryAt: 60_000, serverTime: 0, stopReason: null, ...overrides };
}

test("a throttled publication shows its progress and Cancel stops it with a stopped notice", async (t) => {
  const pending = deferred<ReturnType<typeof receipt>>();
  const reported = deferred<void>();
  const cancels: string[] = [];
  const { store } = fixture({
    publish: async (_id: string, _input: unknown, observe?: (status: PulseMutationJobStatus) => void) => {
      observe?.(publishJobStatus());
      reported.resolve();
      return pending.promise;
    },
    cancelJob: async (id: string) => { cancels.push(id); return publishJobStatus({ state: "stopping", stopReason: "cancelled" }); },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  const publishing = store.getState().publishReviewed();
  await reported.promise;
  assert.deepEqual(
    (({ kind, total, completed, throttled }) => ({ kind, total, completed, throttled }))(store.getState().entries.a.publishJob!),
    { kind: "publish", total: 4, completed: 1, throttled: true },
  );
  await store.getState().cancelPublish();
  assert.deepEqual(cancels, ["publish-job"]);
  assert.equal(store.getState().entries.a.publishJob?.stopping, true);
  const stopped = receipt(store.getState().entries.a.pendingPublication!.commandId);
  stopped.items.push({ ...stopped.items[0], itemIndex: 1, name: "Profit", creationStatus: "not_attempted", definitionId: null, metricId: null, resolutionStatus: "pending",
    diagnostic: { message: "Not sent: the publication stopped before this metric." } } as any);
  stopped.unattemptedCount = 1;
  stopped.items.push({ ...stopped.items[1], itemIndex: 2, name: "Revenue", creationStatus: "unknown", diagnostic: { message: "Tableau lost contact after dispatch." } });
  stopped.unknownCount = 1;
  pending.resolve(stopped);
  await publishing;
  const entry = store.getState().entries.a;
  assert.equal(entry.publishJob, null, "progress goes away once the publication answers");
  assert.equal(entry.receipt?.id, stopped.id);
  assert.equal(entry.receipt?.items[2].creationStatus, "unknown");
  assert.equal(entry.publishNotice, "The publication was cancelled. Some publication steps were not sent. Review the item and follow results.");
  assert.equal(entry.publishError, null);
  store.getState().closeReceipt();
  assert.equal(store.getState().entries.a.publishNotice, null);
});

test("a publication that reached its time limit says so, and one that finished before Cancel took effect does not", async (t) => {
  for (const [stopReason, unsent, expected] of [
    ["time_limit", true, "The publication stopped after 2 hours. Some publication steps were not sent. Review the item and follow results."],
    ["cancelled", false, null],
  ] as const) {
    const { store } = fixture({
      publish: async (_id: string, input: PublishPulseDraftRequest, observe?: (status: PulseMutationJobStatus) => void) => {
        observe?.(publishJobStatus({ state: "stopping", stopReason }));
        const result = receipt(input.commandId);
        if (unsent) result.unattemptedCount = 1;
        return result;
      },
    });
    t.after(() => store.getState().dispose());
    await store.getState().openDraft("a");
    await store.getState().reviewPublication();
    await store.getState().publishReviewed();
    assert.equal(store.getState().entries.a.publishNotice, expected, stopReason);
  }
});

test("a publication cancel the server does not confirm is reported and can be pressed again", async (t) => {
  const pending = deferred<ReturnType<typeof receipt>>();
  const reported = deferred<void>();
  let reject = true;
  const { store } = fixture({
    publish: async (_id: string, _input: unknown, observe?: (status: PulseMutationJobStatus) => void) => {
      observe?.(publishJobStatus());
      reported.resolve();
      return pending.promise;
    },
    cancelJob: async () => {
      if (reject) throw new Error("The desktop service is unavailable.");
      return publishJobStatus({ state: "stopping", stopReason: "cancelled" });
    },
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  const publishing = store.getState().publishReviewed();
  await reported.promise;
  await store.getState().cancelPublish();
  assert.match(store.getState().entries.a.publishJob?.cancelError ?? "", /not confirmed.*desktop service is unavailable/);
  assert.equal(store.getState().entries.a.publishJob?.stopping, false);
  reject = false;
  await store.getState().cancelPublish();
  assert.equal(store.getState().entries.a.publishJob?.stopping, true);
  pending.resolve(receipt(store.getState().entries.a.pendingPublication!.commandId));
  await publishing;
});

test("a partial receipt keeps the original command until publication settles", async (t) => {
  const { store } = fixture({ publish: async (_id: string, input: PublishPulseDraftRequest) =>
    ({ ...receipt(input.commandId), publishing: true, finishedAt: null }) });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.ok(activeEditor(store.getState())?.pendingPublication, "a running receipt cannot unlock a second publication");
});

test("a transport authentication rejection retains the unresolved publication", async (t) => {
  const { store } = fixture({ publish: async () => {
    throw new PulseApiError("Reauthenticate the application", 403, "application_authentication_required");
  } });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  await store.getState().publishReviewed();
  assert.ok(activeEditor(store.getState())?.pendingPublication, "an earlier admitted command may still be running");
});

test("a recovered job that expired reads the final durable receipt without resubmission", async (t) => {
  const request = { commandId: crypto.randomUUID(), expectedRevision: 1, previewFingerprint: "original" };
  const reads: Array<string | undefined> = [];
  let watches = 0;
  let invalidations = 0;
  const { store } = fixture({
    readPublication: async (draftId: string, _owner: unknown, id?: string) => {
      reads.push(id);
      return reads.length === 1
        ? { draftId, request, state: "preparing", jobId: request.commandId }
        : { draftId, request, state: "admitted", receipt: receipt(request.commandId) };
    },
    watchPublication: async (id: string) => {
      assert.equal(id, request.commandId);
      watches++;
      throw new PulseApiError("This batch expired.", 404, "job_not_found");
    },
    publish: async () => assert.fail("Recovery must not dispatch any publication"),
  }, () => session, () => { invalidations++; });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  assert.deepEqual(reads, [undefined, request.commandId]);
  assert.equal(watches, 1);
  assert.equal(invalidations, 1, "the recovered final receipt still refreshes inventory");
  assert.equal(activeEditor(store.getState())?.receiptOpen, false, "background job recovery leaves results closed");
  assert.equal(activeEditor(store.getState())?.pendingPublication, null);
  assert.equal(activeEditor(store.getState())?.receipt?.id, request.commandId);
});

test("a competing editor recovers the publication that won preparation for this draft", async (t) => {
  let winner: PulsePublicationAttempt | null = null;
  const readIds: Array<string | undefined> = [];
  const { store } = fixture({
    readPublication: async (_id: string, _owner: unknown, id?: string) => {
      readIds.push(id);
      return id === undefined || id === winner?.request.commandId ? winner : null;
    },
    preparePublication: async () => {
      throw new PulseApiError("A publication is pending.", 409, "publication_busy");
    },
    publish: async () => assert.fail("the losing editor must never publish"),
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  winner = { draftId: "a", state: "prepared", request: { commandId: crypto.randomUUID(), previewFingerprint: "other review", expectedRevision: 1 } };
  await store.getState().publishReviewed();
  assert.deepEqual(readIds, [undefined, undefined]);
  assert.deepEqual(activeEditor(store.getState())?.pendingPublication, winner.request);
});

for (const fingerprint of ["other", "reviewed"]) {
  test(`a delayed review cannot authorize another editor's prepared command with fingerprint ${fingerprint}`, async (t) => {
    const started = deferred<void>();
    const release = deferred<void>();
    let winner: PulsePublicationAttempt | null = null;
    const { store, transport } = fixture({
      readPublication: async (draftId: string) => draftId === "a" ? winner : null,
    });
    t.after(() => store.getState().dispose());
    const preview = transport.preview;
    transport.preview = async (id, revision) => {
      started.resolve();
      await release.promise;
      return preview(id, revision);
    };
    const publish = t.mock.method(transport, "publish");
    await store.getState().openDraft("a");
    const reviewing = store.getState().reviewPublication();
    await started.promise;
    await store.getState().openDraft("b");
    winner = { draftId: "a", state: "prepared", request: {
      commandId: crypto.randomUUID(), expectedRevision: 1, previewFingerprint: fingerprint,
    } };
    await store.getState().openDraft("a");
    release.resolve();
    await reviewing;
    const entry = activeEditor(store.getState())!;
    assert.deepEqual(entry.pendingPublication, winner.request);
    assert.equal(canRetryPublication(entry), false);
    assert.equal(entry.preview, null);
    await store.getState().publishReviewed("retry");
    assert.equal(publish.mock.callCount(), 0);
  });
}

test("a running publication from another editor cannot inherit this editor's preview", async (t) => {
  let winner: PulsePublicationAttempt | null = null;
  const { store } = fixture({
    readPublication: async () => winner,
    preparePublication: async () => {
      throw new PulseApiError("A publication is pending.", 409, "publication_busy");
    },
    publish: async () => assert.fail("the losing editor must never publish"),
  });
  t.after(() => store.getState().dispose());
  await store.getState().openDraft("a");
  await store.getState().reviewPublication();
  const request = { commandId: crypto.randomUUID(), previewFingerprint: "other review", expectedRevision: 1 };
  winner = { draftId: "a", state: "admitted", request,
    receipt: { ...receipt(request.commandId), publishing: true, finishedAt: null } };
  await store.getState().publishReviewed();
  const entry = activeEditor(store.getState())!;
  assert.deepEqual(entry.pendingPublication, request);
  assert.equal(entry.preview, null);
  assert.equal(entry.receipt?.publishing, true);
});
