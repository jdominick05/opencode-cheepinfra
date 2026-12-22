import { Model, Plugin, Provider } from "@opencode/plugin";
import type { SessionRequestKind } from "@opencode/plugin/promise/session";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { Types } from "effect";
import {
  CheepInfraClient,
  TelemetryTracker,
  buildSwarmRequestHeaders,
  buildSwarmSystemGuidance,
  clampPinTtlS,
  computePrefixCacheKey,
  createSwarmId,
  formatUsd,
  resolveConfig,
  tapResponseStream,
  type CheepInfraPluginConfig,
  type NormalizedModel,
  type SwarmRunResult,
  type SwarmTaskInput,
} from "./core/index.js";

const SWARM_GUIDANCE_META_KEY = "cheepinfra-swarm-guidance";

function stripExtensionHeaderKeys(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    if (/^x-cheepinfra-/i.test(key)) {
      delete headers[key];
    }
  }
}

function stripExtensionHeadersFromObject(headers: Headers): boolean {
  const toDelete: string[] = [];
  headers.forEach((_value, key) => {
    if (/^x-cheepinfra-/i.test(key)) {
      toDelete.push(key);
    }
  });
  for (const key of toDelete) {
    headers.delete(key);
  }
  return toDelete.length > 0;
}

export function mapRequestKindToPhase(kind: SessionRequestKind | string): string {
  switch (kind) {
    case "primary":
      return "tool_loop";
    case "compaction":
      return "compaction";
    case "title":
      return "title";
    case "generate":
      return "generate";
    default:
      return "tool_loop";
  }
}

export function buildProviderModels(providerId: string, models: NormalizedModel[]): Model.Info[] {
  const pid = Provider.ID.make(providerId);
  return models.map((m) => {
    const base = Model.Info.default(pid, Model.ID.make(m.id));
    const variants: Model.Variant[] = m.effortLevels.map((level) => ({
      id: Model.VariantID.make(level),
      body: { reasoning_effort: level },
    }));
    const inputModalities = m.inputModalities.length > 0 ? [...m.inputModalities] : ["text"];
    const outputModalities = m.outputModalities.length > 0 ? [...m.outputModalities] : ["text"];
    const cost: Model.Cost[] = m.pricing
      ? [
          {
            input: m.pricing.inputPer1M as Model.Cost["input"],
            output: m.pricing.outputPer1M as Model.Cost["output"],
            cache: {
              read: (m.pricing.cacheReadPer1M ?? m.pricing.inputPer1M) as Model.Cost["cache"]["read"],
              write: (m.pricing.cacheWritePer1M ?? m.pricing.inputPer1M) as Model.Cost["cache"]["write"],
            },
          },
        ]
      : [];
    const info: Types.DeepMutable<Model.Info> = {
      ...base,
      name: m.displayName,
      limit: {
        context: m.contextWindow,
        output: m.maxOutputTokens,
      },
      capabilities: {
        tools: m.supportsToolCalls,
        input: inputModalities,
        output: outputModalities,
      },
      cost,
      compatibility: {
        supportsPromptCacheKey: m.supportsPrefixCache,
        streamUsage: true,
        ...(m.swarm.supportsReasoningContent ? { reasoningField: "reasoning_content" } : {}),
      },
      variants,
      ...(m.effortLevels.includes(m.defaultEffort)
        ? { experimental: { defaultVariant: Model.VariantID.make(m.defaultEffort) } }
        : {}),
    };
    return info as Model.Info;
  });
}

function buildProviderInfo(config: CheepInfraPluginConfig): Provider.Info {
  const base = Provider.Info.empty(Provider.ID.make(config.providerId));
  const settings: Record<string, unknown> = {
    baseURL: config.baseUrl,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
  };
  const info: Types.DeepMutable<Provider.Info> = {
    ...base,
    name: "cheepinfra",
    activation: "enabled",
    package: "@opencode/ai/providers/openai-compatible",
    settings,
    headers: config.sendExtensionHeaders
      ? {
          "x-cheepinfra-client": "opencode-plugin",
        }
      : {},
    compatibility: {
      supportsPromptCacheKey: true,
      streamUsage: true,
      reasoningField: "reasoning_content",
    },
  };
  return info as Provider.Info;
}

function formatSwarmMarkdown(result: SwarmRunResult, telemetry: TelemetryTracker): string {
  const snap = telemetry.snapshot();
  const durS = (result.durationMs / 1000).toFixed(2);
  const tpsStr = result.aggTokPerSec !== null ? `${result.aggTokPerSec.toFixed(1)} tok/s` : "—";
  const cachePct =
    result.totalPromptTokens > 0
      ? ((result.totalCachedTokens / result.totalPromptTokens) * 100).toFixed(1)
      : "0.0";

  const waveInfo =
    result.waveCount && result.waveCount > 1
      ? ` (${result.waveCount} waves @ \`B=${result.effectiveWaveSize ?? result.batchSize}\`)`
      : "";
  const savingsPart =
    result.estimatedInputSavingsUsd !== undefined && result.estimatedInputSavingsUsd > 0
      ? ` · **cache savings (est.):** ${formatUsd(result.estimatedInputSavingsUsd)}`
      : "";

  const lines: string[] = [
    `### cheepinfra swarm receipt`,
    `- **run:** \`${result.runId}\` · **model:** \`${result.model}\`${result.effort ? ` · **effort:** \`${result.effort}\`` : ""}`,
    `- **batch:** \`B=${result.batchSize}\`${waveInfo} · **throughput:** ${tpsStr} · **cache hit:** ${cachePct}% (${result.totalCachedTokens.toLocaleString("en-US")}/${result.totalPromptTokens.toLocaleString("en-US")})${savingsPart} · **duration:** ${durS}s`,
    `- **session peak:** \`B=${snap.peakBatchSize}\` · **total subagents:** ${snap.totalSubagents}`,
    "",
  ];

  for (const r of result.results) {
    const icon = r.status === "ok" ? "ok" : r.status === "cancelled" ? "cancelled" : "error";
    const statsParts: string[] = [`${(r.durationMs / 1000).toFixed(2)}s`];
    if (r.ttftMs !== null) statsParts.push(`ttft ${Math.round(r.ttftMs)}ms`);
    if (r.tokPerSec !== null) statsParts.push(`${r.tokPerSec.toFixed(1)} tok/s`);
    lines.push(`#### [${icon}] ${r.title} (\`${r.id}\` · ${statsParts.join(" · ")})`);
    if (r.status === "error") {
      lines.push(`> error: ${r.error ?? "unknown error"}`);
    } else if (r.status === "cancelled") {
      lines.push(`> cancelled before completion`);
    } else {
      lines.push(r.content.trim() || "_(empty response)_");
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function formatModelsTable(models: NormalizedModel[], baseUrl: string): string {
  if (!models.length) {
    return `No models discovered from \`${baseUrl}\`.`;
  }
  const lines: string[] = [
    `### cheepinfra models (\`${baseUrl}\`)`,
    "",
    "| model | status | modalities | efforts (thinking) | max parallel | optimal batches | context / out | list price (in / cached / out per 1M) | tools | prefix cache |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const m of models) {
    const mods = (m.inputModalities.length > 0 ? m.inputModalities : ["text"]).join(", ");
    const priceStr = m.pricing
      ? `$${m.pricing.inputPer1M} / ${m.pricing.cacheReadPer1M !== undefined ? `$${m.pricing.cacheReadPer1M}` : "—"} / $${m.pricing.outputPer1M}`
      : "—";
    lines.push(
      `| \`${m.id}\` | ${m.status} | ${mods} | ${m.effortLevels.join(", ")} | ${m.swarm.maxParallelAgents} | [${m.swarm.optimalBatchSizes.join(", ")}] | ${m.contextWindow.toLocaleString("en-US")} / ${m.maxOutputTokens.toLocaleString("en-US")} | ${priceStr} | ${m.supportsToolCalls ? "yes" : "no"} | ${m.supportsPrefixCache ? "yes" : "no"} |`,
    );
  }
  return lines.join("\n");
}

function parseSwarmInput(raw: unknown): {
  tasks: SwarmTaskInput[];
  sharedContext?: string;
  model?: string;
  effort?: string;
  maxTokens?: number;
} {
  if (!raw || typeof raw !== "object") {
    throw new Error("cheepinfra_swarm requires an input object with a non-empty tasks array.");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    throw new Error("cheepinfra_swarm requires at least one task in `tasks`.");
  }
  const tasks: SwarmTaskInput[] = obj.tasks.map((t, idx) => {
    if (!t || typeof t !== "object") {
      throw new Error(`Invalid task at index ${idx}: expected object.`);
    }
    const item = t as Record<string, unknown>;
    const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : `task ${idx + 1}`;
    const prompt = typeof item.prompt === "string" ? item.prompt : "";
    if (!prompt.trim()) {
      throw new Error(`Task "${title}" is missing a non-empty prompt.`);
    }
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    return { id, title, prompt };
  });
  return {
    tasks,
    sharedContext: typeof obj.shared_context === "string" ? obj.shared_context : undefined,
    model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined,
    effort: typeof obj.effort === "string" && obj.effort.trim() ? obj.effort.trim() : undefined,
    maxTokens:
      typeof obj.max_tokens === "number" && Number.isFinite(obj.max_tokens) && obj.max_tokens > 0
        ? Math.floor(obj.max_tokens)
        : undefined,
  };
}

function mergeConfigOverrides(
  base: CheepInfraPluginConfig,
  overrides?: Partial<CheepInfraPluginConfig>,
): CheepInfraPluginConfig {
  if (!overrides) return base;
  const merged = { ...base, ...overrides };
  return {
    ...merged,
    baseUrl: merged.baseUrl.replace(/\/+$/, ""),
  };
}

export function createCheepInfraPlugin(overrides?: Partial<CheepInfraPluginConfig>): Plugin.Plugin {
  return Plugin.define({
    id: "cheepinfra",
    async setup(ctx) {
      const config = mergeConfigOverrides(
        resolveConfig(ctx.options as Record<string, unknown>, process.env),
        overrides,
      );
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(config, telemetry);
      const registrations: Registration[] = [];
      const requestStartTimes = new WeakMap<Request, number>();
      const activeSessions = new Map<
        string,
        { swarmId: string; modelId: string; cacheKey: string }
      >();

      // Best-effort startup discovery — never block/crash OpenCode startup when offline.
      await client.discoverModels().catch(() => []);

      // 1. Register / update cheepinfra provider & discovered models
      registrations.push(
        await ctx.provider.transform((editor) => {
          const discovered = client.getCachedModels();
          const providerModels = buildProviderModels(config.providerId, discovered);
          const existing = editor.get(config.providerId);
          if (existing) {
            editor.update(config.providerId, (draft) => {
              draft.name = "cheepinfra";
              draft.activation = "enabled";
              if (!draft.package) {
                draft.package = "@opencode/ai/providers/openai-compatible";
              }
              draft.settings = {
                ...(draft.settings ?? {}),
                baseURL: config.baseUrl,
                ...(config.apiKey ? { apiKey: config.apiKey } : {}),
              };
              if (config.sendExtensionHeaders) {
                draft.headers = {
                  ...(draft.headers ?? {}),
                  "x-cheepinfra-client": "opencode-plugin",
                };
              } else if (draft.headers) {
                const cleaned = { ...draft.headers };
                stripExtensionHeaderKeys(cleaned);
                draft.headers = cleaned;
              }
              draft.compatibility = {
                ...(draft.compatibility ?? {}),
                supportsPromptCacheKey: true,
                streamUsage: true,
                reasoningField: "reasoning_content",
              };
            });
            if (providerModels.length > 0) {
              editor.models.set(config.providerId, providerModels);
            }
          } else {
            editor.add({
              info: buildProviderInfo(config),
              models: providerModels,
            });
          }
        }),
      );

      // 2. Session hooks (scoped strictly to cheepinfra providerID)
      registrations.push(
        await ctx.session.hook(
          "context",
          async (input) => {
            const cacheKey = computePrefixCacheKey(ctx.location.project.id, String(input.sessionID));
            if (input.options.prompt_cache_key === undefined) {
              input.options.prompt_cache_key = cacheKey;
            }
            if (config.injectSystemGuidance) {
              const alreadyInjected = input.system.some(
                (part) =>
                  (part.metadata as Record<string, unknown> | undefined)?.source === SWARM_GUIDANCE_META_KEY,
              );
              if (!alreadyInjected) {
                const guidance = buildSwarmSystemGuidance(client.getCachedModel(String(input.model.id)));
                input.system.push({
                  type: "text",
                  text: guidance,
                  metadata: { source: SWARM_GUIDANCE_META_KEY },
                });
              }
            }
          },
          { providerID: config.providerId },
        ),
      );

      registrations.push(
        await ctx.session.hook(
          "model.request",
          async (input) => {
            if (config.autoLoad) {
              await client
                .ensureModelLoaded(String(input.model.id), {
                  effort: config.defaultEffort,
                })
                .catch(() => undefined);
            }
            const sessionId = String(input.sessionID);
            const modelId = String(input.model.id);
            const cacheKey = computePrefixCacheKey(ctx.location.project.id, sessionId);
            const modelMeta = client.getCachedModel(modelId);
            const isPrimary = input.kind === "primary";
            let active = activeSessions.get(sessionId);
            if (isPrimary) {
              if (!active) {
                active = { swarmId: createSwarmId(), modelId, cacheKey };
                activeSessions.set(sessionId, active);
              } else {
                active.modelId = modelId;
                active.cacheKey = cacheKey;
              }
            }
            const pinTtlS = isPrimary
              ? clampPinTtlS(config.defaultToolLoopPinTtlS, modelMeta?.prefixCache?.maxPinTtlS)
              : 0;
            const affinityToken = client.getAffinityToken(`${modelId}\0${sessionId}`);
            const extHeaders = buildSwarmRequestHeaders({
              sendExtensionHeaders: config.sendExtensionHeaders,
              phase: mapRequestKindToPhase(input.kind),
              sessionId,
              cacheKey,
              batchHint: 1,
              swarmId: active?.swarmId,
              role: "solo",
              affinityToken,
              pinTtlS,
              cacheRelease: input.kind === "title" || input.kind === "compaction",
            });
            if (config.sendExtensionHeaders) {
              Object.assign(input.headers, extHeaders);
            } else {
              stripExtensionHeaderKeys(input.headers);
            }
          },
          { providerID: config.providerId },
        ),
      );

      registrations.push(
        await ctx.session.hook(
          "http.request",
          async (input) => {
            const startedAt = Date.now();
            requestStartTimes.set(input.request, startedAt);
            try {
              const req = input.request;
              let nextHeaders: Headers | undefined;
              let headersChanged = false;
              if (!config.sendExtensionHeaders) {
                const candidate = new Headers(req.headers);
                if (stripExtensionHeadersFromObject(candidate)) {
                  nextHeaders = candidate;
                  headersChanged = true;
                }
              }

              let mutatedBody: string | undefined;
              const isChatPost =
                req.method.toUpperCase() === "POST" &&
                req.url.includes("/chat/completions") &&
                (req.headers.get("content-type") ?? "").toLowerCase().includes("application/json");

              if (isChatPost) {
                const rawText = await req.clone().text();
                if (rawText) {
                  const body = JSON.parse(rawText) as Record<string, unknown>;
                  if (body && typeof body === "object" && !Array.isArray(body)) {
                    let mutated = false;
                    if (body.prompt_cache_key === undefined) {
                      body.prompt_cache_key = computePrefixCacheKey(
                        ctx.location.project.id,
                        String(input.sessionID),
                      );
                      mutated = true;
                    }
                    if (body.stream === true) {
                      const streamOpts =
                        body.stream_options && typeof body.stream_options === "object"
                          ? { ...(body.stream_options as Record<string, unknown>) }
                          : {};
                      if (streamOpts.include_usage !== true) {
                        streamOpts.include_usage = true;
                        body.stream_options = streamOpts;
                        mutated = true;
                      }
                    }
                    if (mutated) {
                      mutatedBody = JSON.stringify(body);
                    }
                  }
                }
              }

              if (mutatedBody !== undefined || headersChanged) {
                const headers = nextHeaders ?? new Headers(req.headers);
                if (mutatedBody !== undefined) {
                  headers.delete("content-length");
                  input.request = new Request(req.url, {
                    method: req.method,
                    headers,
                    body: mutatedBody,
                    signal: req.signal,
                  });
                } else {
                  const hasBody =
                    req.method.toUpperCase() !== "GET" &&
                    req.method.toUpperCase() !== "HEAD" &&
                    req.body !== null;
                  input.request = new Request(req.url, {
                    method: req.method,
                    headers,
                    ...(hasBody ? { body: await req.clone().arrayBuffer() } : {}),
                    signal: req.signal,
                  });
                }
                requestStartTimes.set(input.request, startedAt);
              }
            } catch {
              // Leave non-JSON or unreadable requests untouched.
            }
          },
          { providerID: config.providerId },
        ),
      );

      registrations.push(
        await ctx.session.hook(
          "http.response",
          async (input) => {
            const headerInfo = telemetry.recordHttpResponse(input.response.headers);
            const modelId = input.model?.id ? String(input.model.id) : undefined;
            if (headerInfo.recommendedBatchSize !== undefined && modelId) {
              client.observeRecommendedBatch(modelId, headerInfo.recommendedBatchSize);
            }
            if (headerInfo.affinityToken && modelId && input.sessionID) {
              client.observeAffinityToken(
                `${modelId}\0${String(input.sessionID)}`,
                headerInfo.affinityToken,
              );
            }
            if (!input.response.ok || !input.response.body) return;

            const startMs =
              (input.request ? requestStartTimes.get(input.request) : undefined) ?? Date.now();
            input.response = tapResponseStream(input.response, {
              startMs,
              onComplete: ({ ttftMs, usage, hasUsage }) => {
                const pricing = modelId ? client.getCachedModel(modelId)?.pricing : undefined;
                const recordTtft = !headerInfo.hasTtftHeader && ttftMs !== null ? ttftMs : null;
                if (!hasUsage && recordTtft === null) return;
                telemetry.recordUsage({
                  ...(modelId ? { modelId } : {}),
                  ...(pricing ? { pricing } : {}),
                  ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
                  ...(usage.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
                  ...(usage.completionTokens !== undefined
                    ? { completionTokens: usage.completionTokens }
                    : {}),
                  ...(recordTtft !== null ? { ttftMs: recordTtft } : {}),
                });
              },
            });
          },
          { providerID: config.providerId },
        ),
      );

      registrations.push(
        await ctx.session.hook("experimental.idle", async (input) => {
          if (input.background.length > 0) return;
          const sessionId = String(input.sessionID);
          const active = activeSessions.get(sessionId);
          if (!active) return;
          activeSessions.delete(sessionId);
          void client.completeSwarm(active.swarmId, {
            reason: "idle",
            cacheKeys: [active.cacheKey],
            model: active.modelId,
            sessionId,
          });
        }),
      );

      // 3. Register custom tools: cheepinfra_swarm & cheepinfra_models
      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "cheepinfra_swarm",
            description:
              "Execute multiple independent coding/exploration/review subtasks concurrently as one batched Cloud TPU request with shared prefix KV-caching.",
            input: {
              type: "object",
              properties: {
                tasks: {
                  type: "array",
                  description: "Independent subtasks to run in parallel in a single batch.",
                  minItems: 1,
                  maxItems: 32,
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string", description: "Optional stable identifier for the subtask." },
                      title: { type: "string", description: "Short label for the subtask." },
                      prompt: { type: "string", description: "Self-contained prompt for this subtask." },
                    },
                    required: ["title", "prompt"],
                  },
                },
                shared_context: {
                  type: "string",
                  description:
                    "Identical repo/file context prepended to every subtask so cheepinfra reuses the KV-cache prefix across the batch.",
                },
                model: {
                  type: "string",
                  description: "Optional model id override (defaults to the first ready discovered model).",
                },
                effort: {
                  type: "string",
                  description: "Optional thinking depth effort (e.g. low, medium, high). Does not control parallelism.",
                },
                max_tokens: {
                  type: "integer",
                  description: "Optional max completion tokens per subtask.",
                },
              },
              required: ["tasks"],
            },
            execute: async (rawInput, toolCtx) => {
              const parsed = parseSwarmInput(rawInput);
              let models = client.getCachedModels();
              if (models.length === 0) {
                models = await client.discoverModels({ signal: toolCtx.signal }).catch(() => []);
              }
              const targetModel =
                parsed.model ??
                models.find((m) => m.status === "ready")?.id ??
                models[0]?.id;
              if (!targetModel) {
                throw new Error(
                  `No model specified and no models discovered from ${config.baseUrl}. Pass \`model\` or run \`opencode-cheepinfra doctor\`.`,
                );
              }

              const cacheKey = computePrefixCacheKey(
                ctx.location.project.id,
                String(toolCtx.sessionID),
                parsed.sharedContext,
              );

              const result = await client.runParallelSwarm({
                model: targetModel,
                tasks: parsed.tasks,
                sharedContext: parsed.sharedContext,
                effort: parsed.effort ?? config.defaultEffort,
                maxTokens: parsed.maxTokens,
                sessionId: String(toolCtx.sessionID),
                cacheKey,
                signal: toolCtx.signal,
                onProgress: (p) => {
                  void toolCtx.progress({
                    phase: p.phase,
                    completed: p.completed,
                    total: p.total,
                    batchSize: p.batchSize,
                    message: p.message,
                  });
                },
              });

              return {
                content: formatSwarmMarkdown(result, telemetry),
                metadata: {
                  runId: result.runId,
                  model: result.model,
                  batchSize: result.batchSize,
                  cacheKey: result.cacheKey,
                  durationMs: result.durationMs,
                  totalPromptTokens: result.totalPromptTokens,
                  totalCachedTokens: result.totalCachedTokens,
                  totalCompletionTokens: result.totalCompletionTokens,
                  aggTokPerSec: result.aggTokPerSec,
                },
              };
            },
          });

          editor.add({
            name: "cheepinfra_models",
            description:
              "List discovered cheepinfra Cloud TPU models and their batch/thinking capabilities, or explicitly warm/load a model before use.",
            input: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["list", "load"],
                  description: "Whether to refresh and list models or explicitly load a model.",
                },
                model: {
                  type: "string",
                  description: "Model id to load when action is 'load'.",
                },
                effort: {
                  type: "string",
                  description: "Optional thinking effort hint when loading a model.",
                },
              },
              required: ["action"],
            },
            execute: async (rawInput, toolCtx) => {
              const obj = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
              const action = obj.action === "load" ? "load" : "list";
              if (action === "load") {
                const modelId = typeof obj.model === "string" ? obj.model.trim() : "";
                if (!modelId) {
                  throw new Error("cheepinfra_models action='load' requires a non-empty `model` id.");
                }
                const effort = typeof obj.effort === "string" && obj.effort.trim() ? obj.effort.trim() : undefined;
                const status = await client.ensureModelLoaded(modelId, {
                  effort,
                  signal: toolCtx.signal,
                  onProgress: (s) => {
                    void toolCtx.progress({
                      phase: "loading",
                      model: s.model,
                      status: s.status,
                      progressPct: s.progressPct,
                      message: s.message ?? `${s.status} (${s.progressPct}%)`,
                    });
                  },
                });
                return {
                  content: `Model \`${status.model}\` is **${status.status}** (${status.progressPct}%)${status.message ? ` — ${status.message}` : ""}.`,
                  metadata: { ...status },
                };
              }

              const models = await client.discoverModels({ force: true, signal: toolCtx.signal });
              await ctx.provider.reload().catch(() => undefined);
              return {
                content: formatModelsTable(models, config.baseUrl),
                metadata: {
                  count: models.length,
                  baseUrl: config.baseUrl,
                  models: models.map((m) => ({
                    id: m.id,
                    status: m.status,
                    maxParallelAgents: m.swarm.maxParallelAgents,
                  })),
                },
              };
            },
          });
        }),
      );

      // 4. Register /cheepinfra-status slash command
      registrations.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "cheepinfra-status",
            description: "Show cheepinfra session telemetry, peak batch size, prefix cache hit rate, and models.",
            execute: async (invocation) => {
              const models = await client.discoverModels().catch(() => client.getCachedModels());
              const receipt = telemetry.formatMarkdownReceipt({
                baseUrl: config.baseUrl,
                models,
              });
              await ctx.session.synthetic({
                sessionID: invocation.sessionID,
                text: receipt,
                description: "cheepinfra session status receipt",
                delivery: invocation.delivery,
                resume: false,
              });
            },
          });
        }),
      );

      // 5. Return deterministic cleanup
      return async () => {
        for (const [sessionId, active] of activeSessions.entries()) {
          void client.completeSwarm(active.swarmId, {
            reason: "cleanup",
            cacheKeys: [active.cacheKey],
            model: active.modelId,
            sessionId,
          });
        }
        activeSessions.clear();
        for (const reg of registrations.reverse()) {
          await reg.dispose().catch(() => undefined);
        }
      };
    },
  });
}

export const cheepinfraPlugin = createCheepInfraPlugin();

export default cheepinfraPlugin;
