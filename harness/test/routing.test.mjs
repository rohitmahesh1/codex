import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { validateConfig, resolveModel } from '../src/config.mjs';
import { buildCatalog } from '../src/catalog.mjs';
import { readSse } from '../src/sse.mjs';
import { ProviderState, portableResponsesInput } from '../src/state.mjs';
import { UsageLedger, normalizeUsage, summarizeUsage } from '../src/usage.mjs';
import { startRouter } from '../src/router.mjs';
import { toGeminiRequest, geminiUsage } from '../src/providers/gemini.mjs';
import { responsesDestination } from '../src/providers/responses.mjs';
import { flattenTools, flattenHistoryTools, restoreToolNames } from '../src/tools.mjs';

const config = () => validateConfig({ providers: {
  openai: { kind: 'openai', models: [] },
  deepseek: { kind: 'responses', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'test', contextWindow: 128000 }] },
  gemini: { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', models: [{ id: 'test', contextWindow: 128000 }] },
} });
const nativeModels = [{ slug: 'native-test', display_name: 'Native test' }];
const sseResponse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const events = async response => {
  const result = [];
  for await (const data of readSse(response.body)) result.push(JSON.parse(data));
  return result;
};
async function fixture(t, fetchImpl, env = { DEEPSEEK_API_KEY: 'deepseek-secret', GEMINI_API_KEY: 'gemini-secret' }) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-router-'));
  const state = new ProviderState(join(directory, 'provider-state'));
  const ledger = new UsageLedger(join(directory, 'usage.jsonl'));
  const router = await startRouter({ config: config(), catalog: buildCatalog(config(), nativeModels), nativeModels, state, ledger, fetchImpl, env });
  t.after(async () => { await router.close(); await rm(directory, { recursive: true, force: true }); });
  const send = body => fetch(`${router.baseUrl}/responses`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer openai-secret', 'chatgpt-account-id': 'private-account' },
    body: JSON.stringify({ stream: true, ...body }) });
  return { router, state, ledger, send, directory };
}

test('model catalog preserves native ids and disambiguates matching vendor model names', () => {
  const catalog = buildCatalog(config(), nativeModels);
  assert.deepEqual(catalog.models.map(m => m.slug), ['native-test', 'deepseek/test', 'gemini/test']);
  assert.equal(resolveModel(config(), 'deepseek/test', new Set(['native-test'])).providerId, 'deepseek');
  assert.throws(() => resolveModel(config(), 'unconfigured', new Set()), /Unknown model/);
  assert.throws(() => validateConfig({ providers: { evil: { kind: 'responses', baseUrl: 'http://example.com', models: [] } } }), /HTTPS/);
});

test('SSE survives arbitrary UTF-8/CRLF fragmentation and rejects truncated events', async () => {
  const bytes = Buffer.from(': comment\r\ndata: {"text":"你好"}\r\n\r\n');
  const chunks = (async function* () { for (const byte of bytes) yield Uint8Array.of(byte); })();
  assert.deepEqual(await Array.fromAsync(readSse(chunks)), ['{"text":"你好"}']);
  await assert.rejects(Array.fromAsync(readSse([Buffer.from('data: unfinished')])), /middle/);
  await assert.rejects(Array.fromAsync(readSse([Buffer.from('data: too big\n\n')], 2)), /limit/);
});

test('OpenAI credentials stay on fixed OpenAI destinations', () => {
  const route = { provider: { kind: 'openai' } };
  assert.equal(responsesDestination(route, { authorization: 'Bearer native', 'chatgpt-account-id': 'account' }).url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(responsesDestination(route, { authorization: 'Bearer api' }).url, 'https://api.openai.com/v1/responses');
  assert.throws(() => responsesDestination(route, {}), /authentication/);
  const thirdParty = responsesDestination({ provider: config().providers.deepseek, apiKey: 'deepseek' }, { authorization: 'Bearer native', 'chatgpt-account-id': 'account' });
  assert.deepEqual(thirdParty.headers, { authorization: 'Bearer deepseek', 'content-type': 'application/json' });
});

test('DeepSeek streams Responses unchanged and reports usage without leaking native credentials', async t => {
  const f = await fixture(t, async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/responses');
    assert.deepEqual(options.headers, { authorization: 'Bearer deepseek-secret', 'content-type': 'application/json' });
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test');
    assert.equal(body.client_metadata, undefined);
    return sseResponse([{ type: 'response.created', response: { id: 'r' } },
      { type: 'response.completed', response: { id: 'r', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }]);
  });
  const result = await events(await f.send({ model: 'deepseek/test', input: 'secret prompt', client_metadata: { account: 'private' } }));
  assert.equal(result.at(-1).type, 'response.completed');
  await f.router.close();
  const ledger = await f.ledger.read();
  assert.equal(ledger[0].usage.inputTokens, 10);
  assert.equal(ledger[0].provider, 'deepseek');
  const text = await readFile(join(f.directory, 'usage.jsonl'), 'utf8');
  assert.ok(!text.includes('secret'));
});

test('Gemini tool calls retain opaque signatures across restarts and never receive OpenAI auth', async t => {
  let phase = 0;
  let name;
  const f = await fixture(t, async (url, options) => {
    assert.match(url, /models\/test:streamGenerateContent\?alt=sse$/);
    assert.deepEqual(options.headers, { 'content-type': 'application/json', 'x-goog-api-key': 'gemini-secret' });
    const body = JSON.parse(options.body);
    if (phase++ === 0) {
      name = body.tools[0].functionDeclarations[0].name;
      return sseResponse([{ candidates: [{ content: { parts: [{ functionCall: { name, args: { cmd: 'pwd' }, id: 'vendor-id' }, thoughtSignature: 'opaque-do-not-transform' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 15 } }]);
    }
    const call = body.contents.flatMap(c => c.parts).find(p => p.functionCall);
    assert.equal(call.thoughtSignature, 'opaque-do-not-transform');
    assert.equal(call.functionCall.id, 'vendor-id');
    assert.equal(body.contents.flatMap(c => c.parts).find(p => p.functionResponse).functionResponse.id, 'vendor-id');
    return sseResponse([{ candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] }]);
  });
  const tools = [{ type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }] }];
  const first = await events(await f.send({ model: 'gemini/test', input: 'Where am I?', tools }));
  const call = first.find(e => e.type === 'response.output_item.done').item;
  assert.equal(call.name, 'exec_command');
  assert.equal(call.namespace, 'functions');
  assert.equal(call.arguments, '{"cmd":"pwd"}');
  assert.equal(first.at(-1).response.usage.output_tokens, 5);
  const reloadedState = new ProviderState(join(f.directory, 'provider-state'));
  assert.equal((await reloadedState.get(`gemini-call:${call.call_id}`)).signature, 'opaque-do-not-transform');
  const second = await events(await f.send({ model: 'gemini/test', tools, input: [
    { role: 'user', content: 'Where am I?' }, call, { type: 'function_call_output', call_id: call.call_id, output: '/workspace' },
  ] }));
  assert.equal(second.at(-1).response.output[0].content[0].text, 'Done.');
});

test('provider-private continuation is excluded on provider/model switches', async t => {
  const f = await fixture(t, async () => { throw new Error('No request expected'); });
  await f.state.set('item:private', { provider: 'deepseek', model: 'test' });
  const input = [{ type: 'reasoning', id: 'private', encrypted_content: 'opaque' }, { role: 'user', content: 'Hello' }];
  assert.equal((await portableResponsesInput(input, 'deepseek', 'test', f.state)).length, 2);
  assert.equal((await portableResponsesInput(input, 'openai', 'native-test', f.state)).length, 1);
  await assert.rejects(portableResponsesInput([{ type: 'compaction', encrypted_content: 'opaque' }], 'deepseek', 'test', f.state), /compaction/);
  const route = { providerId: 'gemini', model: 'test' };
  const portable = await toGeminiRequest({ input: [
    { type: 'function_call', call_id: 'foreign', name: 'shell', arguments: '{}' },
    { type: 'function_call_output', call_id: 'foreign', output: 'result' },
  ] }, route, f.state);
  assert.ok(portable.body.contents.every(content => content.parts.every(part => part.text)));
});

test('unknown models, missing keys and untrusted browser origins never reach upstream', async t => {
  const f = await fixture(t, async () => { assert.fail('must not contact upstream'); }, {});
  assert.equal((await f.send({ model: 'unknown' })).status, 400);
  assert.equal((await f.send({ model: 'deepseek/test' })).status, 400);
  const browser = await fetch(`${f.router.baseUrl}/models`, { headers: { origin: 'https://untrusted.example' } });
  assert.equal(browser.status, 403);
  assert.equal((await fetch(new URL('/v1/models', f.router.baseUrl))).status, 403);
});

test('WebSocket probes request immediate HTTP fallback while rejecting browser origins and unknown paths', async t => {
  const f = await fixture(t, async () => { assert.fail('must not contact upstream'); });
  const probe = (url, headers = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers: { connection: 'Upgrade', upgrade: 'websocket', ...headers } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await probe(`${f.router.baseUrl}/responses`), 426);
  assert.equal(await probe(`${f.router.baseUrl}/responses`, { origin: 'https://untrusted.example' }), 403);
  assert.equal(await probe(new URL('/responses', f.router.baseUrl)), 403);
});

test('an interrupted upstream stream produces a failure, never a successful empty answer', async t => {
  const f = await fixture(t, async () => sseResponse([{ type: 'response.created', response: { id: 'incomplete' } }]));
  const result = await events(await f.send({ model: 'deepseek/test', input: 'Hello' }));
  assert.equal(result.at(-1).type, 'response.failed');
  assert.ok(!result.some(event => event.type === 'response.completed'));
});

test('usage distinguishes unknown values and does not double-count retries of ledger records', () => {
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage({ input_tokens: 2 }).outputTokens, null);
  assert.equal(geminiUsage({ promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 3 }).output_tokens, 5);
  const entry = { requestId: 'one', provider: 'gemini', model: 'test', usage: { inputTokens: 10, outputTokens: 5 } };
  const summary = summarizeUsage([entry, entry, { requestId: 'two', provider: 'gemini', model: 'test', usage: null }]);
  assert.deepEqual(summary, [{ model: 'gemini/test', requests: 2, inputTokens: 10, outputTokens: 5, unknownUsageRequests: 1 }]);
});

test('namespaced tools retain their identity through a provider that lacks namespaces', () => {
  const original = [{ type: 'namespace', name: 'agents', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object' } }] }];
  const { tools, table } = flattenTools(original);
  const [history] = flattenHistoryTools([{ type: 'function_call', namespace: 'agents', name: 'spawn_agent', arguments: '{}' }]);
  assert.equal(history.name, tools[0].name);
  assert.equal(history.namespace, undefined);
  const restored = restoreToolNames({ type: 'response.output_item.done', item: history }, table);
  assert.equal(restored.item.namespace, 'agents');
  assert.equal(restored.item.name, 'spawn_agent');
});

test('disconnecting cancels an outstanding provider request', async t => {
  let started;
  let cancelled;
  const upstreamStarted = new Promise(resolve => { started = resolve; });
  const upstreamCancelled = new Promise(resolve => { cancelled = resolve; });
  const f = await fixture(t, (_url, { signal }) => new Promise((_resolve, reject) => {
    started();
    signal.addEventListener('abort', () => { cancelled(); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
  }));
  const abort = new AbortController();
  const request = fetch(`${f.router.baseUrl}/responses`, { method: 'POST',
    body: JSON.stringify({ model: 'deepseek/test', input: 'Hello', stream: true }), signal: abort.signal }).catch(error => error);
  await upstreamStarted;
  abort.abort();
  const timer = setTimeout(() => cancelled(new Error('timeout')), 1000);
  assert.equal(await upstreamCancelled, undefined);
  clearTimeout(timer);
  await request;
});

test('native Responses streams may omit Content-Type but must still end with a valid terminal event', async t => {
  const f = await fixture(t, async () => new Response(new TextEncoder().encode(
    'data: {"type":"response.completed","response":{"id":"native","output":[]}}\n\n')));
  const result = await events(await f.send({ model: 'native-test', input: 'Hello' }));
  assert.equal(result.at(-1).type, 'response.completed');
});

test('third-party authentication errors cannot trigger native OpenAI credential recovery', async t => {
  const f = await fixture(t, async () => new Response('private vendor error body', { status: 401 }));
  const response = await f.send({ model: 'deepseek/test', input: 'Hello' });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error.message, /deepseek returned HTTP 401/);
  assert.doesNotMatch(JSON.stringify(body), /private vendor/);
});

test('third-party compaction stores a local summary and expands it before changing providers', async t => {
  let calls = 0;
  const f = await fixture(t, async (_url, options) => {
    const body = JSON.parse(options.body);
    if (calls++ === 0) {
      assert.ok(body.input.every(item => item.type !== 'compaction_trigger'));
      assert.deepEqual(body.tools, []);
      assert.equal(body.tool_choice, 'none');
      return sseResponse([{ type: 'response.completed', response: { id: 'summary', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The tests pass; finish the requested change.' }] },
      ], usage: { input_tokens: 50, output_tokens: 8, total_tokens: 58 } } }]);
    }
    assert.ok(JSON.stringify(body.contents).includes('The tests pass; finish the requested change.'));
    assert.ok(!JSON.stringify(body).includes('harness-summary-v1:'));
    return sseResponse([{ candidates: [{ content: { parts: [{ text: 'Continued.' }] }, finishReason: 'STOP' }] }]);
  });
  const compacted = await events(await f.send({ model: 'deepseek/test', input: [
    { role: 'user', content: 'Keep working on the code.' }, { type: 'compaction_trigger' },
  ] }));
  const item = compacted.at(-1).response.output[0];
  assert.equal(item.type, 'compaction');
  assert.match(item.encrypted_content, /^harness-summary-v1:/);
  const continued = await events(await f.send({ model: 'gemini/test', input: [item, { role: 'user', content: 'Continue.' }] }));
  assert.equal(continued.at(-1).response.output[0].content[0].text, 'Continued.');
});
