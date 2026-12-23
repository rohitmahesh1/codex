import assert from 'node:assert/strict';
import { test } from 'node:test';
import { originalGuard, transformEditGuard } from '../src/extension-edit-patch.mjs';

const implementation = `${originalGuard}if(h)a=await e.revertPaginatedConversation(t,o.turnId,g);`;

test('paginated active-turn edit reaches the server that owns interruption', async () => {
  const AsyncFunction = (async () => {}).constructor;
  const original = new AsyncFunction('h', 'g', 'e', 't', 'o', `let a;${implementation}return a;`);
  const patched = new AsyncFunction('h', 'g', 'e', 't', 'o', `let a;${transformEditGuard(implementation)}return a;`);
  let calls = 0;
  const manager = { revertPaginatedConversation: async (thread, turn) => {
    calls++; assert.equal(thread, 'thread'); assert.equal(turn, 'turn'); return 'reverted';
  } };
  const active = [{ status: 'inProgress' }];
  await assert.rejects(original(true, active, manager, 'thread', { turnId: 'turn' }), /while a turn is in progress/);
  assert.equal(calls, 0);
  assert.equal(await patched(true, active, manager, 'thread', { turnId: 'turn' }), 'reverted');
  assert.equal(calls, 1);
  await assert.rejects(patched(false, active, manager, 'thread', { turnId: 'turn' }), /while a turn is in progress/);
  assert.equal(calls, 1, 'legacy rollback retains its existing protection');
  await patched(true, [{ status: 'completed' }], manager, 'thread', { turnId: 'turn' });
  assert.equal(calls, 2);
});

test('an unfamiliar or duplicate implementation is never patched', () => {
  assert.throws(() => transformEditGuard('unrelated code'), /reviewed/);
  assert.throws(() => transformEditGuard(implementation + implementation), /reviewed/);
});
