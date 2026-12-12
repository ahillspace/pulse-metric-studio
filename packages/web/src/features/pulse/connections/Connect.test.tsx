import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { api } from "../../../api/client";
import { tableauConnectionsApi, type ConnectionSummary } from "../../../tableau-connections-api";
import { useNotices } from "../shell/notifications";
import { session } from "../testing/fixtures";
import { ConnectCard } from "./Connect";
import { useConnection } from "./controller";

for (const { name, disconnect, target, connected } of [
  { name: "deleting another saved connection preserves Disconnect", disconnect: true, target: "other", connected: false },
  { name: "deleting another saved connection preserves the session", disconnect: false, target: "other", connected: true },
  { name: "deleting the current connection clears the session", disconnect: false, target: session.connectionId, connected: false },
]) {
  test(name, async (t) => {
    const original = useConnection.getState();
    const notices = useNotices.getState();
    let view!: ReactTestRenderer;
    t.after(() => {
      act(() => view?.unmount());
      useConnection.setState(original, true);
      useNotices.setState(notices, true);
    });

    const saved: ConnectionSummary = {
      id: session.connectionId, label: "Current", isActive: true,
      serverUrl: session.serverUrl, siteContentUrl: session.siteContentUrl,
      patName: "Current", storageKind: "encrypted", credentialRef: null,
    };
    let active = false;
    let connections = [saved, { ...saved, id: "other", label: "Other", isActive: false }];
    t.mock.method(tableauConnectionsApi, "listCredentialRetirements", async () => []);
    t.mock.method(tableauConnectionsApi, "list", async () => connections);
    t.mock.method(tableauConnectionsApi, "delete", async (id: string) => {
      if (id === saved.id) active = false;
      connections = connections.filter((item) => item.id !== id);
      return { ok: true, credentialDisposition: "database" };
    });
    t.mock.method(api, "status", async (options?: { restore?: boolean }) => {
      if (options?.restore !== false && connections.some((item) => item.isActive)) active = true;
      return active ? { connected: true, session } : { connected: false };
    });
    t.mock.method(api, "disconnect", async () => { active = false; return { ok: true }; });
    const sources = [{ luid: "one", name: "Sales", projectName: "" }];
    t.mock.method(api, "datasources", async () => ({ datasources: sources }));

    await useConnection.getState().init();
    assert.deepEqual(useConnection.getState().datasources, sources);
    await act(async () => { view = create(<ConnectCard />); });
    if (disconnect) await act(() => useConnection.getState().disconnect());
    assert.equal(active, !disconnect);

    const button = (label: string) => view.root.find((node) => node.type === "button" && node.children.includes(label));
    act(() => view.root.findByType("select").props.onChange({ target: { value: target } }));
    act(() => button("Delete saved connection...").props.onClick());
    await act(async () => { button("Confirm delete").props.onClick(); });

    assert.deepEqual(view.root.findAllByType("option").map((node) => node.props.value), ["", target === saved.id ? "other" : saved.id]);
    assert.equal(view.root.findAllByProps({ role: "alert" }).length, 0);
    assert.equal(active, connected);
    assert.deepEqual(useConnection.getState().session, connected ? session : null);
    assert.deepEqual(useConnection.getState().datasources, connected ? sources : []);
  });
}
