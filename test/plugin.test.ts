import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import plugin, { modelInputCapabilities } from "../dist/index.js";
import { BASE_URL, FALLBACK_MODELS, ORIGIN, TOKEN_ENV } from "../dist/catalog.js";
import { setupPlugin, waitFor } from "./plugin.js";

function cleanEnv(): () => void {
  const original = process.env[TOKEN_ENV];
  delete process.env[TOKEN_ENV];
  return () => {
    if (original === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = original;
  };
}

function toolContext(): Record<string, unknown> {
  return {
    sessionID: "session-1",
    agent: "agent-1",
    signal: new AbortController().signal,
  };
}

function sessionRequest(
  modelId: string,
  options: Record<string, unknown>,
): Record<string, unknown> {
  return {
    sessionID: "session-1",
    model: { id: modelId, providerID: "kit-litellm" },
    system: [],
    messages: [],
    options,
  };
}

test("plugin default export identifies as opencode-kit-litellm and exposes setup", () => {
  assert.ok(plugin, "default export should be defined");
  assert.equal(plugin.id, "opencode-kit-litellm");
  assert.equal(typeof plugin.setup, "function");
});

test("modelInputCapabilities narrows image input to known vision families", () => {
  assert.deepEqual(modelInputCapabilities("kit.mistral-small-4-119b-a8b"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("alias.simple-local"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("alias.complex-local"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("azure.gpt-6.1-sol"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("google.CLAUDE-sonnet-5.5"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("vendor.Gemini-4-argon"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("vendor.qwen3-vl-30b"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("vendor.Pixtral-Large"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("vendor.gemma-3-27b"), ["text", "image"]);
  assert.deepEqual(modelInputCapabilities("kit.deepseek-v4-flash"), ["text"]);
});

test("setup registers the provider immediately with fallback models and auto activation", async () => {
  const restoreEnv = cleanEnv();
  const h = await setupPlugin();
  try {
    assert.equal(h.state.integration?.name, "KIT LiteLLM");
    assert.equal(h.state.integrationMethods.length, 2);
    const provider = h.state.provider;
    assert.ok(provider);
    assert.equal(provider.info.id, "kit-litellm");
    assert.equal(provider.info.name, "KIT LiteLLM");
    assert.equal(provider.info.activation, "auto");
    assert.equal(provider.info.package, "@opencode/ai/providers/openai-compatible");
    assert.equal(provider.info.settings.baseURL, BASE_URL);
    assert.equal(provider.info.integrationID, "kit-litellm");
    assert.equal(provider.models.length, FALLBACK_MODELS.length);
    assert.deepEqual(provider.models.map((model) => model.id), FALLBACK_MODELS.map((model) => model.id));
    const local = provider.models.find((model) => model.id === "alias.simple-local");
    const gpt = provider.models.find((model) => model.id === "alias.simple-gpt");
    assert.deepEqual(local?.capabilities.input, ["text", "image"]);
    assert.deepEqual(gpt?.capabilities.input, ["text", "image"]);
    assert.deepEqual(
      [...h.state.tools.keys()].sort(),
      ["count_tokens", "image_create", "rerank", "similarity", "transcribe", "tts"],
    );
    for (const hook of ["context", "compaction", "generate", "title", "http.request"]) {
      assert.ok(h.state.hooks.has(hook), hook);
    }
  } finally {
    await h.dispose();
    restoreEnv();
  }
});

test("discovery replaces the catalog with live models and calls provider.reload", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, `${ORIGIN}/v1/models`);
    assert.ok(init?.signal instanceof AbortSignal);
    return new Response(JSON.stringify({
      data: [
        { id: "azure.gpt-5.4", max_tokens: 200000 },
        { id: "kit.mistral-small-4-119b-a8b" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const h = await setupPlugin({ token: "live-token" });
    try {
      await waitFor(() => h.state.providerReloads >= 1, "provider reload");
      assert.equal(fetchCalls, 1);
      assert.equal(h.state.providerReloads, 1);
      assert.deepEqual(
        h.state.provider?.models.map((model) => model.id),
        ["azure.gpt-5.4", "kit.mistral-small-4-119b-a8b"],
      );
      assert.equal(h.state.provider?.models[0]?.limit.context, 200000);
      assert.equal(h.state.provider?.models[1]?.limit.context, 131072);
      assert.equal(h.state.provider?.models[0]?.variants.length, 3);
      assert.equal(h.state.provider?.models[1]?.variants.length, 0);

      // A model with no variants keeps the user's configured effort untouched.
      const sanitize = h.state.hooks.get("context")!;
      const options = { reasoningEffort: "high" };
      await sanitize(sessionRequest("kit.mistral-small-4-119b-a8b", options));
      assert.deepEqual(options, { reasoningEffort: "high" });
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("failed discovery logs one deduplicated warning per distinct error", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  let fetchCalls = 0;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("gateway offline");
  }) as typeof fetch;
  try {
    const h = await setupPlugin({ token: "dedup-token" });
    try {
      await waitFor(() => fetchCalls >= 1 && warnings.length >= 1, "first warning");
      h.emit({ type: "credential.switched", data: { integrationID: "kit-litellm" } });
      await waitFor(() => fetchCalls >= 2, "second discovery");
      h.emit({ type: "credential.switched", data: { integrationID: "kit-litellm" } });
      await waitFor(() => fetchCalls >= 3, "third discovery");
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /keeping the 9-model catalog.*gateway offline/);
      assert.equal(h.state.providerReloads, 0);
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    restoreEnv();
  }
});

test("sanitize hook clamps reasoning effort and preserves config for unknown models", async () => {
  const restoreEnv = cleanEnv();
  const h = await setupPlugin();
  try {
    const sanitize = h.state.hooks.get("context")!;

    const high = { reasoningEffort: "xhigh" };
    await sanitize(sessionRequest("alias.medium-gpt", high));
    assert.deepEqual(high, { reasoningEffort: "high" });

    const low = { reasoningEffort: "minimal" };
    await sanitize(sessionRequest("alias.medium-gpt", low));
    assert.deepEqual(low, { reasoningEffort: "low" });

    const snake = { reasoning_effort: "none" };
    await sanitize(sessionRequest("alias.medium-gpt", snake));
    assert.deepEqual(snake, { reasoningEffort: "low" });

    const exact = { reasoningEffort: "medium" };
    await sanitize(sessionRequest("alias.medium-gpt", exact));
    assert.deepEqual(exact, { reasoningEffort: "medium" });

    const unknown = { reasoningEffort: "high" };
    await sanitize(sessionRequest("not-in-catalog", unknown));
    assert.deepEqual(unknown, { reasoningEffort: "high" });

    const unknownSnake = { reasoning_effort: "high" };
    await sanitize(sessionRequest("not-in-catalog", unknownSnake));
    assert.deepEqual(unknownSnake, { reasoning_effort: "high" });

    const nonString = { reasoningEffort: 123 as unknown, reasoning_effort: { level: "high" } };
    await sanitize(sessionRequest("alias.medium-gpt", nonString));
    assert.deepEqual(nonString, {});

    const nullEffort = { reasoningEffort: null };
    await sanitize(sessionRequest("alias.medium-gpt", nullEffort));
    assert.deepEqual(nullEffort, {});
  } finally {
    await h.dispose();
    restoreEnv();
  }
});

test("http.request hook trims Bearer whitespace case-insensitively", async () => {
  const restoreEnv = cleanEnv();
  const h = await setupPlugin();
  try {
    const trimAuth = h.state.hooks.get("http.request")!;
    const request = new Request("https://litellm.scc.kit.edu/v1/chat/completions", {
      headers: { authorization: "bEaReR   spaced-token   " },
    });
    await trimAuth({
      sessionID: "session-1",
      agent: "agent-1",
      model: { id: "alias.medium-local", providerID: "kit-litellm" },
      kind: "primary",
      request,
    });
    assert.equal(request.headers.get("authorization"), "Bearer spaced-token");

    const clean = new Request("https://litellm.scc.kit.edu/v1/chat/completions", {
      headers: { authorization: "Bearer already-clean" },
    });
    await trimAuth({ request: clean });
    assert.equal(clean.headers.get("authorization"), "Bearer already-clean");

    const custom = new Request("https://litellm.scc.kit.edu/v1/chat/completions", {
      headers: { authorization: "Basic abc" },
    });
    await trimAuth({ request: custom });
    assert.equal(custom.headers.get("authorization"), "Basic abc");
  } finally {
    await h.dispose();
    restoreEnv();
  }
});

test("tools return the no-key message when no credential is configured", async () => {
  const restoreEnv = cleanEnv();
  const h = await setupPlugin();
  try {
    const tool = h.state.tools.get("count_tokens")!;
    const result = await tool.execute({ text: "hello" }, toolContext());
    assert.equal(
      result.content,
      "No KIT LiteLLM API key configured (set KIT_LITELLM_API_KEY or use /connect).",
    );
  } finally {
    await h.dispose();
    restoreEnv();
  }
});

test("count_tokens calls the gateway and flags unknown models as unverified", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const calls: { url: string; auth: string | null; body: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify({ total_tokens: 5 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const h = await setupPlugin();
    try {
      h.setToken("happy-key");
      const tool = h.state.tools.get("count_tokens")!;
      const known = await tool.execute(
        { text: "hello world", model: "alias.medium-local" },
        toolContext(),
      );
      assert.match(known.content, /Counted 5 tokens for "alias\.medium-local"/);
      assert.match(known.content, /Fits\./);
      assert.doesNotMatch(known.content, /unverified/);
      assert.equal(known.metadata.count, 5);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, `${ORIGIN}/utils/token_counter`);
      assert.equal(calls[0]!.auth, "Bearer happy-key");
      assert.deepEqual(calls[0]!.body, {
        model: "alias.medium-local",
        prompt: "hello world",
      });

      const unknown = await tool.execute(
        { text: "hello world", model: "unknown-model" },
        toolContext(),
      );
      assert.match(unknown.content, /default window, unverified/);
      assert.equal(unknown.metadata.unverified, true);
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("transcribe handles data URLs with mime-derived filenames and rejects bad input", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const forms: FormData[] = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.body instanceof FormData) forms.push(init.body);
    return new Response(JSON.stringify({ text: "  hi there  " }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const h = await setupPlugin();
    try {
      h.setToken("stt-key");
      const tool = h.state.tools.get("transcribe")!;
      const bad = await tool.execute({}, toolContext());
      assert.match(bad.content, /audio must be a non-empty file path or data URL/);
      assert.equal(forms.length, 0);

      const audio = Buffer.from("fake wav bytes").toString("base64");
      const result = await tool.execute(
        { audio: `data:audio/wav;base64,${audio}` },
        toolContext(),
      );
      assert.equal(result.content, "hi there");
      assert.equal(result.metadata.model, "kit.whisper-large-v3");
      assert.equal(result.metadata.source, "data-url");
      const file = forms[0]?.get("file");
      assert.ok(file instanceof File);
      assert.equal(file.name, "audio.wav");
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("tts writes the returned audio into the session directory with a tts-<ts>.<ext> name", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), "opencode-kit-tts-"));
  const audio = new Uint8Array([1, 2, 3, 4]);
  globalThis.fetch = (async () =>
    new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } })) as typeof fetch;
  try {
    const h = await setupPlugin({ sessionDir: dir });
    try {
      h.setToken("tts-key");
      const tool = h.state.tools.get("tts")!;
      const result = await tool.execute({ text: "hello" }, toolContext());
      assert.equal(typeof result.metadata.path, "string");
      const path = result.metadata.path as string;
      assert.match(basename(path), /^tts-\d+\.mp3$/);
      assert.deepEqual(new Uint8Array(await readFile(path)), audio);
      assert.match(result.content, /Saved audio \(mp3, 4 bytes\) to /);
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
    restoreEnv();
  }
});

test("image_create saves multiple b64 PNGs with indexed image-<ts>-<i>.<ext> names", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const dir = await mkdtemp(join(tmpdir(), "opencode-kit-image-"));
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8]);
  const b64 = Buffer.from(png).toString("base64");
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: [{ b64_json: b64 }, { b64_json: b64 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    const h = await setupPlugin({ sessionDir: dir });
    try {
      h.setToken("image-key");
      const tool = h.state.tools.get("image_create")!;
      const result = await tool.execute({ prompt: "a red fox", n: 2 }, toolContext());
      assert.equal(result.metadata.paths.length, 2);
      const [first, second] = result.metadata.paths as string[];
      const firstMatch = /^image-(\d+)-0\.png$/.exec(basename(first!));
      const secondMatch = /^image-(\d+)-1\.png$/.exec(basename(second!));
      assert.ok(firstMatch);
      assert.ok(secondMatch);
      assert.equal(firstMatch[1], secondMatch[1]);
      assert.deepEqual(new Uint8Array(await readFile(first!)), png);
      assert.deepEqual(new Uint8Array(await readFile(second!)), png);
    } finally {
      await h.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
    restoreEnv();
  }
});

test("dispose clears the refresh interval, aborts the event watch, and disposes hooks", async () => {
  const restoreEnv = cleanEnv();
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const cleared: unknown[] = [];
  const intervalHandle = {
    unref() {
      return this;
    },
  } as unknown as ReturnType<typeof globalThis.setInterval>;
  let inserted = false;
  globalThis.setInterval = (() => {
    inserted = true;
    return intervalHandle;
  }) as unknown as typeof globalThis.setInterval;
  globalThis.clearInterval = ((handle: unknown) => {
    cleared.push(handle);
  }) as unknown as typeof globalThis.clearInterval;
  try {
    const h = await setupPlugin();
    assert.ok(inserted, "setup should schedule the refresh interval");
    const signal = h.state.watchSignal;
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    await h.dispose();
    assert.deepEqual(cleared, [intervalHandle]);
    assert.equal(signal.aborted, true);
    assert.ok(h.state.disposed >= 5, "all five hook registrations are disposed");
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    restoreEnv();
  }
});

test("dispose during in-flight discovery aborts it without reloading or warning", async () => {
  const restoreEnv = cleanEnv();
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  let fetchStarted = false;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    fetchStarted = true;
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener("abort", fail, { once: true });
    });
  }) as typeof fetch;
  try {
    const h = await setupPlugin({ token: "abort-token" });
    await h.dispose();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(h.state.providerReloads, 0);
    assert.equal(warnings.length, 0);
    assert.ok(h.state.watchSignal?.aborted);
    void fetchStarted;
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    restoreEnv();
  }
});

test("setup registers the status RPC handler; without a credential it answers no-key", async () => {
  const h = await setupPlugin();
  assert.equal(h.state.rpc?.definition.id, "kit-litellm.status");
  const check = h.state.rpc?.handlers.check as () => Promise<{ state: string }>;
  const status = await check();
  assert.equal(status.state, "no-key");
  assert.equal("source" in status, false);
  await h.dispose();
});
