# opencode-kit-litellm

<p align="center">
  <img src="assets/logo.png" width="180" alt="opencode-kit-litellm logo">
</p>

An [OpenCode](https://opencode.ai) v2 provider plugin that connects OpenCode to the
KIT SCC LiteLLM gateway (`https://litellm.scc.kit.edu/v1`), so you can chat with
KIT's KI-Toolbox models through a native OpenAI-compatible provider and use the
gateway's extra endpoints (rerank, TTS, transcription, image generation,
embeddings, token counting) as built-in tools.

## Requirements

- OpenCode v2
- Node.js 22 or newer

## Install

Install from npm:

```sh
opencode plugin add opencode-kit-litellm
```

Or add it to `opencode.json` / `opencode.jsonc`:

```jsonc
{
  "plugins": ["opencode-kit-litellm"]
}
```

## Authenticate

Provide a KIT SCC API key in either of two ways (the stored key wins over the
environment variable):

1. Run `/connect` in OpenCode, choose **KIT LiteLLM**, and enter your key under
   **KIT SCC API key**.
2. Set the environment variable `KIT_LITELLM_API_KEY`.

Keys are issued through KIT's LiteLLM portal at <https://my.litellm.scc.kit.edu>.

Keys are trimmed before use, so surrounding whitespace from a paste is harmless.

## TUI sidebar

The plugin ships a TUI part (`opencode-kit-litellm/tui`) that adds a
**KIT LiteLLM Budget** panel to OpenCode's session sidebar. It checks the
gateway's status endpoint live and shows:

- the current budget, from the status endpoint's body:
  `key 0.26 / 1.00 USD · 0.74 left` for the API key's own budget and
  `account 0.00 / 5.00 USD` for the umbrella account —
  each line only when the gateway reports it. A healthy gateway renders no
  status line; the colored lines are reserved for problems:
- `invalid key · stored key` / `· env key` when the endpoint rejects the
  credential (the marker says which credential was used — the stored
  `/connect` key resolved by the server-side plugin, same precedence as the
  provider, or `KIT_LITELLM_API_KEY`; if the server part is unavailable the
  panel falls back to the env var),
- `unreachable` / `gateway error` when the request fails,
- `no key set` with a hint when no key is visible to the panel,
- the time of the last check.

The panel polls every 30 seconds while it is not collapsed — regardless of
whether the sidebar is currently shown. Collapse or expand it by clicking the
`▾`/`▸` chevron next to the title, with `/kit-status`, or via the command
palette (the sidebar itself is toggled with `ctrl+x b`). A `/connect`
credential change refreshes the panel promptly.

## Use

Pick a model from the model picker under the **KIT LiteLLM** provider. A bundled
fallback catalog is available immediately at startup:

| Tier | Local | GPT | Claude |
|---|---|---|---|
| simple | `alias.simple-local` (Mistral Small 4) | `alias.simple-gpt` (GPT-6 Luna) | `alias.simple-claude` (Claude Haiku 5.5) |
| medium | `alias.medium-local` (DeepSeek V4 Flash) | `alias.medium-gpt` (GPT-5.6 Terra) | `alias.medium-claude` (Claude Sonnet 5.5) |
| complex | `alias.complex-local` (GLM-5.3 Flash) | `alias.complex-gpt` (GPT-6.1 Sol) | `alias.complex-claude` (Claude Opus 5.5) |

The plugin also discovers models live from `GET /v1/models` at startup, whenever
the credential changes, and every 10 minutes. Live models take precedence over
the fallback aliases, retired aliases disappear, and non-chat models are filtered
out of the picker (they remain available through their tools).

## Reasoning variants

Reasoning-capable models expose `low`, `medium`, and `high` variants: the bundled
aliases always get them, and live models get them only when their id matches a
known reasoning family (GPT-5+/GPT-6/o-series, Claude, DeepSeek, GLM, Gemini).
The variants are a heuristic because `/v1/models` carries no capability metadata.
Unknown models — including models not in the active catalog — get no variants,
and any effort level outside the published set is clamped to the nearest
published level.

## Tools

Each tool accepts an optional `model` input to override its default.

| Tool | Endpoint | Default model | Notes |
|---|---|---|---|
| `rerank` | `POST /v1/rerank` | `kit.qwen3-reranker-8b` | Query + documents → documents re-ordered best-first with scores. |
| `tts` | `POST /v1/audio/speech` | `kit.voxtral-4b-tts-2603` | Text → audio file (`tts-<timestamp>.mp3` by default) written to the session directory; returns the absolute path. |
| `transcribe` | `POST /v1/audio/transcriptions` | `kit.whisper-large-v3` | Local audio file or data URL → text. Local files need read permission (checked via `ctx.permission.assert`) and are limited to 25 MiB. |
| `image_create` | `POST /v1/images/generations` | `kit.flux-3-image-klein` | Prompt → saved image file(s) (`image-<timestamp>.png`) in the session directory; `n` between 1 and 4. |
| `similarity` | `POST /v1/embeddings` | `kit.qwen3-embedding-8b` | Query + documents → cosine similarity, ranked most-similar-first with scores. |
| `count_tokens` | `POST /utils/token_counter` | current session model | Text → token count and the model's context window, reporting whether the text fits. |

`tts` and `image_create` write their output files into the session directory and
return the absolute paths; the files persist there like any other session file.
Tool failures return a readable error message instead of throwing.

## Limitations

- Context windows are unverified defaults of **131,072 context / 16,384 output**
  tokens until live discovery supplies `max_tokens` for a model. `count_tokens`
  labels a context window as a default, unverified window when the model is not
  in the active catalog.
- The default context ceilings are conservative, so long prompts may be truncated
  earlier than necessary.
- Vision capability is a name-based heuristic; override it per model via
  `provider.kit-litellm.models.<id>.capabilities.input` if the guess is wrong.
- Endpoint availability follows the LiteLLM routes enabled by KIT; if a route
  (for example `/v1/rerank`, `/v1/audio/*`, or `/v1/images/*`) is disabled, the
  corresponding tool returns a readable error.

## Publishing

Pushing a `v*` tag (for example `v0.2.0`) triggers
`.github/workflows/publish.yml`, which checks that the tag matches
`package.json`'s version and stages the package with
`npm stage publish --provenance --access public` using npm Trusted Publishing.

Staged publishing does not make the version public immediately. A maintainer
approves the staged version with 2FA on npmjs.com's **Staged Packages** tab (or
with `npm stage approve <stage-id>`); only then does it appear on npm. After
approval, create the GitHub Release for the tag, for example:

```sh
gh release create v0.2.0 --generate-notes --verify-tag
```

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm test` already builds `dist/`; run `npm run build` before loading the plugin
locally. The build produces both entries: the packaged plugin entry point is
`dist/index.js`, and the TUI sidebar ships as `dist/tui.js` (loaded through the
package's `./tui` export). For a local smoke test before publishing, build and
point `opencode.jsonc` at the local output (`opencode.jsonc` requires that
build):

```jsonc
{
  "plugins": ["./dist"]
}
```

A plugin path entry must be a directory, not a `.ts` file; relative paths resolve
against the config file's directory.

To smoke-test the TUI sidebar panel locally, point the config at the package
root instead (the directory's `package.json` exports both entries):

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-ki-toolbox"]
}
```

A bare `.` or `./dist` is not enough for the panel: a dot is treated as an npm
package name, and `./dist` has no `package.json` to resolve the `./tui` export
from. In the TUI, show the sidebar with `ctrl+x b`; the panel appears in the
session sidebar and reacts to `/kit-status`.

### Test locally

1. Build the plugin: `npm run build` (produces `dist/index.js`).
2. Provide a key: `export KIT_LITELLM_API_KEY="..."`, or start OpenCode and use
   `/connect` -> **KIT LiteLLM** -> **KIT SCC API key**.
3. Start OpenCode from this repository so it picks up the committed
   `opencode.jsonc` (`"plugins": ["./dist"]`):

   ```sh
   opencode --standalone --print-logs
   ```

   Add `--log-level debug` for plugin diagnostics. Without a key (or offline),
   the nine fallback aliases still appear in the model picker; with a key, live
   `/v1/models` discovery replaces them.
4. Pick **KIT LiteLLM** in the model picker (e.g. `alias.medium-local`), send a
   message, and try a reasoning variant (`low`/`medium`/`high`).
5. Exercise the tools (`rerank`, `tts`, `transcribe`, `image_create`,
   `similarity`, `count_tokens`) from a session; `tts` and `image_create` write
   their files into the session directory.

The unit test suite (`npm test`) needs no network and no key: all gateway calls
are mocked.
