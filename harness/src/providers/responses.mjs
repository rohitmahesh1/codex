import { readSse, writeSse } from '../sse.mjs';
import { portableResponsesInput } from '../state.mjs';
import { flattenTools, flattenHistoryTools, restoreToolNames } from '../tools.mjs';

const openaiHeaders = ['authorization', 'chatgpt-account-id', 'openai-organization', 'openai-project',
  'openai-beta', 'originator', 'version', 'session_id', 'conversation_id', 'session-id', 'thread-id',
  'x-codex-turn-metadata', 'x-codex-turn-state', 'x-codex-beta-features'];

export function responsesDestination(route, incoming) {
  if (route.provider.kind !== 'openai') return {
    url: `${route.provider.baseUrl.replace(/\/$/, '')}/responses`,
    headers: { authorization: `Bearer ${route.apiKey}`, 'content-type': 'application/json' },
  };
  if (!incoming.authorization) throw Object.assign(new Error('OpenAI authentication is unavailable. Run codex login with ChatGPT or an API key.'), { status: 401 });
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream' };
  for (const name of openaiHeaders) if (typeof incoming[name] === 'string') headers[name] = incoming[name];
  return { url: incoming['chatgpt-account-id']
    ? 'https://chatgpt.com/backend-api/codex/responses' : 'https://api.openai.com/v1/responses', headers };
}

export async function streamResponses({ request, route, incomingHeaders, response, state, signal, fetchImpl = fetch }) {
  const destination = responsesDestination(route, incomingHeaders);
  const body = route.provider.kind === 'openai' ? { ...request } : Object.fromEntries(
    Object.entries(request).filter(([key]) => ['model', 'instructions', 'input', 'tools', 'tool_choice',
      'parallel_tool_calls', 'reasoning', 'text', 'max_output_tokens', 'temperature', 'top_p'].includes(key)));
  body.model = route.model;
  body.input = await portableResponsesInput(body.input, route.providerId, route.model, state);
  let table;
  if (route.provider.kind !== 'openai') {
    const flattened = flattenTools(body.tools);
    body.tools = flattened.tools;
    table = flattened.table;
    body.input = flattenHistoryTools(body.input);
    if (route.providerId === 'deepseek') {
      if (Array.isArray(body.input)) body.input = body.input.map(item => item.role === 'developer' ? { ...item, role: 'system' } : item);
      for (const tool of body.tools) {
        if (!['function', 'custom'].includes(tool.type) || (tool.type === 'custom' && tool.name !== 'apply_patch')) {
          throw new Error(`The DeepSeek adapter does not support tool ${tool.name ?? tool.type}. Disable this tool for the selected model.`);
        }
      }
    }
  }
  body.stream = true;
  body.store = false;
  const upstream = await fetchImpl(destination.url, { method: 'POST', headers: destination.headers,
    body: JSON.stringify(body), signal, redirect: 'error' });
  if (!upstream.ok) {
    await upstream.body?.cancel();
    throw Object.assign(new Error(`${route.providerId} returned HTTP ${upstream.status}. Check authentication, model access and provider limits.`), { status: upstream.status });
  }
  if (upstream.headers.has('content-type') && !upstream.headers.get('content-type').includes('text/event-stream')) {
    const type = upstream.headers.get('content-type') ?? 'missing Content-Type';
    await upstream.body?.cancel(); throw new Error(`${route.providerId} did not return an SSE stream (HTTP ${upstream.status}, ${type}).`);
  }
  const headers = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
  if (route.provider.kind === 'openai') for (const [name, value] of upstream.headers) {
    if (name.startsWith('x-codex-') || name.startsWith('x-ratelimit-') || name === 'x-request-id') headers[name] = value;
  }
  response.writeHead(200, headers);
  let completed;
  let terminal;
  for await (const data of readSse(upstream.body)) {
    if (data === '[DONE]') continue;
    let event = JSON.parse(data);
    if (table) event = restoreToolNames(event, table);
    if (event.type === 'response.output_item.done' && event.item?.id) {
      await state.set(`item:${event.item.id}`, { provider: route.providerId, model: route.model });
    }
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
      if (completed) throw new Error('Provider sent more than one terminal response.');
      completed = { responseId: event.response?.id, usage: event.response?.usage, status: event.type.slice('response.'.length) };
      terminal = event;
      for (const item of event.response?.output ?? []) if (item.id) {
        await state.set(`item:${item.id}`, { provider: route.providerId, model: route.model });
      }
    }
    if (event !== terminal) await writeSse(response, event);
  }
  if (!completed) throw new Error(`${route.providerId} stream ended without a terminal response.`);
  await writeSse(response, terminal);
  response.end();
  return completed;
}
