/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import type { RGBA } from "@opentui/core";
import { Show } from "solid-js";
import { TOKEN_ENV } from "./catalog.js";
import { formatAccountBudget, formatKeyBudget } from "./format.js";
import { STATUS_RPC } from "./rpc.js";
import {
  attachSource,
  checkGatewayStatus,
  resolvePanelStatus,
  type GatewayStatus,
} from "./status.js";

const POLL_MS = 30_000;
type Theme = Plugin.Context["theme"];

type StatusLine = {
  label: string;
  color: RGBA;
  detail?: string;
};

/** One line of panel copy per gateway state; render only, never throws. A
 * healthy gateway renders no status line — the budget and checked-time rows
 * say everything; the colored lines are reserved for problem states. */
function statusLine(status: GatewayStatus | undefined, inFlight: boolean, theme: Theme): StatusLine | undefined {
  if (!status) {
    return inFlight
      ? { label: "checking…", color: theme.text.muted }
      : undefined;
  }
  const marker = status.source
    ? ` · ${status.source === "stored" ? "stored key" : "env key"}`
    : "";
  switch (status.state) {
    case "live":
      return undefined;
    case "bad-key":
      return { label: `invalid key${marker}`, color: theme.text.feedback.warning.base };
    case "gateway-error":
      return {
        label: `gateway error${marker}`,
        color: theme.text.feedback.error.base,
        detail: status.detail,
      };
    case "unreachable":
      return {
        label: `unreachable${marker}`,
        color: theme.text.feedback.error.base,
        detail: status.detail,
      };
    case "no-key":
      return { label: "no key set", color: theme.text.muted };
  }
}

function checkedAt(status: GatewayStatus): string {
  const date = new Date(status.checkedAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export default Plugin.define({
  id: "opencode-kit-litellm",
  setup(context: Plugin.Context) {
    const theme = context.theme;
    const [view, updateView] = context.storage.memory("kit-litellm.status", {
      initial: {
        status: undefined as GatewayStatus | undefined,
        inFlight: false,
      },
    });
    // Collapse is per-terminal view state, like dir-tree's panel: memory, not
    // the synced store, so collapsing in one terminal leaves the others alone.
    const [panel, updatePanel] = context.storage.memory("kit-litellm.panel", {
      initial: { collapsed: false },
    });

    let refreshing = false;
    const refresh = async (): Promise<void> => {
      if (panel.collapsed || refreshing) return;
      refreshing = true;
      updateView((draft) => {
        draft.inFlight = true;
      });
      try {
        // The server plugin owns the credential (stored /connect key first, env fallback)
        // and answers with a fully classified status. If the server part is unavailable,
        // fall back to the env-key check in this process — the 0.2.0 behavior.
        const status = await resolvePanelStatus(
          // The output schema is our own GatewayStatus; JSON-Schema portable
          // definitions type as unknown on the client, hence the cast.
          () => context.client.rpc(STATUS_RPC).check({}) as Promise<GatewayStatus>,
          async () =>
            attachSource(
              await checkGatewayStatus({ apiKey: process.env[TOKEN_ENV] }),
              "env",
            ),
        );
        updateView((draft) => {
          draft.status = status;
        });
      } finally {
        refreshing = false;
        updateView((draft) => {
          draft.inFlight = false;
        });
      }
    };

    const toggle = (): void => {
      const next = !panel.collapsed;
      updatePanel((draft) => {
        draft.collapsed = next;
      });
      // Re-expanding shows stale state; refresh immediately (polling resumes
      // with the next tick either way).
      if (!next) void refresh();
    };

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "kit-status.toggle",
          title: "Toggle KIT LiteLLM budget panel",
          group: "KIT LiteLLM",
          palette: true,
          slash: { name: "kit-status" },
          run: () => toggle(),
        },
      ],
    }));

    const onConnected = context.data.on("server.connected", () => void refresh());
    // A /connect change (or integration edit) swaps the credential the server-side
    // check uses; refresh promptly so the source marker and budget follow.
    const onCredential = context.data.on("credential.updated", () => void refresh());
    const onIntegration = context.data.on("integration.updated", () => void refresh());
    const unregisterSlot = context.ui.slot({
      append: "sidebar.content",
      render: () => (
        <box flexDirection="column" marginBottom={1}>
          {/* The chevron is the click affordance: the toggle must be visible,
              or a click reads as the panel vanishing (0.2.0 regression report). */}
          <text fg={theme.text.base} onMouseDown={() => toggle()}>
            {panel.collapsed ? "▸" : "▾"} KIT LiteLLM Budget
          </text>
          <Show when={!panel.collapsed}>
            <Show when={statusLine(view.status, view.inFlight, theme)}>
              {(line) => (
                <>
                  <text fg={line().color}>{line().label}</text>
                  <Show when={line().detail}>
                    <text fg={theme.text.muted}>{line().detail}</text>
                  </Show>
                </>
              )}
            </Show>
            <Show when={view.status}>
              <text fg={theme.text.muted}>checked {checkedAt(view.status!)}</text>
            </Show>
            <Show when={view.status?.budget && formatKeyBudget(view.status.budget)}>
              {(line) => <text fg={theme.text.muted}>{line()}</text>}
            </Show>
            <Show when={view.status?.budget && formatAccountBudget(view.status.budget)}>
              {(line) => <text fg={theme.text.muted}>{line()}</text>}
            </Show>
            <Show when={view.status?.state === "no-key"}>
              <text fg={theme.text.muted}>set KIT_LITELLM_API_KEY</text>
            </Show>
          </Show>
        </box>
      ),
    });

    const poll = setInterval(() => void refresh(), POLL_MS);
    poll.unref?.();

    void refresh();

    return () => {
      clearInterval(poll);
      unregisterSlot();
      onConnected();
      onCredential();
      onIntegration();
    };
  },
});
