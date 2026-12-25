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
    assert.equal(seenSignal, controller.signal);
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

test("rerank keeps stable order for tied scores and throws on malformed results", async () => {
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
      { index: 2, score: 0.5 },
      { index: 0, score: 0.5 },
      { index: 1, score: 0.5 },
    ]);

    globalThis.fetch = (async () => new Response(JSON.stringify({ results: "nope" }), { status: 200 })) as typeof fetch;
    await assert.rejects(() => rerank("q", ["a"], "tok", "m"));
  } finally {
    globalThis.fetch = original;
  }
});

test("rerank non-2xx throws an error containing the status", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
    await assert.rejects(() => rerank("q", ["a"], "tok", "m"), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /502/);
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
    assert.equal(seenSignal, controller.signal);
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
    assert.equal(seenSignal, controller.signal);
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
    assert.equal(seenSignal, controller.signal);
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
      return new Response(JSON.stringify({ text: "hello transcription" }), {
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
    assert.equal(seenSignal, controller.signal);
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
      return new Response("plain text result", {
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

    for (const body of ["{}", JSON.stringify({ text: "" }), "not json"]) {
      globalThis.fetch = (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      await assert.rejects(() => transcribe(new Uint8Array([1]), "a.mp3", "tok", {}), Error, body);
    }

    globalThis.fetch = (async () =>
      new Response("   ", {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as typeof fetch;
    await assert.rejects(() => transcribe(new Uint8Array([1]), "a.mp3", "tok", {}), Error);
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
    const payload = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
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
    assert.equal(seenSignal, controller.signal);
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
    assert.equal(calls[0]!.signal, controller.signal);
    assert.equal(calls[1]!.url, "https://litellm.scc.kit.edu/files/one.jpg");
    assert.equal(calls[1]!.auth, "Bearer secret-token");
    assert.equal(calls[1]!.signal, controller.signal);
    assert.equal(calls[2]!.url, "https://litellm.scc.kit.edu/files/two.png");
    assert.equal(calls[2]!.auth, "Bearer secret-token");
    assert.equal(images.length, 2);
    assert.deepEqual(images[0]!.bytes, imageBytes);
    assert.equal(images[0]!.ext, "jpg");
    assert.deepEqual(images[1]!.bytes, new Uint8Array([1, 2]));
    assert.equal(images[1]!.ext, "png");

    const bodies: unknown[] = [];
    calls.length = 0;
    globalThis.fetch = (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("x").toString("base64") }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const single = await generateImages("p", "tok", { size: "512x512", n: 1 });
    assert.deepEqual(bodies, [{ model: DEFAULT_IMAGE_MODEL, prompt: "p", size: "512x512", n: 1 }]);
    assert.equal(single.length, 1);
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
  } finally {
    globalThis.fetch = original;
  }
});
