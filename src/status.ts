import { withTimeout } from "./catalog.js";

/** MyLiteLLM portal status endpoint, checked with the plugin's LiteLLM key. */
export const STATUS_URL = "https://my.litellm.scc.kit.edu/api/v1/status";

export type GatewayState =
  | "no-key"
  | "live"
  | "bad-key"
  | "gateway-error"
  | "unreachable";

export type CredentialSource = "stored" | "env";

export type GatewayStatus = {
  state: GatewayState;
  /** Round-trip milliseconds; set only for `live`. */
  latencyMs?: number;
  /** Short, scrubbed reason for `gateway-error` / `unreachable`. */
  detail?: string;
  /** Wall-clock completion time (epoch ms). */
  checkedAt: number;
  /** Parsed budget; set only for `live` when the body carries one. */
  budget?: GatewayBudget;
  /** Which credential the check used; absent for `no-key`. */
  source?: CredentialSource;
};

export type GatewayBudget = {
  /** Currency as reported by the gateway (e.g. "USD"); display-only. */
  currency?: string;
  /** The API key's own budget; absent when the key has none. */
  key?: { spend: number; max: number; remaining: number };
  /** The umbrella account budget; absent when unreported. */
  account?: { spend: number; max: number; remaining: number; resetAt?: string };
};

function budgetEntry(
  raw: unknown,
): { spend: number; max: number; remaining: number; resetAt?: string } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const entry = raw as Record<string, unknown>;
  const spend = entry["currentSpend"];
  const max = entry["maxBudget"];
  if (typeof spend !== "number" || typeof max !== "number") return undefined;
  const remainingRaw = entry["remainingBudget"];
  const remaining =
    typeof remainingRaw === "number" ? remainingRaw : max - spend;
  if (!Number.isFinite(remaining)) return undefined;
  const resetAt = entry["resetAt"];
  return {
    spend,
    max,
    remaining,
    ...(typeof resetAt === "string" && resetAt.length > 0 ? { resetAt } : {}),
  };
}

/**
 * Extracts the per-key and account budget from a status endpoint body
 * (schemaVersion >= 1.1). Tolerant: null, missing, or malformed budget
 * fields simply drop the corresponding entry; a body with nothing parsable
 * yields undefined.
 */
export function parseBudget(body: unknown): GatewayBudget | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const source = body as Record<string, unknown>;
  const key = budgetEntry(source["apiKey"]);
  const account = budgetEntry(source["account"]);
  if (!key && !account) return undefined;
  const apiKey = source["apiKey"];
  const currency =
    typeof apiKey === "object" && apiKey !== null
      ? (apiKey as Record<string, unknown>)["currency"]
      : undefined;
  const accountRaw = source["account"];
  const fallbackCurrency =
    typeof accountRaw === "object" && accountRaw !== null
      ? (accountRaw as Record<string, unknown>)["currency"]
      : undefined;
  return {
    ...(typeof currency === "string" && currency.length > 0
      ? { currency }
      : typeof fallbackCurrency === "string" && fallbackCurrency.length > 0
        ? { currency: fallbackCurrency }
        : {}),
    ...(key ? { key } : {}),
    ...(account ? { account } : {}),
  };
}


export type CredentialRef = { key: string; source: CredentialSource };

/**
 * Applies the credential precedence in one place: a stored (trimmed) key wins
 * over the environment variable, mirroring `resolveToken`. `source` records
 * which side won so the panel can attribute the check.
 */
export function resolveCredentialToken(
  credential: { type?: string; key?: string } | undefined,
  envKey: string | undefined,
): CredentialRef | undefined {
  const storedKey = credential?.key?.trim();
  if (storedKey) return { key: storedKey, source: "stored" };
  const trimmedEnv = envKey?.trim();
  if (trimmedEnv) return { key: trimmedEnv, source: "env" };
  return undefined;
}

/**
 * Builds the RPC `check` handler: resolves the credential (with the env key
 * as a last-resort fallback if the resolver itself throws — a usable key must
 * never surface as "no key set"), runs the status check, and attaches the
 * source. The handler never rejects; `fetchImpl` exists for tests only.
 */
export function createStatusCheck(options: {
  resolveCredential: () => Promise<CredentialRef | undefined>;
  envKey?: string;
  fetchImpl?: typeof fetch;
}): () => Promise<GatewayStatus> {
  return async () => {
    let credential: CredentialRef | undefined;
    try {
      credential = await options.resolveCredential();
    } catch {
      credential = undefined;
    }
    const envKey = options.envKey?.trim();
    if (!credential && envKey) credential = { key: envKey, source: "env" };
    if (!credential) return { state: "no-key", checkedAt: Date.now() };
    return attachSource(
      await checkGatewayStatus({
        apiKey: credential.key,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      }),
      credential.source,
    );
  };
}

/**
 * Tags a status result with the credential source the check used. `no-key`
 * results carry no source: no credential, nothing to attribute.
 */
export function attachSource(
  status: GatewayStatus,
  source: "stored" | "env",
): GatewayStatus {
  if (status.state === "no-key") return status;
  return { ...status, source: source };
}

/**
 * Panel-side status resolution: the server RPC result wins; any rejection
 * (server part missing, rpc.unavailable, network) falls back to the
 * env-key check, which itself never rejects.
 */
export async function resolvePanelStatus(
  rpc: () => Promise<GatewayStatus>,
  fallback: () => Promise<GatewayStatus>,
): Promise<GatewayStatus> {
  try {
    return await rpc();
  } catch {
    return await fallback();
  }
}

export type GatewayStatusOptions = {
  /** LiteLLM API key; empty/missing short-circuits to `no-key`. */
  apiKey?: string;
  fetchImpl?: typeof fetch;
  /** Request budget in milliseconds; default 5000. */
  timeoutMs?: number;
  statusUrl?: string;
};

function detailFrom(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 120);
}

/**
 * Checks the MyLiteLLM status endpoint and classifies the outcome. Never
 * rejects: every failure mode resolves to a `GatewayStatus` state so TUI
 * callers can render it directly.
 */
export async function checkGatewayStatus(
  options: GatewayStatusOptions = {},
): Promise<GatewayStatus> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) return { state: "no-key", checkedAt: Date.now() };

  const fetchImpl = options.fetchImpl ?? fetch;
  const statusUrl = options.statusUrl ?? STATUS_URL;
  const signal = withTimeout(undefined, options.timeoutMs ?? 5000, "Gateway status");
  const started = performance.now();
  try {
    const response = await fetchImpl(statusUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${apiKey}` },
      signal,
    });
    const latencyMs = Math.round(performance.now() - started);
    if (response.ok) {
      let budget: GatewayBudget | undefined;
      try {
        budget = parseBudget(JSON.parse(await response.text()));
      } catch {
        // A live gateway with an unreadable body is still live.
      }
      return {
        state: "live",
        latencyMs,
        ...(budget ? { budget } : {}),
        checkedAt: Date.now(),
      };
    }
    if (response.status === 401 || response.status === 403) {
      return { state: "bad-key", checkedAt: Date.now() };
    }
    return {
      state: "gateway-error",
      detail: `HTTP ${response.status}`,
      checkedAt: Date.now(),
    };
  } catch (error) {
    return {
      state: "unreachable",
      detail: detailFrom(error),
      checkedAt: Date.now(),
    };
  }
}
