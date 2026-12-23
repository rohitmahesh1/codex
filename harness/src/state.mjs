import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

/** Opaque provider continuation metadata, kept outside the portable transcript. */
export class ProviderState {
  constructor(directory) { this.directory = directory; }
  path(key) { return join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`); }
  async get(key) {
    try { return JSON.parse(await readFile(this.path(key), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async set(key, value) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.path(key);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  }
}

export async function portableResponsesInput(input, providerId, model, state) {
  if (typeof input === 'string') return input;
  const result = [];
  for (const item of input ?? []) {
    if (item.type === 'reasoning') {
      const owner = item.id ? await state.get(`item:${item.id}`) : null;
      if (owner ? owner.provider === providerId && owner.model === model : providerId === 'openai') result.push(item);
    } else if (item.type === 'compaction') {
      const owner = item.id ? await state.get(`item:${item.id}`) : null;
      if (owner ? owner.provider !== providerId || owner.model !== model : providerId !== 'openai') {
        throw new Error('This history contains provider-specific compaction. Continue with its original provider or start a new chat with a text summary.');
      }
      result.push(item);
    } else result.push(item);
  }
  return result;
}
