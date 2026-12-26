# TUI gateway status sidebar — Design

Date: 2026-12-26
Status: Implemented (v0.2.0)
Version target: 0.2.0

## Goal

Add usage information about the KIT LiteLLM gateway to OpenCode's TUI: a
sidebar panel that shows the live gateway status, checked against
`https://my.litellm.scc.kit.edu/api/v1/status` with the plugin's own
credential (`KIT_LITELLM_API_KEY`). The panel replaces the manual
`curl --fail --header "Authorization: Bearer <key>" ...` check the user would
otherwise run by hand; no curl command is displayed anywhere.

## Non-goals

- No Desktop GUI plugin (`./gui-experimental` / Psychoscript): deferred to a
  later release.
- No curl snippet in panel or docs output.
- No gateway API changes; the status endpoint is read-only and polled at most
  every 30 s per TUI.

## Decisions made with the user

- Sidebar panel like `opencode-dir-tree-tui` (TUI slot API), not messages or
  tool descriptions.
- Live status check + panel hint, not static usage text.
- No curl command displayed; the panel uses `KIT_LITELLM_API_KEY` itself.
- 0.2.0 ships TUI only; Desktop GUI can follow in 0.3.0.

## Approach

OpenCode v2 plugins can ship a TUI entry alongside the server entry: the
package adds `"./tui"` exporting the compiled TUI plugin. The TUI entry uses
`Plugin.define` from `@opencode/plugin/tui` and claims the
`sidebar.content` slot via `context.ui.slot({ append: "sidebar.content", ... })`,
rendering a collapsible panel in the session sidebar. This mirrors
[aihaipeng/opencode-dir-tree-tui](https://github.com/aihaipeng/opencode-dir-tree-tui).

The status check itself is a pure server-side module reused by the TUI entry,
so it stays unit-testable without JSX or a renderer.

## Package layout (changes only)

```
opencode-ki-toolbox/
├── package.json          # + "./tui" export, devDeps: @opentui/core, @opentui/solid,
│                         #   solid-js, esbuild; version 0.2.0
├── src/
│   ├── status.ts         # NEW: gateway status check + state classification (pure)
│   ├── index.ts          # unchanged server plugin
│   └── tui.tsx           # NEW: TUI plugin, sidebar panel (Solid JSX)
├── test/
│   └── status.test.ts    # NEW: status classification tests (stubbed fetch)
└── dist/tui.js           # bundled by esbuild (build step), gitignored
```

## Status check (`src/status.ts`)

`checkGatewayStatus({ apiKey, fetchImpl?, timeoutMs? })`:

- No/empty key → `{ state: "no-key" }`, no request made.
- Else `GET https://my.litellm.scc.kit.edu/api/v1/status` with
  `Authorization: Bearer <trimmed key>`, 5 s `AbortSignal.timeout`, never
  rejects.
- Classification:
  - `2xx` → `{ state: "live", latencyMs }`
  - `401` / `403` → `{ state: "bad-key" }`
  - `5xx` → `{ state: "gateway-error", detail }`
  - other HTTP status → `{ state: "gateway-error", detail }`
  - fetch throw / timeout → `{ state: "unreachable", detail }`
- `detail` is a short scrubbed message (status code or error message), safe to
  render.

The endpoint is confirmed to exist: without a key it answers
`401 {"detail": "A valid MyLiteLLM-managed LiteLLM API key is required."}`.

## TUI panel (`src/tui.tsx`)

- `Plugin.define` from `@opencode/plugin/tui`, id `opencode-kit-litellm`.
- `context.ui.slot({ append: "sidebar.content", render })`; the slot's
  `sessionID` prop is not used for the check (gateway status is global).
- Panel content, top to bottom:
  - Title "KIT LiteLLM Gateway" with a collapse toggle (per-terminal, memory
    store; collapsed panels skip polling).
  - Status line, colored by theme:
    - `live · 84 ms` (green)
    - `invalid key` (amber) for `bad-key`
    - `unreachable` / `gateway error` (red)
    - `no key set` (gray) plus the hint "set KIT_LITELLM_API_KEY"
  - Last-checked time (e.g. "checked 12:03:41"); "checking…" while in flight.
- Polling: every 30 s while visible; immediate refresh on `server.connected`
  and when re-expanded. Never more than one request in flight.
- The key is read from `process.env.KIT_LITELLM_API_KEY` in the TUI process.
  A key stored only via OpenCode `/connect` is invisible to the TUI process;
  the panel then shows the `no-key` hint. Documented in the README.
- Errors from rendering or checking never crash the TUI: the check resolves to
  a state instead of rejecting, and the panel render is defensive.

## Build & tests

- Build: `tsc -p tsconfig.json` for server code (unchanged), then
  `esbuild src/tui.tsx --bundle --format=esm --outfile=dist/tui.js
  --external:@opencode/plugin --jsx=automatic --jsx-import-source=@opentui/solid`.
- `npm test` still runs `node --test` over `dist-test/`; the new
  `test/status.test.ts` stubs `fetchImpl` (no network) and covers every state:
  `no-key`, `live` (with latency), `bad-key`, `gateway-error`, `unreachable`,
  and that a missing key issues no request.
- Zero-warning bar and no-network rule from AGENTS.md apply unchanged.

## Docs

- README: new "TUI sidebar" section — what the panel shows, that it polls
  every 30 s, that it needs `KIT_LITELLM_API_KEY` in the shell that starts
  OpenCode (a `/connect`-only key is not visible to the panel in 0.2.0).
- This spec addendum; the 0.1.0 spec stays untouched.

## Release

- `package.json` version → `0.2.0`.
- `files` unchanged (`dist` already ships `dist/tui.js` once built; `./tui`
  export points into `dist`).
