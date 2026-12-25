# opencode-kit-litellm Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An npm package `opencode-kit-litellm` that registers the KIT SCC LiteLLM gateway (`https://litellm.scc.kit.edu`) as an OpenCode v2 provider and adds six gateway tools (rerank, tts, transcribe, image_create, similarity, count_tokens).

**Architecture:** Single package in `src/`. `src/catalog.ts` holds pure catalog rules and all gateway call helpers (injectable `fetch` via global mock). `src/index.ts` is the OpenCode plugin adapter: integration auth, provider registration with live discovery + fallback alias catalog, session hooks for reasoning effort and auth trimming, and tool registration. Tests are TypeScript (`test/*.test.ts`, compiled with `tsconfig.test.json` into `dist-test/`) using `node:test` against built `dist/` declarations with stubbed `globalThis.fetch`.

**Tech Stack:** TypeScript 7, Node 22+, `@opencode/plugin` 2.6.7, `@opencode/ai` 2.6.7 (openai-compatible driver), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-25-opencode-kit-litellm-design.md`

## Global Constraints

- Package name `opencode-kit-litellm`, ESM (`"type": "module"`), `main: ./dist/index.js`, `engines.node >=22`.
- Provider id `kit-litellm`, name `KIT LiteLLM`, `activation: "auto"`, package `@opencode/ai/providers/openai-compatible`, base URL `https://litellm.scc.kit.edu/v1`.
- Env var name exactly `KIT_LITELLM_API_KEY`; `/connect` key entry label `KIT SCC API key`; integration name `KIT LiteLLM`; stored key wins over env; tokens are trimmed.
- Default context 131072, default output cap 16384.
- Tool defaults exactly: rerank `kit.qwen3-reranker-8b`, tts `kit.voxtral-4b-tts-2603`, transcribe `kit.whisper-large-v3`, image_create `kit.flux-3-image-klein`, similarity `kit.qwen3-embedding-8b`.
- Refresh TTL 10 minutes; discovery failures log one deduplicated line per distinct message.
- Tools never throw; they return `{ content: "<readable message>" }` on failure.
- tsconfig: `strict`, `noUncheckedIndexedAccess`, `module NodeNext`, `outDir dist`, `rootDir src`, `verbatimModuleSyntax`, `skipLibCheck`.

## Review Focus

- A gateway response for `/v1/embeddings` or `/v1/rerank` arrives out of order or with scores outside 0..1: results must be re-indexed correctly and clamped comparisons must not mis-sort.
- `/v1/images/generations` returns an error JSON with HTTP 200 or an empty `data` array: tool must return a readable failure, not write a garbage file.
- Model ids containing uppercase, dots, or dashes (`kit.mistral-small-4-119b-a8b`, `alias.medium-local`): family heuristics and filter patterns must be case-insensitive and not accidentally filter a chat model.
- `/v1/models` returns a huge or malformed JSON body (missing `data`): discovery must not throw out of the plugin or wipe a good catalog.
- Audio/image/embedding response body is an error HTML page with 200 status: content-type validation must reject it before writing a file.

---

### Task 1: Package scaffold, fallback catalog, and picker filter

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`
- Create: `src/catalog.ts`
- Test: `test/catalog.test.ts`

**Interfaces:**
- Produces (from `src/catalog.ts`): `TOKEN_ENV: "KIT_LITELLM_API_KEY"`, `ORIGIN`, `BASE_URL`, `DEFAULT_CONTEXT = 131072`, `DEFAULT_OUTPUT = 16384`, `DEFAULT_RERANK_MODEL`, `DEFAULT_TTS_MODEL`, `DEFAULT_STT_MODEL`, `DEFAULT_IMAGE_MODEL`, `DEFAULT_EMBED_MODEL`, `FALLBACK_MODELS: readonly CatalogModel[]` (9 alias entries), `isChatModel(id: string): boolean`, `type CatalogModel = { id: string; label: string; contextWindow: number; unverified?: boolean }`.

- [ ] **Step 1: Write package.json, tsconfig.json, .gitignore**

package.json scripts: `build: tsc -p tsconfig.json`, `typecheck: tsc -p tsconfig.json --noEmit`, `test: npm run build && tsc -p tsconfig.test.json && node --test dist-test/*.test.js`, `tsconfig.test.json` extends the base config with `rootDir: "test"`, `outDir: "dist-test"`, `noEmit: false`, `include: ["test/**/*.ts"]`, and tests import from `"../dist/catalog.js"` (declarations exist after build). .gitignore also lists `dist-test`. `peerDependencies: { "@opencode/plugin": ">=2.6.7" }`, devDependencies `@opencode/plugin` 2.6.7, `@opencode/ai` 2.6.7, `@types/node` (^22), `typescript` (^5.9 or latest matching reference ^7.1.2). `files: ["dist", "README.md"]`. .gitignore: `node_modules`, `dist`.

- [ ] **Step 2: Write the failing test `test/catalog.test.ts`**

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { FALLBACK_MODELS, isChatModel, DEFAULT_CONTEXT } from "../dist/catalog.js";

test("fallback catalog has the nine documented aliases", () => {
  const ids = FALLBACK_MODELS.map((m) => m.id).sort();
  assert.deepEqual(ids, [
    "alias.complex-claude", "alias.complex-gpt", "alias.complex-local",
    "alias.medium-claude", "alias.medium-gpt", "alias.medium-local",
    "alias.simple-claude", "alias.simple-gpt", "alias.simple-local",
  ]);
  for (const m of FALLBACK_MODELS) assert.equal(m.contextWindow, DEFAULT_CONTEXT);
});

test("isChatModel drops non-chat ids case-insensitively", () => {
  for (const id of ["kit.qwen3-reranker-8b", "kit.qwen3-embedding-8b", "kit.whisper-large-v3",
    "kit.voxtral-4b-tts-2603", "kit.flux-3-image-klein", "text-embedding-3-small", "dall-e-3",
    "gpt-4o-mini-tts", "custom-RERANK-v1"]) {
    assert.equal(isChatModel(id), false, id);
  }
  for (const id of ["alias.medium-local", "azure.gpt-6.1-sol", "kit.deepseek-v4-flash",
    "google.claude-sonnet-5.5", "azure.gpt-5.4"]) {
    assert.equal(isChatModel(id), true, id);
  }
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test` (after `npm install`) — expected: fails because `dist/catalog.js` does not exist.

- [ ] **Step 4: Implement constants, FALLBACK_MODELS, isChatModel in `src/catalog.ts`**

FALLBACK_MODELS with labels: `alias.simple-local` "Mistral Small 4", `alias.simple-gpt` "GPT-6 Luna", `alias.simple-claude` "Claude Haiku 5.5", `alias.medium-local` "DeepSeek V4 Flash", `alias.medium-gpt` "GPT-5.6 Terra", `alias.medium-claude` "Claude Sonnet 5.5", `alias.complex-local` "GLM-5.3 Flash", `alias.complex-gpt` "GPT-6.1 Sol", `alias.complex-claude` "Claude Opus 5.5". All get `contextWindow: DEFAULT_CONTEXT`, `unverified: true`.
`isChatModel`: false when lowercase id matches `/(embed|rerank|whisper|tts|voxtral|audio|dall-?e|flux|image|moderation|speech|transcri)/` or id is one of the five tool default models; true otherwise.

- [ ] **Step 5: Run `npm test` — expected PASS. Commit** (`feat: package scaffold, fallback alias catalog, picker filter`).

---

### Task 2: Reasoning families, variants, output cap, signature, token resolution

**Files:**
- Modify: `src/catalog.ts`
- Test: `test/catalog.test.ts` (append)

**Interfaces:**
- Produces: `outputCap(contextWindow: number): number`, `reasoningFamily(id: string): "gpt" | "claude" | "deepseek" | "glm" | "gemini" | null`, `variantsFor(model: CatalogModel): { id: string; reasoningEffort: string }[]`, `catalogSignature(models: readonly CatalogModel[]): string`, `resolveToken(credential: { key?: string } | undefined, env: string | undefined): string | undefined`.

- [ ] **Step 1: Write failing tests**

- `outputCap(131072) === 16384`; `outputCap(8192) === 4096` (half the window when smaller than cap); `outputCap(4000) === 2000`.
- `reasoningFamily`: `azure.gpt-6.1-sol` → `"gpt"`, `google.claude-sonnet-5.5` → `"claude"`, `kit.deepseek-v4-flash` → `"deepseek"`, `kit.glm-5.3-flash` → `"glm"`, `google.gemini-4-argon` → `"gemini"`, `kit.mistral-small-4-119b-a8b` → `null`, `alias.medium-local` → `null` (alias fallback entries get variants by rule below, not family).
- `variantsFor`: fallback alias `alias.medium-gpt` has ids `["low","medium","high"]`; a live `azure.gpt-6.1-sol` has `low/medium/high` (and optionally `xhigh` if family map says so — keep `["low","medium","high"]` for all five families); a model with `reasoningFamily === null` and not an alias has `[]`.
- `catalogSignature` is order-insensitive and changes when a context window changes.
- `resolveToken`: trims `"  k  "` → `"k"`; empty/whitespace → `undefined`; credential key wins over env; falls back to env.

- [ ] **Step 2: Implement in `src/catalog.ts`**; run `npm test` — PASS; commit (`feat: catalog rules — variants, output cap, signatures, token resolution`).

---

### Task 3: Live discovery (`fetchLiveModels`)

**Files:**
- Modify: `src/catalog.ts`, `test/catalog.test.ts`

**Interfaces:**
- Produces: `fetchLiveModels(token: string, signal?: AbortSignal, fetchImpl?: typeof fetch): Promise<CatalogModel[]>` — GET `${ORIGIN}/v1/models` with `Authorization: Bearer <token>`; parses `{ data: [{ id, max_tokens? }] }`; keeps `isChatModel` entries; context window = `max_tokens` when a positive integer (else `DEFAULT_CONTEXT`); label = id; dedupes by id; throws Error with status code on non-2xx; throws Error on malformed body (no array `data`).

- [ ] **Step 1: Write failing tests** with stubbed `globalThis.fetch`: (a) 401 throws message containing `401`; (b) malformed `{}` body throws; (c) returns filtered entries, maps `max_tokens: 262144` to contextWindow 262144, falls back to default for missing `max_tokens`, skips non-chat ids.

- [ ] **Step 2: Implement; `npm test` PASS; commit** (`feat: live model discovery from /v1/models`).

---

### Task 4: rerank, similarity, count_tokens gateway calls

**Files:**
- Modify: `src/catalog.ts`, `test/catalog.test.ts`

**Interfaces:**
- Produces:
  - `rerank(query: string, documents: string[], token: string, model: string, signal?: AbortSignal): Promise<{ index: number; score: number }[]>` — POST `${ORIGIN}/v1/rerank` `{ model, query, documents }`; returns `results` mapped from response `{ results: [{ index, relevance_score | score }] }`, sorted by score desc.
  - `cosine(a: number[], b: number[]): number`.
  - `similarity(query: string, documents: string[], token: string, model: string, signal?: AbortSignal): Promise<{ ranked: { index: number; score: number }[]; dimensions: number }>` — POST `/v1/embeddings` `{ model, input: [query, ...documents] }`; ranked 1:1 with documents sorted desc; throws if lengths mismatch.
  - `countTokens(model: string, text: string, token: string, signal?: AbortSignal): Promise<number>` — POST `${ORIGIN}/utils/token_counter` `{ model, prompt: text }`; returns numeric `total_tokens` (throw if absent).

- [ ] **Step 1: Write failing tests**: rerank response arrives reversed and with `relevance_score` (and a variant with `score`) → sorted desc with original indices; similarity mock returns 3 vectors out of order → query ranks doc 2 highest, dimensions correct, zero-vector yields score 0 not NaN; token_counter returns `{ total_tokens: 42 }` → 42; non-2xx → throws with status.

- [ ] **Step 2: Implement; `npm test` PASS; commit** (`feat: rerank, embedding similarity, and token counting calls`).

---

### Task 5: tts, transcribe, image_create gateway calls

**Files:**
- Modify: `src/catalog.ts`, `test/catalog.test.ts`

**Interfaces:**
- Produces:
  - `speech(text: string, token: string, opts: { model?: string; voice?: string; format?: string; speed?: number }, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string; ext: string }>` — POST `/v1/audio/speech` `{ model: opts.model ?? DEFAULT_TTS_MODEL, input: text, voice, response_format: format ?? "mp3", speed }` (omit undefined fields); rejects non-audio content-type or non-2xx.
  - `transcribe(audio: Uint8Array, filename: string, token: string, opts: { model?: string; language?: string }, signal?: AbortSignal): Promise<string>` — multipart POST `/v1/audio/transcriptions` with model default `DEFAULT_STT_MODEL`, file, `response_format=json`; returns `text` (accept plain JSON or `text/plain`).
  - `generateImages(prompt: string, token: string, opts: { model?: string; size?: string; n?: number }, signal?: AbortSignal): Promise<{ bytes: Uint8Array; ext: string }[]>` — POST `/v1/images/generations` `{ model: opts.model ?? DEFAULT_IMAGE_MODEL, prompt, size, n }`; accepts `{ data: [{ b64_json }] }` or `{ data: [{ url }] }`, downloads URLs with same token; throws readable error when `data` missing/empty or content isn't an image.

- [ ] **Step 1: Write failing tests** with stubbed fetch: tts returns audio bytes with `audio/mpeg` → ext `mp3`; returns HTML with 200 → throws; transcribe multipart body contains model + language (assert via capturing Request body text/headers) and returns text; images b64_json −> bytes decoded; images URL → second fetch downloads; empty `data` → throws.

- [ ] **Step 2: Implement; `npm test` PASS; commit** (`feat: tts, transcription, image generation calls`).

---

### Task 6: Plugin adapter (`src/index.ts`)

**Files:**
- Create: `src/index.ts`
- Test: `test/plugin.test.ts`

**Interfaces:**
- Consumes all of catalog.ts from Tasks 1–5.
- Produces: default export `Plugin.define({ id: "opencode-kit-litellm", async setup(ctx) {...} })` mirroring `opencode-blablador`'s `src/index.ts` minus websearch/OCR: integration transform (env `KIT_LITELLM_API_KEY` + key method "KIT SCC API key", name "KIT LiteLLM"), provider transform with `activation: "auto"`, `package: "@opencode/ai/providers/openai-compatible"`, `settings: { baseURL: BASE_URL }`, `models` from active catalog (start = FALLBACK_MODELS); `discover()` via `currentToken()` + `fetchLiveModels`, merges live with fallback aliases (live wins; fallback aliases not in live dropped; if live empty, keep fallback), signature check + `ctx.provider.reload()`, deduplicated warning; `credential.switched` watch + 10-min `setInterval(...).unref?.()`; `sanitize` hook on `context`/`compaction`/`generate`/`title` setting `reasoningEffort` from variant map; `trimAuth` on `http.request`; `ctx.tool.transform` registering the six tools: `rerank`, `tts` (writes `tts-<ts>.<ext>` in session dir), `transcribe` (permission assert on local file, 25 MiB guard), `image_create` (writes `image-<ts>-<i>.<ext>`), `similarity`, `count_tokens` (defaults to session model when `providerID === "kit-litellm"`); dispose clears interval, aborts watch, disposes registrations.

- [ ] **Step 1: Write failing smoke test** `test/plugin.test.ts`: import default from `../dist/index.js`, assert `plugin.id === "opencode-kit-litellm"` and `typeof plugin.setup === "function"`.
- [ ] **Step 2: Implement `src/index.ts`** (adapt reference structure; each tool's execute wraps calls in try/catch returning `{ content: "… failed: <msg>" }`; require token, message `"No KIT LiteLLM API key configured (set KIT_LITELLM_API_KEY or /connect)."` when absent).
- [ ] **Step 3: `npm run typecheck && npm test` — PASS; commit** (`feat: OpenCode plugin adapter with provider, discovery, hooks, six tools`).

---

### Task 7: README, example config, final verification

**Files:**
- Create: `README.md`, `opencode.jsonc`

**Steps:**
- [ ] Write README: install, auth (`/connect` or `KIT_LITELLM_API_KEY`), fallback aliases table, live discovery, tool table, limitation note: context windows are unverified 131k defaults until live `max_tokens` provides them.
- [ ] `opencode.jsonc` example: `{ "plugins": ["./dist"] }`.
- [ ] Run `npm run typecheck && npm test` — PASS. Commit (`docs: README and example config`).
