import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { api } from "../../../api/client";
import { tableauConnectionsApi, type ConnectionSummary } from "../../../tableau-connections-api";
import { useNotices } from "../shell/notifications";
import { deferred, session } from "../testing/fixtures";
import { ConnectCard } from "./Connect";
import { useConnection } from "./controller";

async function openConnections(t: TestContext, restore?: () => Promise<void>, additional: ConnectionSummary[] = []) {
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
  let connections = [saved, { ...saved, id: "other", label: "Other", isActive: false }, ...additional];
  t.mock.method(tableauConnectionsApi, "listCredentialRetirements", async () => []);
  t.mock.method(tableauConnectionsApi, "list", async () => connections);
  t.mock.method(tableauConnectionsApi, "delete", async (id: string) => {
    if (id === saved.id) active = false;
    connections = connections.filter((item) => item.id !== id);
    return { ok: true, credentialDisposition: "database" };
  });
  t.mock.method(api, "status", async (options?: { restore?: boolean }) => {
    if (options?.restore !== false && connections.some((item) => item.isActive)) {
      await restore?.();
      active = true;
    }
    return active ? { connected: true, session } : { connected: false };
  });
  t.mock.method(api, "disconnect", async () => { active = false; return { ok: true }; });
  const sources = [{ luid: "one", name: "Sales", projectName: "" }];
  t.mock.method(api, "datasources", async () => ({ datasources: sources }));

  const startup = useConnection.getState().init();
  await act(async () => { view = create(<ConnectCard />); });
  const button = (label: string) => view.root.find((node) => node.type === "button" && node.children.includes(label));
  const options = () => view.root.findAllByType("option").map((node) => node.props.value);
  async function remove(target: string) {
    if (view.root.findByType("fieldset").props.disabled) return false;
    act(() => view.root.findByType("select").props.onChange({ target: { value: target } }));
    act(() => button("Delete saved connection...").props.onClick());
    await act(async () => { button("Confirm delete").props.onClick(); });
    return true;
  }
  return { view, startup, sources, active: () => active, options, button, remove };
}

test("identical saved connections have distinct choices and matching removal prompts", async (t) => {
  const first: ConnectionSummary = {
    id: "12345678-aaaa-4000-8000-000000000001",
    label: "https://tableau.example / example-site", isActive: false,
    serverUrl: session.serverUrl, siteContentUrl: session.siteContentUrl,
    patName: "shared-pat", storageKind: "os", credentialRef: "private-ref-one",
  };
  const second = { ...first, id: "12345678-bbbb-4000-8000-000000000002", credentialRef: "private-ref-two" };
  const fallback: ConnectionSummary = {
    ...first, id: "87654321-cccc-4000-8000-000000000003", storageKind: "encrypted", credentialRef: null,
  };
  const custom = { ...first, id: "custom", label: `#87654321 - ${fallback.label}` };
  const card = await openConnections(t, undefined, [first, second, fallback, custom]);
  await card.startup;
  const root = card.view.root;
  const labels = root.findAllByType("option").map((option) => option.children.join(""));
  assert.deepEqual(labels.slice(0, 3), ["New connection", "Current (active)", "Other"]);
  assert.equal(labels.at(-1), custom.label);
  assert.equal(new Set(labels).size, labels.length);
  for (const connection of [first, second, fallback]) {
    const label = labels[card.options().indexOf(connection.id)];
    assert.ok(label.includes(connection.label));
    assert.ok(label.includes(connection.id.slice(0, 10)));
    assert.ok(!label.includes(connection.id));
    assert.doesNotMatch(label, /private-ref|shared-pat/);
    act(() => root.findByType("select").props.onChange({ target: { value: connection.id } }));
    assert.equal(root.findAllByProps({ role: "alert" }).length, 0);
    act(() => card.button("Delete saved connection...").props.onClick());
    const prompt = root.findByProps({ role: "alert" }).children.join("");
    assert.ok(prompt.includes(label));
    assert.doesNotMatch(prompt, /private-ref|shared-pat/);
  }
  await act(async () => { card.button("Confirm delete").props.onClick(); });
  assert.deepEqual(card.options(), ["", session.connectionId, "other", first.id, second.id, custom.id]);
  act(() => root.findByType("select").props.onChange({ target: { value: second.id } }));
  act(() => card.button("Delete saved connection...").props.onClick());
  await act(async () => { card.button("Keep OS credential").props.onClick(); });
  assert.deepEqual(card.options(), ["", session.connectionId, "other", first.id, custom.id]);
  assert.equal(root.findByProps({ value: first.id }).children.join(""), first.label);
});

for (const name of ["New connection", "New  connection"]) {
  test(`a profile named “${name}” stays distinct even when its full ID label is taken`, async (t) => {
    const saved: ConnectionSummary = {
      id: "12345678", label: name, isActive: false,
      serverUrl: session.serverUrl, siteContentUrl: session.siteContentUrl,
      patName: "shared-pat", storageKind: "encrypted", credentialRef: null,
    };
    const taken = { ...saved, id: "plain", label: "#12345678 - New connection" };
    const suffix = { ...saved, id: "suffix", label: `${taken.label} (2)` };
    const card = await openConnections(t, undefined, [saved, taken, suffix]);
    await card.startup;
    const root = card.view.root;
    const labels = root.findAllByType("option").map((option) => option.children.join(""));
    assert.equal(labels[0], "New connection");
    assert.deepEqual(labels.slice(-2), [taken.label, suffix.label]);
    assert.equal(new Set(labels).size, labels.length);
    const label = labels[card.options().indexOf(saved.id)];
    assert.ok(label.includes(saved.id));
    act(() => root.findByType("select").props.onChange({ target: { value: saved.id } }));
    act(() => card.button("Delete saved connection...").props.onClick());
    assert.ok(root.findByProps({ role: "alert" }).children.join("").includes(`“${label}”`));
    await act(async () => { card.button("Confirm delete").props.onClick(); });
    assert.deepEqual(card.options(), ["", session.connectionId, "other", taken.id, suffix.id]);
  });
}

for (const { name, disconnect, target, connected } of [
  { name: "deleting another saved connection preserves Disconnect", disconnect: true, target: "other", connected: false },
  { name: "deleting another saved connection preserves the session", disconnect: false, target: "other", connected: true },
  { name: "deleting the current connection clears the session", disconnect: false, target: session.connectionId, connected: false },
]) {
  test(name, async (t) => {
    const card = await openConnections(t);
    await card.startup;
    assert.deepEqual(useConnection.getState().datasources, card.sources);
    if (disconnect) await act(() => useConnection.getState().disconnect());
    assert.equal(card.active(), !disconnect);

    assert.equal(await card.remove(target), true);
    assert.deepEqual(card.options(), ["", target === session.connectionId ? "other" : session.connectionId]);
    assert.equal(card.view.root.findAllByProps({ role: "alert" }).length, 0);
    assert.equal(card.active(), connected);
    assert.deepEqual(useConnection.getState().session, connected ? session : null);
    assert.deepEqual(useConnection.getState().datasources, connected ? card.sources : []);
  });
}

test("deleting another profile keeps the active owner's choices when reloading fails", async (t) => {
  const card = await openConnections(t);
  await card.startup;
  const refresh = deferred<never>();
  t.mock.method(api, "datasources", () => refresh.promise, { times: 1 });
  await card.remove("other");
  const pending = useConnection.getState();
  await act(async () => { refresh.reject(new Error("Reload failed")); });

  assert.deepEqual(card.options(), ["", session.connectionId]);
  assert.equal(pending.loadingDatasources, true);
  assert.deepEqual(pending.datasources, card.sources);
  assert.deepEqual(useConnection.getState().session, session);
  assert.deepEqual(useConnection.getState().datasources, card.sources);
  assert.deepEqual(card.view.root.findByProps({ role: "alert" }).children, ["Reload failed"]);
});

for (const phase of ["startup", "retry"]) {
  for (const succeeds of [true, false]) {
    test(`saved connection deletion waits until ${phase} restore ${succeeds ? "succeeds" : "fails"}`, async (t) => {
      const pending = deferred<void>();
      let attempts = 0;
      const card = await openConnections(t, async () => {
        if (++attempts === 1 && phase === "retry") throw new Error("Initial status unavailable");
        await pending.promise;
      });
      let status = card.startup;
      if (phase === "retry") {
        await status;
        assert.deepEqual(card.view.root.findByProps({ role: "alert" }).children, ["Initial status unavailable"]);
        act(() => { status = useConnection.getState().init(); });
      }
      assert.deepEqual(card.options(), ["", session.connectionId, "other"]);
      const removedEarly = await card.remove("other");
      assert.equal(useConnection.getState().startAction(), false);
      await act(async () => {
        if (succeeds) pending.resolve();
        else pending.reject(new Error("Status unavailable"));
        await status;
      });

      assert.equal(card.active(), succeeds);
      assert.deepEqual(useConnection.getState().session, succeeds ? session : null);
      assert.deepEqual(useConnection.getState().datasources, succeeds ? card.sources : []);
      if (!succeeds) assert.deepEqual(card.view.root.findByProps({ role: "alert" }).children, ["Status unavailable"]);
      assert.equal(removedEarly, false);
      assert.equal(await card.remove("other"), true);
      assert.deepEqual(card.options(), ["", session.connectionId]);
      assert.deepEqual(useConnection.getState().session, succeeds ? session : null);
    });
  }
}

for (const failure of ["list", "status"]) {
  test(`confirmed removal clears the session before a failed ${failure} refresh`, async (t) => {
    const card = await openConnections(t);
    await card.startup;
    const refresh = deferred<never>();
    if (failure === "list") t.mock.method(tableauConnectionsApi, "list", () => refresh.promise, { times: 1 });
    else t.mock.method(api, "status", () => refresh.promise, { times: 1 });

    await card.remove(session.connectionId);
    const pending = useConnection.getState();
    const options = card.options();
    const notice = useNotices.getState().notice;
    await act(async () => { refresh.reject(new Error("Refresh unavailable")); });

    assert.equal(card.active(), false);
    assert.equal(pending.session, null);
    assert.deepEqual(pending.datasources, []);
    assert.deepEqual(options, ["", "other"]);
    assert.match(notice?.message ?? "", /Saved connection removed/);
    assert.equal(useConnection.getState().session, null);
    assert.equal(useConnection.getState().connecting, false);
    assert.deepEqual(card.options(), ["", "other"]);
    assert.match(card.view.root.findByProps({ role: "alert" }).children.join(""), /Refresh unavailable/);
    if (failure === "status") {
      assert.equal(useConnection.getState().reachable, false);
      await act(() => useConnection.getState().init());
      assert.equal(useConnection.getState().reachable, true);
      assert.equal(useConnection.getState().session, null);
      assert.equal(card.view.root.findAllByProps({ role: "alert" }).length, 0);
    }
  });
}

test("a rejected removal retains the active profile and can be retried", async (t) => {
  const card = await openConnections(t);
  await card.startup;
  t.mock.method(tableauConnectionsApi, "delete", async () => { throw new Error("Removal rejected"); }, { times: 1 });
  await card.remove(session.connectionId);
  assert.equal(card.active(), true);
  assert.deepEqual(useConnection.getState().session, session);
  assert.deepEqual(useConnection.getState().datasources, card.sources);
  assert.equal(useNotices.getState().notice, null);
  assert.deepEqual(card.options(), ["", session.connectionId, "other"]);
  assert.deepEqual(card.view.root.findByProps({ className: "connect-error full" }).children, ["Removal rejected"]);
  await act(async () => {
    card.view.root.find((node) => node.type === "button" && node.children.includes("Confirm delete")).props.onClick();
  });
  assert.equal(card.active(), false);
  assert.equal(useConnection.getState().session, null);
  assert.deepEqual(card.options(), ["", "other"]);
  assert.match(useNotices.getState().notice?.message ?? "", /Saved connection removed/);
});

for (const phase of ["deletion", "status refresh"]) {
  test(`a late ${phase} result preserves the newer session`, async (t) => {
    const card = await openConnections(t);
    await card.startup;
    const pending = deferred<void>();
    if (phase === "deletion") t.mock.method(tableauConnectionsApi, "delete", async () => {
      await pending.promise;
      return { ok: true, credentialDisposition: "database" };
    });
    else t.mock.method(api, "status", async () => {
      await pending.promise;
      throw new Error("Old status unavailable");
    });

    await card.remove(session.connectionId);
    const newer = { ...session, sessionGeneration: 2 };
    await act(async () => {
      await useConnection.getState().connected(newer, newer.connectionId);
      pending.resolve();
    });
    assert.deepEqual(useConnection.getState().session, newer);
    assert.deepEqual(useConnection.getState().datasources, card.sources);
    assert.equal(useConnection.getState().reachable, true);
    assert.equal(card.view.root.findAllByProps({ role: "alert" }).length, 0);
  });
}
