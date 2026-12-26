# TUI Gateway Status Sidebar (v0.2.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship 0.2.0 with an OpenCode TUI sidebar panel showing live KIT LiteLLM gateway status, checked against `https://my.litellm.scc.kit.edu/api/v1/status` with `KIT_LITELLM_API_KEY`.

**Architecture:** One package gains a `"./tui"` entry (OpenCode TUI plugin, Solid JSX via `@opencode/plugin/tui`) rendering a collapsible `sidebar.content` slot panel. The status check lives in a pure server-side module (`src/status.ts`) that the TUI entry bundles, so classification is unit-testable without JSX.

**Tech Stack:** TypeScript (NodeNext, strict), `@opencode/plugin/tui` 2.6.7, `@opentui/solid` + `solid-js` (JSX), `esbuild` (bundle `src/tui.tsx` → `dist/tui.js`), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-26-tui-status-sidebar-design.md`

## Global Constraints

- Identity values fixed in `src/catalog.ts`: provider id `kit-litellm`, env `KIT_LITELLM_API_KEY` (`TOKEN_ENV`). Do not rename.
- Status endpoint: `https://my.litellm.scc.kit.edu/api/v1/status` — read-only GET, no curl snippet anywhere in UI or docs output.
- `checkGatewayStatus` never rejects; every outcome is a state, not an exception.
- Tests never hit the network: pass `fetchImpl`. Keep test output pristine (zero warnings).
- Poll at most every 30 s per TUI; no request while the panel is collapsed; never more than one request in flight.
- npm, Node >= 22, ESM. `dist/`, `dist-test/` are gitignored; `package-lock.json` is committed.
- AI commits include `Co-Authored-By: KIT Medium (fullctx) <noreply@example.com>`.

## Review Focus

1. **Key with surrounding whitespace** — a pasted token `" abc "` must be trimmed before the Bearer header; a raw-space key would 401. Pinned by test in Task 1.
2. **Non-2xx bodies that look like errors** — a `200` with an HTML/JSON error body is still `live` (body is ignored); a `429` is `gateway-error`, never `live`. Pinned by tests in Task 1.
3. **`/connect`-only key** — env var absent in the TUI process → panel shows the `no-key` hint and no request; must not crash. Covered by Task 1's `no-key` test + Task 3's render-is-defensive step (manual smoke).
4. **Timeout** — a hung status endpoint resolves to `unreachable` within the 5 s budget (timer unref'd so the process can exit). Pinned by test in Task 1.
5. **Panel lifecycle** — collapsed panel issues no polls; plugin teardown clears interval/slot/listeners (no leaked timers keeping the TUI alive). Covered by Task 3 steps (code review + smoke), not by node:test.

---

### Task 1: Gateway status module `src/status.ts`

**Files:**
- Create: `src/status.ts`
- Test: `test/status.test.ts`

**Interfaces:**
- Consumes: `withTimeout(signal, timeoutMs, label)` from `src/catalog.ts` (existing export).
- Produces (used by Task 3 and tests, exported from `dist/status.js`):
  - `export const STATUS_URL = "https://my.litellm.scc.kit.edu/api/v1/status";`
  - `export type GatewayState = "no-key" | "live" | "bad-key" | "gateway-error" | "unreachable";`
  - `export type GatewayStatus = { state: GatewayState; latencyMs?: number; detail?: string; checkedAt: number };`
  - `export async function checkGatewayStatus(options?: { apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number; statusUrl?: string }): Promise<GatewayStatus>`

- [ ] **Step 1: Write the failing tests in `test/status.test.ts`**

Import from `../dist/status.js` (`STATUS_URL`, `checkGatewayStatus`, types). Use `node:test` + `node:assert/strict`, mirroring `test/catalog.test.ts` style. Cases:

```ts
test("no key yields no-key and issues no request", async () => {
  let calls = 0;
  const status = await checkGatewayStatus({ apiKey: "   ", fetchImpl: (() => { calls++; throw new Error("must not fetch"); }) as typeof fetch });
  assert.equal(status.state, "no-key");
  assert.equal(calls, 0);
});

test("2xx is live with latency, regardless of body", async () => {
  const status = await checkGatewayStatus({
    apiKey: "k", fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }),
  });
  assert.equal(status.state, "live");
  assert.equal(typeof status.latencyMs, "number");
  assert.equal(typeof status.checkedAt, "number");
});

test("401 and 403 are bad-key", async () => {
  for (const code of [401, 403]) {
    const status = await checkGatewayStatus({ apiKey: "k", fetchImpl: async () => new Response("no", { status: code }) });
    assert.equal(status.state, "bad-key", String(code));
  }
});

test("429 and 5xx are gateway-error with the status in detail", async () => {
  for (const code of [429, 500, 503]) {
    const status = await checkGatewayStatus({ apiKey: "k", fetchImpl: async () => new Response("x", { status: code }) });
    assert.equal(status.state, "gateway-error", String(code));
    assert.ok(status.detail?.includes(String(code)), status.detail);
  }
});

test("Bearer header trims the key", async () => {
  let auth: string | undefined;
  const status = await checkGatewayStatus({
    apiKey: "  secret  ",
    fetchImpl: async (_url, init) => { auth = new Headers(init?.headers).get("authorization") ?? undefined; return new Response("{}", { status: 200 }); },
  });
  assert.equal(status.state, "live");
  assert.equal(auth, "Bearer secret");
});

test("fetch rejection and timeout are unreachable, never a throw", async () => {
  const boom = await checkGatewayStatus({ apiKey: "k", fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(boom.state, "unreachable");
  const hung = await checkGatewayStatus({
    apiKey: "k", timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  assert.equal(hung.state, "unreachable");
});

test("default statusUrl is the MyLiteLLM status endpoint", () => {
  assert.equal(STATUS_URL, "https://my.litellm.scc.kit.edu/api/v1/status");
});
```

Also one request-shape assertion inside the trim test: `init.method === "GET"`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js`
Expected: FAIL — `Cannot find module '../dist/status.js'` (or export undefined).

- [ ] **Step 3: Implement `src/status.ts`**

`checkGatewayStatus`: trim `apiKey`; empty → `{ state: "no-key", checkedAt: Date.now() }`. Else `fetchImpl(statusUrl ?? STATUS_URL, { method: "GET", headers: { authorization: \`Bearer ${key}\` }, signal: withTimeout(undefined, timeoutMs ?? 5000, "Gateway status") })`, timed with `performance.now()` for `latencyMs`. Classify per the spec: 2xx → `live` (with `latencyMs`), 401/403 → `bad-key`, other HTTP → `gateway-error` with `detail: \`HTTP ${status}\``, throw/abort → `unreachable` with `detail` = `error.message` sliced to 120 chars. Wrap everything so the function resolves for every input. Tests import `withTimeout`'s sibling — import it from `"./catalog.js"`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js`
Expected: PASS, no warnings.

- [ ] **Step 5: Commit**

```bash
git add src/status.ts test/status.test.ts
git commit -m "feat: gateway status check with state classification"
```

### Task 2: Packaging — `"./tui"` export, esbuild build step, version 0.2.0

**Files:**
- Modify: `package.json` (exports, scripts, devDependencies, version)
- Create: `tsconfig.tui.json`
- Create: `src/tui.tsx` (placeholder only — a minimal `Plugin.define` so the build step is exercisable; Task 3 fills it in)

**Interfaces:**
- Produces: `npm run build` emits `dist/` (tsc) **and** `dist/tui.js` (esbuild bundle); `npm run typecheck` covers both `src/**/*.ts` and `src/tui.tsx`. Task 3 relies on both.

- [ ] **Step 1: Install dev dependencies**

Run: `npm install --save-dev esbuild @opentui/core@^0.5.10 @opentui/solid@^0.5.10 solid-js@^1.9.0`
Expected: `package.json` devDependencies updated, lockfile committed.

- [ ] **Step 2: Wire `package.json`**

- `version`: `"0.2.0"`
- `exports`: add `"./tui": "./dist/tui.js"` alongside `"."`
- `build`: `"tsc -p tsconfig.json && esbuild src/tui.tsx --bundle --format=esm --outfile=dist/tui.js --external:@opencode/plugin --jsx=automatic --jsx-import-source=@opentui/solid"`
- `typecheck`: `"tsc -p tsconfig.json --noEmit && tsc -p tsconfig.tui.json"`
- `files`: keep as-is (`dist` already covers `dist/tui.js`)

- [ ] **Step 3: Create `tsconfig.tui.json`**

Extends `./tsconfig.json`; overrides: `"noEmit": true`, `"jsx": "react-jsx"`, `"jsxImportSource": "@opentui/solid"`, `"lib": ["ES2022", "DOM"]`, `"types": ["node"]`, `"include": ["src/tui.tsx"]`, and `"module": "ESNext"`, `"moduleResolution": "bundler"` (the bundler resolves `@opencode/plugin/tui` exports, NodeNext does not).

- [ ] **Step 4: Create placeholder `src/tui.tsx`**

```tsx
/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";

export default Plugin.define({
  id: "opencode-kit-litellm",
  setup() {},
});
```

- [ ] **Step 5: Verify typecheck and build**

Run: `npm run typecheck && npm run build && ls dist/tui.js`
Expected: both tsc passes, `dist/tui.js` exists. Run `npm test` — existing suite still passes.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.tui.json src/tui.tsx
git commit -m "build: add ./tui entry, esbuild bundling, bump to 0.2.0"
```

### Task 3: TUI sidebar panel `src/tui.tsx`

**Files:**
- Modify: `src/tui.tsx` (replace placeholder)
- Test: build + typecheck (JSX render is smoke-tested manually; see step 3)

**Interfaces:**
- Consumes: `checkGatewayStatus`, `STATUS_URL`, types from `"./status.js"` (Task 1); `TOKEN_ENV` from `"./catalog.js"`; `Plugin`, `Context` from `"@opencode/plugin/tui"`.
- Produces: the TUI plugin exported as default — OpenCode loads it via the package's `./tui` export.

- [ ] **Step 1: Implement the plugin**

`setup(context)`:

- Status state: `context.storage.memory("kit-litellm.status", { initial: { status: undefined as GatewayStatus | undefined, inFlight: false } })` plus a per-terminal `collapsed` memory flag.
- `refresh()`: skip when collapsed or `inFlight`; set `inFlight`; `await checkGatewayStatus({ apiKey: process.env[TOKEN_ENV] })`; write result; clear `inFlight` in a `finally`.
- Polling: `setInterval(refresh, 30_000)` with `.unref?.()`; `context.data.on("server.connected", () => void refresh())`; immediate `refresh()` on setup; toggling back to expanded triggers an immediate `refresh()`.
- Slot: `context.ui.slot({ append: "sidebar.content", render: () => <GatewayPanel ... /> })` — panel shows:
  - Title row "KIT LiteLLM Gateway" with a collapse toggle (click and/or `context.keymap.layer` command `kit-status.toggle`, group "KIT LiteLLM", slash `/kit-status`, palette: true).
  - Status line from `status.state`: `live · ${latencyMs} ms` (theme positive/green), `invalid key` (warning/amber), `unreachable` / `gateway error` (error/red), `no key set` (muted) + hint "set KIT_LITELLM_API_KEY"; `checking…` while `inFlight` with no result yet.
  - `checked ${hh:mm:ss}` from `status.checkedAt`.
- Teardown (returned `Cleanup`): clear interval, unregister slot + event handler.

Render defensively: read state through small accessor functions so a throw in one line cannot take down the slot tree; never call `refresh()` synchronously during render.

- [ ] **Step 2: Verify typecheck, build, tests**

Run: `npm run typecheck && npm run build && npm test`
Expected: all pass; `dist/tui.js` contains the bundled panel (grep for `KIT LiteLLM Gateway`).

- [ ] **Step 3: Manual smoke test**

Local smoke per AGENTS.md: `"plugins": ["./dist"]` in a scratch `opencode.jsonc`, start the TUI, confirm the panel appears in the sidebar, shows `live` with the real env key (or `no key set` without it), collapses via `/kit-status`, and no request fires while collapsed (watch the network or the status timestamp freeze). Restart TUI to confirm the teardown leaves no zombie timers.

- [ ] **Step 4: Commit**

```bash
git add src/tui.tsx
git commit -m "feat: TUI sidebar panel with live gateway status"
```

### Task 4: Docs and release

**Files:**
- Modify: `README.md` (new "TUI sidebar" section)
- Modify: `docs/superpowers/specs/2026-12-26-tui-status-sidebar-design.md` (Status → Implemented)

**Interfaces:**
- Consumes: everything from Tasks 1–3.

- [ ] **Step 1: README section**

Under the existing usage docs, add "TUI sidebar": what the panel shows (live gateway status, latency, last check), that it polls every 30 s and skips while collapsed, that it uses `KIT_LITELLM_API_KEY` from the shell that starts OpenCode, and that a `/connect`-only key is invisible to the panel in 0.2.0 (show `export KIT_LITELLM_API_KEY=...` as the fix). No curl command anywhere.

- [ ] **Step 2: Full verification**

Run: `npm run typecheck && npm test && npm run build`
Expected: clean pass, zero warnings, `dist/tui.js` present.

- [ ] **Step 3: Commit**

```bash
git add README.md docs/superpowers/specs/2026-12-26-tui-status-sidebar-design.md
git commit -m "docs: document 0.2.0 TUI gateway status sidebar"
```
