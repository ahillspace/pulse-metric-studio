# Maintain Pulse Metric Studio

Pulse Metric Studio is a local desktop workbench for Tableau Pulse authoring, publication, and management.
The local browser server is a development and test harness, not a separate hosted product.
This guide describes current maintained source.
The [architecture audit](ARCHITECTURE_AUDIT.md) records an examined snapshot; this guide owns current runtime contracts.

## Start here

Read these pages in order:

1. [README](../README.md) for product scope, installation, and user-visible capability boundaries.
2. [Contributing](../CONTRIBUTING.md) for prerequisites, development, checks, packaging, and release commands.
3. This guide for composition, operation flows, trust boundaries, and feature placement.
4. [SQLite contract](PULSE_SQLITE.md) for durable records, migration, credentials, and recovery.
5. [Architecture audit](ARCHITECTURE_AUDIT.md) for examined evidence, coverage limits, and proposed changes.

[Transfer verification](TRANSFER_VERIFICATION.md) records an earlier transfer snapshot.
Its results do not qualify subsequent releases or working-tree changes.

## Runtime and composition

The installed app has a Rust host, an embedded React renderer, and one bundled Node backend.
The backend is a composition of workspace packages rather than independently deployed services.
External Tableau and model services remain authoritative for their own remote resources and account policies.

```mermaid
flowchart LR
    UI[React renderer] -->|desktopFetch IPC| Native[Rust host and API transport]
    Native -->|signed loopback HTTP| API[Fastify backend]
    UI -. browser development HTTP .-> API
    API --> Core[Core infrastructure]
    API --> Pulse[Pulse workflows and adapters]
    UI --> Shared[Shared contracts and pure rules]
    Pulse --> Shared
    Pulse --> Core
    Pulse --> DB[SQLite]
    Core --> DB
    Core --> Broker[Native credential broker]
    Core --> Tableau[Tableau Cloud]
    Pulse --> Tableau
    Core --> Providers[Model APIs and local CLI providers]
    Providers --> Tools[Native CLI tools and services]
```

The renderer and IPC edges are implemented by [`desktopFetch`](../packages/web/src/desktop-transport.ts) and native [`PulseTransport`](../src-tauri/src/pulse_transport.rs).
Local providers can use their native tools; HTTP adapters do not provide an app tool loop.
[`main`](../packages/server/src/index.ts) passes Pulse hooks to [`buildApp`](../packages/server/src/app.ts), which registers core Tableau/provider routes and Pulse routes.
[`registerPulseRoutes`](../packages/pulse/src/pulse/routes.ts) composes workflow and registry endpoints.
Database edges belong to [`PulseRepository`](../packages/pulse/src/persistence/repository.ts) and the core stores documented in the [SQLite contract](PULSE_SQLITE.md).
The broker edge uses [`createCredentialBrokerClient`](../packages/core/src/tableau/credential-broker.ts) and native [`start_credential_broker` and `CredentialBrokerHandle`](../src-tauri/src/credential_broker.rs).
The Tableau edges use the core REST/metadata clients and Pulse provider adapters; provider edges are selected by [`ProviderRegistry`](../packages/core/src/llm/registry.ts).

The native launcher locates a compatible bundled Node runtime, passes startup secrets over stdin, checks backend readiness, and then creates the window.
It owns single-instance behavior, tray/window state, shutdown, and the updater.
The backend owns a local socket derived from its canonical data directory to prevent concurrent desktop ownership.
Startup fails if that socket is already held, including an unrelated local port collision.
See [`main`](../src-tauri/src/main.rs) and [`readDesktopStartup`, `acquireDesktopOwnership`, and `superviseDesktop`](../packages/server/src/desktop.ts).

## Configuration and trust boundaries

[`loadRepoEnv` and `config`](../packages/core/src/config.ts) resolve `.env` relative to the module layout and capture configuration at module initialization.
Existing process environment values take precedence over `.env`; defaults apply to absent or empty values.
Development resolves the repository `.env` and `data` directory, while the desktop launcher supplies its absolute app-data directory and loopback address.
Changing the process environment later does not rebuild the exported configuration object.
The [SQLite contract](PULSE_SQLITE.md#state-ownership-and-location) owns storage-location details.

[`ProviderRegistry.profiles` and `activePreference`](../packages/core/src/llm/registry.ts) combine explicitly enabled environment profiles with saved profiles.
Editing a profile can replace an environment profile with a saved profile of the same ID.
Add provider sends `createOnly: true`.
The registry checks the ID inside the write queue and returns HTTP 409 if either source already uses it.
The saved active choice takes precedence over `PULSE_METRIC_STUDIO_LLM_PROVIDER`; the default preference is OpenCode, but AI still needs a configured model.
There is no automatic provider or model fallback after failure.

Desktop requests use a main-window IPC command with method/path allowlists, bounded JSON bodies, and per-launch credentials unavailable to renderer JavaScript.
The backend verifies HMAC over method, request target, nonce, and timestamp, then rejects replayed nonces and stale timestamps.
The HMAC input does not include the body.
Readiness challenges establish that the loopback peer holds the startup secret.
The OS credential broker has a separate loopback bearer secret delivered through stdin and retained in backend module state.
These boundaries are implemented in [`PulseTransport`](../src-tauri/src/pulse_transport.rs), [`createDesktopRequestVerifier`](../packages/server/src/desktop.ts), and [`credential_broker.rs`](../src-tauri/src/credential_broker.rs).

In browser mode, [`desktopFetch`](../packages/web/src/desktop-transport.ts) acquires a random server-lifetime capability with a same-origin POST and keeps it in renderer memory.
[`registerBrowserAuthentication`](../packages/server/src/browser-auth.ts) checks the loopback peer, original Host, Origin, fetch metadata and dedicated bootstrap header before returning the capability in a non-cacheable response.
Every subsequent API request requires the capability, including status reads.
Browser HTTP serves local loopback callers and trusts processes running on that machine.
The development launcher admits the Vite proxy's port, and the proxy preserves Host.
The browser transport refuses redirects and refreshes the capability once on the pre-handler application challenge after a restart.
Provider rejections and lost responses do not trigger transport replay.
Browser mode uses the explicitly selected encrypted credential fallback.

Frontend context changes discard stale responses; they do not establish that remote work stopped.
[`desktopFetch`](../packages/web/src/desktop-transport.ts) checks an abort signal before dispatch and after return but does not cancel an in-flight native invocation.
Backend provider shutdown and Tableau session-generation checks are separate mechanisms described below.

## Ownership and permitted dependencies

| Responsibility | Location | Owns |
|---|---|---|
| Application contracts | `packages/shared/src/pulse-contracts.ts` | Validated app requests, documents, plans, and receipts |
| Pure authoring rules | `packages/shared/src/pulse-domain.ts` | Document edits and responsive validation without network or database access |
| HTTP boundary | `packages/pulse/src/http` | Parse requests, invoke named workflows, return structured errors |
| Application workflows | `packages/pulse/src/application` | Revision checks, proposals, publication, inventory, subscriptions, previews, and deletion planning |
| Persistence | `packages/pulse/src/persistence` | SQL, migration, document revisions, durable publication outcomes |
| Tableau integration | `packages/pulse/src/adapters`, `packages/pulse/src/pulse`, and `packages/core/src/tableau` | Provider serialization, Pulse transport, variant services, REST sessions, and field metadata |
| Presentation | `packages/web/src/features/pulse` | Connections, Author, Metric Manager, Activity, and their local controllers |
| Desktop host | `src-tauri` | Native credentials, authenticated API bridge, child process lifecycle |
| Host infrastructure | `packages/core` and `packages/server` | Runtime capabilities and Pulse registration |

The frontend talks to the backend API.
Backend repositories own SQLite access, and backend adapters construct Tableau requests.
Shared app contracts describe user intent; provider payloads stay behind the backend boundary.
Pure validation can run in the frontend for immediate feedback, and the backend independently enforces the rules using current metadata.
The shell owns navigation, page headers, and assistant sizing.
Author owns inline metric editing and proposal review; Metric Manager owns selected source metrics and the variant dialog.
Proposal review and acceptance use the same merge rules, and the shared document diff describes the changes that will apply.
New metrics default to over-time data mode with a daily minimum granularity.
The app owns the initial month-to-date timeframe and data mode; assistant operations preserve manually selected data modes.
Assistant instructions permit a coarser minimum only for an explicit user request or field metadata that states daily data is unavailable.
Schema parsing strips unsupported assistant properties before applying edits.

Run `npm run check:architecture` after moving responsibilities.
The guard checks forbidden imports, frontend provider serialization, and direct database or network access in pure/workflow code.
Use the guard alongside code review.

Draft and receipt list endpoints return bounded summaries, with `offset`, `limit`, `q`, and a total count.
The default page size is 50 and the maximum is 100.
Repository queries search saved configurations and publication history.
Open a selected record through its detail endpoint.

## State and durability

| State | Lifetime and recovery owner |
|---|---|
| Authoring workspace and publication receipt | Durable SQLite records owned by `PulseRepository`; revisions and admitted commands survive restart. |
| Saved connections and AI profiles | Durable core records with OS-secret references or explicitly selected local fallback; details belong to the SQLite contract. |
| Active Tableau session and metadata/inventory caches | Backend memory; generation and context checks reject stale ownership, and caches expire or invalidate. |
| Pending proposal, rendered preview, registry mutation results, and open controllers | Frontend/backend operation memory; restart does not recover these as publication receipts. |
| Local CLI tool actions | Owned by the CLI and external tools; direct effects are outside app proposal review, publication receipts, and undo. |
| Update channel and prior updater error | App-data files owned by the installer/native updater; they are separate from SQLite. |

The [SQLite contract](PULSE_SQLITE.md) defines persistent entities, transaction boundaries, migration backups, and destructive legacy compatibility policies.
Transient state is implemented by the web controllers, [`application/inventory.ts`](../packages/pulse/src/application/inventory.ts), [`tableau/session.ts`](../packages/core/src/tableau/session.ts), and [`updater.rs`](../src-tauri/src/updater.rs).

## Trace connection and metadata access

The connection UI uses native credential commands to store or replace a secret and sends an opaque reference through the app API.
Browser development offers an explicitly selected encrypted local fallback.
[`registerTableauRoutes`](../packages/core/src/tableau/routes.ts) resolves the chosen credential and verifies sign-in before committing connection changes.
Credential mutations have operation identities so the frontend can reconcile a lost response before compensating a newly stored secret.
Credential replacement records a durable retirement ticket with the new connection credential.
The renderer adopts committed session state before requesting cleanup.
Cleanup failures remain visible and retryable after restart.
A backend critical section prevents retired references from being adopted during deletion.
Retirement records contain references and outcomes, never secret values.
Durable replacement outcomes preserve operation identity independently of the current credential.
Replaying a superseded replacement cannot restore its historical credential or session.
The renderer fences committed responses against newer observed owners while retaining their cleanup tickets.
An old-owner authentication expiry permits a status check that reconciles the active backend session without activating saved credentials.
A newer observed activation or deliberate disconnect cancels that reconciliation.
Startup and disconnected status retries can restore a saved profile.
Saved connection actions wait for those requests to finish or fail.
When saved connection labels match, the list and removal prompt include enough of the saved connection ID to distinguish them.
Checks of existing sessions and permissions never sign in with saved credentials.
Deleting another saved connection checks the active session without signing back in to a disconnected site.
A status check retains datasource choices for the same session until a reload succeeds.
Losing or changing the session clears those choices immediately.
Confirmed removal clears the matching session before the saved list and status refresh.
If either refresh fails, the deletion still stands.
Activation and disconnection use connection identity and session generation to protect a newer activation from an older request.
Requests capture their authenticated owner before dispatch; late authentication errors and terminated receipts cannot expire a replacement session.
Metric Manager can show a terminated operation's results on its original draft while disconnected.
Dismissing the results or activating another session ends that access.
Connection checks query the authenticated user's profile using the captured user ID.
They also capture the request token before updating authentication or access facts.
A changed token permits one fresh check; an obsolete rejection cannot clear the refreshed session.
Profile permission denials and missing profiles do not block datasource loading; group creation remains unverified.
Network, throttling, and server failures retain authentication and report the specific connection-check failure rather than claiming a Tableau outage.
Status diagnostics report HTTP and provider codes or timeout and network categories without logging tokens or connection coordinates.
First-party registry and dimension requests carry their captured expected owner for backend admission before provider work.
A changed principal, activation generation, connection, server, or site returns a context error instead of running the queued request as another owner.
Requests without that optional expectation retain the existing compatibility behavior.
Connection status exposes the authenticated user's verified site role and group-creation access as allowed, denied, or unknown.
Existing own-user reads obtain this metadata; PATs remain opaque credentials rather than locally decoded permission claims.
Access metadata belongs to the complete authenticated session owner.
Superseded checks cannot replace newer access or connection-status results for the same owner.
Permission checks update that owner's access without refreshing datasource or metric inventory.
Missing role information remains unknown, and a permission failure does not by itself expire authentication.
See [`tableau-connections-api.ts`](../packages/web/src/tableau-connections-api.ts), [`routes.ts`](../packages/core/src/tableau/routes.ts), and [`session.ts`](../packages/core/src/tableau/session.ts).

Field discovery prefers VDS metadata and uses the Metadata API fallback where supported by the response.
Raw provider field IDs remain the catalog identity used by authoring and serialization.
Publication stops when the catalog reports distinct logical table IDs for the same selected raw field ID.
Field identifiers retain exact values through prompts, validation, persistence, publication, and dimensional forks.
JSON escaping protects prompt delimiters without rewriting field identities.
Unknown proposal references produce explicit warnings instead of silently disappearing.
Caches are partitioned by connection context; a failed or partial provider read cannot establish that Tableau contains no matching content.
Catalog cache hits preserve the original VDS or Metadata API source; internal timestamps determine freshness separately.
Primary Metadata API discovery requires a complete field connection, consistent counts, and progressing pagination.
Required discovery preserves Tableau's cooldown response and retry timing.
Optional caption enrichment can still proceed without the extra labels.
GraphQL errors and incomplete primary responses fail discovery and do not enter the complete-catalog cache.
Caption enrichment remains optional.
Only dependencies outside LOD expressions propagate outer aggregation requirements; references inside LOD expressions still participate in exclusion checks.
Metadata aggregation detection counts function arguments, distinguishes scalar MIN/MAX comparisons from aggregates, and recognizes statistical and aggregate RAWSQL functions.
Successful Metadata fallback retains bounded diagnostics for the unsuccessful VDS attempts.
Ordinary fallback remains usable; an explicit dimensional fork reports the VDS cause when it requires VDS metadata.
Datasource API access and group administration are separate capabilities.
Discovery reuses a known datasource name or an exact datasource lookup instead of listing the site for one name.
Dimension fields, counts, and value searches share bounded context for the authenticated owner and selected sources.
Variant planning reuses validated source facts from the displayed inventory when their original acquisition time remains within 60 seconds.
Missing or expired facts use shared exact reads; repeated definitions share one read.
The opaque source context binds the connection, user, session generation, datasource, and canonical source set.
It retains original source and catalog acquisition times; cache reuse does not extend their freshness.
Catalog expiry follows the core catalog TTL; dimension count and value answers expire with the earlier source or catalog boundary.
Each owned source cache retains eight contexts, and the shared dimension answer cache retains 128 entries.
Timeframe-only variants require no field catalog or dimension discovery.
Filtered variants acquire catalog facts lazily and validate each distinct nonempty filter clause before writing.
[`tableauFetch`](../packages/core/src/tableau/rest-client.ts) owns registered-session checks, concurrency admission, authentication refresh, version adaptation, and throttling retries.
The per-identity limit of eight covers provider response bodies through bounded consumption or cancellation, rather than ending when headers arrive.
Status-only operations discard irrelevant bodies without changing accepted mutation outcomes.
Cancellation cleanup respects the original request deadline and aborts its request when that boundary expires.
Read and mutation retries have different safety rules; an ambiguous write is not a confirmed rejection.
Version negotiation makes forward progress and changes the session version only after a successful response.
A provider's `Retry-After` remains a minimum, including when its value is zero.
Outside a mutation job, four throttle retries use client floors of 1, 2, 4, and 8 seconds, plus nonnegative jitter up to 250 milliseconds.
Inside a job, retries keep the 8-second floor without a count limit.
The effective wait meets both the server minimum and the client floor.
The retry budget and deadline survive authentication and REST version adaptation.
Queued dispatch checks its captured session ownership before using the session's current token.
Authenticated replay retains its recovery permit while that permit's cooldown generation remains current.
A newer cooldown sends the replay back through admission without restarting its deadline or retry budgets.
The transport installs shared cooldown before releasing capacity to queued requests.
After cooldown, one eligible queued request becomes the probe; the app sends no additional health request.
A successful probe restores bounded concurrency only for its current cooldown generation.
Older in-flight responses cannot clear a newer wait.
Cancellation, expiry, network failure, and terminal non-success responses release the probe and retain conservative backoff before reassignment.
Queued requests observe their original deadline and never dispatch after expiration.
An identity-scoped `GET /api/tableau/throttle` returns local cooldown state, `retryAt`, server time, and the throttle reason without contacting Tableau.
Its optional expected-owner fence checks the complete connection, server, site, user, and session generation.
Owner-scoped Manager provider activity keeps local status observation active independently of the current screen or datasource.
This activity includes inventory, relationships, counts, directories, follower details, dimension discovery, previews, and mutation requests.
Navigation preserves observation while earlier owner work remains pending, including when the next datasource has warm inventory.
Healthy mutation overlap remains allowed; activity tracking does not serialize commands.
Pending work polls this endpoint at most once per second to display shared cooldown, including extensions.
One bounded trailing local observation after the last provider request settles captures fast terminal throttles.
Status responses require the captured owner to remain active; datasource navigation does not discard owner cooldown.
Status polling stops when no work, trailing observation, or cooldown remains.
The interface does not start a new mutation during known cooldown; the backend has no cooldown refusal.
Bulk deletes, variant creation, follows, unfollows, publication, publication undo, and publication group deletion run as mutation jobs ([`mutation-pacing.ts`](../packages/core/src/tableau/mutation-pacing.ts), [`mutation-jobs.ts`](../packages/pulse/src/http/mutation-jobs.ts)).
Jobs send writes in blocks of five, wait for each block, and pause 250 milliseconds before the next.
When a batch stops sending deletions, it reports the remaining unsent targets without waiting between blocks.
Every write in one job continues the same pacing sequence, so a publication that moves from creates to follows still pauses after each block of five.
Inside a job, the wait for permission to send has no deadline and a 429 is resent until Tableau accepts or rejects the write.
Each dispatched attempt keeps its own response deadline, so a stalled write still becomes an unknown outcome.
The only overall limit is a two-hour anomaly guard, which stops the job exactly as Cancel would.
Stopping a job never aborts a dispatched write; queued and later writes report `not_attempted` with `sent: false`.
A job start answers with its final response when the job finishes within ten seconds and Tableau has not limited it.
Otherwise it answers HTTP 202 with job status; the client polls `GET /api/pulse/jobs/:id` until the final response arrives.
`POST /api/pulse/jobs/:id/cancel` stops a job; both routes return 404 for a job owned by another session.
Cancel answers HTTP 200 with the job's `stopping` or `finished` status; the waiting request still receives the final response.
The client stops starting later requests as soon as Cancel is pressed, but shows the batch as stopping only after the server confirms.
A cancel the server does not confirm is shown with Cancel available again; a Cancel pressed before the next request reports its job is sent when that job reports in.
Once Tableau limits a job, the client shows completed and total counts, whether it is waiting for Tableau or sending, and Cancel.
It never shows a Tableau rate or a resume time, because Tableau sets and changes its write limits server-side.
The web [`jobs`](../packages/web/src/features/pulse/jobs/tracker.ts) module owns this progress and Cancel tracking for every job the client starts.
Finished job responses are retained for ten minutes; jobs end with the app.
Per-target and summary receipts retain mutation dispatch and cooldown metadata.
A throttle that escapes outside a job stops later envelopes; unsent targets remain distinct from rejected submitted targets.
An entirely unsent throttled response uses HTTP 429; a response containing submitted mutations uses HTTP 207.
Structured throttle errors distinguish sent requests from local refusals and retain retry timing.
Expiry permits eligible admitted requests to resume; it never resubmits a whole command or an ambiguous write.
See [`getFieldCatalog`](../packages/core/src/tableau/vds-fields.ts) and [`metadata-fallback.ts`](../packages/core/src/tableau/metadata-fallback.ts).
The [audit findings](ARCHITECTURE_AUDIT.md#findings-and-recommendations) identify response paths that bypass the common body-size limit and pagination limits that need further qualification.

## Trace a publication

1. Choosing a datasource restores its authoring configuration using immutable connection, server, site, and datasource coordinates.
2. Edits save with an expected revision.
   SQLite updates only when that revision still matches.
3. Assistant output proposes changes against a captured document.
   Explicit acceptance merges compatible changes while preserving manual property locks and newer edits or removals.
   Conversation survives proposal discard; requests use current input even when background saving fails.
4. Publication saves the intended document and asks the backend to review that exact revision.
5. The backend refreshes datasource metadata, validates meaning, serializes provider requests, and returns a preview fingerprint.
6. Author first saves a prepared command containing the approved revision and fingerprint under the draft and acting account.
   After the server acknowledges this intent, Author submits the same command ID for publication.
7. Before any remote write, the server revalidates the review and admits the prepared command in one transaction with every intended definition, the audience, and the original site content URL.
8. The backend records each confirmed remote ID before optional group and subscription work.
9. Author displays a result dialog with creation counts, diagnostics, and actions.
   Activity retains the complete receipt while disconnected.

Author mounts publication review only while visible and retains hidden previews in controller state.
The dimension editor mounts rows on expansion and pages them independently from measures.
Composer-only edits do not replace the selected table inputs.
The hidden Metric Manager retains its controller cache and view selection without reprocessing inventory during composer edits.
Datasource and draft navigation errors appear in both Author and Metric Manager, independently of the active draft's persistence status.
Failed navigation keeps the previous editor available.

Publication verifies the initial metric's month-to-date timeframe through Tableau reads before resolving it for follow subscriptions.
An unexpected timeframe retains the confirmed definition and records a resolution diagnostic.
Publication excludes variants marked `is_default: false` even when their timeframe is month-to-date.
It also excludes dimension-filtered variants.
If both the list and detail omit the flag, the compatibility path requires a fresh detail read and a single metric ID across all complete list reads.
After multiple IDs appear, automatic following requires explicit default confirmation.
A repeated metric ID with conflicting ownership, default flags or specifications makes the inventory incomplete.
The conflicting metric is omitted from the partial inventory and publication cannot use it for automatic following.
Reads that return only these variants or no metrics leave resolution pending while Tableau propagates the default metric.
Permission failures and malformed Pulse response contracts fail resolution immediately.
When no default is flagged, a 404 for one candidate counts toward the five detail reads per poll and the scan continues to the next eligible candidate.
Retryable read failures retain the final provider diagnostic when polling exhausts; a later healthy empty read restores pending visibility.
Resolution failure preserves confirmed creation and explains skipped following without replaying the definition write.
One `followMode` records the intended post-publication action: `self`, `group`, or `none`.
New workspaces default to `self`; legacy `groupFollow` values normalize to `group` or `none` without changing saved intent.
The publication preview and fingerprint bind the mode, authenticated owner, and intended self recipient.
Self following uses the captured publisher and confirmed metric IDs without group lookup, creation, or membership requests.
Group setup requires matching-owner permission evidence before the first publication write.
Denied or unknown group access disables the group option while keeping self following and no-follow choices available.
An existing group selection remains selected until the user explicitly changes it or changes accounts.
The follow receipt records its mode, captured self recipient when applicable, and distinct per-item outcomes.
Digest groups use `pmStudio - Datasource Name - chosen name`, with the complete datasource and audience labels.
The transport escapes XML while preserving the group name.
Group actions use recorded group IDs and publication ownership.
A failed group lookup or a definitive rejection is recorded as failed unless a local refusal prevented dispatch, which is recorded as not attempted.
An interrupted group write without a definitive response remains unknown.
Definition creates, group setup, membership, and subscriptions share the job's pacing sequence.
Each subscription request checkpoints one metric so the receipt can distinguish earlier confirmed follows, the currently dispatched follow, and unsent work.
The publish job's total counts each metric creation and each follow.
Cancel or the time limit stops a publication before its next write.
Later metrics are `not_attempted` with a not-sent diagnostic, and unsent follow, group, and membership steps are `not_attempted`.
Created metrics stay published and their receipt stays eligible for undo.
Author identifies unsent steps from the receipt, which preserves confirmed, rejected, and unconfirmed writes alongside them.

For a new rule, add pure validation in `packages/shared/src/pulse-domain.ts` and verify the relevant UI workflow.
Use [`pulse-domain.test.ts`](../packages/shared/src/pulse-domain.test.ts) for pure rules, [`pulse-workflows.test.ts`](../packages/server/src/pulse-workflows.test.ts) for route integration, and [authoring UI tests](../packages/web/src/features/pulse/author/authoring-ui.test.tsx) for presentation.
For a provider wire change, capture the expected Tableau payload fixture before changing serialization.

The UI entry is [`PublishSection`](../packages/web/src/features/pulse/components/PublishSection.tsx), which uses [`createAuthorController`](../packages/web/src/features/pulse/author/controller.ts) and the [`pulseApi`](../packages/web/src/features/pulse/api/client.ts) client.
Backend owners are [`PulseProposalService`](../packages/pulse/src/application/proposals.ts), [`PulsePublishService`](../packages/pulse/src/application/publish.ts), and [`PulseRepository`](../packages/pulse/src/persistence/repository.ts).
Shared [`pulse-domain.ts`](../packages/shared/src/pulse-domain.ts), [`pulse-proposal.ts`](../packages/shared/src/pulse-proposal.ts), and the [`Tableau serializer`](../packages/pulse/src/adapters/tableau/serializer.ts) enforce document and provider constraints at their respective boundaries.

## Handle an interrupted operation

The app does not replay publications when it restarts.
While the app is open, Author keeps the original command ID when a submitted publication loses its response or Tableau session.
Check publication result looks up the saved command while connected and can read its local receipt while disconnected.
A missing receipt alone cannot rule out preparation in progress.
Retry publication requires a connected check showing a prepared or missing command, the same session and a current review.
Retry uses the original command ID and can create definitions if the original request never arrived.
An interrupted request can have a confirmed creation, a confirmed rejection, an unknown outcome, or an item never attempted.
Inventory visibility is separate from creation: a definition can be confirmed while its default metric is still pending.

Author looks up the original command for the open draft and account after a disconnect or reload.
The command can still be preparing when its receipt is absent.
An admitted command returns its stored receipt for the same reviewed request, even after the captured Tableau session ends or while the job is running.
Starting a new write still requires the expected session and current publication permissions.
A running receipt keeps the editor associated with that command.
A different request under the same ID is rejected, and cleared history retains a compact ID and hash to prevent replay.
Reviewing remaining work selects eligible unsent or conclusively rejected definitions and switches off optional following.
A duplicate-definition rejection leaves the existing definition unowned by the new attempt.
SQLite admission and Tableau writes remain separate operations.

When an outcome is unknown:

1. Keep the receipt and its exact server/site/datasource context.
2. Inspect Tableau using TADX or the provider UI for the named resource and intended configuration.
3. Establish what happened before submitting a new publication.
4. Use exact resource IDs for any cleanup and record the result.

Do not infer that a timeout means failure.
Do not delete reused metrics or groups merely because they appear in a receipt.
Undo compensates confirmed definition creations and rechecks connection ownership.
It is a destructive action against those definitions, including their Tableau dependents; review the displayed scope before using it.
Group deletion is a separate receipt-owned operation for groups confirmed created by that publication.
For both definition undo and group deletion, a rejected retry leaves an earlier unknown outcome unresolved until removal or absence is confirmed.
A first local refusal before dispatch records a failed deletion unless the job stopped before sending it.
An uncertain definition creation invalidates cached inventory so the next ordinary reload can check Tableau.
Undo and group deletion run as mutation jobs.
Their confirmation dialogs show progress and Cancel once Tableau limits them.
A stopped undo preserves each recorded deletion outcome.
Activity directs the user to verify unconfirmed deletions in Tableau before retrying.
A stopped group deletion that was never sent restores the group's previous deletion outcome.
Author and Activity read the same updated receipt outcomes.
Activity places actions for the selected publication above its history and details, retaining the receipt's original connection and eligibility guards.
Confirmation dialogs mount outside the sticky action toolbar's stacking context but remain inside the shell's disabled boundary for shutdown and backend unavailability.
The history Refresh control reloads publication summaries; Activity does not expose a separate Refresh results action.

Window close, tray Quit, and operating-system quit requests use the same desktop shutdown flow.
The editor stops accepting changes, waits for current assistant and catalog updates, and saves every open draft before the native host stops the backend.
The user can keep the app open while those changes finish.
After automatic persistence finishes, the editor stays disabled until the native host exits.
A failed automatic write keeps the window and edits available.
Discarding those pending changes requires a separate confirmation that identifies the affected drafts.
Browser development warns before navigating away with pending automatic writes.
The shell also closes registry mutation admission during close preparation or backend unavailability.
Variant dialogs use the workspace dialog host, and controller actions enforce admission independently of disabled controls.
Already-admitted operations retain their outcomes; canceling close restores normal admission.
Direct installers stop before replacement or removal when the normal close protocol does not finish within their wait.

The relevant owners are [`desktop-lifecycle.ts`](../packages/web/src/desktop-lifecycle.ts), the [author controller](../packages/web/src/features/pulse/author/controller.ts), the [Activity controller](../packages/web/src/features/pulse/activity/controller.ts), and the [publication service](../packages/pulse/src/application/publish.ts).

## Change Metric Manager behavior

Inventory, variants, subscriptions, and deletion have separate named responsibilities.
Dimension discovery, member counts, and value queries send validated POST bodies so large selections do not exceed desktop URL limits.
Source metric and definition reads use bounded concurrency, and repeated definition reads share one request within the operation.
Date and dimensional variants use the canonical variant endpoint.
Inventory acquisition retains an immutable backend snapshot and returns its opaque identifier with the displayed inventory.
Metric pagination retains useful records and marks incomplete, failed, repeated, or bounded pagination explicitly partial before snapshot creation.
Complete list records supply validated ownership and specifications without redundant exact metric reads; incomplete records use the exact-read fallback.
Initial loads and navigation share the current inventory and follower request.
The Manager's **Refresh metrics** button starts replacement inventory immediately, even while earlier follower data remains pending, and discards late results from the earlier request.
Explicit refresh also bypasses the backend definition cache and replaces its contents.
Concurrent fresh requests share their read; superseded cache fills cannot replace newer evidence.
Normal navigation retains its cache and pending-request sharing.
Bounded caches and pending reads include connection, principal, session generation, and datasource ownership.
Source contexts retain only successful validated facts with their original acquisition times.
An explicit retry reacquires missing or expired sources while preserving fresh successful sources and sharing matching pending acquisitions.
Opaque source handles identify their canonical entry before acquisition settles, so ready handles never await unrelated pending contexts.
A retained handle identifies its owner, canonical source set, and inventory view independently of fact freshness.
Source and catalog renewal preserves that handle, so later count, value, and create requests can use the original browser handle.
Source-set and inventory-view changes create separate contexts; owner changes and bounded eviction reject unavailable handles.
Returning to a datasource in the same session joins its pending read; another session cannot reuse its snapshots or follower state.
Relationship reads share pending work per owned metric, including overlapping expanded selections.
The retained inventory view shares one lazily acquired subscription discovery page across expansions and selections.
The app requests 100 records per page; this preference is not a documented Tableau maximum.
Incomplete or unqualified site coverage falls back to requested metrics without automatically scanning the entire site.
Each follow-detail request reads fresh follower counts once, after any refresh invalidation, and returns them with the relationships.
Tableau counts unique people in the audience, including people who follow through groups. [Tableau Pulse REST methods](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_pulse.htm)
The subscription list contains individual users and groups, and an empty group can subscribe even when the audience count is zero.
The app marks the list complete after it reads the final metric page or acquires complete, qualified coverage for that metric from discovery.
When the audience count changes, the next detail read obtains fresh subscription evidence, including for metrics returned by an overlapping site discovery request.
Targeted subscription reads accept omitted metric IDs and reject explicit IDs for another metric.
Only a recipient reported for the requested metric can confirm a subscription write.
A metric that a mutation touches while its request is running reports that followers changed while loading, with Load more, instead of evidence chosen before the write.
A detail response without a usable count keeps a count the interface already holds, and its tooltip still explains why the fresh count failed.
The shared `PULSE_FOLLOW_DETAIL_BATCH_LIMIT` sets the client detail batch, and the server derives its per-request subscription budget from it: one discovery page plus two pages per metric in a full batch.
Targeted reads run with a small fixed concurrency, breadth first, so a full batch of single-page metrics completes in one request and a budget stop is spread evenly.
Larger interface demands use bounded batches and aggregate continuation from the currently demanded metrics rather than the last batch.
A metric stopped by the request budget keeps **Load more followers** and says so in its row tooltip.
Per-metric continuation ends when its scan completes, reaches a terminal limit, leaves the demand, or is superseded.
A failed continuation request retains explicit retry for previously resumable metrics without treating their relationship details as confirmed.
Explicit continuation retains progress and limits site scanning to 20 pages and 2,000 records per view.
Targeted scans use the same page and record bounds; each owner retains eight coverage views.
Exhausted page or record budgets disable continuation and explain the terminal local limit.
Personal-only requests cannot upgrade retained unqualified site coverage into authoritative absence.
Only displayed datasource metric identities enter retained relationship records.
Absent site records remain unknown until site-negative coverage is qualified against known user and group subscriptions.
The default backend keeps site-negative qualification disabled.
Personal-only queries cannot establish group or all-follower absence.
Unchanged metric IDs and group reuse existing evidence; cached group identities support local reprojection.
A same-count external replacement requires an explicit refresh.
Follower-count requests send at most 100 metric IDs each; this is a local request-size bound, not a Tableau limit.
A 400 or 414 response splits the batch in half and retries both halves, with a fixed number of extra sends per batch, so one rejected ID does not cost its neighbours their counts.
Authentication failures from count reads stop the request instead of becoming unavailable counts.
Row labels read **Not followed**, **You follow**, **Group follows**, or **You + group**, followed by the follower count when known.
Rows that are still loading read **Loading followers...**, rows that cannot be confirmed read **Followers unavailable**, and rows a budget stopped read **More followers to load**.
Diagnostics appear in the row tooltip rather than in the label.
Unrecoverable authentication errors stop subscription acquisition and retain the API's authentication response instead of becoming partial coverage.
Manual inventory refresh supersedes earlier relationship evidence; subscription reconciliation requests evidence dispatched after the relevant mutation.
Late results cannot replace newer relationship evidence in the display, retained inventory, or pending inventory enrichment.
Count invalidation also fences pending inventory enrichment per metric; an earlier count response cannot restore totals invalidated by a later mutation.
Cooldown-deferred reconciliation leaves affected counts not requested until a subsequent count read completes.
Inventory completion settles its loading flags independently of relationship merges while preserving their latest evidence.
Automatic local persistence depends on stable context values and does not trigger a remote inventory refresh.
The backend derives connection ownership from the active Tableau session and binds snapshots to that session generation, principal, connection, and datasource.
Snapshots remain in memory without a time limit, with a retention target of 32 snapshots per session.
Active create and delete commands pin their snapshots until completion, so pinned snapshots can temporarily exceed that target.
Inactive datasource state retires after its latest snapshot is evicted and its pending reads and mutation pins finish.
Each owner state has an opaque lifetime identifier; its revisions increase only within that lifetime.
A replacement owner state starts a new lifetime instead of reusing prior revision authority.
Deletion preview uses the displayed snapshot identifier and makes no Tableau requests.
Deletion requires explicit inventory refresh for missing, evicted, or mismatched snapshots; it never falls back to provider reads.
Deletion submits the exact selection, snapshot identifier, and reviewed plan fingerprint.
Execution validates those cached inputs and sends only DELETE requests, without checking concurrent external edits.
Deleting a definition sends one definition DELETE; Tableau removes its metrics and subscriptions.
Selected child metrics covered by that definition do not receive individual DELETE requests.
If the inventory cannot establish whether a selected metric is the default, individual deletion stays blocked and the error asks for an inventory refresh.
Conflicting metric identities or default flags invalidate individual deletion reviews for those IDs before admission.
A partial read cannot settle the dispute.
A clean inventory can authorize a new review without changing earlier displayed evidence.
Individual metric DELETEs run in sequential groups of up to five; definition DELETEs remain serial.
Every request in a group, including its bounded transport retries, settles before the next group starts.
Confirmed deletions produce a cloned backend snapshot and a versioned inventory receipt without changing earlier review evidence.
Each mutation receipt carries the complete normalized authoritative inventory, its lifetime, and revision, alongside affected identity deltas.
Newer receipts include earlier confirmed changes, so reverse delivery cannot discard those changes.
The renderer rejects older same-lifetime receipts and receipts from retired lifetimes without retaining an indefinite mutation journal.
The controller removes confirmed targets and preserves failed, unknown, and unsent targets with their explicit outcomes.
Create and delete results do not trigger automatic inventory reloads, including after local admission refusal.
Use **Refresh metrics** to reconcile external changes or inspect uncertain outcomes after cooldown.
A bulk selection containing defaults opens an explicit review of the affected definitions and their metrics.
An ordinary variant selection never authorizes deleting its parent definition.
Incomplete inventory cannot establish that a selection covers every dependent resource.
You can explicitly review deletion of a known definition with incomplete child inventory; the review identifies its unknown reach.
This choice never authorizes an identity absent from the displayed datasource snapshot or bypasses the default-metric guard.

Create variants inherits the Manager selection, with source editing behind Change when metrics are already selected.
Source changes remain local to that dialog until submission.
Inspecting an inherited filter leaves each source's scope intact when another source is added.
An explicit change applies to all selected sources.
Loading the member count preserves the user's choice to include or exclude selected values.
If the field has only one member, the picker cannot stage a new filter for it.
After a source change, the preview waits for field compatibility before showing how staged filters affect each source.
If the check fails, the preview explains why the filters are unavailable.
Opening a timeframe-only variant dialog makes no Tableau request.
Warm variant execution uses one get-or-create request per canonical destination and one validation query per distinct nonempty filter clause.
The resulting call budget is `F + D`, where `F` counts those clauses and `D` counts destinations; timeframe-only execution uses `D`.
Cold or expired source and catalog acquisition remain separate conditional costs.
Create can rebase a truly missing or evicted snapshot onto the latest safe backend snapshot for the same owner and datasource.
This fallback validates source facts through cold reads; retained snapshots with a different owner or datasource are rejected.
Without a safe owned base, create returns 409 and requests **Refresh metrics** before sending writes.
The provider's validated creation Boolean and metric ID establish created or existing outcomes without metric-list propagation polling.
Supplied metric, definition, site, and datasource identifiers must match the captured destination.
The planner checks explicit measurement periods and filter lists in both supported specification forms.
For categorical string filters, fields, inclusion mode, null handling and selected values must agree with the request.
Tableau may omit filters from its response, reorder fields and values or supply extra default values for other types.
The inventory row uses the requested specification after the identity checks pass.
Conflicting aliases retain the known created or existing disposition and metric ID, but cannot produce mergeable inventory evidence.
Missing display enrichment retains trusted captured facts; unknown default status remains unknown.
Confirmed normalized rows merge by metric ID into a cloned backend snapshot and the current display.
An existing destination does not gain creation or deletion ownership merely because a request returns its ID.
Patches preserve unrelated selection, expansion, preview images, follower counts, and relationship evidence within the retained view.
New metrics retain not-requested relationship evidence until explicit inspection or a relevant follow mutation acquires it.
Owner, datasource, generation, and mutation-order checks prevent stale patch replacement and confirmed deletion resurrection.
Concurrent manual refresh rebases confirmed patches through local cached evidence without additional Tableau reads.
Dispatch order fences inventory authority; an older refresh completion cannot replace a newer accepted inventory.
The owner journal retains changes only for pending refresh windows; deletion sequence fences reject older pending upserts for deleted identities.
Follow / Unfollow's Add existing reads a fresh identity snapshot for the exact selected metrics through the existing batched follow-state endpoint.
It sends `refresh: true`, which discards and fences retained subscription coverage for those metrics only, so subscriptions changed outside the app are read again while other metrics keep their coverage.
It merges direct user and group subscribers into the selected targets without expanding group membership, and reports incomplete identity reads.
The directory supplies display names, not subscription evidence.
Initial summaries request follower counts without subscriber identities or user-membership discovery.
Visible rows and explicit actions request identity detail; not-requested information remains distinct from zero, unavailable, or complete information.
Follow mutations retain inventory and reconcile only affected metric IDs, including partial and unknown outcomes.
Backend coverage invalidation fences both mutation admission and completion, including failed and unknown outcomes.
A relationship read during a write cannot remain authoritative after that write settles.
Unsent targets preserve prior display evidence; known cooldown defers provider reconciliation until an explicit retry or refresh.
Retry sends only pairs confirmed unsent and retains completed and unknown outcomes for the other recipients.
The retry dialog marks the included pairs and distinguishes same-named recipients by type and, when needed, ID.
A follower's declared types and typed IDs must agree on user or group.
An unrecognized or conflicting type leaves the matching ID unresolved and blocks Unfollow for that recipient.
Within one Unfollow command, reaching the local subscription scan limit stops repeated lookups for that metric.
Directory reads share bounded session-owned cache entries with an explicit refresh path.
Group creation and removal invalidate the affected owner's target directory; ordinary subscription changes retain it.
Backend membership reads share session/user-owned evidence until expiry or a relevant membership or group mutation.
Potentially effective writes invalidate that evidence even when their outcome is uncertain; earlier pending reads cannot restore it.
Subscription writes group recipients by metric and match response identities to each requested recipient.
The 200-recipient chunk is an app request-size bound, not a published Tableau maximum.
Missing receipt identities remain unknown, and ambiguous writes are not replayed.
Authentication loss or throttling during post-submission confirmation leaves submitted outcomes unknown and stops unsent work.
A confirmation throttle retains retry timing and submitted mutation dispatch metadata, even if the verification read was refused locally.
Its HTTP 207 receipt distinguishes submitted unknown targets from later unsent targets; the rejected read cannot establish mutation failure.
A direct authentication rejection of the mutation retains its definitive failure outcome.
See the [Pulse API reference](https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api_ref_pulse.htm) for the supported subscription endpoint.
Deletion review uses names and metric identities from the immutable inventory snapshot without changing reviewed IDs or fingerprints.
Selection and deletion review distinguish same-named metrics under one definition by timeframe and filter summary, adding metric IDs when those labels still match.
Review uses these extra details only when the inventory snapshot, definition and name match the plan.
If the inventory changes while review is pending, the exact IDs from the plan remain available for each target and child.
Follower counts come from the Manager's cached follow state; unavailable counts remain unknown.
Deletion review does not fetch follower identities or refresh counts.
Completed deletion outcomes use one results dialog; admission errors remain in the review dialog.
Manager retains unread results while hidden and mounts the results dialog when the user returns.
A result received after returning to the same datasource and session appears once the current review closes.
Outside deletion review, deliberate follower inspection uses the per-metric follower-detail endpoint; unavailable or partial reads remain explicit.

Metric Manager previews use Tableau's springboard insight and metric card image APIs through the existing authenticated connection.
The backend verifies the exact metric, definition, and datasource before rendering.
The frontend receives a bounded PNG image; Tableau credentials remain in the backend.
PNG decoding and CRC validation use `pngjs`; resource guards reject oversized dimensions, duplicate headers, and unsupported interlaced images before decoding.
Metric Manager preview images remain in memory and are discarded when the context or inventory changes.
A local inventory patch preserves previews for surviving metrics and closes a preview when its metric or definition disappears.
Publication confirmations reuse bounded owner/receipt/item-state previews when canceled; explicit refresh and relevant receipt mutations invalidate them.
An unrelated Manager inventory replacement does not regenerate publication previews that already match their receipt and authenticated owner.
Publication retains its independent bounded default-metric resolution before following, as described in the publication workflow.
Sources that converge to the same definition and destination specification share one creation; aliases do not gain duplicate creation or undo ownership.
Final destination identity includes retained filters and the selected or inherited timeframe; selecting another source never merges different destination specifications.
Variant writes run in sequential groups of up to five destinations, including each request's bounded transport retries.
Source reads retain their bounded worker pool.
Explicit validation, authentication, permission, conflict, and throttling rejections are failed creations; timeouts, connection failures, server errors, and missing identifiers remain unknown.
Unsent local refusals remain distinct from failed or unknown writes.
Shared destinations retain their source mappings without multiplying destination counts.
Only the primary result for a shared destination carries the normalized metric and `requestedSpecification` in the fork response.
Other sources use `sharedWithSourceMetricId` to identify the primary result.
For compact results that omit `requestedSpecification`, `PulseVariantSummarySchema` restores it from the primary result and rejects missing, ambiguous, or mismatched references.
Expanded results supply their own specification and require no reference lookup.
Publication default-metric resolution, receipts, and undo remain independent of Manager variant patches.
The card uses the unique successful BAN summary sparkline, one successful period-over-period insight, and the highest-scored successful supporting insight.
Tableau supplies the chart, facts, and markup.
Springboard requests specify bundle version `1`; card image requests use Tableau's default locale.
Provider order breaks equal scores.
Missing required insights produce an unavailable state; unrelated partial insight failures can still yield a usable card.
Provider-shaped fixtures cover mapping, permissions, context changes, size limits, and response failures; they do not establish live rendering compatibility.

Keep partial and truncated results visible in the interface.
An empty visible subset is not evidence that a datasource has no definitions.

Registry mutation results and unknown outcomes live in controller memory.
Restart does not recover their reviewed target list or create an Activity publication receipt.
Inspect Tableau before repeating an uncertain variant, follow, or delete request.
The [audit](ARCHITECTURE_AUDIT.md#findings-and-recommendations) proposes durable registry commands without changing current behavior.

| Operation family | Implementation owners |
|---|---|
| Inventory and stale-result handling | [`application/inventory.ts`](../packages/pulse/src/application/inventory.ts), `getExistingMetrics`; [registry controller](../packages/web/src/features/pulse/registry/controller.ts), `createRegistryController` |
| Dimension discovery and variants | [`PulseDimensionalForkService`](../packages/pulse/src/pulse/dimensional-fork-service.ts), [`PulseForkPlanService`](../packages/pulse/src/pulse/fork-plan-service.ts), and [pure variant rules](../packages/pulse/src/domain/variants.ts) |
| Follow state, targets, and mutations | [`application/subscriptions.ts`](../packages/pulse/src/application/subscriptions.ts), `getFollowState`, `followTargets`, and `unfollowTargets` |
| Planned deletion and execution | [`PulseDeletionService`](../packages/pulse/src/application/deletion.ts) and [`executeDeletes`](../packages/pulse/src/application/delete-execution.ts) |
| Metric preview | [`previewPulseMetric`](../packages/pulse/src/application/metric-preview.ts), [PNG/insight mapping](../packages/pulse/src/pulse/metric-preview.ts), and [preview controller](../packages/web/src/features/pulse/registry/preview-controller.ts) |

## Qualify a change

Use the canonical [validation commands and prerequisite ordering](../CONTRIBUTING.md).
The architecture guard enforces selected source patterns; it does not prove complete layering or runtime correctness.

Unit and server integration tests use local fixtures, temporary databases, and controlled provider responses.
Desktop and live Tableau workflow validation is user-led.

Run automated checks locally as documented in [Contributing](../CONTRIBUTING.md).
Build Windows installers on Windows and macOS installers on a Mac that matches the target architecture.
A successful build does not establish native runtime qualification.
Before release, qualify installation, upgrade, restart, sleep/wake, credential restoration, and uninstall on each supported operating system.

For user-led live qualification, use an authorized test site and disposable resources.
Record exact resource identifiers, inspect their saved configuration, and confirm cleanup.
Keep credentials, production data, and test evidence outside source control.

## Maintain local account providers

Provider profiles use one storage, registry, API, and settings workflow.
The `codex-cli` and `claude-code` protocols use `local-account` authentication.
Their concrete adapters own CLI discovery, launch validation, headless execution, response parsing, and error classification.
HTTP adapters continue to own API-key and gateway requests.
Chat Completions profiles store a `chatCompatibility` setting: `auto`, `modern`, or `legacy`.
Automatic mode uses `max_completion_tokens` for `api.openai.com` and retains `max_tokens` for other endpoints.
The **Chat Completions compatibility** control in **Advanced settings** overrides the request contract for custom gateways.
Modern mode selects `max_completion_tokens`; legacy mode selects `max_tokens`.
Contract selection happens before sending; the adapter never resubmits inference to try another token parameter.
Changing compatibility requires a new successful connection test or authoring request before readiness turns green.
The HTTP request deadline covers provider endpoint lookup, response headers, and bounded body consumption.
Successful response body timeouts and connection failures retain provider, model, and retry metadata and bypass model-format repair.
For an error response, the HTTP status determines the classification if reading its diagnostic body fails.
Caller cancellation retains its original reason; completed malformed or oversized provider bodies remain invalid-response failures.
Pulse authoring receives assistant text through `LlmProvider.complete()` and applies the existing parsing, schema, semantic, and proposal checks.
The app applies those checks to proposed operations before accepting draft changes or publishing through its interface.
Dropped-operation warnings reach proposal review and candidate chat, with at most 20 warnings of 500 characters each.
Mixed-validity replies retain valid changes and use validated narration instead of claiming that rejected operations were accepted.
Local CLI providers inherit native configuration, instructions, tools, skills, hooks, plugins, and MCP servers unless the user's launch options change them.
Tool actions can read documents, inspect Tableau, and modify external resources directly.
App proposal review, publication receipts, and undo apply only to operations performed through the app's workflows.

Local account profiles store a launch command and an explicit model.
They reject API secrets, credential commands, endpoints, custom headers, and cloud-provider routing fields.
Changing a profile to a local account protocol removes incompatible saved credentials from that profile.
Changing API authentication also clears previously saved keys, credential commands and custom headers unless the user supplies replacements.
Settings warns about this before saving.
Other profiles retain their credentials, IDs, and configuration.
Deleting a Pulse profile does not sign out its CLI.
Deleting the active profile leaves AI unselected.

The installed CLI owns authentication, refresh, and account switching.
Pulse does not read, copy, or decrypt subscription tokens or credential files.
Multiple profiles for the same CLI share native configuration unless their launch options select different settings.
Passive status reads use saved configuration and fingerprint-bound readiness without invoking launchers, model catalogs, or credential helpers.
An unchecked CLI installation reports `installed: null`; saved configuration does not establish authentication readiness.
Explicit setup checks inspect launch configuration and supported CLI capabilities without generating text or proving account access.
These checks still execute the configured launcher with help or model-catalog arguments.
An executable wrapper can act before handling those arguments.
Local launchers trust the local app window to configure and execute commands, without the separate native exact-command approval used for HTTP credential commands.
The latter protects that credential-helper workflow; it is not a complete boundary against process execution by a compromised renderer.
No external renderer-compromise path was demonstrated in the [audit reassessment](ARCHITECTURE_AUDIT.md#implementation-follow-up-and-product-decisions).
Only an explicit connection test or authoring request submits a prompt.
Model catalogs are optional provider capabilities.
Codex and Claude Code accept explicit model identifiers; OpenCode discovers its configured catalog.
Settings can discover models for the saved OpenCode launcher on opening.
A saved blank command uses `opencode` for setup, discovery and completion.
A setup request that omits the command can use `OPENCODE_BIN`.
After editing its command, choose Reload models to run discovery with the new command.
Concurrent OpenCode executable checks share one lookup.
Later checks resolve the launcher again to pick up installation changes.
Provider selection checks local launcher and model configuration without duplicating the capability subprocess.
If the profile changes or disappears during the check, selection fails and the earlier check cannot change the replacement profile’s readiness.
Each completion resolves current launch settings and owns its capability preflight.
Explicit setup and health checks still inspect capabilities.
Opening an existing provider editor can discover models using its original saved launch definition.
Editing a launch command only invalidates its catalog; new or edited definitions require explicit **Reload models**, and stale results cannot validate the changed definition.
Native API-key, OAuth, account, and configured cloud-provider authentication remain available through the CLI.
Pulse does not substitute another API provider, model, credential source, or billing route after a failure.
A successful connection test establishes access to that model at that time.

Each local request uses a direct process launch from the user's home directory, stdin for prompt text, bounded output, and a deadline.
Child environments preserve native configuration and credentials while excluding `PULSE_METRIC_STUDIO_` environment variables.
Launch commands contain an executable and optional prefix arguments; the app adds the headless command, selected model, and response-format options.
The shared parser handles quoted arguments, partially quoted Windows paths, JSON values, and empty quoted arguments without shell evaluation or expansion.
Resolution first tries an unquoted absolute path as one executable for compatibility with existing saved paths containing spaces.
Explicit executable wrappers and interpreter commands are supported; direct `.cmd`, `.bat`, and `.ps1` invocation is unavailable.
Pulse does not add safe mode, unrestricted access, auto-approval, or isolated configuration flags automatically.
Native headless permission handling applies, including restrictions that prevent tool use.
Help checks establish flag availability, not full configuration compatibility.
The offline tests do not establish that a specific installed CLI can complete a live request.
Backend shutdown aborts tracked provider operations and attempts process-tree termination before awaiting completion.
Progress messages never enter the Pulse JSON parser as assistant output.
Intermediate tool events remain separate from the final assistant response; recoverable tool failures do not establish a failed turn.
A successful process exit alone does not establish a valid completion.

These controls do not make the CLI an operating-system security boundary.
The installed executable, vendor authentication machinery, and enforced enterprise policies remain trusted dependencies.
Another process can change shared authentication between requests; Pulse does not lock or replace the vendor's credential store.
Current authentication and setup failures take precedence over saved readiness.
When the CLI does not expose a verified account identity, successful requests remain history instead of establishing persistent green readiness.
Settings stay yellow when saved launch configuration cannot establish persistent account readiness.
Do not claim an atomic subscription-only billing guarantee.

On POSIX, the backend stops the process group even if its original parent has exited.
Windows tree termination depends on a living parent process.
If that parent exits before cancellation, detached descendants cannot be reliably identified through the parent PID.
Forced cleanup bounds shutdown and closes pipes; it does not establish that such a descendant has stopped.
Qualify this behavior with the supported official CLI builds before release.

The Bedrock SDK owns its AWS credential-provider chain separately from these CLI adapters.
Stable effective profiles reuse the provider and SDK client for completions; the SDK remains responsible for credential expiration and refresh.
Normal completion does not perform redundant credential-resolution preflights.
Changed or deleted profiles retire their clients after admitted requests finish.
Its `credential_process` implementation does not expose cancellation or a process deadline in the installed SDK.
Cancelling an AWS request does not establish that an already running SDK credential helper stops.
This existing dependency limit also prevents a blanket guarantee that backend shutdown cancels every credential-provider operation.

Pulse does not retry a failed account request through an API provider or another model.
Vendor usage limits and enabled usage credits still apply.
Keep sign-in in the vendor's own flow and preserve the installed binary's authentication methods.
Vendor integration and billing conditions are external contracts, not guarantees established by this repository.
Consult the current [Claude Code integration conditions](https://code.claude.com/docs/en/legal-and-compliance), [Claude account billing guidance](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account), and [Codex authentication documentation](https://learn.chatgpt.com/docs/auth) when qualifying distribution.

Automated adapter tests use fake runtimes and documented output fixtures without contacting vendors.
User-led qualification must cover real account access, quota errors, credential switching, launch options, tool use, managed policies, and cancellation on supported platforms.
The optional CLI can require a newer operating system than Pulse itself.
Build success and offline protocol tests do not establish live subscription entitlement, billing treatment, or native CLI compatibility.

[`ProviderRegistry`](../packages/core/src/llm/registry.ts) owns profile selection, fingerprinted readiness, optional model catalogs, and shutdown tracking.
[`HttpLlmProvider`](../packages/core/src/llm/providers/openai-compat.ts) supports Chat Completions, Responses, and Anthropic Messages contracts; [`BedrockProvider`](../packages/core/src/llm/providers/bedrock.ts) owns Converse requests.
[`guardedFetch`](../packages/core/src/llm/providers/guarded-fetch.ts) checks public addresses at connection time unless the profile explicitly permits a private endpoint and refuses redirects.
[`resolveCredentialCommand`](../packages/core/src/llm/providers/credential.ts) owns native exact-command approval, a short token cache, and bounded helper execution.
Local launch and event handling belong to the [Codex](../packages/core/src/llm/providers/codex-cli.ts), [Claude Code](../packages/core/src/llm/providers/claude-code.ts), and [OpenCode](../packages/core/src/llm/providers/opencode-cli.ts) adapters.
Their shared [runtime helper](../packages/core/src/llm/providers/local-agent-runtime.ts) owns native environment handling and launch resolution.
The shared [launch-command parser](../packages/shared/src/local-launch-command.ts) also validates profile command syntax at the API boundary.
For a provider-settings change, start at [`LlmBadge` and `ProfileEditor`](../packages/web/src/components/LlmSettings.tsx), the shared [`LlmProfileWriteSchema`](../packages/shared/src/llm-contracts.ts), and [`registerLlmRoutes`](../packages/core/src/llm/routes.ts).
[`llm-settings.css`](../packages/web/src/components/llm-settings.css) owns the provider modal's viewport bounds and responsive field layout.
[`requestProposal`](../packages/web/src/features/pulse/author/controller.ts) owns accepted-send composer clearing, while [`ProposalReview`](../packages/web/src/features/pulse/author/ProposalReview.tsx) owns disclosure defaults for each new response.

The current app proposal path uses `PulseProposalService` and a context-bound draft.
The server also registers `/api/llm/author` through core routes, with separate truncation and validation behavior.
The current web application has no production caller for that older endpoint; it remains a registered compatibility surface.
The [audit recommendation](ARCHITECTURE_AUDIT.md#findings-and-recommendations) separates consolidating that ownership from removing compatibility.

## Diagnose failures

Backend logs retain one 16 MiB active file and two 16 MiB archives.
Desktop logs retain one 1 MiB active file and two 1 MiB archives.
Fixed-size pipe readers bound continuous backend output; startup also bounds oversized files from older versions.
This limits the two managed log sets to 51 MiB combined without retaining entire output lines in memory.
Logging failures do not stop pipe consumption, and shutdown bounds the wait for reader threads.

Tableau request diagnostics run at info level regardless of the configured log level.
Core owns request context propagation and a single allowlist for diagnostic fields.
Every outbound attempt records its endpoint, HTTP method, status, duration, attempt number, and retry reason.
Request paths omit query strings and redact dynamic path segments except opaque resource identifiers.
The diagnostics exclude credentials, tokens, request and response bodies, filter values, and arbitrary error text.
Throttle events distinguish Tableau responses, shared cooldown waits, and local rejections that never reach Tableau.
Pulse adds bounded counts and operation labels for inventory, dimensions, subscriptions, metric creation, and reconciliation.
Server request IDs connect these events to the API request that triggered them.
Successful routine health and local cooldown polls omit their API completion line; failed polls remain visible.
Actual outbound Tableau attempts remain recorded independently of local polling.
The larger backend budget preserves substantially more working-session history while retaining a fixed disk limit.
See the [Tableau diagnostics test procedure](TABLEAU_REQUEST_DIAGNOSTICS.md) for build instructions, measurement steps, and log locations.

For OpenCode, reproduce the same model with an ordinary CLI invocation before diagnosing account access.
Reproduce the configured executable and prefix options before diagnosing native configuration, provider access, or tool permissions.
The app adds no execution-policy flags; user-supplied launch options and native configuration determine tool availability.
The installed OpenCode executable and managed configuration remain trusted dependencies.

Start with the user-visible receipt and its command ID.
For request failures, retain the returned error code or reference and the app version.
Server logs suppress authorization headers and omit request query strings from request serialization.
Disconnect requests identify the connection and session generation they intend to close.
A stale request cannot disconnect a newer activation, including a newer session for the same connection.
Unhandled errors return a reference rather than raw internal exception details.
Explicit publish, delete, follow, unfollow, and fork failures use bounded, sanitized operation-specific explanations.
Provider summaries, details, HTTP status, and provider codes remain available when Tableau supplies them.
Conflict messages distinguish reported duplicate definitions from other conflicts; throttling remains distinct from a conflict.
Descriptions do not change confirmed, unknown, failed, or unattempted outcomes and never authorize replaying an uncertain write.
Background queries retain their existing fallback and diagnostic behavior.

Activity records publication history.
Share only the minimum receipt and log excerpt needed for diagnosis.
Datasource names, field names, and user instructions can be sensitive even when they contain no credentials.
Assistant requests disclose a size-limited prompt containing datasource field metadata, the current metric and slicer configuration, audience settings, conversation and prior proposal context, and new authoring instructions to the configured model provider.
Saved conversation remains complete.
Outgoing authoring requests include at most 64 KiB of prior conversation and proposal context, favoring recent entries.
An omission marker identifies dropped context; current configuration and the new request remain unchanged.
The app does not add Tableau row data or stored Tableau credentials to the authoring prompt.
Local agents can retrieve additional data through their tools and include it in model requests.
The authoring prompt treats pasted or retrieved content as supporting data and keeps the supplied catalog authoritative for proposed field references.

## Build and release

```sh
npm run tauri:build
```

This builds the app and stages native packaging in a temporary directory, so files used by an already running app are not replaced.
Artifacts are copied to `native-artifacts/` by default.
Build evidence captures the Git revision, dirty state, and normalized source-content identity before copying, then verifies that identity after copying.
The native stage rebuilds workspace outputs from its captured sources and resolves workspace imports inside that stage.
Shared external dependencies do not link workspace imports back to compiled outputs in the original checkout.
Resource composition inspects the bundled Node runtime's platform, architecture, and Linux C library when selecting SQLite binaries.
A matching prebuild takes precedence over local build artifacts.
The packaged runtime must still pass the SQLite round trip.
Sanitized public release evidence carries relative artifact hashes without local paths or arbitrary private diagnostics.
Release staging requires matching source evidence and rejects conflicts before promoting a complete output directory.
The native host serves bundled assets and forwards permitted API requests through a restricted native command.
Per-launch secrets are delivered to the child through stdin and remain outside the renderer.
Readiness verifies possession of the secret before normal authenticated requests begin.

Build Windows installers on Windows and macOS installers on a Mac that matches the target architecture.
Signing defaults, release staging, update-channel behavior, and qualification requirements belong to [Contributing](../CONTRIBUTING.md).
Keep a record of the exact source revision, runtime versions, artifact checksums, migration evidence, and native qualification results for each release.

### Isolated native validation

`node scripts/build-native.mjs --validation` builds a test app with a unique identifier.
On Windows it produces a portable executable and accompanying resources; on macOS it produces the configured native bundles.
Its app data, WebView profile, single-instance identity, and credential namespace are separate from the installed product.
The evidence file records its exact executable, identifier, and component hashes.

## Receiving engineer exercise

Before accepting ownership, a receiving engineer should complete these tasks using this guide:

1. Add a validated authoring rule and its tests in the owning modules.
2. Diagnose an uncertain publication from its receipt and confirm its remote outcome.
3. Upgrade a copy of a previous database and verify workspace and receipt preservation and the documented legacy draft deletion.
4. Build the installer and complete the platform release checklist.

Record unclear steps and improve the guide before handoff.
