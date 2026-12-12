import { closeDb, config } from "@pulse-metric-studio/core";
import { emptyPulseDocument, type PulseDraftRecord } from "@pulse-metric-studio/shared";
import Fastify from "fastify";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerPulseWorkflowRoutes } from "./workflow-routes.js";

test("draft writes commit only records that fit the desktop response limit", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-draft-size-"));
  config.dataDir = directory;
  config.dbPath = path.join(directory, "test.db");
  const limit = 16 * 1024 * 1024;
  const app = Fastify({ bodyLimit: limit });
  t.after(async () => {
    await app.close();
    closeDb();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  registerPulseWorkflowRoutes(app);
  const url = "/api/pulse/drafts";
  const context = {
    connectionId: "connection",
    serverUrl: "https://example.test",
    siteId: "site",
    datasourceLuid: "ds1",
  };
  const datasourceName = "Orders";
  const created = await app.inject({ method: "POST", url, payload: { context, datasourceName } });
  assert.equal(created.statusCode, 200);
  const draft = created.json<PulseDraftRecord>();
  const detail = `${url}/${draft.id}`;
  const document = emptyPulseDocument();
  // Keep each message valid while putting the returned record one UTF-8 byte over.
  const padding = { role: "user" as const, content: "", ts: 0 };
  document.chat.push(padding);
  for (let ts = 1; ts < 16; ts++)
    document.chat.push({ role: "user", content: "é".repeat(512 * 1024), ts });
  padding.content = "x".repeat(limit + 1 - Buffer.byteLength(JSON.stringify({ ...draft, document })));

  const save = { expectedRevision: draft.revision, document };
  assert.ok(Buffer.byteLength(JSON.stringify(save)) < limit);
  const rejected = await app.inject({ method: "PUT", url: detail, payload: save });
  assert.equal(rejected.statusCode, 413);
  assert.equal(rejected.json().code, "draft_too_large");
  assert.deepEqual((await app.inject(detail)).json(), draft);

  const create = { context: { ...context, datasourceLuid: "ds2" }, datasourceName, document };
  assert.ok(Buffer.byteLength(JSON.stringify(create)) < limit);
  const refused = await app.inject({ method: "POST", url, payload: create });
  assert.equal(refused.statusCode, 413);
  assert.equal(refused.json().code, "draft_too_large");
  assert.equal((await app.inject(url)).json().total, 1);

  padding.content = padding.content.slice(1);
  const saved = await app.inject({ method: "PUT", url: detail, payload: save });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().revision, draft.revision + 1);
  assert.equal(saved.rawPayload.length, limit);
  const reopened = await app.inject(detail);
  assert.equal(reopened.statusCode, 200);
  assert.ok(reopened.rawPayload.equals(saved.rawPayload));
});
