import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Integration, Model, Plugin, Provider } from "@opencode/plugin";
import type { Credential } from "@opencode/plugin";
import type { SessionHttpRequest, SessionRequest } from "@opencode/plugin/promise/session";
import {
  BASE_URL,
  DEFAULT_CONTEXT,
  DEFAULT_EMBED_MODEL,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_RERANK_MODEL,
  DEFAULT_STT_MODEL,
  DEFAULT_TTS_MODEL,
  FALLBACK_MODELS,
  TOKEN_ENV,
  catalogSignature,
  countTokens,
  extensionForContentType,
  fetchLiveModels,
  generateImages,
  mapReasoningEffort,
  outputCap,
  rerank,
  resolveToken,
  similarity,
  speech,
  transcribe,
  variantsFor,
  type CatalogModel,
} from "./catalog.js";
import { STATUS_RPC } from "./rpc.js";
import {
  checkGatewayStatus,
  createStatusCheck,
  resolveCredentialToken,
} from "./status.js";

const PACKAGE = "@opencode/ai/providers/openai-compatible";
const PROVIDER_ID = Provider.ID.make("kit-litellm");
const INTEGRATION_ID = Integration.ID.make("kit-litellm");
const REFRESH_TTL_MS = 10 * 60 * 1000;
const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;
const NO_TOKEN_MESSAGE =
  "No KIT LiteLLM API key configured (set KIT_LITELLM_API_KEY or use /connect).";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const VISION_MODEL_RE = /(gpt|claude|gemini|gemma|mistral|pixtral|glm|qwen.*vl|vl|vision|omni)/i;

export function modelInputCapabilities(modelId: string): string[] {
  const isAlias = modelId.toLowerCase().startsWith("alias.");
  return isAlias || VISION_MODEL_RE.test(modelId) ? ["text", "image"] : ["text"];
}

function modelInfo(model: CatalogModel): Model.Info {
  const base = Model.Info.default(PROVIDER_ID, Model.ID.make(model.id));
  return {
    ...base,
    name: model.label !== model.id ? `${model.label} (${model.id})` : model.id,
    capabilities: {
      ...base.capabilities,
      input: modelInputCapabilities(model.id),
    },
    limit: { context: model.contextWindow, output: outputCap(model.contextWindow) },
    variants: variantsFor(model).map((variant) => ({
      id: Model.VariantID.make(variant.id),
      settings: { reasoningEffort: variant.reasoningEffort },
    })),
  };
}

export default Plugin.define({
  id: "opencode-kit-litellm",
  async setup(ctx) {
    // Auth entry points: /connect stores a key, or the integration reads the env var directly.
    await ctx.integration.transform((integrations) => {
      integrations.update(INTEGRATION_ID, (integration) => {
        integration.name = "KIT LiteLLM";
      });
      integrations.method.update({
        integrationID: INTEGRATION_ID,
        method: { type: "env", names: [TOKEN_ENV] },
      });
      integrations.method.update({
        integrationID: INTEGRATION_ID,
        method: { type: "key", label: "KIT SCC API key" },
      });
    });

    // The active catalog. The provider transform reads it on every rebuild, so a refresh plus
    // ctx.provider.reload() republishes models without a restart.
    const catalog: { models: readonly CatalogModel[] } = { models: FALLBACK_MODELS };

    // Discovery and tools use the same credential the model resolver uses for inference: the active
    // connection first (a stored /connect key wins over the env var), env as the fallback.
    // resolveCredentialToken trims: a pasted key with surrounding whitespace is what the gateway
    // 401s on, and it decides stored-vs-env by the same condition the key choice uses.
    async function storedCredential(): Promise<
      { type: string; key?: string } | undefined
    > {
      const connection = await ctx.integration.connection
        .active(INTEGRATION_ID)
        .catch(() => undefined);
      const credential: Credential.Value | undefined = connection
        ? await ctx.integration.connection.resolve(connection).catch(() => undefined)
        : undefined;
      return credential as { type: string; key?: string } | undefined;
    }

    async function currentToken(): Promise<string | undefined> {
      return (
        await resolveCredentialToken(await storedCredential(), process.env[TOKEN_ENV])
      )?.key;
    }

    // The watch controller also cancels an in-flight discovery on dispose, so a disposed plugin
    // never reloads the provider after teardown.
    const watch = new AbortController();
    let lastError = "";

    async function discover(): Promise<boolean> {
      const token = await currentToken();
      if (!token) return false;
      try {
        const models = await fetchLiveModels(token, watch.signal);
        lastError = "";
        // An empty live list is not a usable catalog; keep the last good one.
        if (models.length === 0) return false;
        if (catalogSignature(models) === catalogSignature(catalog.models)) return false;
        catalog.models = models;
        return true;
      } catch (error) {
        if (watch.signal.aborted) return false;
        const message = errorMessage(error);
        // One line per distinct failure: an offline TUI would otherwise log the same error every tick.
        if (message !== lastError) {
          lastError = message;
          console.warn(
            `kit-litellm: keeping the ${catalog.models.length}-model catalog; ${message}`,
          );
        }
        return false;
      }
    }

    await ctx.provider.transform((providers) => {
      providers.add({
        info: {
          ...Provider.Info.empty(PROVIDER_ID),
          name: "KIT LiteLLM",
          activation: "auto",
          package: PACKAGE,
          settings: { baseURL: BASE_URL },
          integrationID: INTEGRATION_ID,
        },
        models: catalog.models.map((model) => modelInfo(model)),
      });
    });

    async function sessionDirectory(sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"]): Promise<string> {
      const session = await ctx.session.get({ sessionID }).catch(() => undefined);
      return resolve(session?.location?.directory ?? process.cwd());
    }

    await ctx.tool.transform((editor) => {
      // rerank: order the caller's own candidates with the gateway's reranker. Rerankers are not chat
      // models, so the session model is no default here.
      editor.add({
        name: "rerank",
        description:
          `Rank candidate passages or snippets by relevance to a query, using the gateway's reranker (default ${DEFAULT_RERANK_MODEL}). Use it when you already have candidate texts — search results, file excerpts — and need them ordered by relevance before reading or quoting them. Returns the documents re-ordered best-first, each with a relevance score.`,
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "The question or topic to rank against" },
            documents: {
              type: "array",
              items: { type: "string" },
              description: "The candidate passages or snippets, in any order",
            },
            model: {
              type: "string",
              description: `Reranker model to use (default: ${DEFAULT_RERANK_MODEL})`,
            },
          },
          required: ["query", "documents"],
        },
        async execute(input, context) {
          const { query, documents, model } = input as {
            query: string;
            documents: string[];
            model?: string;
          };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          const modelId = model ?? DEFAULT_RERANK_MODEL;
          try {
            const results = await rerank(query, documents, token, modelId, context.signal);
            const ranked = [...results]
              .sort((a, b) => b.score - a.score)
              .map(
                (result, position) =>
                  `${position + 1}. (score ${result.score})\n${documents[result.index]}`,
              )
              .join("\n\n");
            return {
              content: `Ranked ${results.length} documents for "${query}" (${modelId}), best first.\n\n${ranked}`,
              metadata: { model: modelId, results },
            };
          } catch (error) {
            return { content: `Rerank failed: ${errorMessage(error)}` };
          }
        },
      });

      // tts: synthesize speech and save it in the session directory. Binary audio cannot travel in
      // tool text, so content carries the absolute path.
      editor.add({
        name: "tts",
        description:
          `Synthesize speech from text using the gateway's text-to-speech model (default ${DEFAULT_TTS_MODEL}). Writes the audio file to the session directory and returns its absolute path.`,
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "The text to speak" },
            voice: { type: "string", description: "Optional voice name" },
            format: {
              type: "string",
              description: "Audio format such as mp3, wav, opus, aac or flac (default: mp3)",
            },
            speed: { type: "number", description: "Speech speed multiplier" },
            model: {
              type: "string",
              description: `TTS model to use (default: ${DEFAULT_TTS_MODEL})`,
            },
          },
          required: ["text"],
        },
        async execute(input, context) {
          const { text, voice, format, speed, model } = input as {
            text: string;
            voice?: string;
            format?: string;
            speed?: number;
            model?: string;
          };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          const modelId = model ?? DEFAULT_TTS_MODEL;
          try {
            const result = await speech(
              text,
              token,
              { model: modelId, voice, format, speed },
              context.signal,
            );
            const sessionDir = await sessionDirectory(context.sessionID);
            const path = resolve(sessionDir, `tts-${Date.now()}.${result.ext}`);
            await mkdir(sessionDir, { recursive: true });
            await writeFile(path, result.bytes);
            return {
              content: `Saved audio (${result.ext}, ${result.bytes.byteLength} bytes) to ${path}`,
              metadata: {
                model: modelId,
                path,
                format: result.ext,
                size: result.bytes.byteLength,
              },
            };
          } catch (error) {
            return { content: `Speech synthesis failed: ${errorMessage(error)}` };
          }
        },
      });

      // transcribe: audio file path or data URL to text. Local reads go through the permission check
      // and a 25 MiB guard (the OpenAI-compatible convention).
      editor.add({
        name: "transcribe",
        description:
          `Transcribe an audio file to text using the gateway's speech-to-text model (default ${DEFAULT_STT_MODEL}). Pass a local audio file path or a data:audio/...;base64 URL.`,
        input: {
          type: "object",
          properties: {
            audio: {
              type: "string",
              description: "Path to a local audio file, or a data:...;base64 URL",
            },
            language: { type: "string", description: "Optional ISO language code" },
            model: {
              type: "string",
              description: `Speech-to-text model to use (default: ${DEFAULT_STT_MODEL})`,
            },
          },
          required: ["audio"],
        },
        async execute(input, context) {
          const { audio, language, model } = input as {
            audio: string;
            language?: string;
            model?: string;
          };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          if (typeof audio !== "string" || audio.trim() === "") {
            return {
              content: "Transcription failed: audio must be a non-empty file path or data URL.",
            };
          }
          const modelId = model ?? DEFAULT_STT_MODEL;

          let bytes: Uint8Array;
          let filename = "audio.bin";
          let source = "data-url";
          if (audio.startsWith("data:")) {
            const comma = audio.indexOf(",");
            if (comma === -1) {
              return { content: "Transcription failed: invalid data URL (missing comma)." };
            }
            const header = audio.slice(5, comma);
            const parts = header.split(";");
            const mime = (parts[0] ?? "").trim().toLowerCase();
            if (!parts.some((part) => part.trim().toLowerCase() === "base64")) {
              return { content: "Transcription failed: data URL must be base64-encoded." };
            }
            const encoded = audio.slice(comma + 1);
            const compact = encoded.replace(/\s+/g, "");
            const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
            const estimatedBytes = Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
            if (estimatedBytes > MAX_TRANSCRIBE_BYTES) {
              return {
                content: "Transcription failed: audio data URL is larger than 25 MiB.",
              };
            }
            bytes = new Uint8Array(Buffer.from(encoded, "base64"));
            if (bytes.byteLength > MAX_TRANSCRIBE_BYTES) {
              return {
                content: "Transcription failed: audio data URL is larger than 25 MiB.",
              };
            }
            filename = `audio.${extensionForContentType(mime, "bin")}`;
          } else {
            const sessionDir = await sessionDirectory(context.sessionID);
            let path: string;
            try {
              path = resolve(sessionDir, audio);
            } catch (error) {
              return { content: `Transcription failed: ${errorMessage(error)}` };
            }
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "read",
              resources: [path],
            });
            try {
              const info = await stat(path);
              if (!info.isFile()) {
                return { content: `Transcription failed: not a file: ${audio}` };
              }
              if (info.size > MAX_TRANSCRIBE_BYTES) {
                return { content: "Transcription failed: audio file is larger than 25 MiB." };
              }
              bytes = new Uint8Array(await readFile(path));
              filename = basename(path) || filename;
              source = path;
            } catch (error) {
              return { content: `Transcription failed: ${errorMessage(error)}` };
            }
          }

          try {
            const text = await transcribe(
              bytes,
              filename,
              token,
              { model: modelId, language },
              context.signal,
            );
            return {
              content: text,
              metadata: { model: modelId, source },
            };
          } catch (error) {
            return { content: `Transcription failed: ${errorMessage(error)}` };
          }
        },
      });

      // image_create: generate 1-4 images and save them in the session directory.
      editor.add({
        name: "image_create",
        description:
          `Generate images from a prompt using the gateway's image model (default ${DEFAULT_IMAGE_MODEL}). Saves the image file(s) to the session directory and returns their absolute paths.`,
        input: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "The image prompt" },
            size: { type: "string", description: "Image size such as 1024x1024" },
            n: { type: "integer", minimum: 1, maximum: 4, description: "Number of images (1-4)" },
            model: {
              type: "string",
              description: `Image model to use (default: ${DEFAULT_IMAGE_MODEL})`,
            },
          },
          required: ["prompt"],
        },
        async execute(input, context) {
          const { prompt, size, n, model } = input as {
            prompt: string;
            size?: string;
            n?: number;
            model?: string;
          };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          if (n !== undefined && (!Number.isInteger(n) || n < 1 || n > 4)) {
            return { content: "Image generation failed: n must be an integer between 1 and 4." };
          }
          const modelId = model ?? DEFAULT_IMAGE_MODEL;
          try {
            const images = await generateImages(
              prompt,
              token,
              { model: modelId, size, n },
              context.signal,
            );
            const sessionDir = await sessionDirectory(context.sessionID);
            await mkdir(sessionDir, { recursive: true });
            const timestamp = Date.now();
            const paths: string[] = [];
            for (let i = 0; i < images.length; i++) {
              const image = images[i]!;
              const name =
                images.length === 1
                  ? `image-${timestamp}.${image.ext}`
                  : `image-${timestamp}-${i}.${image.ext}`;
              const path = resolve(sessionDir, name);
              await writeFile(path, image.bytes);
              paths.push(path);
            }
            return {
              content: `Saved ${paths.length} image${paths.length === 1 ? "" : "s"} to:\n${paths.join("\n")}`,
              metadata: { model: modelId, paths, count: paths.length },
            };
          } catch (error) {
            return { content: `Image generation failed: ${errorMessage(error)}` };
          }
        },
      });

      // similarity: embed query + documents, rank by cosine similarity. Raw vectors never enter
      // content; metadata carries the model and dimensionality.
      editor.add({
        name: "similarity",
        description:
          `Rank documents by semantic similarity to a query using the gateway's embedding model (default ${DEFAULT_EMBED_MODEL}). Returns the documents ranked most-similar-first with cosine scores.`,
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "The query to compare against" },
            documents: {
              type: "array",
              items: { type: "string" },
              description: "The documents to rank, in any order",
            },
            model: {
              type: "string",
              description: `Embedding model to use (default: ${DEFAULT_EMBED_MODEL})`,
            },
          },
          required: ["query", "documents"],
        },
        async execute(input, context) {
          const { query, documents, model } = input as {
            query: string;
            documents: string[];
            model?: string;
          };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          const modelId = model ?? DEFAULT_EMBED_MODEL;
          try {
            const { ranked, dimensions } = await similarity(
              query,
              documents,
              token,
              modelId,
              context.signal,
            );
            const lines = ranked
              .map(
                (entry, position) =>
                  `${position + 1}. (score ${entry.score.toFixed(4)})\n${documents[entry.index]}`,
              )
              .join("\n\n");
            return {
              content: `Ranked ${documents.length} documents by cosine similarity to "${query}" (${modelId}), most similar first.\n\n${lines}`,
              metadata: { model: modelId, dimensions, ranked },
            };
          } catch (error) {
            return { content: `Similarity failed: ${errorMessage(error)}` };
          }
        },
      });

      // count_tokens: check whether a text fits the current model's context window before sending it.
      editor.add({
        name: "count_tokens",
        description:
          "Count how many tokens a text uses against a KIT LiteLLM model's context window. Defaults to the current session model when it belongs to KIT LiteLLM. Returns the token count, max context, reserved output headroom, and whether the text fits.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "The text to count" },
            model: {
              type: "string",
              description: "Model to count against (default: the current session model)",
            },
          },
          required: ["text"],
        },
        async execute(input, context) {
          const { text, model } = input as { text: string; model?: string };
          const token = await currentToken();
          if (!token) return { content: NO_TOKEN_MESSAGE };
          const session = await ctx.session
            .get({ sessionID: context.sessionID })
            .catch(() => undefined);
          const modelId =
            model ??
            (session?.model?.providerID === PROVIDER_ID ? session.model.id : undefined);
          if (!modelId) {
            return { content: "No model to count against; pass a model." };
          }
          const modelEntry = catalog.models.find((entry) => entry.id === modelId);
          const contextWindow = modelEntry?.contextWindow ?? DEFAULT_CONTEXT;
          const unverified = !modelEntry;
          const headroom = outputCap(contextWindow);
          try {
            const count = await countTokens(modelId, text, token, context.signal);
            const fits = count + headroom <= contextWindow;
            const windowNote = unverified ? " (default window, unverified)" : "";
            return {
              content: `Counted ${count} tokens for "${modelId}" (max context ${contextWindow}${windowNote}, reserving ${headroom}).${fits ? " Fits." : " Does NOT fit."}`,
              metadata: { model: modelId, count, contextWindow, reserve: headroom, fits, unverified },
            };
          } catch (error) {
            return { content: `Token count failed: ${errorMessage(error)}` };
          }
        },
      });
    });

    // V2 has no chat.params. These hooks build every request shape, so mapping here covers the
    // agent loop plus compaction, title generation, and synthetic requests.
    const sanitize = (event: SessionRequest) => {
      const options = event.options;
      if (!("reasoningEffort" in options) && !("reasoning_effort" in options)) return;
      const requested = options.reasoningEffort ?? options.reasoning_effort;
      if (typeof requested !== "string") {
        delete options.reasoningEffort;
        delete options.reasoning_effort;
        return;
      }

      const model = catalog.models.find((entry) => entry.id === event.model.id);
      const mapped = mapReasoningEffort(requested, model);
      // Undefined means the model has no published variants (or is unknown): leave the user's
      // configured option untouched rather than silently dropping it.
      if (mapped === undefined) return;
      delete options.reasoningEffort;
      delete options.reasoning_effort;
      options.reasoningEffort = mapped;
    };

    // A stored key with stray whitespace 401s every chat even when discovery is fine, because
    // inference auth is OpenCode's own. Trim it on the wire: the clean-key path only reads a
    // header, and the value is rewritten only when trimming actually changes it.
    const trimAuth = (event: SessionHttpRequest) => {
      const value = event.request.headers.get("authorization");
      if (!value) return;
      const bearer = /^Bearer (.*)$/i.exec(value);
      const raw = bearer?.[1];
      if (raw === undefined) return;
      const token = raw.trim();
      if (token === raw) return;
      event.request.headers.set("authorization", `Bearer ${token}`);
    };

    const registrations = await Promise.all([
      ctx.session.hook("context", sanitize, { providerID: PROVIDER_ID }),
      ctx.session.hook("compaction", sanitize, { providerID: PROVIDER_ID }),
      ctx.session.hook("generate", sanitize, { providerID: PROVIDER_ID }),
      ctx.session.hook("title", sanitize, { providerID: PROVIDER_ID }),
      ctx.session.hook("http.request", trimAuth, { providerID: PROVIDER_ID }),
    ]);

    // The TUI status panel asks the server side to run the check: the credential (stored
    // /connect key first, env fallback) never crosses into the TUI process. Every outcome
    // resolves to a renderable status; the handler never rejects.
    registrations.push(
      await ctx.rpc.register(STATUS_RPC, {
        // Raw JSON-Schema methods type their handler output through the effect-Schema
        // branch (unknown); the runtime contract is our own GatewayStatus, pinned by
        // test/rpc.test.ts — same boundary ruling as the TUI-side client cast.
        check: createStatusCheck({
          resolveCredential: async () =>
            resolveCredentialToken(await storedCredential(), process.env[TOKEN_ENV]),
          envKey: process.env[TOKEN_ENV],
        }) as never,
      }),
    );

    // /connect or a credential switch changes the key and the reachable models, and the catalog
    // moves under a long-running TUI anyway: re-discover on either and reload only if it changed.
    let refreshing = false;
    let pendingRefresh = false;

    async function refreshCatalog(): Promise<void> {
      if (watch.signal.aborted) return;
      if (refreshing) {
        pendingRefresh = true;
        return;
      }
      refreshing = true;
      try {
        do {
          pendingRefresh = false;
          if (watch.signal.aborted) break;
          try {
            if (await discover()) {
              if (!watch.signal.aborted) await ctx.provider.reload();
            }
          } catch (error) {
            if (!watch.signal.aborted) {
              console.warn("kit-litellm: catalog refresh failed", error);
            }
          }
        } while (pendingRefresh && !watch.signal.aborted);
      } finally {
        refreshing = false;
      }
    }

    // Initial discovery runs after registration so setup never stalls on a slow gateway; the
    // fallback catalog is already published and is replaced only if discovery changes it.
    void refreshCatalog();

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: watch.signal })) {
          if (event.type !== "credential.switched") continue;
          if (event.data.integrationID !== INTEGRATION_ID) continue;
          await refreshCatalog();
        }
      } catch (error) {
        if (!watch.signal.aborted) console.warn("kit-litellm: credential watch stopped", error);
      }
    })();

    // unref: a pending refresh must not hold the process open, or a one-shot CLI command hangs for
    // ten minutes after it has printed its models.
    const refresh = setInterval(() => void refreshCatalog(), REFRESH_TTL_MS);
    refresh.unref?.();

    return async () => {
      clearInterval(refresh);
      watch.abort();
      await Promise.all(registrations.map((registration) => registration.dispose()));
    };
  },
});
