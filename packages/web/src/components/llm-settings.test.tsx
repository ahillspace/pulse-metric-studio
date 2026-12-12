import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';
import type { LlmProfilePublic } from '@pulse-metric-studio/shared';
import { LlmBadge, ProfileEditor } from './LlmSettings';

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
  assert.equal(writes[0].authMode, 'x-api-key');
  assert.equal(writes[0].secret, 'replacement');
  assert.equal(writes[0].clearSecret, false);
  assert.equal(writes[0].credentialCommand, undefined);
  assert.equal(writes[0].headers, undefined);
});
