import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';
import { LlmProfileWriteSchema, type LlmProfilePublic } from '@pulse-metric-studio/shared';
import { LlmBadge, ProfileEditor } from './LlmSettings';
import { useTestBrowserSession } from '../../test/browser-session';

useTestBrowserSession();

const gateway: LlmProfilePublic = {
  id: 'openai', label: 'Gateway', protocol: 'openai-chat', baseUrl: 'https://gateway.example.test/v1',
  model: 'model', authMode: 'bearer', hasSecret: true, hasCredentialCommand: true, credentialCommandHint: 'mint',
  headers: { 'x-route': '[configured]' }, region: '', awsProfile: '', command: '', allowPrivateNetwork: false, source: 'saved',
};

async function openSettings(t: TestContext, respond: (url: string, init: RequestInit) => Response) {
  const globals = ['window', 'document', 'HTMLElement'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: class {} });
  let view!: ReturnType<typeof create>;
  t.after(() => {
    act(() => view?.unmount());
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) =>
    url === '/api/llm/status' ? Response.json({ active: '', providers: {} }) : respond(url, init));
  await act(async () => { view = create(<LlmBadge />); });
  await act(async () => { view.root.findByProps({ className: 'linkish llm-settings-button' }).props.onClick(); });
  return view.root;
}

test('changing authentication warns about saved values and stops offering to keep them', async t => {
  const writes: Record<string, unknown>[] = [];
  const root = await openSettings(t, (url, init) => {
    if (init.method === 'PUT') writes.push(JSON.parse(String(init.body)));
    return Response.json(url === '/api/llm/profiles' ? { profiles: [gateway] } : gateway);
  });
  const render = () => renderToStaticMarkup(<ProfileEditor {...root.findByType(ProfileEditor).props as Parameters<typeof ProfileEditor>[0]} />);
  const changeAuth = (value: string) => act(() => {
    root.findAllByType('select').find(control => ['bearer', 'x-api-key'].includes(control.props.value))!.props.onChange({ target: { value } });
  });
  function checkSaved() {
    const saved = render();
    assert.match(saved, /Leave the field blank to keep it/);
    assert.match(saved, /Saved \(mint\)/);
    assert.match(saved, /\[configured\]/);
    assert.doesNotMatch(saved, /role="alert"/);
  }
  checkSaved();
  changeAuth('x-api-key');
  const changed = render();
  assert.doesNotMatch(changed, /blank to keep|Saved \(mint\)|using the credential command|\[configured\]|Clear the saved|Clear all saved/);
  assert.match(changed, /role="alert"[^>]*>[^<]*saved key[^<]*credential command[^<]*custom headers/i);
  changeAuth('bearer');
  checkSaved();
  changeAuth('x-api-key');
  act(() => root.findByProps({ type: 'password' }).props.onChange({ target: { value: 'replacement' } }));
  await act(async () => { root.findAllByType('button').find(button => button.children.includes('Save profile'))!.props.onClick(); });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].createOnly, false);
  assert.equal(writes[0].authMode, 'x-api-key');
  assert.equal(writes[0].secret, 'replacement');
  assert.equal(writes[0].clearSecret, false);
  assert.equal(writes[0].credentialCommand, undefined);
  assert.equal(writes[0].headers, undefined);
});

function addOpenAI(root: ReturnType<typeof create>['root']) {
  act(() => { root.findAllByType('button').find(button => button.children.includes('Add provider'))!.props.onClick(); });
  act(() => { root.findAllByProps({ className: 'llm-choice' }).find(option => option.findByType('strong').children.includes('OpenAI-compatible API'))!.props.onClick(); });
  act(() => root.findByProps({ placeholder: 'Provider model ID' }).props.onChange({ target: { value: 'model' } }));
  return {
    id: () => root.findByProps({ placeholder: 'company-gateway' }),
    save: () => root.findAllByType('button').find(button => button.children.includes('Save profile'))!,
  };
}

test('Add provider rejects an existing profile ID even with surrounding spaces', async t => {
  const root = await openSettings(t, () => Response.json({ profiles: [gateway] }));
  const { id, save } = addOpenAI(root);
  assert.equal(id().props.value, 'openai-2');
  assert.equal(save().props.disabled, false);
  act(() => id().props.onChange({ target: { value: ' openai ' } }));
  assert.equal(save().props.disabled, true);
  assert.match(root.findByProps({ role: 'alert' }).children.join(''), /already.*ID/i);
  act(() => id().props.onChange({ target: { value: 'new-id' } }));
  assert.equal(save().props.disabled, false);
});

test('Add provider submits a create-only write after a failed list and keeps the draft editable on conflict', async t => {
  const writes: { url: string; createOnly: boolean }[] = [];
  let reads = 0;
  const root = await openSettings(t, (url, init) => {
    if (init.method === 'PUT') {
      writes.push({ url, createOnly: JSON.parse(String(init.body)).createOnly });
      if (url === '/api/llm/profiles/openai') return Response.json({ error: 'A provider already uses this ID.' }, { status: 409 });
      return Response.json({ ...gateway, id: 'unique' });
    }
    reads++;
    return Response.json({ message: 'Profiles unavailable.' }, { status: 503 });
  });
  const { id, save } = addOpenAI(root);
  assert.equal(id().props.value, 'openai');
  const initialReads = reads;
  await act(async () => { save().props.onClick(); });
  assert.equal(reads, initialReads);
  assert.deepEqual(writes, [{ url: '/api/llm/profiles/openai', createOnly: true }]);
  assert.match(root.findByProps({ role: 'status' }).children.join(''), /already.*ID/i);
  assert.equal(id().props.disabled, false);
  assert.equal(root.findByProps({ placeholder: 'Provider model ID' }).props.value, 'model');
  act(() => id().props.onChange({ target: { value: ' unique ' } }));
  await act(async () => { save().props.onClick(); });
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { url: '/api/llm/profiles/unique', createOnly: true });
  assert.equal(reads, initialReads + 1, 'refresh the list only after saving');
  assert.equal(id().props.disabled, true);
});

test('reopening settings keeps an edited OpenCode command idle until Reload models', async t => {
  const profile: LlmProfilePublic = {
    ...gateway, id: 'opencode', label: 'OpenCode', protocol: 'opencode', authMode: 'none', command: 'opencode',
    baseUrl: '', headers: {}, hasSecret: false, hasCredentialCommand: false, credentialCommandHint: null,
  };
  const commands: string[] = [];
  const root = await openSettings(t, (url, init) => {
    if (url === '/api/llm/profiles') return Response.json({ profiles: [profile] });
    assert.equal(url, '/api/llm/setup/opencode/models');
    assert.equal(init.method, 'POST');
    commands.push(JSON.parse(String(init.body)).command);
    return Response.json({ provider: 'opencode', selection: 'catalog', models: [{ id: 'model', label: 'Model' }] });
  });
  assert.deepEqual(commands, ['opencode']);
  const draft = 'opencode --pure';
  act(() => root.findByProps({ placeholder: 'opencode' }).props.onChange({ target: { value: draft } }));
  act(() => root.findByProps({ 'aria-label': 'Close dialog' }).props.onClick());
  await act(async () => { root.findByProps({ className: 'linkish llm-settings-button' }).props.onClick(); });
  assert.equal(root.findByProps({ placeholder: 'opencode' }).props.value, draft);
  assert.deepEqual(commands, ['opencode']);
  const button = (text: string) => root.findAllByType('button').find(item => item.children.includes(text))!;
  assert.equal(button('Save profile').props.disabled, true);
  await act(async () => { button('Reload models').props.onClick(); });
  assert.deepEqual(commands, ['opencode', draft]);
  assert.equal(button('Save profile').props.disabled, false);

  act(() => root.findByProps({ placeholder: 'opencode' }).props.onChange({ target: { value: profile.command } }));
  act(() => root.findByProps({ placeholder: 'OpenCode' }).props.onChange({ target: { value: 'Renamed' } }));
  act(() => root.findByProps({ 'aria-label': 'Close dialog' }).props.onClick());
  await act(async () => { root.findByProps({ className: 'linkish llm-settings-button' }).props.onClick(); });
  assert.deepEqual(commands, ['opencode', draft, 'opencode'], 'a label edit does not block discovery with the saved launcher');
});

async function editGateway(t: TestContext) {
  const writes: Record<string, unknown>[] = [];
  const root = await openSettings(t, (url, init) => {
    if (init.method === 'PUT') writes.push(JSON.parse(String(init.body)));
    return Response.json(url === '/api/llm/profiles' ? { profiles: [gateway] } : gateway);
  });
  const select = (from: string, value: string) => act(() => {
    root.findAllByType('select').find(control => control.props.value === from)!.props.onChange({ target: { value } });
  });
  const save = async () => {
    const button = root.findAllByType('button').find(button => button.children.includes('Save profile'))!;
    assert.equal(button.props.disabled, false);
    await act(async () => { button.props.onClick(); });
    assert.equal(writes.length, 1);
    return LlmProfileWriteSchema.parse({ id: gateway.id, ...writes[0] });
  };
  return { root, select, save };
}

test('a protocol round trip after an authentication change clears hidden settings when a key replaces the command', async t => {
  const { root, select, save } = await editGateway(t);
  select('bearer', 'x-api-key');
  select('openai-chat', 'anthropic-messages');
  select('anthropic-messages', 'openai-chat');
  const html = renderToStaticMarkup(<ProfileEditor {...root.findByType(ProfileEditor).props as Parameters<typeof ProfileEditor>[0]} />);
  assert.doesNotMatch(html, /blank to keep|using the credential command|\[configured\]/);
  act(() => root.findByProps({ type: 'password' }).props.onChange({ target: { value: 'replacement' } }));
  const written = await save();
  assert.equal(written.protocol, 'openai-chat');
  assert.equal(written.authMode, 'bearer');
  assert.equal(written.secret, 'replacement');
  assert.equal(written.clearSecret, false);
  assert.equal(written.clearCredentialCommand, true);
  assert.equal(written.clearHeaders, true);
  assert.match(html, /role="alert"[^>]*>[^<]*saved key[^<]*credential command[^<]*custom headers/i);
});

for (const edit of ['untouched', 'typed then erased'] as const) {
  test(`a provider family round trip discards saved credentials when replacements are ${edit}`, async t => {
    const { root, select, save } = await editGateway(t);
    select('openai-chat', 'anthropic-messages');
    select('anthropic-messages', 'openai-chat');
    if (edit === 'typed then erased') {
      for (const value of ['temporary', '']) {
        act(() => root.findByProps({ type: 'password' }).props.onChange({ target: { value } }));
        act(() => root.findByProps({ placeholder: 'e.g. a CLI that prints a fresh token' }).props.onChange({ target: { value } }));
      }
    }
    const written = await save();
    assert.equal(written.secret, undefined);
    assert.ok(!written.credentialCommand);
    assert.equal(written.headers, undefined);
    assert.equal(written.clearSecret, true);
    assert.equal(written.clearCredentialCommand, true);
    assert.equal(written.clearHeaders, true);
  });
}

test('a provider family round trip accepts a replacement command and headers', async t => {
  const { root, select, save } = await editGateway(t);
  select('openai-chat', 'anthropic-messages');
  select('anthropic-messages', 'openai-chat');
  act(() => root.findByProps({ placeholder: 'e.g. a CLI that prints a fresh token' }).props.onChange({ target: { value: 'mint-new' } }));
  act(() => root.findByType('textarea').props.onChange({ target: { value: '{"x-route":"new"}' } }));
  const written = await save();
  assert.equal(written.clearSecret, true);
  assert.equal(written.clearCredentialCommand, false);
  assert.equal(written.credentialCommand, 'mint-new');
  assert.equal(written.clearHeaders, false);
  assert.deepEqual(written.headers, { 'x-route': 'new' });
});

for (const manualClear of [false, true]) {
  test(`Chat to Responses preserves ${manualClear ? 'manual clear choices' : 'saved credentials'} after restoring authentication`, async t => {
    const { root, select, save } = await editGateway(t);
    select('bearer', 'x-api-key');
    select('x-api-key', 'bearer');
    if (manualClear) {
      const clears = root.findAllByType('label').filter(label => label.children.some(child => typeof child === 'string' && child.includes('Clear ')));
      assert.equal(clears.length, 3);
      for (const label of clears) act(() => label.findByType('input').props.onChange({ target: { checked: true } }));
    }
    select('openai-chat', 'openai-responses');
    const written = await save();
    assert.equal(written.protocol, 'openai-responses');
    assert.equal(written.clearSecret, manualClear);
    assert.equal(written.clearCredentialCommand, manualClear);
    assert.equal(written.clearHeaders, manualClear);
    assert.equal(written.secret, undefined);
    assert.equal(written.headers, undefined);
    if (!manualClear) assert.equal(written.credentialCommand, undefined);
  });
}

test('changing provider families warns about lost settings even when authentication matches', async t => {
  const root = await openSettings(t, () => Response.json({ profiles: [{ ...gateway, authMode: 'x-api-key' }] }));
  act(() => root.findByProps({ value: 'openai-chat' }).props.onChange({ target: { value: 'anthropic-messages' } }));
  assert.match(root.findByProps({ role: 'alert' }).children.join(''), /saved key.*credential command.*custom headers/i);
});
