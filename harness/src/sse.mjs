/** SSE decoder supporting split UTF-8, CRLF, comments and multiline data. */
export async function* readSse(body, maxEventBytes = 8 * 1024 * 1024) {
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  let bytes = 0;
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (data.length) yield data.join('\n');
        data = []; bytes = 0;
      } else if (line.startsWith('data:')) {
        const value = line.slice(5).replace(/^ /, '');
        bytes += Buffer.byteLength(value);
        if (bytes > maxEventBytes) throw new Error('Upstream SSE event exceeds the configured limit.');
        data.push(value);
      }
    }
    if (Buffer.byteLength(buffer) > maxEventBytes) throw new Error('Upstream SSE line exceeds the configured limit.');
  }
  buffer += decoder.decode();
  if (buffer.trim() || data.length) throw new Error('Upstream closed in the middle of an SSE event.');
}

export function writeSse(response, event) {
  return response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
