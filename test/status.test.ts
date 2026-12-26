import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STATUS_URL,
  attachSource,
  checkGatewayStatus,
  createStatusCheck,
  parseBudget,
  resolveCredentialToken,
  resolvePanelStatus,
} from "../dist/status.js";

test("no key yields no-key and issues no request", async () => {
  let calls = 0;
  const status = await checkGatewayStatus({
    apiKey: "   ",
    fetchImpl: (() => {
      calls++;
      throw new Error("must not fetch");
    }) as typeof fetch,
  });
  assert.equal(status.state, "no-key");
  assert.equal(calls, 0);
});

test("2xx is live with latency, regardless of body", async () => {
  const status = await checkGatewayStatus({
    apiKey: "k",
    fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }),
  });
  assert.equal(status.state, "live");
  assert.equal(typeof status.latencyMs, "number");
  assert.equal(typeof status.checkedAt, "number");
});

test("401 and 403 are bad-key", async () => {
  for (const code of [401, 403]) {
    const status = await checkGatewayStatus({
      apiKey: "k",
      fetchImpl: async () => new Response("no", { status: code }),
    });
    assert.equal(status.state, "bad-key", String(code));
  }
});

test("429 and 5xx are gateway-error with the status in detail", async () => {
  for (const code of [429, 500, 503]) {
    const status = await checkGatewayStatus({
      apiKey: "k",
      fetchImpl: async () => new Response("x", { status: code }),
    });
    assert.equal(status.state, "gateway-error", String(code));
    assert.ok(status.detail?.includes(String(code)), status.detail);
  }
});

test("Bearer header trims the key and sends a GET", async () => {
  let auth: string | null = null;
  let method: string | undefined;
  const status = await checkGatewayStatus({
    apiKey: "  secret  ",
    fetchImpl: async (_url, init) => {
      auth = new Headers(init?.headers).get("authorization");
      method = init?.method;
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(status.state, "live");
  assert.equal(auth, "Bearer secret");
  assert.equal(method, "GET");
});

test("fetch rejection and timeout are unreachable, never a throw", async () => {
  const boom = await checkGatewayStatus({
    apiKey: "k",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(boom.state, "unreachable");
  // withTimeout's abort timer is unref'd (the process must stay exitable);
  // a ref'd keep-alive holds the event loop open so the abort can fire here.
  const keepAlive = setTimeout(() => {}, 1_000);
  const hung = await checkGatewayStatus({
    apiKey: "k",
    timeoutMs: 20,
    fetchImpl: (_url, init) =>
      new Promise((_res, rej) =>
        init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))),
      ),
  });
  clearTimeout(keepAlive);
  assert.equal(hung.state, "unreachable");
});

test("default statusUrl is the MyLiteLLM status endpoint", () => {
  assert.equal(STATUS_URL, "https://my.litellm.scc.kit.edu/api/v1/status");
});

const OBSERVED_BODY = {
  schemaVersion: "1.1",
  asOf: "2026-12-26T17:39:37.3888527+00:00",
  cacheTtlSeconds: 30,
  account: {
    budgetId: "default", effectiveBudgetId: "default", currency: "USD",
    currentSpend: 0, maxBudget: 5, remainingBudget: 5,
    resetAt: "2027-01-01T00:00:00Z",
  },
  apiKey: {
    alias: "agent-key", currency: "USD", billingApplicable: true,
    currentSpend: 0.263881035, maxBudget: 1, remainingBudget: 0.736118965,
    budgetId: null, expiresAt: null,
  },
};

test("parseBudget reads the observed status body", () => {
  assert.deepEqual(parseBudget(OBSERVED_BODY), {
    currency: "USD",
    key: { spend: 0.263881035, max: 1, remaining: 0.736118965 },
    account: { spend: 0, max: 5, remaining: 5, resetAt: "2027-01-01T00:00:00Z" },
  });
});

test("parseBudget tolerates null, missing, and partial fields", () => {
  const budget = parseBudget({
    apiKey: { currentSpend: 0.5, maxBudget: null, remainingBudget: null },
    account: { currentSpend: 1, maxBudget: 4, remainingBudget: 3 },
  });
  assert.equal(budget?.key, undefined);
  assert.deepEqual(budget?.account, { spend: 1, max: 4, remaining: 3 });
  assert.deepEqual(parseBudget({ apiKey: { currentSpend: 1.5, maxBudget: 2 } }),
    { key: { spend: 1.5, max: 2, remaining: 0.5 } });
  assert.equal(parseBudget("nope"), undefined);
  assert.equal(parseBudget({}), undefined);
  assert.equal(parseBudget({ apiKey: "strings are not budgets" }), undefined);
});

test("a live 2xx JSON body carries the parsed budget; non-JSON stays live without budget", async () => {  const withBudget = await checkGatewayStatus({
    apiKey: "k",
    fetchImpl: async () => new Response(JSON.stringify(OBSERVED_BODY), { status: 200 }),
  });
  assert.equal(withBudget.state, "live");
  assert.equal(withBudget.budget?.key?.max, 1);
  const without = await checkGatewayStatus({
    apiKey: "k",
    fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }),
  });
  assert.equal(without.state, "live");
  assert.equal(without.budget, undefined);
});

test("custom statusUrl overrides the default endpoint", async () => {
  let requested: string | undefined;
  const status = await checkGatewayStatus({
    apiKey: "k",
    statusUrl: "https://mirror.example.test/api/v1/status",
    fetchImpl: async (url) => {
      requested = String(url);
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(status.state, "live");
  assert.equal(requested, "https://mirror.example.test/api/v1/status");
});

test("attachSource marks stored/env and stays absent for no-key", () => {
  const live = { state: "live" as const, latencyMs: 5, checkedAt: 1 };
  assert.equal(attachSource(live, "stored").source, "stored");
  assert.equal(attachSource(live, "env").source, "env");
  const noKey = { state: "no-key" as const, checkedAt: 1 };
  assert.equal(attachSource(noKey, "env").source, undefined);
  assert.equal(attachSource(live, "stored").latencyMs, 5);
});

test("resolvePanelStatus prefers the RPC result and falls back on rejection", async () => {
  const rpcOk = { state: "live" as const, checkedAt: 1, source: "stored" as const };
  assert.deepEqual(
    await resolvePanelStatus(
      async () => rpcOk,
      async () => ({ state: "live", checkedAt: 2, source: "env" }),
    ),
    rpcOk,
  );
  assert.equal(
    (
      await resolvePanelStatus(
        async () => {
          throw new Error("rpc.unavailable");
        },
        async () => ({ state: "live", checkedAt: 2, source: "env" }),
      )
    ).source,
    "env",
  );
});

test("resolveCredentialToken prefers the stored key and trims, env otherwise", () => {
  assert.deepEqual(resolveCredentialToken({ type: "key", key: " stored " }, "envkey"),
    { key: "stored", source: "stored" });
  // whitespace-only stored key falls through to env (mirrors resolveToken)
  assert.deepEqual(resolveCredentialToken({ type: "key", key: "   " }, "envkey"),
    { key: "envkey", source: "env" });
  assert.deepEqual(resolveCredentialToken(undefined, "envkey"),
    { key: "envkey", source: "env" });
  assert.deepEqual(resolveCredentialToken({ type: "key", key: "stored" }, undefined),
    { key: "stored", source: "stored" });
  assert.equal(resolveCredentialToken(undefined, "   "), undefined);
  assert.equal(resolveCredentialToken(undefined, undefined), undefined);
});

test("createStatusCheck passes stored/env through and never rejects", async () => {
  const liveBody = JSON.stringify(OBSERVED_BODY);
  const ok = () => async (_url: unknown, init?: { headers?: unknown }) => {
    seenAuth.push(new Headers(init?.headers as never).get("authorization"));
    return new Response(liveBody, { status: 200 });
  };
  const seenAuth: (string | null)[] = [];
  const fetchImpl = ok();

  const stored = await createStatusCheck({
    resolveCredential: async () => ({ key: "storedkey", source: "stored" }),
    fetchImpl,
  })();
  assert.equal(stored.state, "live");
  assert.equal(stored.source, "stored");
  assert.equal(stored.budget?.key?.max, 1);

  const env = await createStatusCheck({
    resolveCredential: async () => ({ key: "envkey", source: "env" }),
    fetchImpl,
  })();
  assert.equal(env.source, "env");

  // resolver throw with a usable env key falls back to the env credential
  const fallback = await createStatusCheck({
    resolveCredential: async () => {
      throw new Error("boom");
    },
    envKey: "envkey",
    fetchImpl,
  })();
  assert.equal(fallback.source, "env");
  assert.equal(fallback.state, "live");
  assert.ok(seenAuth.includes("Bearer envkey"));

  // resolver throw without any env key -> no-key, no request
  const before = seenAuth.length;
  const noKey = await createStatusCheck({
    resolveCredential: async () => {
      throw new Error("boom");
    },
    fetchImpl,
  })();
  assert.equal(noKey.state, "no-key");
  assert.equal(seenAuth.length, before);
});
