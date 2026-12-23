import { createHash, randomUUID } from 'node:crypto';
import { readSse, writeSse } from '../sse.mjs';

const callKey = id => `gemini-call:${id}`;

function toolTable(tools = []) {
  const entries = new Map();
  function add(tool, namespace) {
    if (tool.type === 'namespace') {
      for (const child of tool.tools ?? []) add(child, tool.name);
      return;
    }
    if (!['function', 'custom'].includes(tool.type)) throw new Error(`Gemini adapter does not support the server tool ${tool.type}. Disable it for this model.`);
    const key = JSON.stringify([namespace ?? '', tool.name]);
    if ([...entries.values()].some(entry => entry.key === key)) throw new Error('Duplicate tool declaration.');
    // Opaque short names avoid provider-specific naming restrictions/collisions.
    const name = `fn_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
    if (entries.has(name)) throw new Error('Tool declaration identity collision.');
    entries.set(name, { key, ...tool, namespace });
  }
  tools.forEach(tool => add(tool));
  return entries;
}

function parts(content) {
  if (typeof content === 'string') return [{ text: content }];
  return (content ?? []).map(part => {
    if (['input_text', 'output_text', 'text'].includes(part.type)) return { text: part.text };
    if (part.type === 'input_image') {
      const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(part.image_url ?? '');
      if (!match) throw new Error('Gemini image input requires an inline data URL. Attach the image locally.');
      return { inlineData: { mimeType: match[1], data: match[2] } };
    }
    throw new Error(`Gemini adapter cannot represent content type ${part.type}.`);
  });
}

export async function toGeminiRequest(request, route, state) {
  const table = toolTable(request.tools);
  const contents = [];
  const system = request.instructions ? [{ text: request.instructions }] : [];
  const calls = new Map();
  const append = (role, items) => {
    if (!items.length) return;
    if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...items);
    else contents.push({ role, parts: items });
  };
  const input = typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : request.input ?? [];
  for (const item of input) {
    if (!item.type || item.type === 'message') {
      if (['system', 'developer'].includes(item.role)) system.push(...parts(item.content));
      else if (['user', 'assistant'].includes(item.role)) {
        const content = parts(item.content);
        const saved = item.id ? await state.get(`gemini-message:${item.id}`) : null;
        if (content.length && saved?.provider === route.providerId && saved.model === route.model && saved.signature) content.at(-1).thoughtSignature = saved.signature;
        append(item.role === 'assistant' ? 'model' : 'user', content);
      }
      else throw new Error(`Unsupported message role ${item.role}.`);
    } else if (['function_call', 'custom_tool_call'].includes(item.type)) {
      const saved = await state.get(callKey(item.call_id));
      const own = saved?.provider === route.providerId && saved.model === route.model;
      calls.set(item.call_id, { item, saved: own ? saved : null });
      if (own) {
        const part = { functionCall: { name: saved.apiName,
          args: item.type === 'custom_tool_call' ? { input: item.input } : JSON.parse(item.arguments) } };
        if (saved.signature) part.thoughtSignature = saved.signature;
        if (saved.apiId) part.functionCall.id = saved.apiId;
        append('model', [part]);
      } else append('model', [{ text: `Previous tool call ${item.namespace ? item.namespace + '.' : ''}${item.name} (${item.call_id}):\n${item.arguments ?? item.input}` }]);
    } else if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      const call = calls.get(item.call_id);
      if (!call) throw new Error(`Tool output ${item.call_id} has no preceding call in the supplied history.`);
      if (call.saved) {
        const outputParts = parts(item.output);
        const result = outputParts.filter(part => part.text != null).map(part => part.text).join('\n');
        const response = { name: call.saved.apiName, response: { result } };
        const media = outputParts.filter(part => part.inlineData);
        if (media.length) {
          response.parts = media.map((part, index) => ({ inlineData: { ...part.inlineData, displayName: `tool_media_${index}` } }));
          response.response.media = response.parts.map(part => ({ $ref: part.inlineData.displayName }));
        }
        if (call.saved.apiId) response.id = call.saved.apiId;
        append('user', [{ functionResponse: response }]);
      } else append('user', [{ text: `Previous tool result (${item.call_id}):` }, ...parts(item.output)]);
    } else if (item.type === 'reasoning') {
      // Provider-private continuation state is not portable conversation text.
    } else if (item.type === 'compaction') {
      throw new Error('Gemini cannot continue provider-specific compacted history. Use a text summary in a new chat.');
    } else throw new Error(`Gemini adapter cannot represent history item ${item.type}.`);
  }
  const body = { contents };
  if (system.length) body.systemInstruction = { parts: system };
  if (table.size) body.tools = [{ functionDeclarations: [...table].map(([name, tool]) => ({
    name, description: tool.description ?? tool.name,
    parametersJsonSchema: tool.type === 'custom'
      ? { type: 'object', properties: { input: { type: 'string', description: tool.description ?? 'Tool input' } }, required: ['input'] }
      : tool.parameters ?? { type: 'object', properties: {} },
  })) }];
  const generationConfig = {};
  if (request.max_output_tokens) generationConfig.maxOutputTokens = request.max_output_tokens;
  if (request.temperature != null) generationConfig.temperature = request.temperature;
  if (request.reasoning?.effort && request.reasoning.effort !== 'none') {
    generationConfig.thinkingConfig = /^gemini-2\.5/.test(route.model)
      ? { thinkingBudget: { low: 1024, medium: 8192, high: 24576 }[request.reasoning.effort], includeThoughts: false }
      : { thinkingLevel: request.reasoning.effort.toUpperCase(), includeThoughts: false };
  }
  if (request.text?.format && request.text.format.type !== 'text') {
    if (request.text.format.type !== 'json_schema') throw new Error('Unsupported Gemini output format.');
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = request.text.format.schema;
  }
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  if (request.tool_choice === 'none') body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
  else if (request.tool_choice === 'required') body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
  else if (request.tool_choice && request.tool_choice !== 'auto') throw new Error('Named tool_choice is not supported by the Gemini adapter.');
  return { body, table };
}

export function geminiUsage(usage) {
  if (!usage) return undefined;
  const input = usage.promptTokenCount;
  const reasoning = usage.thoughtsTokenCount ?? 0;
  const output = (usage.candidatesTokenCount ?? 0) + reasoning;
  return { input_tokens: input, output_tokens: output,
    total_tokens: usage.totalTokenCount ?? (input + output),
    input_tokens_details: { cached_tokens: usage.cachedContentTokenCount ?? 0 },
    output_tokens_details: { reasoning_tokens: reasoning } };
}

export async function streamGemini({ request, route, state, response, signal, fetchImpl = fetch }) {
  const { body, table } = await toGeminiRequest(request, route, state);
  const url = `${route.provider.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(route.model)}:streamGenerateContent?alt=sse`;
  const upstream = await fetchImpl(url, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-goog-api-key': route.apiKey,
  }, body: JSON.stringify(body), signal, redirect: 'error' });
  if (!upstream.ok) {
    await upstream.body?.cancel();
    throw Object.assign(new Error(`Gemini returned HTTP ${upstream.status}. Check the configured model, API key and provider limits.`), { status: upstream.status });
  }
  if (!upstream.headers.get('content-type')?.includes('text/event-stream')) {
    await upstream.body?.cancel(); throw new Error('Gemini did not return an SSE stream.');
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const id = `resp_harness_${randomUUID()}`;
  const output = [];
  let message;
  let sequence = 0;
  let usage;
  let finish;
  let textSignature;
  const emit = event => writeSse(response, { ...event, sequence_number: sequence++ });
  await emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
  for await (const data of readSse(upstream.body)) {
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error('Gemini returned a streaming error.');
    if (chunk.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt: ${chunk.promptFeedback.blockReason}.`);
    if (chunk.usageMetadata) usage = geminiUsage(chunk.usageMetadata);
    if ((chunk.candidates?.length ?? 0) > 1) throw new Error('Expected exactly one Gemini candidate.');
    const candidate = chunk.candidates?.[0];
    if (candidate?.finishReason) finish = candidate.finishReason;
    for (const part of candidate?.content?.parts ?? []) {
      if (part.thought) continue;
      if (part.thoughtSignature && !part.functionCall) textSignature = part.thoughtSignature;
      if (part.text) {
        if (!message) {
          message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', status: 'in_progress', content: [{ type: 'output_text', text: '' }] };
          output.push(message);
          await emit({ type: 'response.output_item.added', output_index: output.length - 1, item: structuredClone(message) });
          await emit({ type: 'response.content_part.added', item_id: message.id, output_index: output.length - 1, content_index: 0, part: { type: 'output_text', text: '' } });
        }
        message.content[0].text += part.text;
        await emit({ type: 'response.output_text.delta', item_id: message.id, output_index: output.indexOf(message), content_index: 0, delta: part.text });
      }
      if (part.functionCall) {
        const tool = table.get(part.functionCall.name);
        if (!tool) throw new Error('Gemini returned an undeclared tool.');
        const callId = `call_${randomUUID()}`;
        const item = { id: `fc_${randomUUID()}`, call_id: callId, name: tool.name,
          ...(tool.namespace ? { namespace: tool.namespace } : {}), status: 'completed',
          ...(tool.type === 'custom'
            ? { type: 'custom_tool_call', input: part.functionCall.args?.input }
            : { type: 'function_call', arguments: JSON.stringify(part.functionCall.args ?? {}) }) };
        if (tool.type === 'custom' && typeof item.input !== 'string') throw new Error('Gemini returned an invalid custom tool input.');
        await state.set(callKey(callId), { provider: route.providerId, model: route.model,
          apiName: part.functionCall.name, apiId: part.functionCall.id, signature: part.thoughtSignature });
        output.push(item);
        await emit({ type: 'response.output_item.added', output_index: output.length - 1, item: { ...item, status: 'in_progress' } });
        await emit({ type: 'response.output_item.done', output_index: output.length - 1, item });
      }
      if (part.inlineData || part.executableCode || part.codeExecutionResult) throw new Error('Gemini returned an unsupported output modality.');
    }
  }
  if (!finish) throw new Error('Gemini stream ended without a finish reason.');
  if (!['STOP', 'MAX_TOKENS'].includes(finish)) throw new Error(`Gemini stopped with ${finish}; the response was not completed.`);
  if (message) {
    if (textSignature) await state.set(`gemini-message:${message.id}`, { provider: route.providerId, model: route.model, signature: textSignature });
    message.status = 'completed';
    await emit({ type: 'response.output_text.done', item_id: message.id, output_index: output.indexOf(message), content_index: 0, text: message.content[0].text });
    await emit({ type: 'response.output_item.done', output_index: output.indexOf(message), item: message });
  }
  const result = { id, model: request.model, output, status: finish === 'STOP' ? 'completed' : 'incomplete',
    ...(usage ? { usage } : {}), ...(finish === 'MAX_TOKENS' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}) };
  await emit({ type: `response.${result.status}`, response: result });
  response.end();
  return { responseId: id, usage, status: result.status };
}
