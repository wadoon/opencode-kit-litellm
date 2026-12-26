# Credential-Aware Status Check with Budget Display (v0.3.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The TUI gateway status panel resolves the credential like the provider does (stored `/connect` key first, env fallback, via a server-side RPC) and shows the current per-key and account budget from the status endpoint's body.

**Architecture:** The server plugin registers one portable RPC method (`kit-litellm.status.check`) that reuses its `currentToken()` resolution and runs the pure status check, attaching `source: "stored" | "env"` and the parsed budget. The TUI panel calls the RPC first and falls back to today's env-only check on any rejection; the key never leaves the server process. Budget parsing and all display formatting stay in pure modules.

**Tech Stack:** TypeScript (NodeNext, strict), `@opencode/plugin` 2.6.7 (`Rpc` re-export, JSON-Schema portable definitions), `@opentui/solid` JSX, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-26-credential-aware-status-design.md`

## Global Constraints

- Identity values fixed in `src/catalog.ts` (provider id `kit-litellm`, env `KIT_LITELLM_API_KEY` / `TOKEN_ENV`). Do not rename.
- RPC definition id `kit-litellm.status`, method `check`; input/output schemas are plain JSON Schema (`Rpc.PortableDefinition`) — no new dependencies, no `effect` import.
- The API key never crosses into the TUI process and never enters a rendered or logged string.
- `checkGatewayStatus` still never rejects; the RPC handler resolves every outcome to a renderable status, never a thrown RPC error.
- `no-key` results carry no `source`.
- Tests never hit the network: stub `fetchImpl`; zero warnings.
- npm, Node >= 22, ESM; AI commits include `Co-Authored-By: KIT Medium (fullctx) <noreply@example.com>`.

## Review Focus

1. **Body shapes other than the observed one** — a 2xx body with missing/`null` budget objects (e.g. an admin key without `apiKey` budget) must still yield `live`, with only the budget rows that parsed. Pinned by tests in Task 1.
2. **Non-JSON 2xx bodies** — HTML/empty body → `live` without `budget`, never a parse crash. Pinned in Task 1 (exists for `live`; extended for budget absence).
3. **Server part missing or RPC failing** — a TUI running without the server plugin (or a rejected RPC for any reason) must fall back to the env-key check and render `env key`, never an error state. Pinned by the `resolvePanelStatus` tests in Task 2 and the pty smoke in Task 4.
4. **Credential switching mid-session** — a `/connect` change must refresh the panel (event triggers) and flip the source marker; the resolver that determines `stored` vs `env` must agree with `currentToken()`'s precedence (stored wins). Covered by the resolver-shape test in Task 2 (precedence lives in one function) and the pty smoke.
5. **Budget numbers reaching the panel unrounded or unformatted** — display rounds to 2 decimals and derives `remaining = max - spend` only when `remaining` is absent; parser returns raw numbers. Pinned by formatter tests in Task 3.

---

### Task 1: Budget parsing and budget on the live status

**Files:**
- Modify: `src/status.ts`
- Test: `test/status.test.ts`

**Interfaces:**
- Consumes: existing `checkGatewayStatus(options)` (returns `Promise<GatewayStatus>`).
- Produces (exported from `dist/status.js`, used by Tasks 2–3):
  - `export type GatewayBudget = { currency?: string; key?: { spend: number; max: number; remaining: number }; account?: { spend: number; max: number; remaining: number; resetAt?: string } };`
  - `export function parseBudget(body: unknown): GatewayBudget | undefined`
  - `GatewayStatus` gains `budget?: GatewayBudget` (set only on `live`, from the 2xx JSON body).

- [ ] **Step 1: Write the failing tests in `test/status.test.ts`**

New imports: `parseBudget`, `type GatewayBudget`. Cases (use the spec's observed body verbatim for the first):

```ts
const OBSERVED_BODY = {
  schemaVersion: "1.1",
  asOf: "2026-12-26T17:39:37.3888527+00:00",
  cacheTtlSeconds: 30,
  account: { budgetId: "default", effectiveBudgetId: "default", currency: "USD",
    currentSpend: 0, maxBudget: 5, remainingBudget: 5, resetAt: "2027-01-01T00:00:00Z" },
  apiKey: { alias: "agent-key", currency: "USD", billingApplicable: true,
    currentSpend: 0.263881035, maxBudget: 1, remainingBudget: 0.736118965,
    budgetId: null, expiresAt: null },
};

test("parseBudget reads the observed status body", () => {
  const budget = parseBudget(OBSERVED_BODY);
  assert.deepEqual(budget, {
    currency: "USD",
    key: { spend: 0.263881035, max: 1, remaining: 0.736118965 },
    account: { spend: 0, max: 5, remaining: 5, resetAt: "2027-01-01T00:00:00Z" },
  });
});

test("parseBudget tolerates null, missing, and partial fields", () => {
  // apiKey.maxBudget null -> no key entry; account without resetAt -> resetAt absent.
  const budget = parseBudget({
    apiKey: { currentSpend: 0.5, maxBudget: null, remainingBudget: null },
    account: { currentSpend: 1, maxBudget: 4, remainingBudget: 3 },
  });
  assert.deepEqual(budget, { key: undefined, account: { spend: 1, max: 4, remaining: 3 } });
  // missing remainingBudget falls back to max - spend
  assert.deepEqual(parseBudget({ apiKey: { currentSpend: 1.5, maxBudget: 2 } }),
    { key: { spend: 1.5, max: 2, remaining: 0.5 } });
  // garbage in, undefined out
  assert.equal(parseBudget("nope"), undefined);
  assert.equal(parseBudget({}), undefined);
  assert.equal(parseBudget({ apiKey: "strings are not budgets" }), undefined);
});

test("a live 2xx JSON body carries the parsed budget; non-JSON stays live without budget", async () => {
  const withBudget = await checkGatewayStatus({
    apiKey: "k", fetchImpl: async () => new Response(JSON.stringify(OBSERVED_BODY), { status: 200 }),
  });
  assert.equal(withBudget.state, "live");
  assert.equal(withBudget.budget?.key?.max, 1);
  const without = await checkGatewayStatus({
    apiKey: "k", fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }),
  });
  assert.equal(without.state, "live");
  assert.equal(without.budget, undefined);
});
```

Note: the existing "2xx is live with latency, regardless of body" test asserted only types; extend it to also assert `budget === undefined` if it doesn't already (it checks state/latency/checkedAt — add the budget assertion there or rely on the new test; both fine).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js`
Expected: FAIL — `parseBudget` is not exported / `budget` property missing.

- [ ] **Step 3: Implement in `src/status.ts`**

- `GatewayBudget` type exactly as in Interfaces.
- `parseBudget(body)`: non-object → `undefined`; read `apiKey`/`account` sub-objects; each entry present only when `currentSpend`, `maxBudget` (and `remainingBudget` or both numbers for the `max - spend` fallback) are finite numbers; `currency` taken from the `apiKey` object, else the `account` object; `resetAt` passed through only when a non-empty string. Returns `undefined` when neither entry is parseable. No rounding.
- In `checkGatewayStatus`, on `response.ok`: `const text = await response.text()`; try `JSON.parse`; `budget: parseBudget(parsed)` (absent when `undefined`); swallow parse errors → `live` without budget.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js`
Expected: PASS (now 11 tests), then full `npm test` green.

- [ ] **Step 5: Commit**

```bash
git add src/status.ts test/status.test.ts
git commit -m "feat: parse budget from the gateway status body"
```

### Task 2: Source marker, RPC definition, server registration

**Files:**
- Create: `src/rpc.ts`
- Modify: `src/status.ts` (`attachSource`, `resolvePanelStatus`)
- Modify: `src/index.ts` (register the RPC handler)
- Test: `test/status.test.ts` (pure helpers), `test/rpc.test.ts` (handler)

**Interfaces:**
- Consumes: `checkGatewayStatus`, `GatewayStatus` (Task 1); `currentToken()` in `src/index.ts` (existing closure over `ctx.integration.connection`).
- Produces:
  - `src/rpc.ts`: `export const STATUS_RPC` — `Rpc.PortableDefinition` with `id: "kit-litellm.status"`, method `check` (input `{"type":"object"}`; output object with `state` string, optional `latencyMs`, `detail`, `source`, `budget`, required `checkedAt`), `events: {}`. Imported by both `src/index.ts` and `src/tui.tsx`.
  - `src/status.ts`: `export function attachSource(status: GatewayStatus, source: "stored" | "env"): GatewayStatus` (omits `source` when `state === "no-key"`); `export function resolvePanelStatus(rpc: () => Promise<GatewayStatus>, fallback: () => Promise<GatewayStatus>): Promise<GatewayStatus>` (rpc result wins; any rejection → fallback).
  - `src/index.ts`: registers `STATUS_RPC` with a handler that resolves `{ key, source }` from the existing connection/env precedence and returns `attachSource(await checkGatewayStatus({ apiKey: key }), source)`; no credential → `{ state: "no-key", checkedAt: Date.now() }` without a request.

- [ ] **Step 1: Write the failing tests**

In `test/status.test.ts`:

```ts
test("attachSource marks stored/env and stays absent for no-key", () => {
  const live = { state: "live" as const, latencyMs: 5, checkedAt: 1 };
  assert.equal(attachSource(live, "stored").source, "stored");
  assert.equal(attachSource(live, "env").source, "env");
  const noKey = { state: "no-key" as const, checkedAt: 1 };
  assert.equal(attachSource(noKey, "env").source, undefined);
  // existing fields survive
  assert.equal(attachSource(live, "stored").latencyMs, 5);
});

test("resolvePanelStatus prefers the RPC result and falls back on rejection", async () => {
  const rpcOk = { state: "live" as const, checkedAt: 1, source: "stored" as const };
  assert.deepEqual(await resolvePanelStatus(async () => rpcOk, async () => ({ state: "live", checkedAt: 2, source: "env" })), rpcOk);
  assert.equal((await resolvePanelStatus(async () => { throw new Error("rpc.unavailable"); }, async () => ({ state: "live", checkedAt: 2, source: "env" }))).source, "env");
});
```

New file `test/rpc.test.ts` (import `STATUS_RPC` from `../dist/rpc.js`): asserts the definition shape — `id === "kit-litellm.status"`, `Object.keys(methods)` is `["check"]`, input schema `type === "object"`, output schema `type === "object"` with `state` in its `properties`, `events` deep-equals `{}`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js dist-test/rpc.test.js`
Expected: FAIL — `attachSource`/`resolvePanelStatus` not exported; `../dist/rpc.js` missing.

- [ ] **Step 3: Implement**

- `src/status.ts`: `attachSource` and `resolvePanelStatus` exactly per Interfaces (pure; no fetch logic of their own).
- `src/rpc.ts`: `import { Rpc } from "@opencode/plugin";` — `export const STATUS_RPC = Rpc.define({...})` with JSON Schema literals per Interfaces. (Verified: `Rpc.define` is exported from the `@opencode/plugin` peer.)
- `src/index.ts`: refactor the credential closure minimally — extract `async function resolveCredential(): Promise<{ key: string; source: "stored" | "env" } | undefined>` implementing the existing precedence (active connection resolve → `source: "stored"`, else trimmed env → `source: "env"`); keep `currentToken()` as `(await resolveCredential())?.key` so all existing callers are unchanged. In `setup`, after the existing registrations: `ctx.rpc.register(STATUS_RPC, { check: async () => { const credential = await resolveCredential().catch(() => undefined); if (!credential) return { state: "no-key", checkedAt: Date.now() }; return attachSource(await checkGatewayStatus({ apiKey: credential.key }), credential.source); } })`. A resolver throw resolves (`.catch`) — the handler never rejects. Unregister the registration in the returned cleanup if `register` returns one (per `RpcRegistration extends Registration`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/status.test.js dist-test/rpc.test.js`
Expected: PASS, then full `npm test` green (typecheck includes `src/rpc.ts` via the main tsconfig).

- [ ] **Step 5: Commit**

```bash
git add src/rpc.ts src/status.ts src/index.ts test/status.test.ts test/rpc.test.ts
git commit -m "feat: kit-litellm.status.check RPC with credential source"
```

### Task 3: TUI panel — RPC-first refresh, source marker, budget lines

**Files:**
- Create: `src/format.ts` (pure display formatting)
- Modify: `src/tui.tsx`
- Test: `test/format.test.ts`

**Interfaces:**
- Consumes: `STATUS_RPC` (Task 2) via `context.client.rpc(STATUS_RPC)`; `GatewayStatus`/`GatewayBudget` from `"./status.js"`.
- Produces:
  - `src/format.ts`: `export function formatKeyBudget(budget: GatewayBudget): string | undefined` — `"key 0.26 / 1.00 USD · 0.74 left"`, `undefined` when `budget.key` absent; `export function formatAccountBudget(budget: GatewayBudget): string | undefined` — `"account 0.00 / 5.00 USD"` plus `" · resets 2027-01-01"` (date part of `resetAt`); both round each number to 2 decimals and append `currency` when present.
  - `src/tui.tsx`: refresh flow and render per Steps below.

- [ ] **Step 1: Write the failing formatter tests in `test/format.test.ts`**

```ts
import { formatKeyBudget, formatAccountBudget } from "../dist/format.js";

test("key budget line rounds and includes remaining", () => {
  assert.equal(
    formatKeyBudget({ currency: "USD", key: { spend: 0.263881035, max: 1, remaining: 0.736118965 } }),
    "key 0.26 / 1.00 USD · 0.74 left",
  );
  assert.equal(formatKeyBudget({ key: { spend: 0, max: 5, remaining: 5 } }), "key 0.00 / 5.00 · 5.00 left");
  assert.equal(formatKeyBudget({ currency: "USD" }), undefined);
});

test("account budget line includes reset date when present", () => {
  assert.equal(
    formatAccountBudget({ currency: "USD", account: { spend: 0, max: 5, remaining: 5, resetAt: "2027-01-01T00:00:00Z" } }),
    "account 0.00 / 5.00 USD · resets 2027-01-01",
  );
  assert.equal(formatAccountBudget({ account: { spend: 1.234, max: 4, remaining: 2.766 } }), "account 1.23 / 4.00");
  assert.equal(formatAccountBudget({}), undefined);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm run build && npx tsc -p tsconfig.test.json && node --test dist-test/format.test.js`
Expected: FAIL — `../dist/format.js` missing.

- [ ] **Step 3: Implement `src/format.ts` and the panel changes in `src/tui.tsx`**

- `src/format.ts`: the two pure formatters (round via `Number(n.toFixed(2))` for the string, pad with `toFixed(2)` in the template; `resetAt` date part = first 10 chars of the ISO string).
- `src/tui.tsx`:
  - `refresh()` becomes: `const status = await resolvePanelStatus(callRpc, callEnv)` where `callRpc = () => context.client.rpc(STATUS_RPC).check({})` and `callEnv = async () => attachSource(await checkGatewayStatus({ apiKey: process.env[TOKEN_ENV] }), "env")`. Single-flight and collapsed guards stay unchanged.
  - Add `context.data.on("credential.updated", ...)` and `context.data.on("integration.updated", ...)` handlers calling `refresh()`; unregister both in teardown alongside `server.connected`.
  - Render: status line appends `" · stored key"` / `" · env key"` when `status.source` is set (all states except `no-key`); below it, `formatKeyBudget(status.budget)` and `formatAccountBudget(status.budget)` lines when defined (theme muted color).

- [ ] **Step 4: Verify typecheck, build, tests**

Run: `npm run typecheck && npm run build && npm test`
Expected: all pass; `grep -c "stored key" dist/tui.js` ≥ 1.

- [ ] **Step 5: Commit**

```bash
git add src/format.ts src/tui.tsx test/format.test.ts
git commit -m "feat: TUI panel uses provider credential and shows budget"
```

### Task 4: Docs, version, live smoke

**Files:**
- Modify: `README.md` (TUI sidebar section)
- Modify: `package.json` (version `0.3.0`)
- Modify: `docs/superpowers/specs/2026-12-26-credential-aware-status-design.md` (Status → Implemented)

**Interfaces:**
- Consumes: everything from Tasks 1–3.

- [ ] **Step 1: README**

In "TUI sidebar": remove the `/connect`-only-key limitation paragraph; state that the panel uses the same credential as the provider (stored `/connect` key first, `KIT_LITELLM_API_KEY` fallback; if the server part is unavailable it falls back to the env var and shows `env key`), shows the source marker, and renders `key <spend> / <max> <currency> · <remaining> left` and `account ...` budget lines from the status body. No curl anywhere.

- [ ] **Step 2: Version and spec status**

`package.json` → `0.3.0`; spec header `Status: Implemented (v0.3.0)`.

- [ ] **Step 3: Full verification**

Run: `npm run typecheck && npm test && npm run build`
Expected: clean, zero warnings, both `dist/index.js` and `dist/tui.js` present.

- [ ] **Step 4: Live smoke (pty)**

With the absolute-path plugin config: panel shows `stored key` or `env key` marker (env-only shell → `env key`), budget lines with a real key when the account has one (`no key set` shell → no budget lines), `/kit-status` collapse/re-expand unchanged, and a `/connect` key change refreshes the panel to `stored key`. Budget rendering with real data depends on key availability; if no real key is available in the environment, verify `no key set`/`env key` rendering live and rely on the Task 1/3 unit tests for budget formatting.

- [ ] **Step 5: Commit**

```bash
git add README.md package.json docs/superpowers/specs/2026-12-26-credential-aware-status-design.md
git commit -m "docs: 0.3.0 credential-aware status panel with budget display"
```
