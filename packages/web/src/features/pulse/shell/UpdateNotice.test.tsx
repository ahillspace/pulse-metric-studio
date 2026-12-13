import assert from 'node:assert/strict';
import React from 'react';
import { test, type TestContext } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';
import type { UpdateEvents, UpdateStatus } from '../../../desktop-updates';
import { Modal } from '../components/ui';
import { UpdateButton, UpdateDialog, UpdateNotice } from './UpdateNotice';

const status = { currentVersion: '0.1.2', availableVersion: '0.1.3', lastError: null };

test('there is no update button until an update is found', () => {
  const events: UpdateEvents = { native: () => true, listen: async () => () => {}, status: async () => status, apply: async () => {} };
  assert.equal(renderToStaticMarkup(<UpdateNotice events={events} />), '');
});

test('the rail button names the version it installs', () => {
  const html = renderToStaticMarkup(<UpdateButton version="0.1.3" onClick={() => {}} />);
  assert.match(html, /<span>Update to 0\.1\.3<\/span>/);
  assert.match(html, /aria-label="Update Pulse Metric Studio to version 0.1.3"/);
});

function dialogFixture(t: TestContext, initialStatus: UpdateStatus) {
  let view!: ReturnType<typeof create>;
  let emit!: Parameters<UpdateEvents['listen']>[0];
  const events: UpdateEvents = {
    native: () => true,
    listen: async (next) => { emit = next; return () => {}; },
    status: async () => initialStatus,
    apply: async () => assert.fail('the update must be explicitly requested'),
  };
  const observers = new Set<() => void>();
  const timers: (() => void)[] = [];
  const doc = Object.assign(new EventTarget(), {
    activeElement: null as object | null,
    querySelector: () => view.root.findAllByProps({ role: 'dialog' })[0] ?? null,
  });
  class Dialog {
    querySelector() { return null; }
    focus() { doc.activeElement = this; }
  }
  const globals = {
    document: doc, HTMLElement: Dialog,
    window: { setTimeout: (callback: () => void) => timers.push(callback) },
    MutationObserver: class {
      constructor(private callback: () => void) {}
      observe() { observers.add(this.callback); }
      disconnect() { observers.delete(this.callback); }
    },
  };
  t.after(() => { if (view) act(() => view.unmount()); });
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const flush = () => {
    act(() => observers.forEach((notify) => notify()));
    timers.splice(0).forEach((run) => run());
  };
  const escape = () => act(() => { doc.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })); });
  const render = async (element: React.ReactElement) => {
    await act(async () => { view = create(element, { createNodeMock: () => new Dialog() }); });
    flush();
    return view;
  };
  return { doc, observers, render, flush, escape, events, emit: (next: UpdateStatus) => emit(next) };
}

test('a previous installer failure is visible before a release check finds an update', async (t) => {
  const failed = { ...status, availableVersion: null, lastError: 'Could not download checksums.txt.' };
  const { render, escape, flush, events, emit } = dialogFixture(t, failed);
  const view = await render(<UpdateNotice events={events} />);
  assert.equal(view.root.findByType(Modal).props.title, 'The last update did not finish');
  assert.deepEqual(view.root.findByProps({ role: 'alert' }).children, [failed.lastError]);
  assert.deepEqual(view.root.findAllByType('button').map((button) => button.children.join('')), ['Close']);

  escape();
  act(() => emit({ ...failed }));
  flush();
  assert.equal(view.root.findAllByType(Modal).length, 0);
  act(() => emit({ ...failed, availableVersion: status.availableVersion }));
  flush();
  assert.equal(view.root.findByType(Modal).props.title, 'Update available');
  assert.equal(view.root.findByType(UpdateButton).props.version, status.availableVersion);
});

for (const previousVersion of [null, status.availableVersion]) test(`a new version waits for the variant editor${previousVersion ? ' after an offer is withdrawn' : ''}`, async (t) => {
  const { doc, observers, render, flush, escape, events, emit } = dialogFixture(t, { ...status, availableVersion: previousVersion });
  function Workspace() {
    const [editing, setEditing] = React.useState(false);
    return <>
      <UpdateNotice events={events} />
      <button onClick={() => setEditing(true)}>Create variants</button>
      {editing && <Modal title="Create variants" className="pulse-variant-dialog" onClose={() => setEditing(false)}>Timeframe</Modal>}
    </>;
  }
  const view = await render(<Workspace />);
  if (previousVersion) {
    assert.equal(view.root.findByType(UpdateDialog).props.status.availableVersion, previousVersion);
    act(() => emit({ ...status, availableVersion: null }));
    flush();
    assert.equal(view.root.findAllByType(Modal).length, 0);
  }
  act(() => view.root.findByType('button').props.onClick());
  flush();
  const variantFocus = doc.activeElement;
  assert.ok(variantFocus);

  const next = { ...status, availableVersion: '0.1.4' };
  act(() => emit(next));
  flush();
  assert.equal(doc.activeElement, variantFocus, 'an update behind the variant editor must not take focus');
  assert.equal(view.root.findByType(Modal).props.title, 'Create variants');
  escape();
  flush();
  assert.equal(view.root.findByType(Modal).props.title, 'Update available');
  assert.equal(view.root.findByType(UpdateDialog).props.status.availableVersion, next.availableVersion);
  assert.notEqual(doc.activeElement, variantFocus);
  assert.equal(observers.size, 0);
  escape();
  act(() => emit({ ...next }));
  flush();
  assert.equal(view.root.findAllByType(Modal).length, 0);
  assert.equal(view.root.findByType(UpdateButton).props.version, next.availableVersion);
  act(() => view.root.findByType(UpdateButton).props.onClick());
  assert.equal(view.root.findByType(UpdateDialog).props.status.availableVersion, next.availableVersion);
});

test('the prompt explains the update and reports why the last one did not finish', () => {
  const props = { status, applying: false, error: null, onLater: () => {}, onUpdate: () => {} };
  const html = renderToStaticMarkup(<UpdateDialog {...props} />);
  assert.match(html, /Pulse Metric Studio 0\.1\.3 is available\. You have 0\.1\.2\./);
  assert.match(html, />Update now</);
  assert.doesNotMatch(html, /did not finish/);

  const failed = renderToStaticMarkup(<UpdateDialog {...props} status={{ ...status, lastError: 'Could not download checksums.txt.' }} />);
  assert.match(failed, /The last update did not finish: Could not download checksums\.txt\./);

  const applying = renderToStaticMarkup(<UpdateDialog {...props} applying />);
  assert.match(applying, /Closing\.\.\./);
  assert.equal((applying.match(/disabled=""/g) ?? []).length, 2);
});
