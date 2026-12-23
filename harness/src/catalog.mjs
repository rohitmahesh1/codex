import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function loadNativeModels(codexHome) {
  try {
    const cached = JSON.parse(await readFile(join(codexHome, 'models_cache.json'), 'utf8'));
    if (cached.models?.length) return cached.models;
  } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  return JSON.parse(await readFile(new URL('../../codex-rs/models-manager/models.json', import.meta.url))).models;
}

export function buildCatalog(config, nativeModels) {
  const models = config.providers.openai ? nativeModels.map(model => ({ ...model,
    prefer_websockets: false, use_responses_lite: false })) : [];
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (provider.kind === 'openai') continue;
    for (const [priority, model] of provider.models.entries()) models.push({
      slug: `${providerId}/${model.id}`, display_name: model.name ?? `${providerId} / ${model.id}`,
      description: `${providerId} · ${model.id}`, visibility: 'list', supported_in_api: true, priority: 100 + priority,
      supported_reasoning_levels: (model.reasoningEfforts ?? ['low', 'medium', 'high']).map(effort => ({ effort, description: `${effort} reasoning` })),
      default_reasoning_level: (model.reasoningEfforts ?? ['low', 'medium', 'high'])[0] ?? null,
      shell_type: 'shell_command', support_verbosity: false, default_verbosity: null,
      apply_patch_tool_type: 'freeform', web_search_tool_type: 'text',
      supports_search_tool: false, supports_reasoning_summaries: false, supports_reasoning_summary_parameter: false,
      supports_parallel_tool_calls: true, prefer_websockets: false, use_responses_lite: false,
      context_window: model.contextWindow, max_context_window: model.contextWindow,
      truncation_policy: { mode: 'tokens', limit: 10000 },
      input_modalities: model.modalities ?? ['text'], experimental_supported_tools: [],
      base_instructions: 'You are a coding assistant working in the user workspace. Use the provided tools to inspect, change, and test code. Follow the supplied instructions and permission decisions. Report results accurately.',
      model_messages: null, tool_mode: 'direct', multi_agent_version: 'v1',
      availability_nux: null, upgrade: null, minimal_client_version: '0.0.0',
    });
  }
  if (!models.length) throw new Error('Configure at least one model.');
  const ids = models.map(m => m.slug);
  if (new Set(ids).size !== ids.length) throw new Error('Model ids must be unique across the catalog.');
  return { models };
}
