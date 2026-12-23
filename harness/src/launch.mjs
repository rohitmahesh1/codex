import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderState } from './state.mjs';
import { UsageLedger } from './usage.mjs';
import { startRouter } from './router.mjs';
import { proxyAppServer } from './app-server-proxy.mjs';

export function runtimeOverrides({ config, catalogPath, baseUrl, env }) {
  const values = {
    model_provider: config.providers.openai ? 'openai' : 'harness', model_catalog_json: catalogPath,
    // Mixed catalogs cannot advertise hosted OpenAI tools as universally available.
    web_search: 'disabled', 'features.image_generation': false,
  };
  if (config.providers.openai) values.openai_base_url = baseUrl;
  else Object.assign(values, {
    'model_providers.harness.name': 'Codex Harness',
    'model_providers.harness.base_url': baseUrl,
    'model_providers.harness.wire_api': 'responses',
    'model_providers.harness.requires_openai_auth': false,
    'model_providers.harness.supports_websockets': false,
    'model_providers.harness.capabilities.remote_compaction': 'unsupported',
  });
  if (config.defaultModel) values.model = config.defaultModel;
  else if (!config.providers.openai) {
    const [id, provider] = Object.entries(config.providers).find(([, provider]) => provider.models.length) ?? [];
    if (provider) values.model = `${id}/${provider.models[0].id}`;
  }
  return Object.entries(values).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
}

export async function launch({ binary, args, config, catalog, nativeModels, codexHome, env = process.env,
  fetchImpl, stdio = 'inherit' }) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-harness-'));
  const stateDirectory = join(codexHome, 'harness');
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const catalogPath = join(directory, 'models.json');
  await writeFile(catalogPath, JSON.stringify(catalog), { mode: 0o600 });
  const router = await startRouter({ config, catalog, nativeModels,
    state: new ProviderState(join(stateDirectory, 'provider-state')),
    ledger: new UsageLedger(join(stateDirectory, 'usage.jsonl')), env, fetchImpl });
  let child;
  const cleanup = async () => { await router.close(); await rm(directory, { recursive: true, force: true }); };
  try {
    const appServer = args.includes('app-server') && !args.some(arg => ['generate-json-schema', 'generate-ts'].includes(arg));
    if (appServer && args.some(arg => arg === '--listen' || arg.startsWith('--listen='))) throw new Error('The harness app-server launcher currently supports its default stdio transport.');
    const overrides = runtimeOverrides({ config, catalogPath, baseUrl: router.baseUrl, env });
    child = spawn(binary, [...overrides, ...args], {
      env: { ...env, CODEX_HOME: codexHome },
      stdio: appServer ? ['pipe', 'pipe', 'inherit'] : stdio,
    });
    const ended = once(child, 'exit');
    const onSignal = signal => child.kill(signal);
    const sigint = () => onSignal('SIGINT');
    const sigterm = () => onSignal('SIGTERM');
    process.on('SIGINT', sigint);
    process.on('SIGTERM', sigterm);
    const proxy = appServer ? proxyAppServer(child, process.stdin, process.stdout, config.providers.openai ? 'openai' : 'harness').catch(error => {
      if (child.exitCode === null) { console.error(`App-server transport failed: ${error.code ?? 'connection closed'}`); child.kill('SIGTERM'); }
    }) : null;
    try {
      const [code, signal] = await ended;
      if (proxy) await proxy;
      return code ?? (signal === 'SIGINT' ? 130 : 1);
    } finally {
      process.off('SIGINT', sigint);
      process.off('SIGTERM', sigterm);
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await cleanup();
  }
}
