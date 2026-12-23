#!/usr/bin/env node
// Explicitly invoked only. This makes a real provider request using existing credentials.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient } from '../src/rpc-client.mjs';

const model = process.argv[2];
if (!model) {
  console.error('Usage: node harness/bin/smoke-live.mjs MODEL_ID (makes one small live provider turn)');
  process.exitCode = 1;
} else {
  const directory = await mkdtemp(join(tmpdir(), 'harness-live-'));
  const launcher = fileURLToPath(new URL('./codex-harness', import.meta.url));
  const rpc = new RpcClient(launcher, { cwd: directory });
  try {
    await rpc.request('initialize', { clientInfo: { name: 'harness_live_smoke', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    rpc.notify('initialized');
    const { thread } = await rpc.request('thread/start', { model, cwd: directory, ephemeral: true,
      approvalPolicy: 'never', sandbox: 'read-only' });
    const { turn } = await rpc.request('turn/start', { threadId: thread.id, model,
      input: [{ type: 'text', text: 'Reply with exactly OK. Do not use tools.', text_elements: [] }] });
    const completed = await rpc.event('turn/completed', params => params.turn.id === turn.id, 60000);
    if (completed.turn.status !== 'completed') throw new Error(completed.turn.error?.message ?? `Turn ${completed.turn.status}`);
    const visible = rpc.events.filter(event => event.method === 'item/agentMessage/delta').map(event => event.params.delta).join('').trim();
    if (visible !== 'OK') throw new Error('The provider turn completed but did not return the expected OK response.');
    console.log(JSON.stringify({ model, status: 'passed', ephemeral: true }));
  } catch (error) {
    console.error(`Live smoke failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await rpc.close();
    await rm(directory, { recursive: true, force: true });
  }
}
