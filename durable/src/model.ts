import { createProvider } from '@earendil-works/pi-ai/models';
import type { Provider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { CLOUDFLARE_WORKERS_AI_MODELS } from '@earendil-works/pi-ai/providers/cloudflare-workers-ai.models';

export type ModelGroup = 'local' | 'remote' | 'gateway';

export type LabModel = {
  readonly id: string;
  readonly label: string;
  readonly group: ModelGroup;
  readonly tools: boolean;
  readonly images: boolean;
  readonly contextWindow: number;
};

export const LOCAL_PROVIDER_ID = 'local-llm';
export const REMOTE_PROVIDER_ID = 'mesh-remote';

export const LAB_MODELS: readonly LabModel[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', group: 'gateway', tools: true, images: true, contextWindow: 400000 },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', group: 'gateway', tools: true, images: true, contextWindow: 272000 },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon', group: 'gateway', tools: true, images: true, contextWindow: 1048576 },
  { id: 'gw/@cf/moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro', group: 'gateway', tools: true, images: false, contextWindow: 1048576 },
  { id: 'gw/@cf/zai-org/glm-5.3', label: 'GLM 5.3', group: 'gateway', tools: true, images: false, contextWindow: 1048576 },
  { id: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash', group: 'remote', tools: true, images: true, contextWindow: 131072 },
  { id: '@cf/moonshotai/kimi-k2.6', label: 'Kimi K2.6', group: 'remote', tools: true, images: false, contextWindow: 131072 },
  { id: '@cf/zai-org/glm-5.1', label: 'GLM 5.1', group: 'remote', tools: true, images: false, contextWindow: 131072 },
  { id: '@cf/google/gemma-4-26b-a4b-it', label: 'Gemma 4 26B', group: 'remote', tools: true, images: true, contextWindow: 131072 },
  { id: '@cf/openai/gpt-oss-120b', label: 'GPT-OSS 120B', group: 'remote', tools: true, images: false, contextWindow: 131072 },
  { id: 'Qwen3-4B-Instruct-2507-Q4_K_M', label: 'Qwen 3 4B', group: 'local', tools: true, images: false, contextWindow: 8192 },
  { id: 'qwen2.5-3b-instruct-q4_k_m', label: 'Qwen 2.5 3B', group: 'local', tools: true, images: false, contextWindow: 8192 },
  { id: 'qwen2.5-coder-3b-instruct-q4_k_m', label: 'Qwen 2.5 Coder 3B', group: 'local', tools: false, images: false, contextWindow: 8192 },
  { id: 'qwen2.5-1.5b-instruct-q4_k_m', label: 'Qwen 2.5 1.5B', group: 'local', tools: false, images: false, contextWindow: 8192 },
  { id: 'qwen2.5-0.5b-instruct-q4_k_m', label: 'Qwen 2.5 0.5B', group: 'local', tools: true, images: false, contextWindow: 8192 },
];

export const DEFAULT_MODEL_ID = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';

export const findModel = (id: string): LabModel | undefined => LAB_MODELS.find((model) => model.id === id);

export const providerFor = (model: LabModel): string => (model.group === 'local' ? LOCAL_PROVIDER_ID : REMOTE_PROVIDER_ID);

export const piProviderFor = (model: LabModel): string =>
  model.group === 'local' ? 'local' : model.group === 'remote' ? 'mesh' : model.id.startsWith('gpt-') ? 'gateway-openai' : 'gateway';

const template = CLOUDFLARE_WORKERS_AI_MODELS['@cf/deepseek-ai/deepseek-v4-flash-0731'];

const toPiModel = (model: LabModel, provider: string, baseUrl: string) => ({
  ...template,
  id: model.id,
  name: model.label,
  provider,
  baseUrl,
  input: model.images ? ['text' as const, 'image' as const] : ['text' as const],
  contextWindow: model.contextWindow,
  maxTokens: Math.min(8192, Math.floor(model.contextWindow / 2)),
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

const openAiProvider = (id: string, name: string, baseUrl: string, group: ModelGroup): Provider => {
  const api = openAICompletionsApi();

  return createProvider({
    id,
    name,
    auth: { apiKey: { name, resolve: async () => ({ auth: { apiKey: 'local' } }) } },
    models: LAB_MODELS.filter((model) => model.group === group).map((model) => toPiModel(model, id, baseUrl)),
    api: {
      stream: (model, context, options) => api.stream(model, context, options),
      streamSimple: (model, context, options) => api.streamSimple(model, context, options),
    },
  });
};

export const labProviders = (env: { readonly LOCAL_LLM_URL: string; readonly RELAY_URL: string }): readonly Provider[] => [
  openAiProvider(LOCAL_PROVIDER_ID, 'Local llama.cpp', `${env.LOCAL_LLM_URL}/v1`, 'local'),
  openAiProvider(REMOTE_PROVIDER_ID, 'Workers AI via Mesh', `${env.RELAY_URL}/v1`, 'remote'),
];
