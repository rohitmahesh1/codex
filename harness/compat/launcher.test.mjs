import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { RpcClient } from '../src/rpc-client.mjs';

const binary = process.env.HARNESS_TEST_CODEX;
test('launcher shares old chats and preserves existing configuration', { skip: !binary, timeout: 90000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'harness-launcher-'));
  const clients = [];
  let sawSummary = false;
  let sawExpandedSummary = false;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}'); return; }
    let text = '';
    for await (const chunk of req) text += chunk;
    assert.equal(req.headers.authorization, 'Bearer provider-test-key');
    const body = JSON.parse(text);
    assert.equal(body.model, 'test');
    if (JSON.stringify(body.input).includes('Summarize the conversation for another coding assistant')) sawSummary = true;
    if (JSON.stringify(body.input).includes('Conversation summary for continuity:')) sawExpandedSummary = true;
    const item = { type: 'message', id: 'msg_launcher', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Launcher works.' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [{ type: 'response.created', response: { id: 'resp_launcher' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_launcher', output: [item], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } },
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  t.after(async () => {
    for (const client of clients) await client.close();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    await rm(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const originalConfig = `model = "test"
model_provider = "openai"
approval_policy = "never"
sandbox_mode = "read-only"
openai_base_url = "http://127.0.0.1:${server.address().port}"
`;
  await writeFile(join(home, 'config.toml'), originalConfig);
  await writeFile(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'provider-test-key' }));
  const initialize = async client => {
    clients.push(client);
    await client.request('initialize', { clientInfo: { name: 'harness_launcher_compat', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    client.notify('initialized');
    return client;
  };
  const old = await initialize(new RpcClient(binary, { cwd: home, env: { CODEX_HOME: home, DEEPSEEK_API_KEY: 'provider-test-key' } }));
  const { thread } = await old.request('thread/start', { cwd: home, historyMode: 'paginated' });
  const initial = await old.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'A legacy chat', text_elements: [] }] });
  await old.event('turn/completed', params => params.turn.id === initial.turn.id);
  await old.close();
  const config = join(home, 'harness.json');
  await writeFile(config, JSON.stringify({ providers: { openai: { kind: 'openai', models: [] }, deepseek: { kind: 'responses', apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseUrl: `http://127.0.0.1:${server.address().port}`, models: [{ id: 'test', contextWindow: 128000 }] } } }));
  const launcher = fileURLToPath(new URL('../bin/codex-harness', import.meta.url));
  const environment = { CODEX_HOME: home, HARNESS_CODEX_BIN: binary, HARNESS_CONFIG: config, DEEPSEEK_API_KEY: 'provider-test-key' };
  const rpc = await initialize(new RpcClient(launcher, { cwd: home, env: environment }));
  const models = await rpc.request('model/list', { modelProvider: 'openai' });
  assert.ok(models.data.some(model => model.model === 'deepseek/test'));
  const list = await rpc.request('thread/list', { modelProviders: ['harness'] });
  assert.ok(list.data.some(item => item.id === thread.id));
  const resumed = await rpc.request('thread/resume', { threadId: thread.id, modelProvider: 'openai' });
  assert.equal(resumed.modelProvider, 'openai');
  const { turn } = await rpc.request('turn/start', { threadId: thread.id, model: 'deepseek/test', input: [{ type: 'text', text: 'Hello', text_elements: [] }] });
  const completed = await rpc.event('turn/completed', params => params.turn.id === turn.id);
  assert.equal(completed.turn.status, 'completed', JSON.stringify(completed.turn.error));
  await rpc.request('thread/compact/start', { threadId: thread.id });
  const compacting = await rpc.event('item/started', params => params.item.type === 'contextCompaction');
  const compacted = await rpc.event('turn/completed', params => params.turn.id === compacting.turnId);
  assert.equal(compacted.turn.status, 'completed', JSON.stringify(compacted.turn.error));
  const next = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Continue after compaction', text_elements: [] }] });
  const continued = await rpc.event('turn/completed', params => params.turn.id === next.turn.id);
  assert.equal(continued.turn.status, 'completed', JSON.stringify(continued.turn.error));
  assert.ok(sawSummary);
  assert.ok(sawExpandedSummary);
  const effective = await rpc.request('config/read', { includeLayers: false, cwd: home });
  const catalogPath = effective.config.model_catalog_json;
  assert.ok(catalogPath);
  await stat(catalogPath);
  await rpc.close();
  await assert.rejects(stat(catalogPath), { code: 'ENOENT' });
  const restarted = await initialize(new RpcClient(launcher, { cwd: home, env: environment }));
  await restarted.request('thread/resume', { threadId: thread.id });
  const resumedTurn = await restarted.request('turn/start', { threadId: thread.id,
    input: [{ type: 'text', text: 'Continue after the launcher restarted', text_elements: [] }] });
  const resumedCompletion = await restarted.event('turn/completed', params => params.turn.id === resumedTurn.turn.id);
  assert.equal(resumedCompletion.turn.status, 'completed', JSON.stringify(resumedCompletion.turn.error));
  await restarted.close();
  const cli = spawn(launcher, ['exec', '--skip-git-repo-check', '--model', 'deepseek/test', '--json', 'Return a short answer.'],
    { cwd: home, env: { ...process.env, ...environment }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  cli.stdout.on('data', data => { output += data; });
  cli.stderr.on('data', data => { errors += data; });
  const [code] = await once(cli, 'exit');
  assert.equal(code, 0, errors);
  assert.match(output, /Launcher works\./);
  assert.equal(await readFile(join(home, 'config.toml'), 'utf8'), originalConfig);
});
