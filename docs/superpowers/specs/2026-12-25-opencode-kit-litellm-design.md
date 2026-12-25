# opencode-kit-litellm — Design

Date: 2026-12-25
Status: Approved

## Goal

An OpenCode v2 connector plugin that registers the KIT SCC LiteLLM gateway at
`https://litellm.scc.kit.edu` (the API endpoint, OpenAI-compatible under `/v1`)
as a provider, so OpenCode can chat through KIT's KI-Toolbox models and use the
gateway's extra endpoints as tools.

Inspired by [opencode-blablador](https://github.com/D3mianGianoz/blablador/tree/main/packages/opencode-blablador),
scoped to what the KIT gateway offers.

## Non-goals

- No websearch provider (the KIT gateway has no SearXNG instance).
- No OCR tool (no confirmed OCR model on the gateway).
- No live-only operation: a bundled fallback alias catalog ships with the package.
- No monorepo / shared-core split (single npm package).

## Approach

Register a provider whose `package` is OpenCode's native
`@opencode/ai/providers/openai-compatible` driver with
`baseURL: https://litellm.scc.kit.edu/v1`. OpenCode handles streaming, tool calls,
and inference auth; the plugin supplies the model catalog, discovery, session
request shaping, and the extra tools. A custom transport was rejected: it would
re-implement the driver for no benefit.

## Package layout

```
opencode-ki-toolbox/
├── package.json        # name: opencode-kit-litellm, depends on @opencode/plugin
├── tsconfig.json
├── README.md
├── assets/
│   └── logo.png        # project logo, referenced by the README
├── src/
│   ├── index.ts        # plugin: provider registration, discovery, tools, session hooks
│   └── catalog.ts      # fallback aliases, filtering, defaults, gateway calls for tools
├── test/
│   └── catalog.test.ts # unit tests for catalog rules (node:test, mocked fetch)
└── docs/superpowers/specs/...  # this document
```

## Provider & authentication

- Provider id `kit-litellm`, display name "KIT LiteLLM", `activation: "auto"`.
- Base URL: `https://litellm.scc.kit.edu/v1`.
- Auth, two entry points (stored `/connect` key wins over env):
  - OpenCode `/connect` integration "KIT LiteLLM", key label "KIT SCC API key".
  - Environment variable `KIT_LITELLM_API_KEY`.
- Keys are trimmed before use: a pasted token with surrounding whitespace is a
  common 401 cause. The `http.request` session hook rewrites the Authorization
  header on the wire when trimming changes it.
- Discovery and every tool call resolve the credential through the same
  `currentToken()` helper.

## Model catalog

### Fallback aliases (bundled)

Published immediately at startup so the picker is never empty. KIT's documented
alias scheme (ZML KI-Toolbox API guide; aliases survive deployment swaps):

| Tier | Local | GPT | Claude |
|---|---|---|---|
| simple | `alias.simple-local` (Mistral Small 4) | `alias.simple-gpt` (GPT-6 Luna) | `alias.simple-claude` (Claude Haiku 5.5) |
| medium | `alias.medium-local` (DeepSeek V4 Flash) | `alias.medium-gpt` (GPT-5.6 Terra) | `alias.medium-claude` (Claude Sonnet 5.5) |
| complex | `alias.complex-local` (GLM-5.3 Flash) | `alias.complex-gpt` (GPT-6.1 Sol) | `alias.complex-claude` (Claude Opus 5.5) |

Fallback limits are **conservative defaults: 131,072 context / 16,384 output**
(never measured; documented as unverified in the README).

### Live discovery

- On startup, on credential switch, and on a 10-minute timer:
  `GET /v1/models` with the current credential.
- The provider republishes (via `ctx.provider.reload()`) only when the model
  list actually changed (order-insensitive signature).
- Live entries take precedence; fallback aliases not present live are dropped,
  so retired aliases disappear.
- When LiteLLM reports `max_tokens` (or an equivalent context field) for an
  entry, it overrides the default; otherwise the conservative default stays.
- Failures keep the last good catalog and log a **single deduplicated warning**
  per distinct error message (no log spam on an offline TUI).

### Filtering

Non-chat models are excluded from the picker by id heuristics:
`embed`, `rerank`, `whisper`, `tts`, `voxtral`, `audio`, `dall-e`, `flux`,
`image`. The five tool default models (`kit.qwen3-reranker-8b`,
`kit.voxtral-4b-tts-2603`, `kit.whisper-large-v3`, `kit.flux-3-image-klein`,
`kit.qwen3-embedding-8b`) are always excluded. They remain callable through
their tools.

## Reasoning variants

`/v1/models` carries no capability metadata, so variants are heuristic:

- Fallback aliases get `low` / `medium` / `high`, sent as `reasoning_effort`
  (target families — GPT, Claude, DeepSeek, GLM — all accept effort words).
- Live models get variants only when their id matches a reasoning-capable
  family (o-series / gpt-5+, claude thinking, deepseek-r1/v4, glm, gemini
  thinking); unknown models get none, so the backend default applies.
- Session hooks (`context`, `compaction`, `generate`, `title`) map the selected
  variant to `reasoning_effort`. A requested effort level that is not a
  published variant is clamped to the nearest published level (ties prefer the
  higher level); models with no variants, or not in the active catalog, are left
  untouched so the user's configured option is preserved.

## Tools

All tools share one auth/helper module (`currentToken()`, `gatewayFetch()` with
timeout and error shaping) and return readable error messages instead of
throwing. Each default model is overridable via a `model` input.

| Tool | Endpoint | Default model | Notes |
|---|---|---|---|
| `rerank` | `POST /v1/rerank` | `kit.qwen3-reranker-8b` | query + documents → best-first order with scores |
| `tts` | `POST /v1/audio/speech` | `kit.voxtral-4b-tts-2603` | text → audio file in session dir |
| `transcribe` | `POST /v1/audio/transcriptions` | `kit.whisper-large-v3` | local audio file or data URL → text |
| `image_create` | `POST /v1/images/generations` | `kit.flux-3-image-klein` | prompt → saved image file(s) |
| `similarity` | `POST /v1/embeddings` | `kit.qwen3-embedding-8b` | query + documents → cosine similarity, ranked |
| `count_tokens` | `POST /utils/token_counter` | current session model | text → token count + context window |

All six endpoints are confirmed present in the gateway's published OpenAPI spec
(`/v1/rerank`, `/v1/audio/speech`, `/v1/audio/transcriptions`,
`/v1/images/generations`, `/v1/embeddings`, `/utils/token_counter`).

The provider driver uses base URL `https://litellm.scc.kit.edu/v1`; tool calls
build absolute URLs from the same origin (`https://litellm.scc.kit.edu` + path).

### rerank

Input: `query`, `documents` (string array), optional `model`.
Returns documents re-ordered best-first, each with a relevance score.
Rerankers are not chat models, so there is no session-model default.

### similarity

Input: `query` (required), `documents` (string array, required), optional `model`.
Calls `/v1/embeddings` with query + documents (one request, `input` array),
computes cosine similarity of the query against each document, and returns the
documents ranked most-similar-first with their scores. `metadata` carries the
embedding model and dimensionality; raw vectors are never placed in `content`
(8B-model vectors are far too large for tool text).

### count_tokens

Input: `text` (required), optional `model` (default: the current session's model
when it belongs to this provider). Calls `POST /utils/token_counter` with
`{ model, prompt }` and returns the token count plus the model's context window,
reporting whether the text fits (using the model's output cap as headroom).
Counting before a long request matters: an over-long prompt is rejected by the
gateway and the attempt is still charged.

### tts

Input: `text` (required), optional `voice`, `format` (default `mp3`), `speed`,
`model`. Calls `/v1/audio/speech`, validates the response content-type, writes
the audio to `tts-<timestamp>.mp3` (etc.) in the session directory, and returns
the absolute path in `content`; `metadata` holds path, format, size, model.
Binary audio cannot travel in tool text.

### transcribe

Input: `audio` (required — local file path or data URL), optional `language`
(ISO code), `model`. Multipart `POST /v1/audio/transcriptions` with
`response_format: "json"`. Returns the recognized text as `content`.
Local reads go through `ctx.permission.assert` (read action). A size guard
(25 MiB, the OpenAI-compatible convention) fails friendly.

### image_create

Input: `prompt` (required), optional `size` (e.g. `1024x1024`), `n` (1–4),
`model`. Handles both response shapes: `b64_json` is decoded and saved; a URL
is downloaded and saved. Files land in the session directory as
`image-<timestamp>.<ext>` (with `-<i>` before the extension for multiple
images), where the extension follows the format (`.png`, `.jpg`, `.webp`,
`.gif`, `.avif`, `.svg`); `content` lists absolute paths. `b64_json` magic-byte
sniffing recognizes PNG/JPEG/WebP/GIF only (AVIF and SVG arrive via URL).

## Implementation notes

- Gateway calls share one POST helper with per-call timeouts (discovery 10 s,
  JSON endpoints 60 s, media endpoints 300 s). Non-2xx errors include a body
  snippet capped at 200 characters with `Bearer` tokens and long key-like
  strings scrubbed. Aborted or timed-out response body reads propagate as abort
  errors rather than being reported as malformed JSON.
- Discovery is tied to the plugin watch abort signal, so disposing the plugin
  cancels an in-flight discovery and no late `provider.reload()` fires.
- `generateImages` maps image content-types to file extensions, sniffs decoded
  `b64_json` magic bytes (PNG/JPEG/WebP/GIF), rejects non-image payloads, and
  downloads URL entries in parallel while preserving their order.

## Error handling

- Discovery failures: keep last good catalog, deduplicated one-line warnings.
- Tool failures: return a message (`content`) describing the failure; never throw.
- Credential switch (`credential.switched` event) triggers re-discovery without
  a restart.
- Dispose function clears the refresh timer, aborts the event watch, and
  disposes session-hook registrations.

## Testing

- `test/catalog.test.ts` with node:test and mocked fetch: filtering heuristics,
  fallback catalog shape, signature/change detection, rerank ordering and index
  bounds, cosine similarity ranking, reasoning-family heuristics, effort
  clamping, abort-aware parsing, secret scrubbing, image sniffing, and the
  injected `fetchImpl` seam.
- `test/plugin.test.ts` with a minimal fake Context harness (`test/plugin.ts`):
  provider registration, live discovery and reload, deduplicated warnings,
  reasoning hook clamping/preservation, Bearer trimming, tool happy/failure
  paths, and dispose cleanup.
- No live tests against the gateway (requires a key). Manual smoke test:
  `"plugins": ["./dist"]` in `opencode.jsonc` with `KIT_LITELLM_API_KEY` set.

## Assumptions & risks

- Context ceilings are not published in a form the plugin can read without a
  key; 128k/16k defaults may be wrong for some models until live discovery
  supplies `max_tokens`. Conservative defaults only risk early truncation, not
  failures.
- Endpoint availability (`/v1/rerank`, `/v1/audio/*`, `/v1/images/*`) follows
  the standard LiteLLM proxy; if KIT disables a route, the corresponding tool
  returns a readable error.
