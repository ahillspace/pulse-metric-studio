import assert from "node:assert/strict";
import test from "node:test";
import { useTestBrowserSession } from "../../../testing/browser-session";
import { pulseApi } from "./client";
import { receipt } from "../testing/fixtures";

useTestBrowserSession();

for (const kind of ["undo", "group_delete"] as const) {
  test(`an expired ${kind} job returns the stored per-effect evidence without another write`, async (t) => {
    const saved = receipt();
    saved.items[0].undoStatus = "unknown";
    saved.follow.group = { status: "created", id: "group", deletion: { status: "unknown" } };
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
      const path = new URL(input, "http://localhost").pathname;
      const method = init?.method ?? "GET";
      requests.push(`${method} ${path}`);
      if (method === "POST") return Response.json({ job: {
        id: "job", kind, state: "running", total: 1, completed: 0, throttled: true, retryAt: 5000, serverTime: 1, stopReason: null,
      } }, { status: 202 });
      if (path === "/api/pulse/jobs/job") return Response.json({ code: "job_not_found", message: "This batch expired." }, { status: 404 });
      return Response.json(saved);
    });
    const result = kind === "undo" ? await pulseApi.undo(saved.id) : await pulseApi.deletePublicationGroup(saved.id, "group");
    assert.deepEqual(requests, [
      `POST /api/pulse/receipts/${saved.id}/${kind === "undo" ? "undo" : "delete-group"}`,
      "GET /api/pulse/jobs/job", `GET /api/pulse/receipts/${saved.id}`,
    ]);
    assert.equal(result.items[0].undoStatus, "unknown");
    assert.equal(result.follow.group.deletion?.status, "unknown");
  });
}
