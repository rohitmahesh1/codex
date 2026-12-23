import { createInterface } from 'node:readline';
import { once } from 'node:events';

export function clientRequest(message, runtimeProvider = 'openai') {
  if (['thread/list', 'thread/search'].includes(message.method)) {
    const params = { ...message.params };
    if (params.modelProviders == null || (params.modelProviders.length === 1 && ['harness', 'openai'].includes(params.modelProviders[0]))) params.modelProviders = [];
    return { ...message, params };
  }
  if (message.method === 'thread/start') {
    return { ...message, params: { ...message.params, modelProvider: runtimeProvider } };
  }
  // Existing threads have immutable provider identity. Never rewrite it on resume.
  if (message.method === 'model/list') return { ...message, params: { ...message.params, modelProvider: runtimeProvider } };
  return message;
}

/** Preserve bidirectional app-server RPC, including native approval requests. */
export async function proxyAppServer(child, input = process.stdin, output = process.stdout, runtimeProvider = 'openai') {
  const lines = createInterface({ input });
  const forward = (async () => {
    for await (const line of lines) {
      let transformed = line;
      try { transformed = JSON.stringify(clientRequest(JSON.parse(line), runtimeProvider)); } catch { /* Native server owns protocol errors. */ }
      if (!child.stdin.write(transformed + '\n')) await once(child.stdin, 'drain');
    }
    child.stdin.end();
  })();
  child.stdout.pipe(output);
  child.once('exit', () => { lines.close(); input.pause(); });
  child.once('error', () => { lines.close(); input.pause(); });
  await forward;
}
