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

const DISCOVERY_TIMEOUT_MS = 10_000;
const JSON_TIMEOUT_MS = 60_000;
const MEDIA_TIMEOUT_MS = 300_000;
const ERROR_SNIPPET_MAX = 200;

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
  { family: "gpt", re: /\bgpt-?(?:5|6)|\bo\d/ },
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

const REASONING_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortLevelIndex(id: string): number {
  return REASONING_EFFORT_LEVELS.indexOf(id.toLowerCase() as (typeof REASONING_EFFORT_LEVELS)[number]);
}

// Returns the gateway reasoningEffort for the requested level, or undefined when the model has no
// published variants (or is not in the active catalog): undefined means leave the request untouched.
export function mapReasoningEffort(
  requested: string,
  model: CatalogModel | undefined,
): string | undefined {
  if (!model) return undefined;
  const variants = variantsFor(model);
  if (variants.length === 0) return undefined;

  const cleaned = requested.trim().toLowerCase();
  const exact = variants.find((variant) => variant.id.toLowerCase() === cleaned);
  if (exact) return exact.reasoningEffort;

  const requestedIndex = effortLevelIndex(cleaned);
  // Unrecognized effort words clamp from the middle level ("medium").
  const targetIndex = requestedIndex === -1 ? effortLevelIndex("medium") : requestedIndex;

  let best: { effort: string; distance: number; level: number } | undefined;
  for (const variant of variants) {
    const index = effortLevelIndex(variant.id);
    if (index === -1) continue;
    const distance = Math.abs(index - targetIndex);
    if (
      !best ||
      distance < best.distance ||
      (distance === best.distance && index > best.level)
    ) {
      best = { effort: variant.reasoningEffort, distance, level: index };
    }
  }
  return best?.effort ?? variants[0]?.reasoningEffort;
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

function timeoutError(label: string, timeoutMs: number): Error {
  const error = new Error(`${label} timed out after ${timeoutMs / 1000}s`);
  error.name = "TimeoutError";
  return error;
}

export function withTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  label = "Operation",
): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError(label, timeoutMs)), timeoutMs);
  timer.unref?.();
  return signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
}

function isTimeoutReason(reason: unknown): reason is Error {
  return (
    reason instanceof Error &&
    reason.name === "TimeoutError" &&
    reason.message.includes(" timed out after ")
  );
}

function rethrowTimeout(signal: AbortSignal, error: unknown): never {
  if (signal.aborted && isTimeoutReason(signal.reason)) throw signal.reason;
  throw error;
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /abort|timeout/i.test(name)) return true;
  }
  return false;
}

async function parseJsonResponse(
  response: Response,
  label: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (signal?.aborted && isTimeoutReason(signal.reason)) throw signal.reason;
    if (isAbortLike(error, signal)) throw error;
    throw new Error(`malformed ${label} response: invalid JSON`);
  }
}

function scrubSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"',}]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]");
}

async function httpError(label: string, response: Response): Promise<Error> {
  let detail = "";
  try {
    const raw = (await response.text()).trim().replace(/\s+/g, " ");
    if (raw) {
      const scrubbed = scrubSecrets(raw).slice(0, ERROR_SNIPPET_MAX);
      detail = `: ${scrubbed}`;
    }
  } catch {
    // Ignore body read failures; status alone is still useful.
  }
  return new Error(`${label} failed with HTTP ${response.status}${detail}`);
}

type GatewayPostInput = {
  label: string;
  path: string;
  token: string;
  signal?: AbortSignal;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
  json?: unknown;
  body?: string | FormData;
  contentType?: string;
};

async function gatewayPost(
  input: GatewayPostInput,
): Promise<{ response: Response; signal: AbortSignal }> {
  const signal = withTimeout(input.signal, input.timeoutMs ?? JSON_TIMEOUT_MS, input.label);
  const headers: Record<string, string> = { Authorization: `Bearer ${input.token}` };
  if (input.contentType) headers["Content-Type"] = input.contentType;
  let response: Response;
  try {
    response = await input.fetchImpl(`${ORIGIN}${input.path}`, {
      method: "POST",
      headers,
      body: input.json !== undefined ? JSON.stringify(input.json) : input.body,
      signal,
    });
  } catch (error) {
    rethrowTimeout(signal, error);
  }
  if (!response.ok) throw await httpError(input.label, response);
  return { response, signal };
}

async function postJson(
  label: string,
  path: string,
  payload: unknown,
  token: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
  timeoutMs = JSON_TIMEOUT_MS,
): Promise<unknown> {
  const { response, signal: timedSignal } = await gatewayPost({
    label,
    path,
    token,
    signal,
    fetchImpl,
    timeoutMs,
    json: payload,
    contentType: "application/json",
  });
  return parseJsonResponse(response, path, timedSignal);
}

export async function fetchLiveModels(
  token: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogModel[]> {
  const timedSignal = withTimeout(signal, DISCOVERY_TIMEOUT_MS, "Model discovery");
  let response: Response;
  try {
    response = await fetchImpl(`${ORIGIN}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: timedSignal,
    });
  } catch (error) {
    rethrowTimeout(timedSignal, error);
  }
  if (!response.ok) {
    throw await httpError("Model discovery", response);
  }

  const body = await parseJsonResponse(response, "/v1/models", timedSignal);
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
    const id = entry.id.trim();
    if (!id || !isChatModel(id) || seen.has(id)) continue;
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

export async function rerank(
  query: string,
  documents: string[],
  token: string,
  model: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ index: number; score: number }[]> {
  const body = await postJson(
    "Rerank",
    "/v1/rerank",
    { model, query, documents },
    token,
    signal,
    fetchImpl,
  );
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
    if (!Number.isInteger(entry.index) || entry.index < 0 || entry.index >= documents.length) {
      throw new Error(
        `malformed /v1/rerank response: result index ${entry.index} out of range for ${documents.length} document${documents.length === 1 ? "" : "s"}`,
      );
    }
    ranked.push({ index: entry.index, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.index - b.index);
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
  const body = await postJson(
    "Embeddings request",
    "/v1/embeddings",
    { model, input: [query, ...documents] },
    token,
    signal,
    fetchImpl,
  );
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
  const body = await postJson(
    "Token counting",
    "/utils/token_counter",
    { model, prompt: text },
    token,
    signal,
    fetchImpl,
  );
  const total =
    typeof body === "object" && body !== null
      ? (body as { total_tokens?: unknown }).total_tokens
      : undefined;
  if (typeof total !== "number" || !Number.isFinite(total)) {
    throw new Error("malformed /utils/token_counter response: missing numeric total_tokens");
  }
  return total;
}

function mediaTypeOf(contentType: string): string {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

export function extensionForContentType(contentType: string, fallback = "bin"): string {
  switch (mediaTypeOf(contentType)) {
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/ogg":
      return "ogg";
    case "audio/opus":
      return "opus";
    case "audio/aac":
      return "aac";
    case "audio/flac":
    case "audio/x-flac":
      return "flac";
    case "audio/webm":
      return "webm";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
      return "m4a";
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

  const { response, signal: timedSignal } = await gatewayPost({
    label: "Speech synthesis",
    path: "/v1/audio/speech",
    token,
    signal,
    fetchImpl,
    timeoutMs: MEDIA_TIMEOUT_MS,
    json: payload,
    contentType: "application/json",
  });

  const contentType = (response.headers.get("content-type") ?? "").trim();
  if (!/^audio\//i.test(contentType)) {
    throw new Error(
      `Speech synthesis returned a non-audio response (content-type: ${contentType || "missing"})`,
    );
  }
  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (error) {
    rethrowTimeout(timedSignal, error);
  }
  return {
    bytes: new Uint8Array(body),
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

  const { response, signal: timedSignal } = await gatewayPost({
    label: "Transcription",
    path: "/v1/audio/transcriptions",
    token,
    signal,
    fetchImpl,
    timeoutMs: MEDIA_TIMEOUT_MS,
    body: form,
  });

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("text/plain")) {
    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      rethrowTimeout(timedSignal, error);
    }
    const text = raw.trim();
    if (!text) {
      throw new Error("no speech detected in transcription");
    }
    return text;
  }

  const body = await parseJsonResponse(response, "/v1/audio/transcriptions", timedSignal);
  const text =
    typeof body === "object" && body !== null
      ? (body as { text?: unknown }).text
      : undefined;
  if (typeof text !== "string") {
    throw new Error("malformed /v1/audio/transcriptions response: missing text");
  }
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("no speech detected in transcription");
  }
  return trimmed;
}

export type GenerateImagesOptions = {
  model?: string;
  size?: string;
  n?: number;
};

function imageExtensionForContentType(contentType: string): string | undefined {
  switch (mediaTypeOf(contentType)) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/avif":
      return "avif";
    case "image/svg+xml":
      return "svg";
    default:
      return undefined;
  }
}

function sniffImageExtension(bytes: Uint8Array): string | undefined {
  const startsWith = (prefix: readonly number[], offset = 0): boolean =>
    bytes.length >= offset + prefix.length &&
    prefix.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith([0xff, 0xd8, 0xff])) return "jpg";
  if (
    startsWith([0x47, 0x49, 0x46, 0x38]) &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "gif";
  }
  if (
    startsWith([0x52, 0x49, 0x46, 0x46]) &&
    startsWith([0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "webp";
  }
  return undefined;
}

function safeUrlLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "invalid URL";
  }
}

async function downloadImage(
  url: string,
  token: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; ext: string }> {
  const label = `Image download (${safeUrlLabel(url)})`;
  const timedSignal = withTimeout(signal, MEDIA_TIMEOUT_MS, label);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: timedSignal,
    });
  } catch (error) {
    rethrowTimeout(timedSignal, error);
  }
  if (!response.ok) {
    throw await httpError(label, response);
  }
  const contentType = (response.headers.get("content-type") ?? "").trim();
  const ext = imageExtensionForContentType(contentType);
  if (!ext) {
    throw new Error(
      `Image download returned a non-image response (content-type: ${contentType || "missing"})`,
    );
  }
  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (error) {
    rethrowTimeout(timedSignal, error);
  }
  return { bytes: new Uint8Array(body), ext };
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

  const body = await postJson(
    "Image generation",
    "/v1/images/generations",
    payload,
    token,
    signal,
    fetchImpl,
    MEDIA_TIMEOUT_MS,
  );
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(
      "malformed /v1/images/generations response: expected a non-empty data array",
    );
  }

  const entries = data.map((raw) => {
    if (typeof raw !== "object" || raw === null) {
      throw new Error("malformed /v1/images/generations response: invalid data entry");
    }
    const entry = raw as { b64_json?: unknown; url?: unknown };
    if (typeof entry.b64_json === "string" && entry.b64_json.length > 0) {
      return { kind: "b64" as const, value: entry.b64_json };
    }
    if (typeof entry.url === "string" && entry.url.length > 0) {
      return { kind: "url" as const, value: entry.url };
    }
    throw new Error(
      "malformed /v1/images/generations response: entry has neither b64_json nor url",
    );
  });

  return Promise.all(
    entries.map(async (entry) => {
      if (entry.kind === "url") {
        return downloadImage(entry.value, token, signal, fetchImpl);
      }
      const bytes = new Uint8Array(Buffer.from(entry.value, "base64"));
      const ext = sniffImageExtension(bytes);
      if (!ext) {
        throw new Error(
          "malformed /v1/images/generations response: b64_json is not a recognized image (png, jpeg, webp, or gif)",
        );
      }
      return { bytes, ext };
    }),
  );
}
