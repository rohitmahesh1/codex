import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RpcClient } from '../src/rpc-client.mjs';

const binary = process.env.HARNESS_TEST_CODEX;

test('real app-server: edit, resend, cold resume and unified history', { skip: !binary, timeout: 90000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'harness-compat-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let requests = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    const id = `resp_${++requests}`;
    if (body.includes('Hold this turn for editing')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'response.created', response: { id } })}\n\n`);
      return;
    }
    const message = { type: 'message', id: `msg_${requests}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Compatibility reply.' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { id, status: 'completed', output: [message],
        usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } },
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const catalog = JSON.parse(await readFile(new URL('../../codex-rs/models-manager/models.json', import.meta.url)));
  const model = { ...catalog.models.find(m => m.slug === 'gpt-5.5'), slug: 'harness-test',
    display_name: 'Harness test', prefer_websockets: false, use_responses_lite: false,
    base_instructions: 'Reply briefly.', model_messages: null, minimal_client_version: '0.0.0' };
  await writeFile(join(home, 'models.json'), JSON.stringify({ models: [model] }));
  await writeFile(join(home, 'config.toml'), `model = "harness-test"
model_provider = "harness_test"
model_catalog_json = ${JSON.stringify(join(home, 'models.json'))}
approval_policy = "never"
sandbox_mode = "read-only"
[model_providers.harness_test]
name = "Harness test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
supports_websockets = false
`);
  const start = async () => {
    const rpc = new RpcClient(binary, { cwd: home, env: { CODEX_HOME: home } });
    t.after(() => rpc.close());
    await rpc.request('initialize', { clientInfo: { name: 'harness_compat', version: '0.1.0' },
      capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    return rpc;
  };
  let rpc = await start();
  const { thread } = await rpc.request('thread/start', { cwd: home, historyMode: 'paginated' });
  const send = async text => {
    const result = await rpc.request('turn/start', { threadId: thread.id,
      input: [{ type: 'text', text, text_elements: [] }] });
    const completed = await rpc.event('turn/completed', p => p.threadId === thread.id && p.turn.id === result.turn.id);
    assert.equal(completed.turn.status, 'completed', JSON.stringify(completed.turn.error));
    return result.turn.id;
  };
  const first = await send('First prompt');
  const second = await send('Prompt to edit');
  const reverted = await rpc.request('thread/revert', { threadId: thread.id, beforeTurnId: second });
  assert.equal(reverted.thread.id, thread.id);
  const third = await send('Edited prompt');
  assert.notEqual(third, second);
  const listed = await rpc.request('thread/list', { modelProviders: [] });
  assert.ok(listed.data.some(item => item.id === thread.id));
  const active = await rpc.request('turn/start', { threadId: thread.id,
    input: [{ type: 'text', text: 'Hold this turn for editing', text_elements: [] }] });
  await rpc.event('turn/started', p => p.turn.id === active.turn.id);
  const deadline = Date.now() + 5000;
  while (requests < 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests, 4, 'active turn reached the mock inference server');
  await rpc.request('thread/revert', { threadId: thread.id, beforeTurnId: active.turn.id });
  const fourth = await send('Edited while the previous turn was running');
  await rpc.close();
  rpc = await start();
  await rpc.request('thread/resume', { threadId: thread.id });
  const turns = await rpc.request('thread/turns/list', { threadId: thread.id });
  assert.deepEqual(new Set(turns.data.map(turn => turn.id)), new Set([first, third, fourth]));
  assert.equal(requests, 5);
});
