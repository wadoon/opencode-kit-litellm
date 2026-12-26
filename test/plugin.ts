import plugin from "../dist/index.js";

type AnyRecord = Record<string, any>;

export type PluginHarness = {
  state: {
    integration: { id: string; name: string } | undefined;
    integrationMethods: unknown[];
    provider: { info: AnyRecord; models: readonly AnyRecord[] } | undefined;
    providerReloads: number;
    tools: Map<string, AnyRecord>;
    hooks: Map<string, (input: AnyRecord) => unknown>;
    watchSignal: AbortSignal | undefined;
    sessionDir: string;
    sessionModel: { providerID: string; id: string } | undefined;
    permissionCalls: unknown[];
    disposed: number;
    rpc: { definition: AnyRecord; handlers: AnyRecord } | undefined;
  };
  setToken(token: string | undefined): void;
  emit(event: AnyRecord): void;
  dispose(): Promise<void>;
};

export async function waitFor(
  predicate: () => boolean,
  label = "condition",
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function setupPlugin(options: {
  token?: string;
  sessionDir?: string;
  sessionModel?: { providerID: string; id: string };
} = {}): Promise<PluginHarness> {
  const state: PluginHarness["state"] = {
    integration: undefined,
    integrationMethods: [],
    provider: undefined,
    providerReloads: 0,
    tools: new Map(),
    hooks: new Map(),
    watchSignal: undefined,
    sessionDir: options.sessionDir ?? "/tmp/opencode-kit-session",
    sessionModel: options.sessionModel ?? { providerID: "kit-litellm", id: "alias.medium-local" },
    permissionCalls: [],
    disposed: 0,
    rpc: undefined,
  };

  let token = options.token;
  const connection = { id: "test-connection" };
  const providerCallbacks: Array<(editor: AnyRecord) => void> = [];
  const events: AnyRecord[] = [];
  const eventWaiters: Array<(result: IteratorResult<AnyRecord>) => void> = [];
  let eventsClosed = false;
  let cleanup: (() => Promise<void> | void) | undefined;

  const applyProvider = () => {
    const editor = {
      list: () => (state.provider ? [state.provider] : []),
      get: (id: string) => (state.provider?.info.id === id ? state.provider : undefined),
      add: (input: { info: AnyRecord; models: readonly AnyRecord[] }) => {
        state.provider = { info: input.info, models: input.models };
      },
      update: () => {},
      remove: () => {},
      models: { set: () => {}, update: () => {}, remove: () => {} },
    };
    for (const callback of providerCallbacks) callback(editor);
  };

  const emit = (event: AnyRecord) => {
    const waiter = eventWaiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else events.push(event);
  };

  const fakeContext = {
    integration: {
      transform: async (callback: (editor: AnyRecord) => void) => {
        const integrations = new Map<string, { id: string; name: string }>();
        const methods: unknown[] = [];
        callback({
          list: () => [...integrations.values()],
          get: (id: string) => integrations.get(id),
          update: (id: string, update: (integration: { id: string; name: string }) => void) => {
            const current = integrations.get(id) ?? { id, name: id };
            update(current);
            integrations.set(id, current);
            state.integration = { ...current };
          },
          remove: () => {},
          method: {
            list: () => methods,
            update: (input: unknown) => {
              methods.push(input);
              state.integrationMethods = methods;
            },
            remove: () => {},
          },
        });
        return { dispose: async () => {} };
      },
      connection: {
        active: async (integrationID: string) =>
          integrationID === "kit-litellm" && token !== undefined ? connection : undefined,
        resolve: async (conn: unknown) =>
          conn === connection && token !== undefined ? { type: "key", key: token } : undefined,
        status: async () => {},
      },
      reload: async () => {},
    },
    provider: {
      transform: async (callback: (editor: AnyRecord) => void) => {
        providerCallbacks.push(callback);
        applyProvider();
        return { dispose: async () => {} };
      },
      reload: async () => {
        state.providerReloads++;
        applyProvider();
      },
    },
    tool: {
      transform: async (callback: (editor: AnyRecord) => void) => {
        callback({
          list: () => [...state.tools.values()],
          get: (id: string) => state.tools.get(id),
          namespace: () => {},
          add: (tool: AnyRecord) => {
            state.tools.set(tool.name, tool);
          },
          update: () => {},
          remove: (id: string) => {
            state.tools.delete(id);
          },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
    },
    session: {
      hook: async (name: string, callback: (input: AnyRecord) => unknown) => {
        state.hooks.set(name, callback);
        return {
          dispose: async () => {
            state.disposed++;
          },
        };
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: state.sessionDir },
        model: state.sessionModel,
      }),
    },
    permission: {
      assert: async (input: unknown) => {
        state.permissionCalls.push(input);
      },
    },
    rpc: {
      register: async (definition: AnyRecord, handlers: AnyRecord) => {
        state.rpc = { definition, handlers };
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: (opts?: { signal?: AbortSignal }) => {
        const signal = opts?.signal;
        state.watchSignal = signal;
        const close = () => {
          eventsClosed = true;
          while (eventWaiters.length > 0) {
            eventWaiters.shift()!({ done: true, value: undefined });
          }
        };
        if (signal?.aborted) close();
        else signal?.addEventListener("abort", close, { once: true });
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<AnyRecord>> {
                if (events.length > 0) {
                  return Promise.resolve({ done: false, value: events.shift()! });
                }
                if (eventsClosed) return Promise.resolve({ done: true, value: undefined });
                return new Promise((resolve) => eventWaiters.push(resolve));
              },
              return(): Promise<IteratorResult<AnyRecord>> {
                return Promise.resolve({ done: true, value: undefined });
              },
            };
          },
        };
      },
    },
  } as unknown as Parameters<typeof plugin.setup>[0];

  const result = await plugin.setup(fakeContext);
  if (typeof result === "function") cleanup = result;

  return {
    state,
    setToken: (next) => {
      token = next;
    },
    emit,
    dispose: async () => {
      if (cleanup) await cleanup();
    },
  };
}
