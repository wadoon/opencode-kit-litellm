# Agent Instructions

## Package Manager
Use **npm** (`package-lock.json` committed). Node >=22, ESM (`"type": "module"`).

## Commands
| Task | Command |
|------|---------|
| Typecheck | `npm run typecheck` |
| Build | `npm run build` (tsc -> `dist/`) |
| All tests | `npm test` (builds `dist/`, compiles `test/*.ts` via `tsconfig.test.json` to `dist-test/`, runs `node --test dist-test/*.test.js`) |
| One test file | `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/catalog.test.js` |
| Local smoke | `npm run build`, then `"plugins": ["./dist"]` in `opencode.jsonc` |

- `test/*.test.ts` import from `../dist/*.js` — source edits need `npm run build` before tests see them.
- Tests never hit the network: stub `globalThis.fetch` or pass the `fetchImpl` parameter. No live API key is assumed.
- Keep test output pristine; zero warnings is the bar.

## Layout and Conventions
- `src/catalog.ts`: constants, fallback alias catalog, pure rules, and all KIT gateway calls. Gateway helpers take `fetchImpl: typeof fetch = fetch` as last param and throw `Error` with HTTP status + scrubbed gateway body snippet.
- `src/index.ts`: OpenCode v2 plugin adapter (`Plugin.define({ id: "opencode-kit-litellm", setup })`). Tools must never throw: catch and return `{ content: "... failed: ..." }`. Missing-key message is exact: `No KIT LiteLLM API key configured (set KIT_LITELLM_API_KEY or use /connect).`
- Identity values are fixed in `src/catalog.ts`: provider id `kit-litellm`, base URL `https://litellm.scc.kit.edu/v1`, env `KIT_LITELLM_API_KEY`, tool defaults `kit.qwen3-reranker-8b`, `kit.voxtral-4b-tts-2603`, `kit.whisper-large-v3`, `kit.flux-3-image-klein`, `kit.qwen3-embedding-8b`. Do not rename; README/spec depend on them.
- Fallback aliases publish at startup; live `/v1/models` discovery replaces them (empty/failed discovery keeps the last good catalog). The `sanitize` hook clamps only known reasoning variants and leaves unknown models' `reasoningEffort` untouched.
- OpenCode plugin API: read `node_modules/@opencode/plugin` type declarations (2.6.7). Pattern reference: `D3mianGianoz/blablador` -> `packages/opencode-blablador`.
- Design sources of truth: `docs/superpowers/specs/` and `docs/superpowers/plans/`. Update README + spec together on behavior changes.
- `dist/`, `dist-test/`, `.superpowers/` are gitignored; `package-lock.json` is committed.

## Commit Attribution
AI commits MUST include:
```
Co-Authored-By: (the agent model's name and attribution byline)
```
Example: `Co-Authored-By: Claude Sonnet 4 <noreply@example.com>`
