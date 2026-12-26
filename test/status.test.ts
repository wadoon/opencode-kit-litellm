import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STATUS_URL,
  checkGatewayStatus,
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
