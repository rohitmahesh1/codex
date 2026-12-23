import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { clientRequest } from '../src/app-server-proxy.mjs';
import { runtimeOverrides } from '../src/launch.mjs';
import { loadEnvironment } from '../src/environment.mjs';
import { discoverModels } from '../src/discovery.mjs';
import { validateConfig, resolveModel } from '../src/config.mjs';

test('history aggregation preserves explicit filters and native approval responses', () => {
  assert.deepEqual(clientRequest({ method: 'thread/list', params: { currentAccountOnly: true, modelProviders: ['harness'] } }).params,
    { currentAccountOnly: true, modelProviders: [] });
  const explicit = { method: 'thread/list', params: { modelProviders: ['some-provider'], cwd: '/workspace' } };
  assert.deepEqual(clientRequest(explicit), explicit);
  const approval = { id: 'native-request', result: { decision: 'decline' } };
  assert.strictEqual(clientRequest(approval), approval);
  assert.deepEqual(clientRequest({ id: 1, method: 'thread/resume', params: { threadId: 'old', modelProvider: 'openai', approvalPolicy: 'on-request' } }).params,
    { threadId: 'old', modelProvider: 'openai', approvalPolicy: 'on-request' });
});

test('runtime overrides do not change permission, trust or sandbox settings', () => {
  const args = runtimeOverrides({ config: { providers: { gemini: { models: [{ id: 'test' }] } } },
    catalogPath: '/tmp/models.json', baseUrl: 'http://127.0.0.1/secret/v1', env: {} });
  const text = args.join(' ');
  assert.doesNotMatch(text, /approval_policy|sandbox_mode|trust_level|dangerously/);
  assert.match(text, /model="gemini\/test"/);
  assert.match(text, /requires_openai_auth=false/);
});

test('credentials file treats values literally, respects environment precedence and rejects loose permissions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-env-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'credentials.env');
  await writeFile(path, '# local credentials\nGEMINI_API_KEY=literal-$(not-executed)\nDEEPSEEK_API_KEY=file-value\n', { mode: 0o600 });
  const env = await loadEnvironment({ HARNESS_ENV_FILE: path, DEEPSEEK_API_KEY: 'environment-value' });
  assert.equal(env.GEMINI_API_KEY, 'literal-$(not-executed)');
  assert.equal(env.DEEPSEEK_API_KEY, 'environment-value');
  if (process.platform !== 'win32') {
    await chmod(path, 0o644);
    await assert.rejects(loadEnvironment({ HARNESS_ENV_FILE: path }), /chmod 600/);
  }
});

test('discovery follows Gemini pages, excludes non-chat models and retains configured capabilities', async () => {
  let requests = 0;
  const config = validateConfig({ providers: { gemini: { kind: 'gemini', apiKeyEnv: 'GEMINI_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', discover: true,
    models: [{ id: 'gemini-preferred', contextWindow: 64000, modalities: ['text', 'image'] }] } } });
  const result = await discoverModels(config, { env: { GEMINI_API_KEY: 'gemini-only' }, fetchImpl: async (url, options) => {
    assert.deepEqual(options.headers, { 'x-goog-api-key': 'gemini-only' });
    requests++;
    return Response.json(requests === 1 ? { models: [
      { name: 'models/gemini-preferred', inputTokenLimit: 1000000, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding', supportedGenerationMethods: ['embedContent'] },
    ], nextPageToken: 'page-two' } : { models: [
      { name: 'models/gemini-other', inputTokenLimit: 32000, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-image', inputTokenLimit: 32000, supportedGenerationMethods: ['generateContent'] },
    ] });
  } });
  assert.equal(requests, 2);
  assert.deepEqual(result.providers.gemini.models.map(model => model.id), ['gemini-preferred', 'gemini-other']);
  assert.equal(result.providers.gemini.models[0].contextWindow, 64000);
  assert.equal(resolveModel(result, 'gemini-other', new Set()).providerId, 'gemini');
});

test('discovery failure keeps configured models and does not expose provider error bodies', async () => {
  const config = validateConfig({ providers: { p: { kind: 'responses', apiKeyEnv: 'P_KEY', baseUrl: 'https://example.com/v1', discover: true, models: [{ id: 'configured', contextWindow: 64000 }] } } });
  const warnings = [];
  const result = await discoverModels(config, { env: { P_KEY: 'secret' }, warn: message => warnings.push(message),
    fetchImpl: async () => new Response('secret error details', { status: 401 }) });
  assert.deepEqual(result, config);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('secret'));
});
