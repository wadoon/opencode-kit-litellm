# Credential-aware gateway status check with budget display — Design

Date: 2026-12-26
Status: Implemented (v0.2.0)
Version target: 0.2.0

## Goal

Two additions to the TUI gateway status panel:

1. The panel must use the same credential the provider uses — the active
   stored `/connect` key first, `KIT_LITELLM_API_KEY` as fallback — instead of
   the TUI process environment only.
2. The panel shows the current budget: per-key and account spend/limit from
   the status endpoint's response body.

## Non-goals

- No new tools, no changes to the provider registration or model catalog.
- The API key must not cross into the TUI process: no client-side credential
  resolution.
- No budget forecasting, alerts, or history; a static read of the current
  numbers.

## Decisions made with the user

- Server-side RPC check (the server plugin owns the credential), TUI calls it.
- The panel shows the credential source ("stored key" / "env key") when known.
- The budget comes from the status endpoint's response body (confirmed with a
  real response, see "Status body" below); parse the documented fields.

## Status body (observed, schemaVersion 1.1)

```json
{
  "schemaVersion": "1.1",
  "asOf": "2026-12-26T17:39:37.3888527+00:00",
  "cacheTtlSeconds": 30,
  "account": {
    "budgetId": "default", "effectiveBudgetId": "default", "currency": "USD",
    "currentSpend": 0, "maxBudget": 5, "remainingBudget": 5,
    "resetAt": "2027-01-01T00:00:00Z"
  },
  "apiKey": {
    "alias": "agent-key", "currency": "USD", "billingApplicable": true,
    "currentSpend": 0.263881035, "maxBudget": 1, "remainingBudget": 0.736118965,
    "budgetId": null, "expiresAt": null
  }
}
```

`cacheTtlSeconds: 30` matches the panel's existing 30 s poll; no polling
change. Fields may be null or missing on other keys (`maxBudget: null`,
missing `account`); every budget field is optional at parse time.

## Approach

OpenCode plugins can register portable RPC methods server-side
(`ctx.rpc.register(definition, handlers)`, `Rpc.PortableDefinition` from
`@opencode/schema`) and call them from the TUI through the OpenCode client
(`context.client.rpc(definition)` returns a typed `RpcClient`). The server
plugin already resolves the credential in `currentToken()` (active
integration connection first, env fallback, trimmed) — the RPC handler reuses
it, so `/connect` keys work without duplicating resolution logic. The same
server-side check parses the status body once and returns status + budget
together.

## Status module changes (`src/status.ts`)

- New pure parser `parseBudget(body: unknown): GatewayBudget | undefined`:
  reads `apiKey` / `account` objects with `currency`, `currentSpend`,
  `maxBudget`, `remainingBudget`, `resetAt`; tolerates null/missing fields;
  returns `undefined` for unusable bodies.
- `GatewayBudget`:
  `{ currency?: string, key?: { spend, max, remaining }, account?: { spend, max, remaining, resetAt? } }`
  — numbers as-is (rounding is display-only).
- `checkGatewayStatus` reads the 2xx response body (one `response.text()`,
  `JSON.parse` guarded) and attaches `budget` on the `live` result; a
  non-JSON body still yields `live` without budget.
- Missing `remainingBudget` falls back to `maxBudget - currentSpend` when both
  numbers are present.
- `GatewayStatus` gains `budget?: GatewayBudget`.

## RPC method

- Definition id: `kit-litellm.status`.
- Method `check`:
  - input: empty object (JSON Schema `{"type":"object"}`).
  - output: the full `GatewayStatus` (state, latencyMs, detail, checkedAt,
    budget, source) as a JSON Schema object — plain JSON Schema per
    `Rpc.PortableDefinition`, no new dependencies.
  - errors: none declared; handler failures resolve to a status result, never
    a thrown RPC error (the TUI must always get a renderable state).
- Handler behavior:
  - Reuse `currentToken()`; record which side won: stored connection key →
    `source: "stored"`, env key → `source: "env"`, neither →
    `{ state: "no-key" }` (no `source`, no request).
  - Run `checkGatewayStatus({ apiKey })` and attach `source`.
- `GatewayStatus.source?: "stored" | "env"`.

## TUI panel changes (`src/tui.tsx`)

- `refresh()` first calls the RPC method through `context.client.rpc`.
- Fallback: if the call rejects (`rpc.unavailable`, `rpc.method_not_found`,
  network error, or the server part is disabled), call `checkGatewayStatus`
  with the env key and `source: "env"` — the 0.2.0 behavior, never a
  regression.
- Additional refresh triggers: `credential.updated` and `integration.updated`
  events (a `/connect` change updates the panel within one poll tick).
- Panel text, top to bottom:
  - Status line: `live · 84 ms · stored key` / `invalid key · env key` /
    `unreachable` / `no key set` (source marker only when `source` known).
  - Budget lines when present (rounded to 2 decimals, currency from the body):
    - `key 0.26 / 1.00 USD · 0.74 left` — hidden when the key has no budget.
    - `account 0.00 / 5.00 USD` — hidden when absent; `· resets 2027-01-01`
      appended when `resetAt` is present (its date part, `YYYY-MM-DD`).
  - `checked hh:mm:ss` as before.

## Testing

- `parseBudget`: the observed body shape above (exact numbers), null/missing
  budget fields, non-object bodies, `undefined` for garbage.
- `checkGatewayStatus` with budget: 2xx JSON body → `live` + parsed budget;
  2xx HTML body → `live` without budget.
- RPC handler: stubbed token resolver + `fetchImpl`; `stored`/`env`/`no-key`
  passthrough; resolver throw resolves to a `gateway-error`-shaped result
  instead of rejecting the RPC.
- TUI fallback: pure resolver — rpc result wins, any rejection maps to the
  env-key check result; unit-tested without JSX.
- No network in tests (stubbed `fetchImpl` throughout).

## Docs & release

- README: remove the `/connect`-only-key limitation note; document the source
  marker, budget lines, and fallback behavior.
- Spec: this document; the 0.2.0 sidebar spec stays untouched.
- `package.json` version → `0.2.0` (joined with the sidebar release).
