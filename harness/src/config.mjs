import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const defaultConfig = Object.freeze({
  providers: {
    openai: { kind: 'openai', models: [] },
    deepseek: { kind: 'responses', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', discover: true,
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 128000, modalities: ['text', 'image'] }] },
    gemini: { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', discover: true,
      models: [{ id: 'gemini-helium', name: 'Gemini Helium', contextWindow: 128000, modalities: ['text', 'image'] }] },
  },
});

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Harness config must be an object.');
  const config = { ...raw, providers: raw.providers ?? defaultConfig.providers };
  if (!config.providers || typeof config.providers !== 'object' || Array.isArray(config.providers)) throw new Error('providers must be an object.');
  for (const [id, provider] of Object.entries(config.providers)) {
    if (!/^[a-z][a-z0-9_-]*$/.test(id) || !['openai', 'responses', 'gemini'].includes(provider.kind)) throw new Error(`Invalid provider: ${id}`);
    if (provider.kind === 'openai' && id !== 'openai') throw new Error('The native OpenAI route must be named openai.');
    if (provider.kind !== 'openai') {
      const url = new URL(provider.baseUrl);
      if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) {
        throw new Error(`${id}: use HTTPS or a loopback HTTP endpoint without URL credentials, queries, or fragments.`);
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv ?? '')) throw new Error(`${id}: apiKeyEnv must name an environment variable.`);
    } else if (provider.baseUrl) throw new Error('OpenAI destinations are fixed; configure custom endpoints as a separate responses provider.');
    if (!Array.isArray(provider.models)) throw new Error(`${id}: models must be an array.`);
    const seen = new Set();
    for (const model of provider.models) {
      if (!model.id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model.id) || seen.has(model.id)) throw new Error(`${id}: invalid or duplicate model id.`);
      if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1024) throw new Error(`${id}/${model.id}: set a verified contextWindow of at least 1024.`);
      if (model.modalities && (!Array.isArray(model.modalities) || model.modalities.some(m => !['text', 'image'].includes(m)))) throw new Error(`${id}/${model.id}: unsupported modality.`);
      if (model.reasoningEfforts && (!Array.isArray(model.reasoningEfforts) || model.reasoningEfforts.some(e => !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(e)))) throw new Error(`${id}/${model.id}: invalid reasoningEfforts.`);
      seen.add(model.id);
    }
  }
  return config;
}

export async function loadConfig(env = process.env) {
  const path = env.HARNESS_CONFIG ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'codex-harness', 'config.json');
  try { return validateConfig(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if (error.code === 'ENOENT' && !env.HARNESS_CONFIG) return validateConfig(structuredClone(defaultConfig));
    throw new Error(`Cannot load harness config ${path}: ${error.message}`);
  }
}

export function resolveModel(config, model, nativeModels) {
  if (nativeModels.has(model)) {
    if (!config.providers.openai) throw new Error('The OpenAI provider is disabled.');
    return { providerId: 'openai', provider: config.providers.openai, model };
  }
  const aliases = Object.entries(config.providers).filter(([, provider]) => provider.kind !== 'openai')
    .flatMap(([providerId, provider]) => provider.models.filter(candidate => candidate.id === model)
      .map(metadata => ({ providerId, provider, model, metadata })));
  if (aliases.length === 1) return aliases[0];
  if (aliases.length > 1) throw new Error(`Ambiguous model ${model}; use a provider/model id.`);
  const slash = model.indexOf('/');
  const providerId = model.slice(0, slash);
  const provider = config.providers[providerId];
  const selected = provider?.models.find(candidate => candidate.id === model.slice(slash + 1));
  if (slash < 1 || !selected || provider.kind === 'openai') throw new Error(`Unknown model ${model}; choose an entry from the configured catalog.`);
  return { providerId, provider, model: selected.id, metadata: selected };
}
