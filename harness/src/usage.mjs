import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
export function usageAttribution(request, headers) {
  const metadata = request.client_metadata ?? {};
  const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
  return { threadId: id(metadata.thread_id ?? headers['thread-id']), turnId: id(metadata.turn_id),
    parentThreadId: id(metadata.parent_thread_id), rootTurnId: id(metadata.root_turn_id) };
}
export function normalizeUsage(usage) {
  if (!usage) return null;
  return {
    inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens),
    cachedInputTokens: count(usage.input_tokens_details?.cached_tokens),
    reasoningOutputTokens: count(usage.output_tokens_details?.reasoning_tokens),
    totalTokens: count(usage.total_tokens),
  };
}

/** Persist counts and provenance only: never prompts, tools, auth, or reasoning. */
export class UsageLedger {
  constructor(path) { this.path = path; this.tail = Promise.resolve(); }

  record(entry) {
    const operation = this.tail.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await appendFile(this.path, JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  async read() {
    await this.tail;
    let text;
    try { text = await readFile(this.path, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const lines = text.split('\n');
    return lines.filter(Boolean).map((line, index) => {
      try { return JSON.parse(line); }
      catch { throw new Error(`Usage ledger is invalid at line ${index + 1}; preserve it for recovery.`); }
    });
  }
}

export function summarizeUsage(entries) {
  const groups = new Map();
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.requestId)) continue;
    seen.add(entry.requestId);
    const key = `${entry.provider}/${entry.model}`;
    const group = groups.get(key) ?? { model: key, requests: 0, inputTokens: 0, outputTokens: 0, unknownUsageRequests: 0 };
    group.requests++;
    if (entry.usage?.inputTokens == null || entry.usage?.outputTokens == null) group.unknownUsageRequests++;
    group.inputTokens += entry.usage?.inputTokens ?? 0;
    group.outputTokens += entry.usage?.outputTokens ?? 0;
    groups.set(key, group);
  }
  return [...groups.values()];
}
