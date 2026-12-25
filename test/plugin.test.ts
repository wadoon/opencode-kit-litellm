import { test } from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/index.js";

test("plugin default export identifies as opencode-kit-litellm and exposes setup", () => {
  assert.ok(plugin, "default export should be defined");
  assert.equal(plugin.id, "opencode-kit-litellm");
  assert.equal(typeof plugin.setup, "function");
});
