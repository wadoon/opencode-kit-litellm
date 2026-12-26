import { test } from "node:test";
import assert from "node:assert/strict";
import { STATUS_RPC } from "../dist/rpc.js";

test("STATUS_RPC defines exactly the check method with object schemas", () => {
  assert.equal(STATUS_RPC.id, "kit-litellm.status");
  assert.deepEqual(Object.keys(STATUS_RPC.methods), ["check"]);
  const check = STATUS_RPC.methods["check"]!;
  assert.equal((check.input as { type?: string }).type, "object");
  const output = check.output as {
    type?: string;
    properties?: Record<string, unknown>;
  };
  assert.equal(output.type, "object");
  assert.ok("state" in (output.properties ?? {}), "output must describe state");
  assert.deepEqual(STATUS_RPC.events, {});
});
