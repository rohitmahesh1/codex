import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, copyFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

// This is a deliberately narrow, reversible compatibility patch, not a fork of
// the proprietary webview. Unknown extension builds must be reviewed separately.
export const supportedBuild = Object.freeze({
  version: '26.1201.41126',
  asset: 'webview/assets/async/874954.fc6cc5803e.js',
  sha256: '242c22779b9f3457a328970ba13dc9981670a90420f77e1e00b5daf4c4b5de90',
});
export const originalGuard = 'if(g.some(({status:e})=>"inProgress"===e))throw Error("Cannot edit a message while a turn is in progress.");';
export const patchedGuard = originalGuard.replace('if(g.some', 'if(!h&&g.some');
const digest = source => createHash('sha256').update(source).digest('hex');

export function transformEditGuard(source) {
  if (source.split(originalGuard).length !== 2 || !source.includes('if(h)a=await e.revertPaginatedConversation(t,o.turnId,g);')) {
    throw new Error('Expected exactly one reviewed paginated edit implementation. No file changed.');
  }
  return source.replace(originalGuard, patchedGuard);
}

export async function patchExtension(directory, action = 'check') {
  if (!['check', 'apply', 'restore'].includes(action)) throw new Error('Use check, apply, or restore.');
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (manifest.version !== supportedBuild.version || manifest.publisher !== 'openai' || manifest.name !== 'chatgpt') {
    throw new Error(`Unsupported extension; only openai.chatgpt ${supportedBuild.version} has been reviewed.`);
  }
  const path = join(directory, supportedBuild.asset);
  const backup = `${path}.harness-original`;
  const source = await readFile(path, 'utf8');
  const unpatched = digest(source) === supportedBuild.sha256;
  let original = source;
  if (!unpatched) {
    original = await readFile(backup, 'utf8').catch(() => { throw new Error('Unknown bundle and no verified backup. No file changed.'); });
    if (digest(original) !== supportedBuild.sha256 || source !== transformEditGuard(original)) {
      throw new Error('Bundle or backup differs from the reviewed build. No file changed.');
    }
  }
  if (action === 'check') return { version: manifest.version, patched: !unpatched };
  const next = action === 'restore' ? original : transformEditGuard(original);
  if (next === source) return { version: manifest.version, patched: action === 'apply', changed: false };
  if (unpatched && action === 'apply') {
    try { await copyFile(path, backup, 1); }
    catch (error) {
      if (error.code !== 'EEXIST' || digest(await readFile(backup)) !== supportedBuild.sha256) throw error;
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, next, { mode: (await stat(path)).mode, flag: 'wx' });
  await rename(temporary, path);
  return { version: manifest.version, patched: action === 'apply', changed: true, backup };
}
