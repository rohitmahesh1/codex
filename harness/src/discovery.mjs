import { validateConfig } from './config.mjs';

/** Discovery is opt-in per provider and never uses credentials from another one. */
export async function discoverModels(config, { env = process.env, fetchImpl = fetch, warn = message => console.error(message) } = {}) {
  const result = structuredClone(config);
  await Promise.all(Object.entries(result.providers).map(async ([id, provider]) => {
    if (!provider.discover || provider.kind === 'openai' || !env[provider.apiKeyEnv]) return;
    const discovered = new Map(provider.models.map(model => [model.id, model]));
    try {
      let pageToken;
      const seenPages = new Set();
      for (let page = 0; page < 20; page++) {
        const url = new URL(`${provider.baseUrl.replace(/\/$/, '')}/models`);
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const response = await fetchImpl(url, { headers: provider.kind === 'gemini'
          ? { 'x-goog-api-key': env[provider.apiKeyEnv] } : { authorization: `Bearer ${env[provider.apiKeyEnv]}` },
          signal: AbortSignal.timeout(5000), redirect: 'error' });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
        const data = await response.json();
        const models = provider.kind === 'gemini' ? data.models : data.data;
        if (!Array.isArray(models)) throw new Error('Invalid model list');
        for (const model of models) {
          if (provider.kind === 'gemini' && !model.supportedGenerationMethods?.includes('generateContent')) continue;
          const modelId = provider.kind === 'gemini' ? model.name?.replace(/^models\//, '') : model.id;
          if (!modelId) continue;
          if (provider.kind === 'gemini' && (!modelId.startsWith('gemini-') || /(?:image|tts|audio|robotics)/i.test(modelId))) continue;
          if (discovered.has(modelId)) continue;
          discovered.set(modelId, { id: modelId, name: model.displayName ?? `${id} / ${modelId}`,
            contextWindow: model.inputTokenLimit ?? provider.discoveryContextWindow ?? 128000,
            modalities: ['text'],
            ...(provider.kind === 'gemini' && /^gemini-2\.(0|1)/.test(modelId) ? { reasoningEfforts: [] } : {}),
          });
        }
        pageToken = data.nextPageToken;
        if (!pageToken) break;
        if (seenPages.has(pageToken)) throw new Error('Repeated model-list page token');
        seenPages.add(pageToken);
        if (page === 19) throw new Error('Model discovery exceeded the page limit');
      }
      // User-specified capability metadata wins over conservative discovery defaults.
      for (const model of provider.models) discovered.set(model.id, model);
      const candidate = { ...provider, models: [...discovered.values()] };
      validateConfig({ providers: { [id]: candidate } });
      provider.models = candidate.models;
    } catch {
      warn(`Could not refresh ${id} models; using its configured catalog.`);
    }
  }));
  return validateConfig(result);
}
