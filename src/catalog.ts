export const TOKEN_ENV = "KIT_LITELLM_API_KEY";
export const ORIGIN = "https://litellm.scc.kit.edu";
export const BASE_URL = `${ORIGIN}/v1`;
export const DEFAULT_CONTEXT = 131072;
export const DEFAULT_OUTPUT = 16384;

export const DEFAULT_RERANK_MODEL = "kit.qwen3-reranker-8b";
export const DEFAULT_TTS_MODEL = "kit.voxtral-4b-tts-2603";
export const DEFAULT_STT_MODEL = "kit.whisper-large-v3";
export const DEFAULT_IMAGE_MODEL = "kit.flux-3-image-klein";
export const DEFAULT_EMBED_MODEL = "kit.qwen3-embedding-8b";

export type CatalogModel = {
  id: string;
  label: string;
  contextWindow: number;
  unverified?: boolean;
};

export const FALLBACK_MODELS: readonly CatalogModel[] = [
  { id: "alias.simple-local", label: "Mistral Small 4", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.simple-gpt", label: "GPT-6 Luna", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.simple-claude", label: "Claude Haiku 5.5", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.medium-local", label: "DeepSeek V4 Flash", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.medium-gpt", label: "GPT-5.6 Terra", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.medium-claude", label: "Claude Sonnet 5.5", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.complex-local", label: "GLM-5.3 Flash", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.complex-gpt", label: "GPT-6.1 Sol", contextWindow: DEFAULT_CONTEXT, unverified: true },
  { id: "alias.complex-claude", label: "Claude Opus 5.5", contextWindow: DEFAULT_CONTEXT, unverified: true },
];

const NON_CHAT_RE = /(embed|rerank|whisper|tts|voxtral|audio|dall-?e|flux|image|moderation|speech|transcri)/;

const TOOL_DEFAULT_MODELS: ReadonlySet<string> = new Set([
  DEFAULT_RERANK_MODEL,
  DEFAULT_TTS_MODEL,
  DEFAULT_STT_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_EMBED_MODEL,
]);

export function isChatModel(id: string): boolean {
  if (TOOL_DEFAULT_MODELS.has(id)) return false;
  return !NON_CHAT_RE.test(id.toLowerCase());
}
