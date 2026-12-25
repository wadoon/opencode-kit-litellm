import { test } from "node:test";
import assert from "node:assert/strict";
import { FALLBACK_MODELS, isChatModel, DEFAULT_CONTEXT } from "../dist/catalog.js";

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
