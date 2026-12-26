import { Rpc } from "@opencode/plugin";

/**
 * Portable RPC contract for the TUI status panel. The server plugin owns the
 * credential (stored /connect key first, env fallback) and answers `check`
 * with a fully classified GatewayStatus — the API key never crosses into the
 * TUI process.
 */
export const STATUS_RPC = Rpc.define({
  id: "kit-litellm.status",
  methods: {
    check: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          state: {
            type: "string",
            enum: ["no-key", "live", "bad-key", "gateway-error", "unreachable"],
          },
          latencyMs: { type: "number" },
          detail: { type: "string" },
          checkedAt: { type: "number" },
          source: { type: "string", enum: ["stored", "env"] },
          budget: {
            type: "object",
            properties: {
              currency: { type: "string" },
              key: {
                type: "object",
                properties: {
                  spend: { type: "number" },
                  max: { type: "number" },
                  remaining: { type: "number" },
                },
              },
              account: {
                type: "object",
                properties: {
                  spend: { type: "number" },
                  max: { type: "number" },
                  remaining: { type: "number" },
                  resetAt: { type: "string" },
                },
              },
            },
          },
        },
        required: ["checkedAt", "state"],
      },
    },
  },
  events: {},
});
