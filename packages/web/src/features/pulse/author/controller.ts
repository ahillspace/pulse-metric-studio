import { useRegistry } from "../registry/controller";
import { create } from "zustand";
import {
  PULSE_TEXT_LIMITS,
  PulseWorkspaceDocumentV1Schema,
  defaultPulseMetric,
  reconcilePulseMetric,
  mergePulseProposal,
  type DatasourceCatalog,
  type PulseAuthorProposal,
  type PulseDraftContext,
  type PulseDraftRecord,
  type PulseDraftSummary,
  type PulseMetricDraft,
  type PulsePublishPlan,
  type PulsePublishReceipt,
  type PulseWorkspaceDocumentV1,
} from "@pulse-metric-studio/shared";
import { api, type TableauSessionInfo } from "../../../api/client";
import { notifyLlmHealth } from "../../../llm-health-events";
import { pulseApi, PulseApiError, type PulseApi } from "../api/client";
import {
  useConnection,
  type DatasourceChoice,
} from "../connections/controller";
import { errorMessage } from "../shell/notifications";
import { useActivity } from "../activity/controller";
import { sessionOwnerKey, type SessionOwner } from "../shell/session-events";

export interface DraftEditor {
  record: PulseDraftRecord;
  document: PulseWorkspaceDocumentV1;
  sequence: number;
  savedSequence: number;
  saveStatus: "saved" | "pending" | "saving" | "error" | "conflict";
  saveError: string | null;
  catalog: DatasourceCatalog | null;
  catalogLoading: boolean;
  catalogError: string | null;
  proposal: PulseAuthorProposal | null;
  proposalSequence: number;
  proposalBase: PulseWorkspaceDocumentV1 | null;
  configurationEpoch: number;
  proposalEpoch: number;
  proposalNotice: string | null;
  proposalBusy: boolean;
  proposalMessage: string;
  proposalError: string | null;
  composer: string;
  preview: PulsePublishPlan | null;
  previewSequence: number;
  previewBusy: boolean;
  publishBusy: boolean;
  publishError: string | null;
  publishCommandId: string | null;
  publishOwner?: SessionOwner | null;
  publicationRecovery?: "hidden" | "checking" | "missing";
  receipt: PulsePublishReceipt | null;
}
type AuthorTransport = Pick<
  PulseApi,
  | "listDrafts"
  | "createDraft"
  | "readDraft"
  | "saveDraft"
  | "deleteDraft"
  | "propose"
  | "preview"
  | "publish"
  | "readReceipt"
>;
interface AuthorState {
  drafts: PulseDraftSummary[];
  draftTotal: number;
  draftOffset: number;
  draftQuery: string;
  entries: Record<string, DraftEditor>;
  activeId: string | null;
  loading: boolean;
  closeStatus: "open" | "saving" | "ready";
  error: string | null;
  loadDrafts: (offset?: number, query?: string) => Promise<void>;
  openDraft: (id: string, reload?: boolean) => Promise<void>;
  selectDatasource: (source: DatasourceChoice) => Promise<void>;
  refreshCatalog: (id?: string, refresh?: boolean) => Promise<void>;
  edit: (change: (document: PulseWorkspaceDocumentV1) => void) => void;
  updateMetric: (id: string, patch: Partial<PulseMetricDraft>) => void;
  toggleMetric: (id: string) => void;
  toggleSlicer: (id: string) => void;
  setAudience: (value: string) => void;
  setAudienceLocked: (value: boolean) => void;
  setFollowMode: (value: PulseWorkspaceDocumentV1["followMode"]) => void;
  clearConfiguration: () => void;
  setComposer: (value: string) => void;
  flush: (id?: string) => Promise<PulseDraftRecord>;
  removeDraft: (id: string) => Promise<void>;
  requestProposal: (message: string) => Promise<void>;
  acceptProposal: () => Promise<void>;
  discardProposal: () => void;
  /** Clears the conversation and any unreviewed proposal; metric settings are untouched. */
  clearChat: () => void;
  reviewPublication: () => Promise<void>;
  closePreview: () => void;
  checkPublication: () => Promise<void>;
  publishReviewed: () => Promise<void>;
  closeReceipt: () => void;
  prepareClose: (mode?: "save" | "discard") => Promise<void>;
  cancelClose: () => void;
  dispose: () => void;
}

export function contextMatches(
  context: PulseDraftContext,
  session: TableauSessionInfo | null,
): boolean {
  return Boolean(
    session &&
      session.connectionId === context.connectionId &&
      session.serverUrl === context.serverUrl &&
      session.siteId === context.siteId,
  );
}
export function activeEditor(
  state: Pick<AuthorState, "activeId" | "entries">,
): DraftEditor | null {
  return state.activeId ? (state.entries[state.activeId] ?? null) : null;
}
export function proposalSizeError(message: string): string | null {
  return message.length > PULSE_TEXT_LIMITS.conversation
    ? `Shorten your message to ${PULSE_TEXT_LIMITS.conversation.toLocaleString()} characters or fewer.`
    : null;
}
export function proposalIsStale(entry: DraftEditor): boolean {
  // Proposals merge against current values; unrelated edits do not invalidate them.
  return false;
}
export function previewIsStale(entry: DraftEditor): boolean {
  return Boolean(
    entry.preview &&
      (entry.preview.revision !== entry.record.revision ||
        entry.previewSequence !== entry.sequence),
  );
}

function publicationChangesDirectory(receipt: PulsePublishReceipt): boolean {
  const status = receipt.follow.group.status;
  return status === "created" || status === "unknown";
}

function editor(record: PulseDraftRecord): DraftEditor {
  return {
    record,
    document: structuredClone(record.document),
    sequence: 0,
    savedSequence: 0,
    saveStatus: "saved",
    saveError: null,
    catalog: null,
    catalogLoading: false,
    catalogError: null,
    proposal: null,
    proposalSequence: 0,
    proposalBase: null,
    configurationEpoch: 0,
    proposalEpoch: 0,
    proposalNotice: null,
    proposalBusy: false,
    proposalMessage: "",
    proposalError: null,
    composer: "",
    preview: null,
    previewSequence: 0,
    previewBusy: false,
    publishBusy: false,
    publishError: null,
    publishCommandId: null,
    receipt: null,
  };
}

export function createAuthorController(
  transport: AuthorTransport = pulseApi,
  catalogTransport: typeof api.fields = api.fields,
  session: () => TableauSessionInfo | null = () =>
    useConnection.getState().session,
  onReceipt: (receipt: PulsePublishReceipt) => void = () => {},
  debounceMs = 600,
  onInventoryChanged: (context: PulseDraftContext, owner: SessionOwner | null, directoryChanged: boolean) => void = () => {},
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const writers = new Map<string, Promise<PulseDraftRecord>>();
  const catalogRequests = new Map<string, number>();
  const proposalRequests = new Map<string, number>();
  let navigation = 0;
  let listRequest = 0;
  let closeAttempt = 0;
  const store = create<AuthorState>((set, get) => {
    const update = (
      id: string,
      change:
        | Partial<DraftEditor>
        | ((entry: DraftEditor) => Partial<DraftEditor>),
    ) => {
      set((state) => {
        const entry = state.entries[id];
        return entry
          ? {
              entries: {
                ...state.entries,
                [id]: {
                  ...entry,
                  ...(typeof change === "function" ? change(entry) : change),
                },
              },
            }
          : {};
      });
    };
    const remember = (record: PulseDraftRecord) =>
      set((state) => ({
        drafts: state.drafts.map((draft) =>
          draft.id === record.id ? record : draft,
        ),
      }));
    const schedule = (id: string) => {
      clearTimeout(timers.get(id));
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id);
          void get()
            .flush(id)
            .catch(() => {});
        }, debounceMs),
      );
    };
    const requireRemote = (entry: DraftEditor) => {
      if (!contextMatches(entry.record.context, session()))
        throw new Error(
          "Connect to this draft's Tableau connection and site to continue.",
        );
    };
    const receivePublication = (id: string, receipt: PulsePublishReceipt) => {
      // A same-command retry can return the receipt while the original request is still running.
      if (receipt.publishing) {
        update(id, {
          publicationRecovery: undefined,
          publishError: "Publication is still in progress. Check again later.",
        });
        return;
      }
      update(id, { receipt, preview: null, publishCommandId: null, publishOwner: null, publicationRecovery: undefined });
      onReceipt(receipt);
    };
    return {
      drafts: [],
      draftTotal: 0,
      draftOffset: 0,
      draftQuery: "",
      entries: {},
      activeId: null,
      loading: false,
      closeStatus: "open",
      error: null,
      async loadDrafts(offset = get().draftOffset, query = get().draftQuery) {
        const request = ++listRequest;
        const owner = session();
        try {
          const page = await transport.listDrafts({
            offset,
            limit: 10,
            q: query,
            ...(owner
              ? {
                  connectionId: owner.connectionId,
                  serverUrl: owner.serverUrl,
                  siteId: owner.siteId,
                }
              : {}),
          });
          if (request === listRequest)
            set({
              drafts: page.drafts,
              draftTotal: page.total,
              draftOffset: page.offset,
              draftQuery: query,
              error: null,
            });
          if (
            request === listRequest &&
            !get().activeId &&
            !get().loading &&
            page.drafts.length
          ) {
            const last =
              page.drafts.find((draft) =>
                contextMatches(draft.context, session()),
              ) ?? (!session() ? page.drafts[0] : undefined);
            if (last) await get().openDraft(last.id);
          }
        } catch (error) {
          if (request === listRequest) set({ error: errorMessage(error) });
        }
      },
      async openDraft(id, reload = false) {
        if (get().closeStatus !== "open") return;
        const request = ++navigation;
        set({ loading: true, error: null });
        try {
          let entry = get().entries[id];
          if (!entry || reload) {
            if (reload) {
              clearTimeout(timers.get(id));
              await writers.get(id)?.catch(() => {});
            }
            const sequenceBeforeRead = get().entries[id]?.sequence;
            const record = await transport.readDraft(id);
            if (request !== navigation) return;
            const current = get().entries[id];
            if (current?.sequence !== sequenceBeforeRead) {
              set({
                loading: false,
                error:
                  "This draft was edited while reloading. Your edits were kept.",
              });
              return;
            }
            proposalRequests.set(id, (proposalRequests.get(id) ?? 0) + 1);
            entry = editor(record);
            if (current?.publishCommandId) {
              entry.preview = current.preview;
              entry.previewSequence = current.previewSequence;
              entry.publishCommandId = current.publishCommandId;
              entry.publishOwner = current.publishOwner;
              entry.publishError = current.publishError;
              entry.publishBusy = current.publishBusy;
              entry.publicationRecovery = current.publicationRecovery;
            }
            set((state) => ({ entries: { ...state.entries, [id]: entry! } }));
            remember(record);
          }
          if (request !== navigation) return;
          set({ activeId: id, loading: false });
          if (contextMatches(entry.record.context, session()))
            void get().refreshCatalog(id);
        } catch (error) {
          if (request === navigation)
            set({ loading: false, error: errorMessage(error) });
        }
      },
      async selectDatasource(source) {
        if (get().closeStatus !== "open") return;
        const owner = session();
        if (!owner?.connectionId) {
          set({
            error:
              "Connect to a saved Tableau connection before selecting a datasource.",
          });
          return;
        }
        const request = ++navigation;
        set({ loading: true, error: null });
        try {
          const record = await transport.createDraft({
            context: {
              connectionId: owner.connectionId,
              serverUrl: owner.serverUrl,
              siteId: owner.siteId,
              datasourceLuid: source.luid,
            },
            datasourceName: source.name,
          });
          remember(record);
          void get().loadDrafts(0);
          if (!get().entries[record.id])
            set((state) => ({
              entries: { ...state.entries, [record.id]: editor(record) },
            }));
          if (request !== navigation || sessionOwnerKey(owner) !== sessionOwnerKey(session())) return;
          set({ activeId: record.id, loading: false });
          await get().refreshCatalog(record.id);
        } catch (error) {
          if (request === navigation)
            set({ loading: false, error: errorMessage(error) });
        }
      },
      async refreshCatalog(id = get().activeId ?? undefined, refresh = false) {
        if (!id || get().closeStatus !== "open") return;
        const entry = get().entries[id];
        if (!entry || !contextMatches(entry.record.context, session())) return;
        const owner = session();
        const request = (catalogRequests.get(id) ?? 0) + 1;
        catalogRequests.set(id, request);
        update(id, { catalogLoading: true, catalogError: null });
        try {
          const { catalog } = await catalogTransport(
            entry.record.context.datasourceLuid,
            refresh,
          );
          if (catalogRequests.get(id) !== request || sessionOwnerKey(owner) !== sessionOwnerKey(session()))
            return;
          update(id, (current) => {
            const document = PulseWorkspaceDocumentV1Schema.parse({
              ...current.document,
              metrics: Object.fromEntries(
                Object.entries(current.document.metrics).map(
                  ([key, metric]) => [
                    key,
                    reconcilePulseMetric(catalog, metric),
                  ],
                ),
              ),
            });
            const changed =
              JSON.stringify(document) !== JSON.stringify(current.document);
            if (changed) schedule(id);
            return {
              catalog,
              catalogLoading: false,
              document,
              ...(changed
                ? {
                    sequence: current.sequence + 1,
                    saveStatus: "pending" as const,
                  }
                : {}),
            };
          });
        } catch (error) {
          if (catalogRequests.get(id) === request)
            update(id, { catalogError: errorMessage(error) });
        } finally {
          if (catalogRequests.get(id) === request)
            update(id, { catalogLoading: false });
        }
      },
      edit(change) {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (!entry) return;
        const document = structuredClone(entry.document);
        change(document);
        update(entry.record.id, {
          document: PulseWorkspaceDocumentV1Schema.parse(document),
          sequence: entry.sequence + 1,
          saveStatus: entry.saveStatus === "conflict" ? "conflict" : "pending",
          saveError: entry.saveStatus === "conflict" ? entry.saveError : null,
        });
        if (entry.saveStatus !== "conflict") schedule(entry.record.id);
      },
      updateMetric(id, patch) {
        const entry = activeEditor(get());
        if (!entry || !Object.hasOwn(entry.document.metrics, id)) return;
        get().edit((document) => {
          let metric = { ...document.metrics[id], ...patch };
          metric.locks = [
            ...new Set([
              ...metric.locks,
              ...Object.keys(patch).filter((key) => key !== "locks"),
            ]),
          ];
          if (entry.catalog)
            metric = reconcilePulseMetric(entry.catalog, metric);
          else if (
            metric.aggregation !== "SUM" ||
            metric.format === "PERCENT" ||
            metric.temporality === "LATEST"
          )
            metric.cumulative = false;
          document.metrics = { ...document.metrics, [id]: metric };
        });
      },
      toggleMetric(id) {
        const entry = activeEditor(get());
        if (!entry) return;
        get().edit((document) => {
          const current = Object.hasOwn(document.metrics, id) ? document.metrics[id] : undefined;
          if (current) current.active = !current.active;
          else if (entry.catalog) {
            const metric = defaultPulseMetric(entry.catalog, id);
            if (metric) document.metrics = { ...document.metrics, [id]: metric };
          }
        });
      },
      toggleSlicer(id) {
        const entry = activeEditor(get());
        if (!entry) return;
        get().edit((document) => {
          if (Object.hasOwn(document.slicers, id))
            document.slicers[id].active = !document.slicers[id].active;
          else {
            const field = entry.catalog?.dimensions.find(
              (value) => value.id === id,
            );
            if (field)
              document.slicers = {
                ...document.slicers,
                [id]: { active: true, fieldId: id, fieldLabel: field.label },
              };
          }
        });
      },
      setAudience: (value) =>
        get().edit((document) => {
          document.digestAudience = value;
        }),
      setAudienceLocked: (value) =>
        get().edit((document) => {
          document.digestAudienceLocked = value;
        }),
      setFollowMode: (value) =>
        get().edit((document) => {
          document.followMode = value;
        }),
      clearConfiguration: () => {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (!entry) return;
        update(entry.record.id, {
          configurationEpoch: entry.configurationEpoch + 1,
        });
        get().edit((document) => {
          document.metrics = {};
          document.slicers = {};
        });
      },
      setComposer(value) {
        const id = get().activeId;
        if (id) update(id, { composer: value });
      },
      async flush(id = get().activeId ?? undefined) {
        if (!id || !get().entries[id])
          throw new Error("Open a draft before saving.");
        clearTimeout(timers.get(id));
        timers.delete(id);
        const running = writers.get(id);
        if (running) {
          await running;
          return get().flush(id);
        }
        const pending = get().entries[id];
        if (pending.saveStatus === "conflict")
          throw new Error(
            pending.saveError ??
              "Review the changed saved draft before saving again.",
          );
        if (pending.savedSequence === pending.sequence) return pending.record;
        const write = (async () => {
          while (true) {
            const snapshot = get().entries[id];
            if (!snapshot) throw new Error("This draft is no longer open.");
            if (snapshot.savedSequence === snapshot.sequence)
              return snapshot.record;
            update(id, { saveStatus: "saving", saveError: null });
            try {
              const record = await transport.saveDraft(id, {
                expectedRevision: snapshot.record.revision,
                document: snapshot.document,
              });
              update(id, (current) => ({
                record,
                savedSequence: snapshot.sequence,
                saveStatus:
                  current.sequence === snapshot.sequence ? "saved" : "pending",
                ...(current.sequence === snapshot.sequence
                  ? { document: structuredClone(record.document) }
                  : {}),
              }));
              remember(record);
            } catch (error) {
              update(id, {
                saveStatus:
                  error instanceof PulseApiError && error.status === 409
                    ? "conflict"
                    : "error",
                saveError: errorMessage(error),
              });
              throw error;
            }
          }
        })();
        writers.set(id, write);
        try {
          return await write;
        } finally {
          writers.delete(id);
        }
      },
      async removeDraft(id) {
        if (get().closeStatus !== "open") return;
        try {
          if (get().entries[id]?.publishCommandId)
            throw new Error(
              "Check the unconfirmed publication before deleting this draft.",
            );
          const record = get().entries[id]
            ? await get().flush(id)
            : await transport.readDraft(id);
          await transport.deleteDraft(id, record.revision);
          clearTimeout(timers.get(id));
          set((state) => {
            const entries = { ...state.entries };
            delete entries[id];
            return {
              entries,
              drafts: state.drafts.filter((draft) => draft.id !== id),
              activeId: state.activeId === id ? null : state.activeId,
              draftTotal: Math.max(0, state.draftTotal - 1),
            };
          });
        } catch (error) {
          set({ error: errorMessage(error) });
        }
      },
      async requestProposal(input) {
        const entry = activeEditor(get());
        const message = input.trim();
        if (!entry || get().closeStatus !== "open" || entry.proposalBusy || !message) return;
        const id = entry.record.id;
        const sizeError = proposalSizeError(message);
        if (sizeError) {
          update(id, { proposalError: sizeError });
          return;
        }
        const request = (proposalRequests.get(id) ?? 0) + 1;
        proposalRequests.set(id, request);
        update(id, {
          proposalBusy: true,
          proposalError: null,
          proposalMessage: message,
          proposal: null,
          proposalNotice: null,
        });
        try {
          requireRemote(entry);
          const snapshot = get().entries[id];
          const document = structuredClone(snapshot.document);
          const sequence = snapshot.sequence;
          update(id, {
            proposalBase: document,
            proposalEpoch: snapshot.configurationEpoch,
            composer: snapshot.composer.trim() === message ? "" : snapshot.composer,
            document: {
              ...document,
              chat: [
                ...document.chat,
                { role: "user", content: message, ts: Date.now() },
              ],
            },
            sequence: sequence + 1,
            saveStatus:
              snapshot.saveStatus === "conflict" ? "conflict" : "pending",
          });
          // Disk failure must not prevent a model from using the current in-memory selection.
          void get()
            .flush(id)
            .catch(() => {});
          const proposal = await transport.propose(
            id,
            snapshot.record.revision,
            message,
            document,
          );
          if (proposalRequests.get(id) !== request) return;
          update(id, (current) => ({
            proposal,
            proposalSequence: sequence,
            document: {
              ...current.document,
              chat: [
                ...current.document.chat,
                {
                  role: "assistant",
                  content: proposal.assistantMessage,
                  ts: Date.now(),
                  proposalContext:
                    proposal.candidateDocument.chat.at(-1)?.proposalContext ??
                    JSON.stringify({
                      metrics: proposal.candidateDocument.metrics,
                      slicers: proposal.candidateDocument.slicers,
                      digestAudience: proposal.candidateDocument.digestAudience,
                    }),
                },
              ],
            },
            sequence: current.sequence + 1,
          }));
          await get()
            .flush(id)
            .catch(() => {});
          notifyLlmHealth(true);
        } catch (error) {
          if (proposalRequests.get(id) !== request) return;
          update(id, { proposalError: errorMessage(error) });
          notifyLlmHealth(false);
        } finally {
          if (proposalRequests.get(id) === request)
            update(id, { proposalBusy: false });
        }
      },
      async acceptProposal() {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (!entry?.proposal || !entry.proposalBase) return;
        const id = entry.record.id;
        const merged = mergePulseProposal(
          entry.proposalBase,
          entry.proposal.candidateDocument,
          entry.document,
          entry.proposalEpoch !== entry.configurationEpoch,
        );
        update(id, {
          document: merged.document,
          sequence: entry.sequence + 1,
          saveStatus: "pending",
          proposal: null,
          proposalNotice: merged.skipped.length
            ? "Applied compatible suggestions and kept your newer or protected changes."
            : "Applied the proposed changes.",
        });
        try {
          await get().flush(id);
        } catch {
          /* The save state retains the unsaved candidate and its error. */
        }
      },
      discardProposal() {
        const id = get().activeId;
        if (id) update(id, { proposal: null, proposalError: null });
      },
      clearChat() {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (!entry || entry.proposalBusy || !entry.document.chat.length) return;
        const id = entry.record.id;
        update(id, (current) => ({
          proposal: null,
          proposalBase: null,
          proposalError: null,
          proposalNotice: null,
          document: { ...current.document, chat: [] },
          sequence: current.sequence + 1,
          saveStatus: current.saveStatus === "conflict" ? "conflict" : "pending",
        }));
        void get()
          .flush(id)
          .catch(() => {});
      },
      async reviewPublication() {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (!entry || entry.previewBusy || entry.publishBusy) return;
        const id = entry.record.id;
        if (entry.publishCommandId) {
          if (entry.publicationRecovery === "hidden")
            update(id, { publicationRecovery: undefined });
          return;
        }
        update(id, {
          previewBusy: true,
          publishError: null,
          preview: null,
          publishCommandId: null,
        });
        try {
          requireRemote(entry);
          const record = await get().flush(id);
          const sequence = get().entries[id].sequence;
          const preview = await transport.preview(id, record.revision);
          update(id, { preview, previewSequence: sequence });
        } catch (error) {
          update(id, { publishError: errorMessage(error) });
        } finally {
          update(id, { previewBusy: false });
        }
      },
      closePreview() {
        const entry = activeEditor(get());
        if (!entry || entry.publishBusy || entry.publicationRecovery === "checking") return;
        update(entry.record.id, entry.publishCommandId
          ? { publicationRecovery: "hidden" }
          : { preview: null });
      },
      async checkPublication() {
        const entry = activeEditor(get());
        if (
          get().closeStatus !== "open" ||
          !entry?.publishCommandId ||
          entry.publishBusy ||
          entry.publicationRecovery === "checking"
        )
          return;
        const id = entry.record.id;
        update(id, { publicationRecovery: "checking", publishError: null });
        try {
          const receipt = await transport.readReceipt(entry.publishCommandId);
          if (receipt.id !== entry.publishCommandId)
            throw new Error("The receipt belongs to a different publication.");
          receivePublication(id, receipt);
          // The first refresh after a timeout can precede later Tableau writes.
          if (!receipt.publishing && entry.publishOwner)
            onInventoryChanged(entry.record.context, entry.publishOwner, publicationChangesDirectory(receipt));
        } catch (error) {
          const missing = error instanceof PulseApiError &&
            error.status === 404 && error.code === "receipt_not_found";
          update(id, {
            publicationRecovery: missing ? "missing" : undefined,
            publishError: missing
              ? "No receipt is available yet. Check again later."
              : errorMessage(error),
          });
        }
      },
      async publishReviewed() {
        if (get().closeStatus !== "open") return;
        const entry = activeEditor(get());
        if (
          !entry?.preview ||
          entry.publishBusy ||
          entry.publicationRecovery === "checking" ||
          entry.publicationRecovery === "hidden" ||
          (previewIsStale(entry) && !entry.publishCommandId) ||
          entry.preview.issues.length > 0
        )
          return;
        const id = entry.record.id;
        const commandId =
          entry.publishCommandId ?? globalThis.crypto.randomUUID();
        const owner = entry.publishCommandId ? entry.publishOwner ?? null : session();
        update(id, {
          publishBusy: true,
          publicationRecovery: undefined,
          publishError: null,
          publishCommandId: commandId,
          publishOwner: owner,
        });
        let sent = false;
        let directoryChanged = false;
        try {
          if (!entry.publishCommandId) requireRemote(entry);
          sent = true;
          const receipt = await transport.publish(id, {
            expectedRevision: entry.preview.revision,
            previewFingerprint: entry.preview.previewFingerprint,
            commandId,
          });
          directoryChanged = publicationChangesDirectory(receipt);
          receivePublication(id, receipt);
        } catch (error) {
          // The backend rechecks the session between writes, after recording earlier creations.
          const unconfirmed = sent && (
            !(error instanceof PulseApiError) ||
            error.status >= 500 ||
            error.status === 401 ||
            error.code === "tableau_context_changed"
          );
          directoryChanged = entry.preview.followMode === "group" && unconfirmed;
          update(id, {
            publishError: unconfirmed
              ? `${errorMessage(error)} The response is unconfirmed. Check Activity or check this submission again before starting another publication.`
              : errorMessage(error),
            publishCommandId: unconfirmed ? commandId : null,
            publishOwner: unconfirmed ? owner : null,
          });
        } finally {
          update(id, { publishBusy: false });
          if (sent) onInventoryChanged(entry.preview.context, owner, directoryChanged);
        }
      },
      closeReceipt() {
        const id = get().activeId;
        if (id) update(id, { receipt: null });
      },
      async prepareClose(mode = "save") {
        const attempt = ++closeAttempt;
        set({ closeStatus: "saving" });
        if (mode === "discard") {
          set({ closeStatus: "ready" });
          return;
        }
        try {
          if (Object.values(get().entries).some((entry) => entry.proposalBusy || entry.catalogLoading)) {
            await new Promise<void>((resolve) => {
              const unsubscribe = store.subscribe((state) => {
                if (attempt === closeAttempt && Object.values(state.entries).some((entry) => entry.proposalBusy || entry.catalogLoading)) return;
                unsubscribe();
                resolve();
              });
            });
          }
          if (attempt !== closeAttempt) throw new DOMException("Closing cancelled.", "AbortError");
          const saved = await Promise.allSettled(Object.keys(get().entries).map((id) => get().flush(id)));
          if (attempt !== closeAttempt) throw new DOMException("Closing cancelled.", "AbortError");
          const failed = saved.find((result) => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
          set({ closeStatus: "ready" });
        } catch (error) {
          if (attempt === closeAttempt) set({ closeStatus: "open" });
          throw error;
        }
      },
      cancelClose() {
        closeAttempt += 1;
        set({ closeStatus: "open" });
      },
      dispose() {
        get().cancelClose();
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
        navigation += 1;
      },
    };
  });
  return store;
}

export const useAuthor = createAuthorController(
  pulseApi,
  api.fields,
  () => useConnection.getState().session,
  (receipt) => {
    useActivity.getState().received(receipt);
  },
  600,
  (context, owner, directoryChanged) => {
    if (directoryChanged) useRegistry.getState().invalidateTargets(owner);
    void useRegistry.getState().invalidate(context, owner);
  },
);
