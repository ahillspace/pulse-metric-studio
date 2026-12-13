import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import { LlmProfileWriteSchema, type LlmModelCatalogResponse, type LlmProfileWrite, type LlmStatusResponse } from '@pulse-metric-studio/shared';
import { registerLlmRoutes, type LlmProviderService } from './routes.js';

function publicProfile(id: string) {
  return {
    id,
    label: 'Gateway',
    protocol: 'openai-chat' as const,
    baseUrl: 'https://gateway.example.test/v1',
    model: 'model-1',
    authMode: 'bearer' as const,
    hasSecret: true,
    headers: {},
    region: '',
    awsProfile: '',
    command: '',
    hasCredentialCommand: false,
    credentialCommandHint: null,
    allowPrivateNetwork: false,
    source: 'saved' as const,
  };
}

test('legacy author route rejects malformed input before selecting or invoking a provider', async () => {
  let picks = 0;
  let authored = 0;
  const service = { pick: async () => { picks++; return {} as any; } } as LlmProviderService;
  const app = Fastify();
  await app.register(sensible);
  registerLlmRoutes(app, { service, authorOps: async (_provider, input) => { authored++; return input; } });
  const valid = { catalog: { datasourceLuid: 'fixture' }, userMessage: 'Build metrics', chat: [] };
  try {
    for (const payload of [
      [], 'invalid', { ...valid, userMessage: 42 }, { ...valid, userMessage: ['text'] },
      { ...valid, catalog: { datasourceLuid: 42 } }, { ...valid, catalog: [] },
      { ...valid, chat: {} }, { ...valid, chat: [{ role: 'user', content: 42 }] },
      { ...valid, chat: [{ role: ['user'], content: 'fixture' }] },
      { ...valid, chat: [{ role: { toString: 0 }, content: 'fixture' }] },
      { ...valid, chat: [['user', 'fixture']] },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/llm/author', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
      assert.equal(response.statusCode, 400, response.body);
    }
    assert.equal(picks, 0);
    assert.equal(authored, 0);
    const accepted = await app.inject({ method: 'POST', url: '/api/llm/author', payload: { ...valid, chat: [
      { role: 'system', content: 'System fixture' }, { role: 'user', content: 'User fixture' }, { role: 'assistant', content: 'Assistant fixture' },
    ] } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(picks, 1);
    assert.equal(authored, 1);
  } finally { await app.close(); }
});

test('local account profiles accept explicit models and reject cloud credentials', () => {
  for (const [protocol, command] of [['codex-cli', 'codex'], ['claude-code', 'claude']]) {
    const profile = { id: 'local', label: 'Local account', protocol, command, model: 'explicit-model', authMode: 'local-account' };
    assert.equal(LlmProfileWriteSchema.safeParse(profile).success, true);
    for (const extra of [{ secret: 'api-key' }, { credentialCommand: 'mint-token' }, { headers: { 'x-route': 'cloud' } }, { region: 'us-east-1' }, { awsProfile: 'paid' }, { baseUrl: 'https://api.example.test' }, { allowPrivateNetwork: true }]) {
      assert.equal(LlmProfileWriteSchema.safeParse({ ...profile, ...extra }).success, false);
    }
    assert.equal(LlmProfileWriteSchema.safeParse({ ...profile, model: '' }).success, false);
    assert.equal(LlmProfileWriteSchema.safeParse({ ...profile, authMode: 'bearer' }).success, false);
    for (const launch of ['other-cli', 'other-cli --config "native settings.json"', 'pwsh -File "agent wrapper.ps1"']) {
      const parsed = LlmProfileWriteSchema.safeParse({ ...profile, command: launch });
      assert.equal(parsed.success, true, launch);
      if (parsed.success) assert.equal(parsed.data.command, launch);
    }
    for (const launch of ['other-cli "unclosed', '"" --flag', 'other-cli\n--flag', 'other-cli\0']) {
      assert.equal(LlmProfileWriteSchema.safeParse({ ...profile, command: launch }).success, false, launch);
    }
  }
  assert.equal(LlmProfileWriteSchema.safeParse({ id: 'api', label: 'API', protocol: 'openai-chat', model: 'm', baseUrl: 'https://api.example.test', authMode: 'local-account' }).success, false);
});

test('LLM settings routes return masked profiles and never echo secrets', async () => {
  let saved: LlmProfileWrite | undefined;
  const service: LlmProviderService = {
    status: async (): Promise<LlmStatusResponse> => ({
      active: 'opencode',
      resolvedProvider: null,
      providers: {},
      models: {},
      readiness: { state: 'red', providerId: 'opencode', message: 'Select a model.', lastSuccessfulAt: null },
    }),
    listProfiles: async () => [publicProfile('gateway')],
    listModels: async (): Promise<LlmModelCatalogResponse> => ({ provider: 'opencode', source: 'provider', selection: 'catalog', models: [] }),
    listSetupModels: async (): Promise<LlmModelCatalogResponse> => ({ provider: 'opencode', source: 'provider', selection: 'catalog', models: [] }),
    setupStatus: async () => ({ installed: true, configured: true, healthy: null, reasonCode: 'not_tested', reason: null, resolvedModel: null }),
    saveProfile: async (profile) => {
      saved = profile;
      return publicProfile(profile.id);
    },
    deleteProfile: async () => undefined,
    setActive: async (id) => id,
    testProfile: async () => ({ ...publicProfile('gateway'), installed: true, configured: true, available: true, healthy: true, reasonCode: 'ready', reason: null, resolvedModel: 'model-1' }),
    pick: async () => { throw new Error('not used'); },
  };
  const app = Fastify({ logger: false });
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  await app.ready();

  try {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/llm/profiles/gateway',
      payload: {
        id: 'gateway',
        label: 'Gateway',
        protocol: 'openai-chat',
        baseUrl: 'https://gateway.example.test/v1',
        model: 'model-1',
        authMode: 'bearer',
        secret: 'super-secret-1234',
        headers: {},
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(saved?.secret, 'super-secret-1234');
    assert.equal(response.body.includes('super-secret-1234'), false);
    assert.equal(response.json().hasSecret, true);
  } finally {
    await app.close();
  }
});

test('LLM model route returns the shared OpenCode model catalog', async () => {
  let requestedId = '';
  const service = {
    listModels: async (id: string): Promise<LlmModelCatalogResponse> => {
      requestedId = id;
      return {
        provider: 'opencode',
        source: 'provider', selection: 'catalog',
        models: [{ id: 'opencode/big-pickle', label: 'Big Pickle' }],
      };
    },
  } as unknown as LlmProviderService;
  const app = Fastify({ logger: false });
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  await app.ready();
  try {
    const response = await app.inject({ method: 'POST', url: '/api/llm/profiles/opencode/models', payload: {} });
    assert.equal(response.statusCode, 200);
    assert.equal(requestedId, 'opencode');
    assert.deepEqual(response.json(), {
      provider: 'opencode',
      source: 'provider', selection: 'catalog',
      models: [{ id: 'opencode/big-pickle', label: 'Big Pickle' }],
    });
  } finally {
    await app.close();
  }
});

test('LLM model route rejects invalid profile IDs before catalog lookup', async () => {
  const service = { listModels: async () => { throw new Error('must not run'); } } as unknown as LlmProviderService;
  const app = Fastify({ logger: false });
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  await app.ready();
  try {
    const response = await app.inject({ method: 'POST', url: '/api/llm/profiles/not%20valid/models', payload: {} });
    assert.equal(response.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('LLM provider route rejects the removed automatic selection', async () => {
  const service = { setActive: async () => { throw new Error('must not run'); } } as unknown as LlmProviderService;
  const app = Fastify({ logger: false });
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  await app.ready();
  try {
    const response = await app.inject({ method: 'POST', url: '/api/llm/provider', payload: { provider: 'auto' } });
    assert.equal(response.statusCode, 400);
  } finally {
    await app.close();
  }
});

test('LLM settings routes reject security-sensitive custom headers', async () => {
  const service = {} as LlmProviderService;
  const app = Fastify({ logger: false });
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  await app.ready();
  try {
    const response = await app.inject({
      method: 'PUT',
      url: '/api/llm/profiles/gateway',
      payload: {
        id: 'gateway',
        label: 'Gateway',
        protocol: 'openai-chat',
        baseUrl: 'https://gateway.example.test/v1',
        model: 'model-1',
        authMode: 'bearer',
        headers: { Authorization: 'must-not-pass' },
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.includes('must-not-pass'), false);
  } finally {
    await app.close();
  }
});

test('LLM profile validation rejects endpoint query and fragment components', () => {
  const base = {
    id: 'gateway', label: 'Gateway', protocol: 'openai-chat', model: 'model-1', authMode: 'bearer', headers: {},
  } as const;
  assert.equal(LlmProfileWriteSchema.safeParse({ ...base, baseUrl: 'https://gateway.example.test/v1?token=secret' }).success, false);
  assert.equal(LlmProfileWriteSchema.safeParse({ ...base, baseUrl: 'https://gateway.example.test/v1#fragment' }).success, false);
});

test('LLM profile validation rejects control characters in custom header values', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'gateway', label: 'Gateway', protocol: 'openai-chat', baseUrl: 'https://gateway.example.test/v1',
    model: 'model-1', authMode: 'bearer', headers: { 'x-company-route': 'route-a\r\nx-injected: yes' },
  });
  assert.equal(result.success, false);
});

test('LLM profile validation rejects masked header placeholders', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'gateway', label: 'Gateway', protocol: 'openai-chat', baseUrl: 'https://gateway.example.test/v1',
    model: 'model-1', authMode: 'bearer', headers: { 'x-company-route': '[configured]' },
  });
  assert.equal(result.success, false);
});

test('LLM profile validation accepts a credential command for HTTP protocols', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'gateway', label: 'Gateway', protocol: 'anthropic-messages', baseUrl: 'https://gateway.example.test/v1',
    model: 'claude-model', authMode: 'bearer', headers: {}, credentialCommand: 'mint-token --scope llm',
  });
  assert.equal(result.success, true);
});

test('LLM profile validation rejects a credential command for OpenCode profiles', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'opencode', label: 'OpenCode', protocol: 'opencode', model: 'opencode/model',
    authMode: 'none', command: 'opencode', credentialCommand: 'mint-token',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues.some((issue) => issue.path[0] === 'credentialCommand'), true);
});

test('LLM profile validation rejects a credential command with AWS credential mode', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'bedrock', label: 'Bedrock', protocol: 'bedrock-converse', model: 'us.anthropic.claude-model',
    authMode: 'aws', headers: {}, region: 'us-west-2', credentialCommand: 'mint-token',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues.some((issue) => issue.path[0] === 'credentialCommand'), true);
});

test('LLM profile validation requires an explicit OpenCode model', () => {
  const result = LlmProfileWriteSchema.safeParse({
    id: 'opencode',
    label: 'OpenCode',
    protocol: 'opencode',
    model: '',
    authMode: 'none',
    command: 'opencode',
  });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues.some((issue) => issue.path[0] === 'model'), true);
});

test('model and setup probes accept explicit validated POST bodies and preserve launcher arguments', async () => {
  const calls: unknown[][] = [];
  const service = {
    listSetupModels: async (...args: unknown[]) => { calls.push(args); return {}; },
    setupStatus: async (...args: unknown[]) => { calls.push(args); return {}; },
    listModels: async (...args: unknown[]) => { calls.push(args); return {}; },
  } as unknown as LlmProviderService;
  const app = Fastify();
  await app.register(sensible);
  registerLlmRoutes(app, { service });
  const command = 'custom-cli --profile "test account" --config "sample mcp.json"';
  try {
    for (const url of ['/api/llm/setup/codex-cli/status', '/api/llm/setup/codex-cli/models', '/api/llm/profiles/saved/models']) {
      for (const headers of [{}, { origin: 'https://unrelated.example' }]) {
        assert.equal((await app.inject({ url, headers })).statusCode, 404);
      }
      for (const payload of [{ command: 12 }, { unused: 'value' }, []]) {
        assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 400);
      }
    }
    assert.deepEqual(calls, []);
    for (const action of ['status', 'models']) {
      assert.equal((await app.inject({ method: 'POST', url: '/api/llm/setup/codex-cli/' + action, payload: { command } })).statusCode, 200);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/api/llm/profiles/saved/models', payload: {} })).statusCode, 200);
    assert.deepEqual(calls, [['codex-cli', command], ['codex-cli', command], ['saved']]);
  } finally { await app.close(); }
});
