import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';
import { resolveModel } from './config.mjs';
import { streamResponses } from './providers/responses.mjs';
import { streamGemini } from './providers/gemini.mjs';
import { normalizeUsage, usageAttribution } from './usage.mjs';
import { writeSse } from './sse.mjs';
import { expandLocalSummaries, compactPortable } from './compaction.mjs';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw Object.assign(new Error('Inference request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  let body = Buffer.concat(chunks);
  const encoding = req.headers['content-encoding'];
  const decompress = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, zstd: zlib.zstdDecompressSync };
  if (encoding && encoding !== 'identity') {
    if (!decompress[encoding]) throw Object.assign(new Error(`Unsupported request encoding ${encoding}.`), { status: 415 });
    body = decompress[encoding](body, { maxOutputLength: MAX_BODY_BYTES });
  }
  try { return JSON.parse(body.toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON inference request.'), { status: 400 }); }
}

export async function startRouter({ config, catalog, nativeModels, state, ledger,
  env = process.env, fetchImpl = fetch, onWarning = message => console.error(message) }) {
  const secret = randomBytes(24).toString('hex');
  const prefix = `/${secret}/v1`;
  const nativeIds = new Set(nativeModels.map(model => model.slug));
  const active = new Set();
  const server = createServer(async (req, res) => {
    if (req.headers.origin || !req.url.startsWith(`${prefix}/`)) { res.writeHead(403).end(); return; }
    const path = req.url.slice(prefix.length).split('?')[0];
    if (req.method === 'GET' && path === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog)); return;
    }
    if (req.method !== 'POST' || path !== '/responses') {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Unsupported harness endpoint.' } })); return;
    }
    const abort = new AbortController();
    active.add(abort);
    const timeout = setTimeout(() => abort.abort(new Error('Inference request timed out.')), 15 * 60 * 1000);
    req.on('aborted', () => abort.abort());
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    const requestId = randomUUID();
    let route;
    let result;
    let attribution;
    try {
      const request = await readJson(req);
      attribution = usageAttribution(request ?? {}, req.headers);
      if (!request || typeof request.model !== 'string') throw Object.assign(new Error('A model id is required.'), { status: 400 });
      if (request.stream === false) throw Object.assign(new Error('The harness inference endpoint requires stream: true.'), { status: 400 });
      route = resolveModel(config, request.model, nativeIds);
      request.input = await expandLocalSummaries(request.input, state);
      if (route.provider.kind !== 'openai') {
        route.apiKey = env[route.provider.apiKeyEnv];
        if (!route.apiKey) throw Object.assign(new Error(`Set ${route.provider.apiKeyEnv} to use ${route.providerId}.`), { status: 401 });
      }
      const options = { request, route, incomingHeaders: req.headers, response: res, state, signal: abort.signal, fetchImpl };
      const adapter = route.provider.kind === 'gemini' ? streamGemini : streamResponses;
      result = route.provider.kind !== 'openai' && request.input?.some?.(item => item.type === 'compaction_trigger')
        ? await compactPortable(options, adapter) : await adapter(options);
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        // Provider error bodies can contain prompt text or credentials. Only our
        // own bounded diagnostic messages are surfaced; transport errors are generic.
        const message = error instanceof TypeError || error instanceof SyntaxError || error.name === 'AbortError'
          ? 'Provider connection failed or was cancelled.' : error.message;
        if (res.headersSent) {
          await writeSse(res, { type: 'response.failed', response: { id: `resp_${requestId}`, status: 'failed', error: { code: 'harness_provider_error', message } } }).catch(() => {});
          res.end();
        } else res.writeHead(route?.provider.kind !== 'openai' && [401, 403].includes(error.status)
          ? 400 // Do not make native Codex refresh OpenAI credentials for another vendor.
          : error.status >= 400 && error.status < 600 ? error.status : 400,
          { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }));
      }
    } finally {
      clearTimeout(timeout);
      active.delete(abort);
      if (route) {
        await ledger.record({ requestId, ...attribution, responseId: result?.responseId ?? null,
          provider: route.providerId, model: route.model,
          status: result?.status ?? (abort.signal.aborted ? 'cancelled' : 'failed'),
          usage: normalizeUsage(result?.usage) }).catch(() => onWarning('Harness could not persist usage counts.'));
      }
    }
  });
  // Native OpenAI sessions probe WebSockets even with an HTTP-only catalog.
  // Codex treats 426 as a session-wide HTTP fallback instead of retrying upgrades.
  server.on('upgrade', (req, socket) => {
    const allowed = !req.headers.origin && req.url.split('?')[0] === `${prefix}/responses`;
    socket.end(`HTTP/1.1 ${allowed ? '426 Upgrade Required' : '403 Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  server.requestTimeout = 60000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}${prefix}`,
    close: () => new Promise(resolve => {
      for (const abort of active) abort.abort();
      server.closeAllConnections();
      server.close(async () => { await ledger.tail.catch(() => {}); resolve(); });
    }),
  };
}
