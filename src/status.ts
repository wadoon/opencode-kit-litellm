import { withTimeout } from "./catalog.js";

/** MyLiteLLM portal status endpoint, checked with the plugin's LiteLLM key. */
export const STATUS_URL = "https://my.litellm.scc.kit.edu/api/v1/status";

export type GatewayState =
  | "no-key"
  | "live"
  | "bad-key"
  | "gateway-error"
  | "unreachable";

export type GatewayStatus = {
  state: GatewayState;
  /** Round-trip milliseconds; set only for `live`. */
  latencyMs?: number;
  /** Short, scrubbed reason for `gateway-error` / `unreachable`. */
  detail?: string;
  /** Wall-clock completion time (epoch ms). */
  checkedAt: number;
};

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
      return { state: "live", latencyMs, checkedAt: Date.now() };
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
