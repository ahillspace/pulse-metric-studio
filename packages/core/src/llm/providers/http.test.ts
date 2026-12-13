import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LlmProtocol } from '@pulse-metric-studio/shared';
import type { StoredLlmProfile } from '../profiles.js';
import { HttpLlmProvider } from './openai-compat.js';
import { assertSafeLlmEndpoint } from './network-policy.js';
import { clearCredentialCache } from './credential.js';
import { LlmProviderError } from '../types.js';

const allowEndpoint = async () => undefined;

function profile(protocol: LlmProtocol): StoredLlmProfile {
  return {
    id: protocol,
    label: protocol,
    protocol,
    baseUrl: 'https://gateway.example.test/v1',
    model: 'model-1',
    authMode: protocol === 'anthropic-messages' ? 'x-api-key' : 'bearer',
    secret: { value: 'secret-value' },
    headers: { 'x-company-route': { value: 'route-a' } },
    credentialCommand: null,
    credentialCommandHint: null,
    region: '',
    awsProfile: '',
    command: '',
    source: 'saved',
  };
}

test('Chat Completions profiles use bearer auth, safe headers, and the configured model', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const provider = new HttpLlmProvider(profile('openai-chat'), async (input, init) => {
    requests.push({ url: String(input), init: init ?? {} });
    return Response.json({ choices: [{ message: { content: 'done' } }] });
  }, allowEndpoint);
  const result = await provider.complete({ system: 'system', messages: [{ role: 'user', content: 'hello' }] });
  const request = requests[0];
  assert.ok(request);
  assert.equal(result.text, 'done');
  assert.equal(request.url, 'https://gateway.example.test/v1/chat/completions');
  assert.equal((request.init.headers as Record<string, string>).Authorization, 'Bearer secret-value');
  assert.equal((request.init.headers as Record<string, string>)['x-company-route'], 'route-a');
  assert.equal(JSON.parse(String(request.init.body)).model, 'model-1');
});

test('HTTP protocols omit sampling parameters that current Claude models reject', async () => {
  for (const protocol of ['openai-chat', 'openai-responses', 'anthropic-messages'] as const) {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = new HttpLlmProvider(profile(protocol), async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { content: 'done' } }], output_text: 'done', content: [{ type: 'text', text: 'done' }] });
    }, allowEndpoint);
    await provider.complete({ messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(bodies.length, 1, protocol);
    assert.equal('temperature' in bodies[0]!, false, protocol);
  }
});

test('credential commands mint the x-api-key token per request and satisfy configuration', async () => {
  clearCredentialCache();
  const credentialed: StoredLlmProfile = {
    ...profile('anthropic-messages'),
    secret: null,
    credentialCommand: { value: `node -e "process.stdout.write('MINTED-TOKEN')"` },
    credentialCommandHint: 'node ...',
  };
  const requests: Array<{ init: RequestInit }> = [];
  const provider = new HttpLlmProvider(credentialed, async (_input, init) => {
    requests.push({ init: init ?? {} });
    return Response.json({ content: [{ type: 'text', text: 'done' }] });
  }, allowEndpoint);
  assert.equal(await provider.isConfigured(), true);
  const result = await provider.complete({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.text, 'done');
  assert.equal((requests[0]?.init.headers as Record<string, string>)['x-api-key'], 'MINTED-TOKEN');
});

test('Responses and Anthropic Messages profiles use protocol-specific request and response shapes', async () => {
  const seen: string[] = [];
  const responses = new HttpLlmProvider(profile('openai-responses'), async (input) => {
    seen.push(String(input));
    return Response.json({ output_text: 'response text' });
  }, allowEndpoint);
  const anthropic = new HttpLlmProvider(profile('anthropic-messages'), async (input, init) => {
    seen.push(String(input));
    assert.equal((init?.headers as Record<string, string>)['x-api-key'], 'secret-value');
    assert.equal((init?.headers as Record<string, string>)['anthropic-version'], '2023-06-01');
    return Response.json({ content: [{ type: 'text', text: 'anthropic text' }] });
  }, allowEndpoint);
  assert.equal((await responses.complete({ messages: [{ role: 'user', content: 'hello' }] })).text, 'response text');
  assert.equal((await anthropic.complete({ messages: [{ role: 'user', content: 'hello' }] })).text, 'anthropic text');
  assert.deepEqual(seen, ['https://gateway.example.test/v1/responses', 'https://gateway.example.test/v1/messages']);
});

const okMessage = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] };
for (const [protocol, body] of [
  ['openai-responses', { output: {} }],
  ['openai-responses', { output: [{ content: { text: 'invalid' } }] }],
  ['openai-responses', { output: [okMessage, { type: 'message', role: 'assistant' }] }],
  ['openai-responses', { output: [okMessage, { type: 'message', role: 'assistant', content: null }] }],
  ['openai-responses', { output: [okMessage, { type: 'message' }] }],
  ['openai-responses', { output: [okMessage, { role: 'assistant' }] }],
  ['openai-responses', { output: [{ content: [{ type: 'output_text', text: 'partial' }, { type: 'output_text' }] }] }],
  ['anthropic-messages', { content: {} }],
  ['anthropic-messages', { content: [{ type: 'thinking', text: 'OK' }] }],
  ['anthropic-messages', { content: [{ type: 'tool_use', text: 'OK' }] }],
  ['anthropic-messages', { content: [{ type: 'text', text: 'partial' }, { type: 'text' }] }],
  ['anthropic-messages', { content: [{ text: 'partial' }, { text: {} }] }],
  ['openai-chat', { choices: [{ message: { content: {} } }] }],
] as const) {
  test(`${protocol} rejects a malformed success envelope ${JSON.stringify(body)} as a provider error`, async () => {
    const provider = new HttpLlmProvider(profile(protocol), async () => Response.json(body), allowEndpoint);
    await assert.rejects(provider.complete({ messages: [] }), (error: unknown) => {
      assert.ok(error instanceof LlmProviderError);
      assert.equal(error.code, 'invalid_provider_response');
      assert.equal(error.provider, protocol);
      assert.equal(error.model, 'model-1');
      assert.equal(error.retryable, false);
      return true;
    });
  });
}

test('Anthropic preserves the answer alongside non-text blocks', async () => {
  const provider = new HttpLlmProvider(profile('anthropic-messages'), async () => Response.json({
    content: [
      { type: 'thinking', thinking: 'internal' },
      { type: 'thinking', text: 'internal' },
      { type: 'text', text: 'first ' },
      { type: 'output_text', text: 'wrong protocol' },
      { text: 'second' },
    ],
  }), allowEndpoint);
  assert.equal((await provider.complete({ messages: [] })).text, 'first second');
});

test('Responses combines text parts and skips non-message output', async () => {
  const provider = new HttpLlmProvider(profile('openai-responses'), async () => Response.json({
    output: [{ type: 'reasoning' }, {}, { content: [{ text: 'first ' }, { text: 'second' }] }],
  }), allowEndpoint);
  assert.equal((await provider.complete({ messages: [] })).text, 'first second');
});

test('Responses rejects a reasoning-only OK instead of reporting a connection-test answer', async () => {
  const provider = new HttpLlmProvider(profile('openai-responses'), async () => Response.json({
    output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'OK' }] }],
  }), allowEndpoint);
  await assert.rejects(provider.complete({ messages: [] }), { code: 'invalid_provider_response' });
});

test('Responses uses only assistant text when reasoning accompanies the answer', async () => {
  const provider = new HttpLlmProvider(profile('openai-responses'), async () => Response.json({
    output: [
      { type: 'reasoning', content: [{ text: 'internal' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'prompt' }] },
      { type: 'message', role: 'assistant', content: [
        { type: 'reasoning_text', text: 'internal' },
        { type: 'output_text', text: 'first ' },
        { type: 'text', text: 'second' },
      ] },
    ],
  }), allowEndpoint);
  assert.equal((await provider.complete({ messages: [] })).text, 'first second');
});

test('HTTP provider failures never include response bodies or secrets', async () => {
  const provider = new HttpLlmProvider(profile('openai-chat'), async () => new Response('server leaked secret-value', { status: 500 }), allowEndpoint);
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hello' }] }),
    (error: Error) => !error.message.includes('secret-value') && /HTTP 500/.test(error.message),
  );
});

test('HTTP provider error explanations never echo the request credential', async () => {
  const provider = new HttpLlmProvider(profile('openai-chat'), async () => Response.json(
    { error: { message: 'Key secret-value is not valid for this model.' } },
    { status: 400 },
  ), allowEndpoint);
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hello' }] }),
    (error: Error) => !error.message.includes('secret-value') && /HTTP 400: Key \[redacted\] is not valid/.test(error.message),
  );
});

test('HTTP provider error explanations never echo custom header credentials', async () => {
  const configured = { ...profile('openai-chat'), headers: { 'x-gateway-key': { value: 'Bearer header-credential-value' } } };
  const provider = new HttpLlmProvider(configured, async () => Response.json(
    { error: { message: 'Upstream rejected header-credential-value for route.' } },
    { status: 403 },
  ), allowEndpoint);
  await assert.rejects(
    () => provider.complete({ messages: [{ role: 'user', content: 'hello' }] }),
    (error: Error) => !error.message.includes('header-credential-value') && /\[redacted\]/.test(error.message),
  );
});

test('HTTP providers disable redirects so credentials cannot cross origins', async () => {
  let init: RequestInit | undefined;
  const provider = new HttpLlmProvider(profile('openai-chat'), async (_input, requestInit) => {
    init = requestInit;
    return Response.json({ choices: [{ message: { content: 'done' } }] });
  }, allowEndpoint);
  await provider.complete({ messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(init?.redirect, 'error');
});

test('endpoint policy blocks private resolved addresses unless explicitly allowed', async () => {
  const lookup = async () => [{ address: '10.20.30.40', family: 4 }] as const;
  await assert.rejects(() => assertSafeLlmEndpoint('https://gateway.example.test/v1', false, lookup), /private network/i);
  await assert.doesNotReject(() => assertSafeLlmEndpoint('https://gateway.example.test/v1', true, lookup));
});

test('endpoint lookup failures are typed transport errors and prevent inference', async () => {
  const failure = new Error('lookup failed for gateway.example.test');
  let sent = false;
  const provider = new HttpLlmProvider(profile('openai-chat'), async () => {
    sent = true;
    return Response.json({});
  }, async () => { throw failure; });
  await assert.rejects(provider.complete({ messages: [] }), (error: unknown) => {
    assert.ok(error instanceof LlmProviderError);
    assert.equal(error.code, 'provider_unavailable');
    assert.equal(error.provider, 'openai-chat');
    assert.equal(error.model, 'model-1');
    assert.equal(error.retryable, true);
    assert.equal(error.cause, failure);
    assert.doesNotMatch(error.message, /gateway.example.test/);
    return true;
  });
  assert.equal(sent, false);
});

test('an exhausted HTTP budget never starts inference', async () => {
  let sent = false;
  const provider = new HttpLlmProvider(profile('openai-chat'), async () => {
    sent = true;
    return Response.json({ choices: [{ message: { content: 'late' } }] });
  }, allowEndpoint);
  await assert.rejects(provider.complete({ messages: [], timeoutMs: 0 }), { code: 'provider_timeout' });
  assert.equal(sent, false);
});

for (const stop of ['timeout', 'cancel'] as const) {
  test(`HTTP ${stop} ends a pending endpoint lookup before it can submit inference`, async () => {
    const controller = new AbortController();
    const reason = new Error('Cancelled by caller.');
    let finishLookup!: () => void;
    const lookup = new Promise<void>(resolve => { finishLookup = resolve; });
    let sent = false;
    const provider = new HttpLlmProvider(profile('openai-chat'), async () => {
      sent = true;
      return Response.json({ choices: [{ message: { content: 'late' } }] });
    }, () => {
      if (stop === 'cancel') controller.abort(reason);
      return lookup;
    });
    let waitedForLookup = false;
    const fallback = setTimeout(() => { waitedForLookup = true; finishLookup(); }, 1000);
    try {
      await assert.rejects(provider.complete({ messages: [], timeoutMs: 30, signal: controller.signal }), (error: unknown) => {
        if (stop === 'cancel') return error === reason;
        return error instanceof LlmProviderError && error.code === 'provider_timeout' && error.retryable;
      });
      assert.equal(waitedForLookup, false);
      finishLookup();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(sent, false);
    } finally {
      clearTimeout(fallback);
    }
  });
}

test('HTTP providers surface the provider explanation and report truncation', async () => {
  const rejecting = new HttpLlmProvider(profile('anthropic-messages'), async () => Response.json(
    { error: { message: 'Authentication Error, No api key passed in.', type: 'auth_error' } },
    { status: 401 },
  ), allowEndpoint);
  await assert.rejects(() => rejecting.complete({ messages: [{ role: 'user', content: 'hello' }] }), (error: unknown) =>
    error instanceof LlmProviderError && /rejected authentication: Authentication Error, No api key passed in\./.test(error.message));
  const truncating = new HttpLlmProvider(profile('anthropic-messages'), async () => Response.json(
    { content: [{ type: 'text', text: '{"ops":[' }], stop_reason: 'max_tokens' },
  ), allowEndpoint);
  assert.equal((await truncating.complete({ messages: [{ role: 'user', content: 'hello' }] })).truncated, true);
});

test('HTTP requests stop on caller cancellation without reporting a timeout', async () => {
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const provider = new HttpLlmProvider(profile('openai-chat'), async (_input, init) => new Promise((_resolve, reject) => {
    started();
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  }), allowEndpoint);
  const pending = provider.complete({ messages: [], signal: controller.signal });
  const rejected = assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError');
  await ready;
  controller.abort();
  await rejected;
});

test('HTTP cancellation before sending does not submit a request', async () => {
  let sent = false;
  const provider = new HttpLlmProvider(profile('openai-chat'), async () => {
    sent = true;
    return Response.json({ choices: [{ message: { content: 'done' } }] });
  }, allowEndpoint);
  await assert.rejects(() => provider.complete({ messages: [], signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(sent, false);
});

test('Chat Completions token limits follow the endpoint contract without guessing model names', async () => {
  for (const [baseUrl, model, chatCompatibility, expected] of [
    ['https://api.openai.com/v1', 'o3', undefined, 'max_completion_tokens'],
    ['https://api.openai.com/v1', 'ordinary-model', undefined, 'max_completion_tokens'],
    ['https://api.openai.com/v1', 'o3', 'legacy', 'max_tokens'],
    ['https://gateway.example.test/v1', 'o3', undefined, 'max_tokens'],
    ['https://api.openai.com.gateway.example.test/v1', 'o3', undefined, 'max_tokens'],
    ['https://gateway.example.test/v1', 'deployment-alias', 'modern', 'max_completion_tokens'],
  ] as const) {
    const bodies: Record<string, unknown>[] = [];
    const configured = { ...profile('openai-chat'), baseUrl, model, chatCompatibility };
    const provider = new HttpLlmProvider(configured, async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ message: { content: 'done' } }] });
    }, allowEndpoint);
    await provider.complete({ messages: [{ role: 'user', content: 'hello' }], maxTokens: 16 });
    assert.equal(bodies.length, 1, 'contract selection never resubmits inference');
    assert.equal(bodies[0]![expected], 16, `${baseUrl}, ${chatCompatibility ?? 'auto'}`);
    assert.equal(Object.hasOwn(bodies[0]!, expected === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'), false);
  }
});

test('other HTTP protocols keep their own token-limit contracts', async () => {
  for (const [protocol, expected] of [['openai-responses', 'max_output_tokens'], ['anthropic-messages', 'max_tokens']] as const) {
    let body: Record<string, unknown> = {};
    const provider = new HttpLlmProvider(profile(protocol), async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ output_text: 'done', content: [{ text: 'done' }] });
    }, allowEndpoint);
    await provider.complete({ messages: [], maxTokens: 17 });
    assert.equal(body[expected], 17);
    assert.equal(Object.hasOwn(body, 'max_completion_tokens'), false);
  }
});
