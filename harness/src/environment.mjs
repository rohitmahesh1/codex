import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Read literal KEY=value credentials; never execute shell expansions or print values. */
export async function loadEnvironment(env = process.env) {
  const path = env.HARNESS_ENV_FILE ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'codex-harness', 'credentials.env');
  let text;
  try {
    const info = await stat(path);
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error(`Restrict ${path} to its owner with chmod 600 before using it.`);
    text = await readFile(path, 'utf8');
  } catch (error) { if (error.code === 'ENOENT' && !env.HARNESS_ENV_FILE) return { ...env }; throw error; }
  const result = { ...env };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error(`Invalid credentials file ${path}; use literal KEY=value lines.`);
    if (!result[match[1]]) result[match[1]] = match[2];
  }
  return result;
}
