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
  mapReasoningEffort,
  catalogSignature,
  resolveToken,
  withTimeout,
  fetchLiveModels,
  rerank,
  cosine,
  similarity,
  countTokens,
  speech,
  transcribe,
  generateImages,
  DEFAULT_TTS_MODEL,
  DEFAULT_STT_MODEL,
  DEFAULT_IMAGE_MODEL,
  type CatalogModel,
} from "../dist/catalog.js";

function assertAbortsWith(seen: AbortSignal | undefined, controller: AbortController): void {
  assert.ok(seen instanceof AbortSignal, "expected the request to carry an AbortSignal");
  assert.equal(seen.aborted, false);
  controller.abort();
  assert.equal(seen.aborted, true);
}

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
  assert.equal(reasoningFamily("openai/GPT-4o"), null);
  assert.equal(reasoningFamily("openai/GPT-4.1"), null);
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

test("mapReasoningEffort maps exact variants, clamps unknown levels, and skips unmodeled models", () => {
  const gpt: CatalogModel = { id: "azure.gpt-6.1-sol", label: "GPT-6.1 Sol", contextWindow: 131072 };
  assert.equal(mapReasoningEffort("low", gpt), "low");
  assert.equal(mapReasoningEffort("medium", gpt), "medium");
  assert.equal(mapReasoningEffort("high", gpt), "high");
  assert.equal(mapReasoningEffort("HIGH", gpt), "high");
  // Above the published ceiling clamps down to high; below the floor clamps up to low.
  assert.equal(mapReasoningEffort("xhigh", gpt), "high");
  assert.equal(mapReasoningEffort("max", gpt), "high");
  assert.equal(mapReasoningEffort("minimal", gpt), "low");
  assert.equal(mapReasoningEffort("none", gpt), "low");
  // Unknown effort words clamp from the middle level.
  assert.equal(mapReasoningEffort("turbo", gpt), "medium");

  const alias = FALLBACK_MODELS.find((m) => m.id === "alias.medium-gpt")!;
  assert.equal(mapReasoningEffort("xhigh", alias), "high");

  assert.equal(mapReasoningEffort("high", undefined), undefined);
  const plain: CatalogModel = { id: "kit.mistral-small-4-119b-a8b", label: "Mistral Small 4", contextWindow: 131072 };
  assert.equal(mapReasoningEffort("high", plain), undefined);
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

test("fetchLiveModels throws an error containing the HTTP status and body snippet on 401", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => fetchLiveModels("bad-token"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /401/);
      assert.match(err.message, /unauthorized/);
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
    assertAbortsWith(seenSignal, controller);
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

test("fetchLiveModels skips empty or whitespace ids and trims non-empty ids", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { id: "" },
        { id: "   " },
        { id: "  azure.gpt-5.4  ", max_tokens: 64000 },
        { id: "\t\n" },
      ],
    }), { status: 200 })) as typeof fetch;
    assert.deepEqual(await fetchLiveModels("tok"), [
      { id: "azure.gpt-5.4", label: "azure.gpt-5.4", contextWindow: 64000 },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("rerank sends the expected request and sorts reversed results with original indices", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenMethod: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenBody: unknown;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      seenBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        results: [
          { index: 2, relevance_score: 0.2 },
          { index: 0, relevance_score: 0.9 },
          { index: 1, relevance_score: 0.5 },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const ranked = await rerank("what is kit?", ["a", "b", "c"], "secret-token",
      "kit.qwen3-reranker-8b", controller.signal);
    assert.equal(seenUrl, `${ORIGIN}/v1/rerank`);
    assert.equal(seenMethod, "POST");
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.deepEqual(seenBody, {
      model: "kit.qwen3-reranker-8b",
      query: "what is kit?",
      documents: ["a", "b", "c"],
    });
    assert.deepEqual(ranked, [
      { index: 0, score: 0.9 },
      { index: 1, score: 0.5 },
      { index: 2, score: 0.2 },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("rerank accepts the score field and prefers relevance_score when both exist", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      results: [
        { index: 1, score: 0.1 },
        { index: 0, score: 0.8, relevance_score: 0.3 },
        { index: 2, score: 0.5, relevance_score: 0.7 },
      ],
    }), { status: 200 })) as typeof fetch;
    const ranked = await rerank("q", ["a", "b", "c"], "tok", "rerank-model");
    assert.deepEqual(ranked, [
      { index: 2, score: 0.7 },
      { index: 0, score: 0.3 },
      { index: 1, score: 0.1 },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("rerank breaks ties by original document index ascending and rejects out-of-range indices", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      results: [
        { index: 2, relevance_score: 0.5 },
        { index: 0, relevance_score: 0.5 },
        { index: 1, relevance_score: 0.5 },
      ],
    }), { status: 200 })) as typeof fetch;
    assert.deepEqual(await rerank("q", ["a", "b", "c"], "tok", "m"), [
      { index: 0, score: 0.5 },
      { index: 1, score: 0.5 },
      { index: 2, score: 0.5 },
    ]);

    globalThis.fetch = (async () => new Response(JSON.stringify({ results: "nope" }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => rerank("q", ["a"], "tok", "m"));

    for (const badIndex of [-1, 3, 1.5, "0"]) {
      globalThis.fetch = (async () => new Response(JSON.stringify({
        results: [{ index: badIndex, relevance_score: 0.5 }],
      }), { status: 200 })) as typeof fetch;
      await assert.rejects(
        () => rerank("q", ["a", "b", "c"], "tok", "m"),
        /index/i,
        String(badIndex),
      );
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("rerank non-2xx throws an error containing the status and body snippet", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
    await assert.rejects(() => rerank("q", ["a"], "tok", "m"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /502/);
      assert.match(err.message, /bad gateway/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("cosine handles identical, orthogonal, opposite, and zero vectors", () => {
  assert.equal(cosine([1, 2, 3], [1, 2, 3]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1, 0], [-1, 0]), -1);
  assert.equal(cosine([0, 0, 0], [1, 2, 3]), 0);
  assert.equal(cosine([1, 2, 3], [0, 0, 0]), 0);
  assert.equal(cosine([0, 0], [0, 0]), 0);
  assert.ok(Number.isFinite(cosine([1, 2], [3, 4])));
  assert.throws(() => cosine([1, 2], [1, 2, 3]));
});

test("similarity ranks documents by cosine with out-of-order embedding entries", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenBody: unknown;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      seenBody = JSON.parse(String(init?.body));
      // Input order: [query, doc0, doc1, doc2]
      return new Response(JSON.stringify({
        data: [
          { index: 3, embedding: [1, 0, 0] },
          { index: 1, embedding: [0.6, 0.8, 0] },
          { index: 0, embedding: [1, 0, 0] },
          { index: 2, embedding: [0, 0, 0] },
        ],
      }), { status: 200 });
    }) as typeof fetch;

    const result = await similarity("query", ["a", "b", "c"], "secret-token",
      "kit.qwen3-embedding-8b", controller.signal);
    assert.equal(seenUrl, `${ORIGIN}/v1/embeddings`);
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.deepEqual(seenBody, {
      model: "kit.qwen3-embedding-8b",
      input: ["query", "a", "b", "c"],
    });
    assert.equal(result.dimensions, 3);
    assert.equal(result.ranked.length, 3);
    assert.deepEqual(result.ranked.map((r) => r.index), [2, 0, 1]);
    assert.ok(Math.abs(result.ranked[0]!.score - 1) < 1e-9);
    assert.ok(Math.abs(result.ranked[1]!.score - 0.6) < 1e-9);
    assert.equal(result.ranked[2]!.score, 0);
    for (const r of result.ranked) assert.ok(Number.isFinite(r.score));
  } finally {
    globalThis.fetch = original;
  }
});

test("similarity defaults to array order when entry index is absent and throws on length mismatch", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [
        { embedding: [1, 0] },
        { embedding: [0, 1] },
        { embedding: [1, 1] },
      ],
    }), { status: 200 })) as typeof fetch;
    const result = await similarity("q", ["a", "b"], "tok", "m");
    assert.deepEqual(result.ranked.map((r) => r.index), [1, 0]);
    assert.equal(result.dimensions, 2);

    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: [{ embedding: [1, 0] }, { embedding: [0, 1] }],
    }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => similarity("q", ["a", "b"], "tok", "m"));

    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => similarity("q", ["a"], "tok", "m"));

    globalThis.fetch = (async () => new Response(JSON.stringify({ data: "nope" }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => similarity("q", ["a"], "tok", "m"));
  } finally {
    globalThis.fetch = original;
  }
});

test("similarity non-2xx throws an error containing the status", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => similarity("q", ["a"], "tok", "m"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /401/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("countTokens returns total_tokens and sends the documented request", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenMethod: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenBody: unknown;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      seenBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ total_tokens: 42 }), { status: 200 });
    }) as typeof fetch;

    const count = await countTokens("alias.medium-local", "hello world", "secret-token", controller.signal);
    assert.equal(count, 42);
    assert.equal(seenUrl, `${ORIGIN}/utils/token_counter`);
    assert.equal(seenMethod, "POST");
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.deepEqual(seenBody, { model: "alias.medium-local", prompt: "hello world" });
  } finally {
    globalThis.fetch = original;
  }
});

test("countTokens throws when total_tokens is absent or non-numeric", async () => {
  const original = globalThis.fetch;
  try {
    for (const body of ["{}", JSON.stringify({ total_tokens: "42" }), JSON.stringify({ total_tokens: null }), "not json"]) {
      globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
      await assert.rejects(() => countTokens("m", "hi", "tok"), Error, body);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("countTokens non-2xx throws an error containing the status", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("server error", { status: 500 })) as typeof fetch;
    await assert.rejects(() => countTokens("m", "hi", "tok"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /500/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("speech sends the documented request and returns audio bytes with ext mp3", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenMethod: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenBody: unknown;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      seenBody = JSON.parse(String(init?.body));
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }) as typeof fetch;

    const result = await speech("hello world", "secret-token", {}, controller.signal);
    assert.equal(seenUrl, `${ORIGIN}/v1/audio/speech`);
    assert.equal(seenMethod, "POST");
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.deepEqual(seenBody, {
      model: DEFAULT_TTS_MODEL,
      input: "hello world",
      response_format: "mp3",
    });
    assert.deepEqual(result.bytes, new Uint8Array([1, 2, 3]));
    assert.equal(result.contentType, "audio/mpeg");
    assert.equal(result.ext, "mp3");
  } finally {
    globalThis.fetch = original;
  }
});

test("speech forwards options and maps audio content-types to extensions", async () => {
  const original = globalThis.fetch;
  const cases: [string, string, string][] = [
    ["audio/wav", "wav", "wav"],
    ["audio/x-wav", "wav", "wav"],
    ["audio/opus", "opus", "opus"],
    ["audio/aac", "aac", "aac"],
    ["audio/flac", "flac", "flac"],
    ["audio/mpeg; charset=binary", "mp3", "mp3"],
  ];
  try {
    for (const [contentType, expectedExt, format] of cases) {
      let seenBody: unknown;
      globalThis.fetch = (async (_input, init) => {
        seenBody = JSON.parse(String(init?.body));
        return new Response(new Uint8Array([9, 8]), {
          status: 200,
          headers: { "content-type": contentType },
        });
      }) as typeof fetch;
      const result = await speech("hi", "tok", {
        model: "custom-tts",
        voice: "alloy",
        format,
        speed: 1.5,
      });
      assert.deepEqual(seenBody, {
        model: "custom-tts",
        input: "hi",
        voice: "alloy",
        response_format: format,
        speed: 1.5,
      });
      assert.equal(result.ext, expectedExt, contentType);
      assert.equal(result.contentType, contentType);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("speech rejects an HTML page returned with HTTP 200", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as typeof fetch;
    await assert.rejects(() => speech("hi", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /audio|content-type/i);
      return true;
    });

    globalThis.fetch = (async () => new Response("no content type", { status: 200 })) as typeof fetch;
    await assert.rejects(() => speech("hi", "tok", {}), Error);
  } finally {
    globalThis.fetch = original;
  }
});

test("speech non-2xx throws an error containing the status", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    await assert.rejects(() => speech("hi", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /401/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("transcribe sends multipart form data and returns JSON text", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenMethod: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenContentType: string | null = null;
  let seenBody: FormData | undefined;
  try {
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenContentType = new Headers(init?.headers).get("content-type");
      seenSignal = init?.signal ?? undefined;
      seenBody = init?.body instanceof FormData ? init.body : undefined;
      return new Response(JSON.stringify({ text: "  hello transcription  " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const audio = new TextEncoder().encode("fake audio bytes");
    const text = await transcribe(
      audio,
      "clip.mp3",
      "secret-token",
      { language: "de" },
      controller.signal,
    );
    assert.equal(text, "hello transcription");
    assert.equal(seenUrl, `${ORIGIN}/v1/audio/transcriptions`);
    assert.equal(seenMethod, "POST");
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.equal(seenContentType, null);
    assert.ok(seenBody);
    assert.equal(seenBody.get("model"), DEFAULT_STT_MODEL);
    assert.equal(seenBody.get("language"), "de");
    assert.equal(seenBody.get("response_format"), "json");
    const file = seenBody.get("file");
    assert.ok(file instanceof Blob);
    assert.equal((file as File).name, "clip.mp3");
    assert.equal(await file.text(), "fake audio bytes");
  } finally {
    globalThis.fetch = original;
  }
});

test("transcribe omits language when unset, uses custom model, and accepts text/plain", async () => {
  const original = globalThis.fetch;
  try {
    let seenBody: FormData | undefined;
    globalThis.fetch = (async (_input, init) => {
      seenBody = init?.body instanceof FormData ? init.body : undefined;
      return new Response("  plain text result  ", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }) as typeof fetch;
    const text = await transcribe(new Uint8Array([1]), "a.wav", "tok", { model: "custom-stt" });
    assert.equal(text, "plain text result");
    assert.ok(seenBody);
    assert.equal(seenBody.get("model"), "custom-stt");
    assert.equal(seenBody.has("language"), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("transcribe throws on non-2xx and missing text", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("bad request", { status: 400 })) as typeof fetch;
    await assert.rejects(() => transcribe(new Uint8Array([1]), "a.mp3", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /400/);
      return true;
    });

    for (const [body, expected] of [
      ["{}", /missing text/i],
      ["not json", /malformed/i],
      [JSON.stringify({ text: "" }), /no speech detected/i],
      [JSON.stringify({ text: "   " }), /no speech detected/i],
    ] as const) {
      globalThis.fetch = (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await assert.rejects(
        () => transcribe(new Uint8Array([1]), "a.mp3", "tok", {}),
        expected,
        body,
      );
    }

    globalThis.fetch = (async () =>
      new Response("   ", {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as typeof fetch;
    await assert.rejects(
      () => transcribe(new Uint8Array([1]), "a.mp3", "tok", {}),
      /no speech detected/i,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("generateImages decodes b64_json responses to bytes", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let seenUrl: string | undefined;
  let seenMethod: string | undefined;
  let seenAuth: string | null = null;
  let seenSignal: AbortSignal | undefined;
  let seenBody: unknown;
  try {
    const payload = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const b64 = Buffer.from(payload).toString("base64");
    globalThis.fetch = (async (input, init) => {
      seenUrl = input instanceof Request ? input.url : String(input);
      seenMethod = init?.method;
      seenAuth = new Headers(init?.headers).get("authorization");
      seenSignal = init?.signal ?? undefined;
      seenBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: [{ b64_json: b64 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const images = await generateImages("a red fox", "secret-token", {}, controller.signal);
    assert.equal(seenUrl, `${ORIGIN}/v1/images/generations`);
    assert.equal(seenMethod, "POST");
    assert.equal(seenAuth, "Bearer secret-token");
    assertAbortsWith(seenSignal, controller);
    assert.deepEqual(seenBody, { model: DEFAULT_IMAGE_MODEL, prompt: "a red fox" });
    assert.equal(images.length, 1);
    assert.deepEqual(images[0]!.bytes, payload);
    assert.equal(images[0]!.ext, "png");
  } finally {
    globalThis.fetch = original;
  }
});

test("generateImages forwards size and n and downloads URL results with bearer auth", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const calls: { url: string; method: string | undefined; auth: string | null; signal: AbortSignal | undefined }[] = [];
  try {
    const imageBytes = new Uint8Array([255, 216, 255, 224]);
    globalThis.fetch = (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push({
        url,
        method: init?.method,
        auth: new Headers(init?.headers).get("authorization"),
        signal: init?.signal ?? undefined,
      });
      if (calls.length === 1) {
        return new Response(JSON.stringify({
          data: [
            { url: "https://litellm.scc.kit.edu/files/one.jpg" },
            { url: "https://litellm.scc.kit.edu/files/two.png" },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("one.jpg")) {
        return new Response(imageBytes, { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      return new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "image/png" } });
    }) as typeof fetch;

    const images = await generateImages("a cat", "secret-token", {
      model: "custom-image",
      size: "1024x1024",
      n: 2,
    }, controller.signal);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, `${ORIGIN}/v1/images/generations`);
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.auth, "Bearer secret-token");
    assert.ok(calls[0]!.signal instanceof AbortSignal);
    assert.equal(calls[1]!.url, "https://litellm.scc.kit.edu/files/one.jpg");
    assert.equal(calls[1]!.auth, "Bearer secret-token");
    assert.ok(calls[1]!.signal instanceof AbortSignal);
    assert.equal(calls[2]!.url, "https://litellm.scc.kit.edu/files/two.png");
    assert.equal(calls[2]!.auth, "Bearer secret-token");
    assert.ok(calls[2]!.signal instanceof AbortSignal);
    assert.equal(images.length, 2);
    assert.deepEqual(images[0]!.bytes, imageBytes);
    assert.equal(images[0]!.ext, "jpg");
    assert.deepEqual(images[1]!.bytes, new Uint8Array([1, 2]));
    assert.equal(images[1]!.ext, "png");
    controller.abort();
    for (const call of calls) assert.equal(call.signal?.aborted, true);

    const bodies: unknown[] = [];
    calls.length = 0;
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(jpegBytes).toString("base64") }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const single = await generateImages("p", "tok", { size: "512x512", n: 1 });
    assert.deepEqual(bodies, [{ model: DEFAULT_IMAGE_MODEL, prompt: "p", size: "512x512", n: 1 }]);
    assert.equal(single.length, 1);
    assert.equal(single[0]!.ext, "jpg");
    assert.deepEqual(single[0]!.bytes, jpegBytes);
  } finally {
    globalThis.fetch = original;
  }
});

test("generateImages throws readable errors for empty data, malformed items, and non-image downloads", async () => {
  const original = globalThis.fetch;
  try {
    const bodies = [
      "{}",
      JSON.stringify({ data: [] }),
      JSON.stringify({ data: "nope" }),
      "not json",
    ];
    for (const body of bodies) {
      globalThis.fetch = (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await assert.rejects(() => generateImages("p", "tok", {}), Error, body);
    }

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{}] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), Error);

    globalThis.fetch = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /429/);
      return true;
    });

    let call = 0;
    globalThis.fetch = (async () => {
      call++;
      if (call === 1) {
        return new Response(JSON.stringify({ data: [{ url: "https://litellm.scc.kit.edu/error" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("<html>not an image</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /image|content-type/i);
      return true;
    });

    call = 0;
    globalThis.fetch = (async () => {
      call++;
      if (call === 1) {
        return new Response(JSON.stringify({ data: [{ url: "https://litellm.scc.kit.edu/404" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /404/);
      return true;
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("not an image").toString("base64") }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), /not a recognized image/i);
  } finally {
    globalThis.fetch = original;
  }
});

test("generateImages sniffs b64 image types and maps image content-types to extensions", async () => {
  const original = globalThis.fetch;
  try {
    const samples: [string, string][] = [
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64"), "jpg"],
      [Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]).toString("base64"), "webp"],
      [Buffer.from("GIF89a").toString("base64"), "gif"],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"), "png"],
    ];
    for (const [b64, expectedExt] of samples) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ data: [{ b64_json: b64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const [image] = await generateImages("p", "tok", {});
      assert.ok(image);
      assert.equal(image.ext, expectedExt);
    }

    const contentTypes: [string, string][] = [
      ["image/png", "png"],
      ["image/jpeg", "jpg"],
      ["image/webp", "webp"],
      ["image/gif", "gif"],
      ["image/avif", "avif"],
      ["image/svg+xml", "svg"],
    ];
    for (const [contentType, expectedExt] of contentTypes) {
      let call = 0;
      globalThis.fetch = (async () => {
        call++;
        if (call === 1) {
          return new Response(JSON.stringify({ data: [{ url: "https://litellm.scc.kit.edu/img" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": contentType },
        });
      }) as typeof fetch;
      const [image] = await generateImages("p", "tok", {});
      assert.ok(image);
      assert.equal(image.ext, expectedExt, contentType);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("generateImages downloads URL images in parallel and preserves response order", async () => {
  const original = globalThis.fetch;
  const pending: { url: string; resolve: (response: Response) => void }[] = [];
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff]);
  try {
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/v1/images/generations")) {
        return Promise.resolve(new Response(JSON.stringify({
          data: [
            { url: "https://litellm.scc.kit.edu/one.jpg" },
            { url: "https://litellm.scc.kit.edu/two.png" },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return new Promise<Response>((resolve) => {
        pending.push({ url, resolve });
      });
    }) as typeof fetch;
    const promise = generateImages("p", "tok", {});
    // Both downloads must start before either response arrives (no sequential await).
    for (let i = 0; i < 100 && pending.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(pending.map((entry) => entry.url), [
      "https://litellm.scc.kit.edu/one.jpg",
      "https://litellm.scc.kit.edu/two.png",
    ]);
    pending[1]!.resolve(new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } }));
    pending[0]!.resolve(new Response(jpgBytes, { status: 200, headers: { "content-type": "image/jpeg" } }));
    const images = await promise;
    assert.deepEqual(images.map((image) => image.ext), ["jpg", "png"]);
    assert.deepEqual(images[0]!.bytes, jpgBytes);
    assert.deepEqual(images[1]!.bytes, pngBytes);
  } finally {
    for (const entry of pending) {
      entry.resolve(new Response("cleanup", { status: 500 }));
    }
    globalThis.fetch = original;
  }
});

test("image download errors strip presigned query parameters from the URL", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({
          data: [{
            url: "https://litellm.scc.kit.edu:8443/files/out.png?X-Amz-Signature=SECRETSIG&X-Amz-Credential=CRED",
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("forbidden", { status: 403 });
    }) as typeof fetch;
    await assert.rejects(() => generateImages("p", "tok", {}), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Image download \(https:\/\/litellm\.scc\.kit\.edu:8443\/files\/out\.png\)/);
      assert.match(err.message, /403/);
      assert.doesNotMatch(err.message, /SECRETSIG|CRED|\?/);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("withTimeout names the operation and limit on timeout and preserves caller aborts", async () => {
  const timed = withTimeout(undefined, 10, "Rerank");
  assert.equal(timed.aborted, false);
  // withTimeout unrefs its timer (so it never holds OpenCode open); keep the test's
  // event loop alive while awaiting the abort, or node:test cancels the pending test.
  const keepAlive = setInterval(() => {}, 50);
  try {
    await new Promise<void>((resolve) => timed.addEventListener("abort", () => resolve(), { once: true }));
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(timed.aborted, true);
  assert.ok(timed.reason instanceof Error);
  assert.equal(timed.reason.name, "TimeoutError");
  assert.equal(timed.reason.message, "Rerank timed out after 0.01s");

  const caller = new AbortController();
  const composed = withTimeout(caller.signal, 10_000, "Embeddings request");
  const cancellation = new Error("caller cancelled");
  caller.abort(cancellation);
  assert.equal(composed.aborted, true);
  assert.equal(composed.reason, cancellation);
});

test("non-2xx error messages include a capped body snippet with secrets scrubbed", async () => {
  const original = globalThis.fetch;
  try {
    const secretToken = "super-secret-token-value-1234567890";
    const keyLike = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const longBody = `bad key Bearer ${secretToken} ${keyLike} ${"detail ".repeat(100)} TAIL_SHOULD_NOT_APPEAR`;
    globalThis.fetch = (async () => new Response(longBody, { status: 400 })) as typeof fetch;
    await assert.rejects(() => countTokens("m", "hi", "tok"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /400/);
      assert.match(err.message, /bad key/);
      assert.match(err.message, /\[redacted\]/);
      assert.doesNotMatch(err.message, /super-secret-token-value/);
      assert.doesNotMatch(err.message, /sk-abcdefghijklmnopqrstuvwxyz/);
      assert.doesNotMatch(err.message, /TAIL_SHOULD_NOT_APPEAR/);
      const detail = err.message.slice(err.message.indexOf(": ") + 2);
      assert.ok(detail.length <= 200, `snippet length ${detail.length} should be capped at 200`);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("aborted response body reads propagate as abort errors, not malformed JSON", async () => {
  for (const name of ["AbortError", "TimeoutError"]) {
    const response = {
      ok: true,
      status: 200,
      json: async () => {
        const error = new Error("aborted reading body");
        error.name = name;
        throw error;
      },
    } as unknown as Response;
    const fetchImpl = (async () => response) as typeof fetch;
    await assert.rejects(
      () => countTokens("m", "hi", "tok", undefined, fetchImpl),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, name);
        assert.doesNotMatch(err.message, /malformed/i);
        return true;
      },
    );
  }
});

test("gateway helpers accept an injected fetchImpl without touching global fetch", async () => {
  const original = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = (async () => {
    globalCalls++;
    throw new Error("global fetch should not be called");
  }) as typeof fetch;
  try {
    const calls: string[] = [];
    const jsonFetch = (async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(url);
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "azure.gpt-5.4" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_tokens: 9 }), { status: 200 });
    }) as typeof fetch;
    const models = await fetchLiveModels("tok", undefined, jsonFetch);
    assert.deepEqual(models, [
      { id: "azure.gpt-5.4", label: "azure.gpt-5.4", contextWindow: DEFAULT_CONTEXT },
    ]);
    assert.equal(await countTokens("m", "hi", "tok", undefined, jsonFetch), 9);
    const audioFetch = (async () =>
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      })) as typeof fetch;
    const result = await speech("hi", "tok", {}, undefined, audioFetch);
    assert.equal(result.ext, "mp3");
    assert.equal(globalCalls, 0);
    assert.deepEqual(calls, [
      `${ORIGIN}/v1/models`,
      `${ORIGIN}/utils/token_counter`,
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
