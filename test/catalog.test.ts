import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_MODELS,
  ORIGIN,
  isChatModel,
  DEFAULT_CONTEXT,
  outputCap,
  reasoningFamily,
  variantsFor,
  catalogSignature,
  resolveToken,
  fetchLiveModels,
  type CatalogModel,
} from "../dist/catalog.js";

test("fallback catalog has the nine documented aliases", () => {
  const ids = FALLBACK_MODELS.map((m) => m.id).sort();
  assert.deepEqual(ids, [
    "alias.complex-claude", "alias.complex-gpt", "alias.complex-local",
    "alias.medium-claude", "alias.medium-gpt", "alias.medium-local",
    "alias.simple-claude", "alias.simple-gpt", "alias.simple-local",
  ]);
  for (const m of FALLBACK_MODELS) assert.equal(m.contextWindow, DEFAULT_CONTEXT);
});

test("isChatModel drops non-chat ids case-insensitively", () => {
  for (const id of ["kit.qwen3-reranker-8b", "kit.qwen3-embedding-8b", "kit.whisper-large-v3",
    "kit.voxtral-4b-tts-2603", "kit.flux-3-image-klein", "text-embedding-3-small", "dall-e-3",
    "gpt-4o-mini-tts", "custom-RERANK-v1"]) {
    assert.equal(isChatModel(id), false, id);
  }
  for (const id of ["alias.medium-local", "azure.gpt-6.1-sol", "kit.deepseek-v4-flash",
    "google.claude-sonnet-5.5", "azure.gpt-5.4"]) {
    assert.equal(isChatModel(id), true, id);
  }
});

test("outputCap caps at 16384 and halves smaller windows", () => {
  assert.equal(outputCap(131072), 16384);
  assert.equal(outputCap(8192), 4096);
  assert.equal(outputCap(4000), 2000);
  assert.equal(outputCap(32768), 16384);
});

test("reasoningFamily classifies live model ids case-insensitively", () => {
  assert.equal(reasoningFamily("azure.gpt-6.1-sol"), "gpt");
  assert.equal(reasoningFamily("azure.gpt-5.4"), "gpt");
  assert.equal(reasoningFamily("azure.o3-mini"), "gpt");
  assert.equal(reasoningFamily("openai/GPT-4o"), "gpt");
  assert.equal(reasoningFamily("google.claude-sonnet-5.5"), "claude");
  assert.equal(reasoningFamily("kit.deepseek-v4-flash"), "deepseek");
  assert.equal(reasoningFamily("kit.glm-5.3-flash"), "glm");
  assert.equal(reasoningFamily("google.gemini-4-argon"), "gemini");
  assert.equal(reasoningFamily("kit.mistral-small-4-119b-a8b"), null);
  assert.equal(reasoningFamily("alias.medium-local"), null);
  assert.equal(reasoningFamily("alias.complex-gpt"), null);
});

test("variantsFor gives low/medium/high to aliases and reasoning-capable live models", () => {
  const expected = [
    { id: "low", reasoningEffort: "low" },
    { id: "medium", reasoningEffort: "medium" },
    { id: "high", reasoningEffort: "high" },
  ];
  const alias = FALLBACK_MODELS.find((m) => m.id === "alias.medium-gpt")!;
  assert.deepEqual(variantsFor(alias), expected);

  const liveGpt: CatalogModel = { id: "azure.gpt-6.1-sol", label: "GPT-6.1 Sol", contextWindow: 131072 };
  assert.deepEqual(variantsFor(liveGpt), expected);

  const liveClaude: CatalogModel = { id: "google.claude-sonnet-5.5", label: "Claude Sonnet 5.5", contextWindow: 131072 };
  assert.deepEqual(variantsFor(liveClaude), expected);

  const plain: CatalogModel = { id: "kit.mistral-small-4-119b-a8b", label: "Mistral Small 4", contextWindow: 131072 };
  assert.deepEqual(variantsFor(plain), []);
});

test("catalogSignature is order-insensitive and sensitive to context window", () => {
  const a: CatalogModel = { id: "azure.gpt-6.1-sol", label: "GPT", contextWindow: 131072 };
  const b: CatalogModel = { id: "kit.deepseek-v4-flash", label: "DeepSeek", contextWindow: 65536 };
  const sig = catalogSignature([a, b]);
  assert.equal(sig, "azure.gpt-6.1-sol|131072\nkit.deepseek-v4-flash|65536");
  assert.equal(catalogSignature([b, a]), sig);
  assert.notEqual(catalogSignature([{ ...a, contextWindow: 65536 }, b]), sig);
  assert.equal(catalogSignature([]), "");
});

test("resolveToken trims and prefers credential key over env", () => {
  assert.equal(resolveToken({ key: "  k  " }, undefined), "k");
  assert.equal(resolveToken(undefined, "  e  "), "e");
  assert.equal(resolveToken({ key: "  c  " }, "e"), "c");
  assert.equal(resolveToken({ key: "   " }, "env-key"), "env-key");
  assert.equal(resolveToken({ key: "" }, "env-key"), "env-key");
  assert.equal(resolveToken(undefined, undefined), undefined);
  assert.equal(resolveToken({}, "   "), undefined);
  assert.equal(resolveToken({ key: " \t\n " }, ""), undefined);
});

test("fetchLiveModels throws an error containing the HTTP status on 401", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => fetchLiveModels("bad-token"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /401/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchLiveModels throws a malformed-body error on invalid payloads", async () => {
  const original = globalThis.fetch;
  try {
    for (const body of ["{}", "[]", "null", JSON.stringify({ data: "nope" }), "not json"]) {
      globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
      await assert.rejects(() => fetchLiveModels("tok"), /malformed/i, body);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchLiveModels requests /v1/models with bearer auth and filters, maps, dedupes", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify({
        data: [
          { id: "azure.gpt-6.1-sol", max_tokens: 262144 },
          { id: "kit.mistral-small-4-119b-a8b" },
          { id: "kit.qwen3-embedding-8b", max_tokens: 8192 },
          { id: "kit.whisper-large-v3" },
          { id: "azure.gpt-6.1-sol", max_tokens: 4096 },
          { id: 42 },
          { id: "kit.deepseek-v4-flash", max_tokens: 0 },
          { id: "kit.glm-5.3-flash", max_tokens: 1234.5 },
          { id: "alias.medium-local", max_tokens: -5 },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const models = await fetchLiveModels("secret-token", controller.signal);
    assert.equal(seenUrl, `${ORIGIN}/v1/models`);
    assert.equal(seenAuth, "Bearer secret-token");
    assert.equal(seenSignal, controller.signal);
    assert.deepEqual(models, [
      { id: "azure.gpt-6.1-sol", label: "azure.gpt-6.1-sol", contextWindow: 262144 },
      { id: "kit.mistral-small-4-119b-a8b", label: "kit.mistral-small-4-119b-a8b", contextWindow: DEFAULT_CONTEXT },
      { id: "kit.deepseek-v4-flash", label: "kit.deepseek-v4-flash", contextWindow: DEFAULT_CONTEXT },
      { id: "kit.glm-5.3-flash", label: "kit.glm-5.3-flash", contextWindow: DEFAULT_CONTEXT },
      { id: "alias.medium-local", label: "alias.medium-local", contextWindow: DEFAULT_CONTEXT },
    ]);
    for (const model of models) assert.equal("unverified" in model, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchLiveModels returns an empty array when data has no chat models", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
    assert.deepEqual(await fetchLiveModels("tok"), []);
  } finally {
    globalThis.fetch = original;
  }
});
