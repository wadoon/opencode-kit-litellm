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

async function parseJsonResponse(response: Response, label: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(`malformed ${label} response: invalid JSON`);
  }
}

export async function rerank(
  query: string,
  documents: string[],
  token: string,
  model: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ index: number; score: number }[]> {
  const response = await fetchImpl(`${ORIGIN}/v1/rerank`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, query, documents }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Rerank failed with HTTP ${response.status}`);
  }

  const body = await parseJsonResponse(response, "/v1/rerank");
  const results =
    typeof body === "object" && body !== null
      ? (body as { results?: unknown }).results
      : undefined;
  if (!Array.isArray(results)) {
    throw new Error("malformed /v1/rerank response: expected a results array");
  }

  const ranked: { index: number; score: number }[] = [];
  for (const raw of results) {
    if (typeof raw !== "object" || raw === null) {
      throw new Error("malformed /v1/rerank response: invalid result entry");
    }
    const entry = raw as { index?: unknown; relevance_score?: unknown; score?: unknown };
    const score =
      typeof entry.relevance_score === "number"
        ? entry.relevance_score
        : typeof entry.score === "number"
          ? entry.score
          : undefined;
    if (typeof entry.index !== "number" || score === undefined || !Number.isFinite(score)) {
      throw new Error("malformed /v1/rerank response: result entry missing index or score");
    }
    ranked.push({ index: entry.index, score });
  }
  return ranked.sort((a, b) => b.score - a.score);
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`cosine similarity dimension mismatch: ${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }
  if (normA === 0 || normB === 0) return 0;
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, value));
}

export async function similarity(
  query: string,
  documents: string[],
  token: string,
  model: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ranked: { index: number; score: number }[]; dimensions: number }> {
  const response = await fetchImpl(`${ORIGIN}/v1/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, input: [query, ...documents] }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Embeddings request failed with HTTP ${response.status}`);
  }

  const body = await parseJsonResponse(response, "/v1/embeddings");
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;
  if (!Array.isArray(data)) {
    throw new Error("malformed /v1/embeddings response: expected a data array");
  }

  const expected = documents.length + 1;
  const vectors: (number[] | undefined)[] = new Array(expected).fill(undefined);
  for (let position = 0; position < data.length; position++) {
    const raw = data[position];
    if (typeof raw !== "object" || raw === null) {
      throw new Error("malformed /v1/embeddings response: invalid embedding entry");
    }
    const entry = raw as { index?: unknown; embedding?: unknown };
    const index = typeof entry.index === "number" ? entry.index : position;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expected ||
      !Array.isArray(entry.embedding) ||
      !entry.embedding.every((v): v is number => typeof v === "number")
    ) {
      throw new Error("malformed /v1/embeddings response: invalid embedding entry");
    }
    vectors[index] = entry.embedding as number[];
  }

  const queryVector = vectors[0];
  if (!queryVector) {
    throw new Error(
      `malformed /v1/embeddings response: expected ${expected} embeddings, missing query vector`,
    );
  }
  const documentVectors: number[][] = [];
  for (let i = 0; i < documents.length; i++) {
    const vector = vectors[i + 1];
    if (!vector) {
      throw new Error(
        `malformed /v1/embeddings response: expected ${expected} embeddings, missing document ${i}`,
      );
    }
    documentVectors.push(vector);
  }

  const ranked = documents
    .map((_, index) => ({ index, score: cosine(queryVector, documentVectors[index]!) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return { ranked, dimensions: queryVector.length };
}

export async function countTokens(
  model: string,
  text: string,
  token: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const response = await fetchImpl(`${ORIGIN}/utils/token_counter`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, prompt: text }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Token counting failed with HTTP ${response.status}`);
  }

  const body = await parseJsonResponse(response, "/utils/token_counter");
  const total =
    typeof body === "object" && body !== null
      ? (body as { total_tokens?: unknown }).total_tokens
      : undefined;
  if (typeof total !== "number" || !Number.isFinite(total)) {
    throw new Error("malformed /utils/token_counter response: missing numeric total_tokens");
  }
  return total;
}

async function httpError(label: string, response: Response): Promise<Error> {
  let detail = "";
  try {
    const text = (await response.text()).trim().replace(/\s+/g, " ");
    if (text) detail = `: ${text.slice(0, 200)}`;
  } catch {
    // Ignore body read failures; status alone is still useful.
  }
  return new Error(`${label} failed with HTTP ${response.status}${detail}`);
}

function mediaTypeOf(contentType: string): string {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

function extensionForContentType(contentType: string, fallback: string): string {
  switch (mediaTypeOf(contentType)) {
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
      return "wav";
    case "audio/opus":
      return "opus";
    case "audio/aac":
      return "aac";
    case "audio/flac":
      return "flac";
    default:
      return fallback;
  }
}

export type SpeechOptions = {
  model?: string;
  voice?: string;
  format?: string;
  speed?: number;
};

export type SpeechResult = {
  bytes: Uint8Array;
  contentType: string;
  ext: string;
};

export async function speech(
  text: string,
  token: string,
  opts: SpeechOptions,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeechResult> {
  const payload: Record<string, unknown> = {
    model: opts.model ?? DEFAULT_TTS_MODEL,
    input: text,
    response_format: opts.format ?? "mp3",
  };
  if (opts.voice !== undefined) payload.voice = opts.voice;
  if (opts.speed !== undefined) payload.speed = opts.speed;

  const response = await fetchImpl(`${ORIGIN}/v1/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    throw await httpError("Speech synthesis", response);
  }

  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (!/^audio\//i.test(contentType)) {
    throw new Error(
      `Speech synthesis returned a non-audio response (content-type: ${contentType || "missing"})`,
    );
  }
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    contentType,
    ext: extensionForContentType(contentType, opts.format ?? "mp3"),
  };
}

export type TranscribeOptions = {
  model?: string;
  language?: string;
};

export async function transcribe(
  audio: Uint8Array,
  filename: string,
  token: string,
  opts: TranscribeOptions,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const form = new FormData();
  form.append("model", opts.model ?? DEFAULT_STT_MODEL);
  const audioCopy = new Uint8Array(audio);
  form.append("file", new Blob([audioCopy.buffer]), filename);
  form.append("response_format", "json");
  if (opts.language !== undefined) form.append("language", opts.language);

  const response = await fetchImpl(`${ORIGIN}/v1/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
    signal,
  });
  if (!response.ok) {
    throw await httpError("Transcription", response);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("text/plain")) {
    const text = (await response.text()).trim();
    if (!text) {
      throw new Error("malformed /v1/audio/transcriptions response: empty text");
    }
    return text;
  }

  const body = await parseJsonResponse(response, "/v1/audio/transcriptions");
  const text =
    typeof body === "object" && body !== null
      ? (body as { text?: unknown }).text
      : undefined;
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("malformed /v1/audio/transcriptions response: missing text");
  }
  return text;
}

export type GenerateImagesOptions = {
  model?: string;
  size?: string;
  n?: number;
};

function imageExtensionForContentType(contentType: string): string | undefined {
  const mediaType = mediaTypeOf(contentType);
  if (!mediaType.startsWith("image/")) return undefined;
  switch (mediaType) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/png":
    default:
      return "png";
  }
}

async function downloadImage(
  url: string,
  token: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; ext: string }> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) {
    throw await httpError(`Image download (${url})`, response);
  }
  const contentType = (response.headers.get("content-type") ?? "").trim();
  const ext = imageExtensionForContentType(contentType);
  if (!ext) {
    throw new Error(
      `Image download returned a non-image response (content-type: ${contentType || "missing"})`,
    );
  }
  return { bytes: new Uint8Array(await response.arrayBuffer()), ext };
}

export async function generateImages(
  prompt: string,
  token: string,
  opts: GenerateImagesOptions,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ bytes: Uint8Array; ext: string }[]> {
  const payload: Record<string, unknown> = {
    model: opts.model ?? DEFAULT_IMAGE_MODEL,
    prompt,
  };
  if (opts.size !== undefined) payload.size = opts.size;
  if (opts.n !== undefined) payload.n = opts.n;

  const response = await fetchImpl(`${ORIGIN}/v1/images/generations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    throw await httpError("Image generation", response);
  }

  const body = await parseJsonResponse(response, "/v1/images/generations");
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(
      "malformed /v1/images/generations response: expected a non-empty data array",
    );
  }

  const images: { bytes: Uint8Array; ext: string }[] = [];
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) {
      throw new Error("malformed /v1/images/generations response: invalid data entry");
    }
    const entry = raw as { b64_json?: unknown; url?: unknown };
    if (typeof entry.b64_json === "string" && entry.b64_json.length > 0) {
      images.push({ bytes: new Uint8Array(Buffer.from(entry.b64_json, "base64")), ext: "png" });
    } else if (typeof entry.url === "string" && entry.url.length > 0) {
      images.push(await downloadImage(entry.url, token, signal, fetchImpl));
    } else {
      throw new Error(
        "malformed /v1/images/generations response: entry has neither b64_json nor url",
      );
    }
  }
  return images;
}
