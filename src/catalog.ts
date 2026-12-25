/// <reference types="node" />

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

export function outputCap(contextWindow: number): number {
  return Math.min(DEFAULT_OUTPUT, Math.floor(contextWindow / 2));
}

export type ReasoningFamily = "gpt" | "claude" | "deepseek" | "glm" | "gemini";

const REASONING_FAMILIES: readonly { family: ReasoningFamily; re: RegExp }[] = [
  { family: "gpt", re: /\bgpt-?(?:5|6|4o|4\.1)|\bo\d/ },
  { family: "claude", re: /claude/ },
  { family: "deepseek", re: /deepseek/ },
  { family: "glm", re: /glm/ },
  { family: "gemini", re: /gemini/ },
];

export function reasoningFamily(id: string): ReasoningFamily | null {
  const lower = id.toLowerCase();
  if (lower.startsWith("alias.")) return null;
  for (const { family, re } of REASONING_FAMILIES) {
    if (re.test(lower)) return family;
  }
  return null;
}

export function variantsFor(model: CatalogModel): { id: string; reasoningEffort: string }[] {
  const isAlias = model.unverified === true || model.id.toLowerCase().startsWith("alias.");
  if (!isAlias && reasoningFamily(model.id) === null) return [];
  return ["low", "medium", "high"].map((level) => ({ id: level, reasoningEffort: level }));
}

export function catalogSignature(models: readonly CatalogModel[]): string {
  return models
    .map((model) => `${model.id}|${model.contextWindow}`)
    .sort()
    .join("\n");
}

export function resolveToken(
  credential: { key?: string } | undefined,
  env: string | undefined,
): string | undefined {
  const credentialKey = credential?.key?.trim();
  if (credentialKey) return credentialKey;
  const envKey = env?.trim();
  return envKey ? envKey : undefined;
}

export async function fetchLiveModels(
  token: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogModel[]> {
  const response = await fetchImpl(`${ORIGIN}/v1/models`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Model discovery failed with HTTP ${response.status}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("malformed /v1/models response: invalid JSON");
  }
  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { data?: unknown }).data)
  ) {
    throw new Error("malformed /v1/models response: expected an object with a data array");
  }

  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  for (const raw of (body as { data: unknown[] }).data) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as { id?: unknown; max_tokens?: unknown };
    if (typeof entry.id !== "string") continue;
    const id = entry.id;
    if (!isChatModel(id) || seen.has(id)) continue;
    seen.add(id);

    const maxTokens = entry.max_tokens;
    const contextWindow =
      typeof maxTokens === "number" && Number.isInteger(maxTokens) && maxTokens > 0
        ? maxTokens
        : DEFAULT_CONTEXT;
    models.push({ id, label: id, contextWindow });
  }
  return models;
}
