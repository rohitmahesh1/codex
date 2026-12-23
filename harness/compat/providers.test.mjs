import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RpcClient } from '../src/rpc-client.mjs';
import { validateConfig } from '../src/config.mjs';
import { buildCatalog } from '../src/catalog.mjs';
import { startRouter } from '../src/router.mjs';
import { ProviderState } from '../src/state.mjs';
import { UsageLedger } from '../src/usage.mjs';
import { qualifiedToolName } from '../src/tools.mjs';

const binary = process.env.HARNESS_TEST_CODEX;
const stream = events => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });

test('real Codex: provider dropdown, tool execution, same-thread model switch and usage', { skip: !binary, timeout: 90000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'harness-providers-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = validateConfig({ providers: {
    deepseek: { kind: 'responses', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'test', contextWindow: 128000 }] },
    gemini: { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', models: [{ id: 'test', contextWindow: 128000 }] },
  } });
  const catalog = buildCatalog(config, []);
  let deepseekCalls = 0;
  let geminiCalls = 0;
  let delegationCalls = 0;
  let delegatedCalls = 0;
  let childId;
  const router = await startRouter({ config, catalog, nativeModels: [],
    state: new ProviderState(join(home, 'provider-state')), ledger: new UsageLedger(join(home, 'usage.jsonl')),
    env: { DEEPSEEK_API_KEY: 'test-deepseek', GEMINI_API_KEY: 'test-gemini' },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url.includes('deepseek')) {
        if (JSON.stringify(body.input).includes('Delegate the CHILD_TASK to Gemini')) {
          delegationCalls++;
          let item;
          if (delegationCalls === 1) {
            const name = qualifiedToolName('multi_agent_v1', 'spawn_agent');
            assert.ok(body.tools.some(tool => tool.name === name), 'spawn tool is available through a flattened namespace');
            item = { type: 'function_call', id: 'fc_spawn', call_id: 'call_spawn', name,
              arguments: JSON.stringify({ message: 'CHILD_TASK: reply briefly.', model: 'gemini/test', fork_context: false }) };
          } else if (delegationCalls === 2) {
            const result = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_spawn');
            const output = typeof result.output === 'string' ? result.output : result.output.map(part => part.text).join('');
            childId = JSON.parse(output).agent_id;
            assert.ok(childId, output);
            item = { type: 'function_call', id: 'fc_wait', call_id: 'call_wait', name: qualifiedToolName('multi_agent_v1', 'wait_agent'),
              arguments: JSON.stringify({ targets: [childId], timeout_ms: 10000 }) };
          } else {
            assert.ok(JSON.stringify(body.input).includes('Child complete.'), 'parent receives the other provider child result');
            item = { type: 'message', id: 'msg_parent', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Delegation complete.' }] };
          }
          return stream([{ type: 'response.created', response: { id: `parent_${delegationCalls}` } },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response: { id: `parent_${delegationCalls}`, output: [item], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } }]);
        }
        deepseekCalls++;
        let item;
        if (deepseekCalls === 1) {
          assert.ok(body.tools.some(tool => tool.name === 'exec_command'), JSON.stringify(body.tools.map(tool => tool.name ?? tool.type)));
          item = { type: 'function_call', id: 'fc_deepseek', call_id: 'call_deepseek', name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'pwd', workdir: home, yield_time_ms: 1000 }) };
        } else {
          assert.ok(body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_deepseek'));
          item = { type: 'message', id: 'msg_deepseek', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DeepSeek complete.' }] };
        }
        return stream([
          { type: 'response.created', response: { id: `deepseek_${deepseekCalls}` } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: `deepseek_${deepseekCalls}`, output: [item], usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 } } },
        ]);
      }
      if (JSON.stringify(body.contents).includes('CHILD_TASK')) {
        delegatedCalls++;
        return stream([{ candidates: [{ content: { parts: [{ text: 'Child complete.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 } }]);
      }
      geminiCalls++;
      assert.ok(body.contents.some(content => content.parts.some(part => part.text?.includes('DeepSeek complete.'))), 'portable transcript includes previous provider reply');
      if (geminiCalls === 1) {
        const tool = body.tools[0].functionDeclarations.find(tool => tool.parametersJsonSchema?.properties?.cmd);
        assert.ok(tool, JSON.stringify(body.tools[0].functionDeclarations.map(tool => tool.description?.slice(0, 70))));
        return stream([{ candidates: [{ content: { parts: [{ functionCall: { name: tool.name, args: { cmd: 'pwd', workdir: home, yield_time_ms: 1000 } }, thoughtSignature: 'opaque-signature' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 35, candidatesTokenCount: 5, totalTokenCount: 40 } }]);
      }
      assert.ok(body.contents.some(content => content.parts.some(part => part.functionResponse)), 'tool output is replayed to Gemini');
      return stream([{ candidates: [{ content: { parts: [{ text: 'Gemini complete.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, totalTokenCount: 45 } }]);
    },
  });
  t.after(() => router.close());
  await writeFile(join(home, 'models.json'), JSON.stringify(catalog));
  await writeFile(join(home, 'config.toml'), `model = "deepseek/test"
model_provider = "harness"
model_catalog_json = ${JSON.stringify(join(home, 'models.json'))}
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
[features]
image_generation = false
[model_providers.harness]
name = "Harness"
base_url = ${JSON.stringify(router.baseUrl)}
wire_api = "responses"
supports_websockets = false
`);
  const rpc = new RpcClient(binary, { cwd: home, env: { CODEX_HOME: home } });
  t.after(() => rpc.close());
  await rpc.request('initialize', { clientInfo: { name: 'harness_provider_compat', version: '0.1.0' }, capabilities: { experimentalApi: true } });
  rpc.notify('initialized');
  const models = await rpc.request('model/list');
  assert.deepEqual(models.data.map(model => model.model), ['deepseek/test', 'gemini/test']);
  const { thread } = await rpc.request('thread/start', { cwd: home, historyMode: 'paginated' });
  for (const model of ['deepseek/test', 'gemini/test']) {
    const { turn } = await rpc.request('turn/start', { threadId: thread.id, model,
      input: [{ type: 'text', text: 'Print the current directory using a tool, then answer.', text_elements: [] }] });
    const completed = await rpc.event('turn/completed', p => p.turn.id === turn.id);
    assert.equal(completed.turn.status, 'completed', JSON.stringify(completed.turn.error));
    await rpc.event('thread/tokenUsage/updated', p => p.threadId === thread.id);
  }
  assert.equal(deepseekCalls, 2);
  assert.equal(geminiCalls, 2);
  const parent = await rpc.request('turn/start', { threadId: thread.id, model: 'deepseek/test',
    input: [{ type: 'text', text: 'Delegate the CHILD_TASK to Gemini and wait for its result.', text_elements: [] }] });
  const completed = await rpc.event('turn/completed', p => p.turn.id === parent.turn.id);
  assert.equal(completed.turn.status, 'completed', JSON.stringify(completed.turn.error));
  assert.equal(delegatedCalls, 1);
  assert.equal(delegationCalls, 3);
  const child = await rpc.request('thread/resume', { threadId: childId });
  assert.equal(child.model, 'gemini/test');
  assert.equal(child.approvalPolicy, 'never');
});
