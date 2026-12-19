import { computePrefixCacheKey, createRunId, deduplicateTasks } from "./cache-key.js";
import { TelemetryTracker } from "./telemetry.js";
import type {
  CheepInfraPluginConfig,
  ModelLoadState,
  ModelLoadStatus,
  NormalizedModel,
  SwarmRunOptions,
  SwarmRunResult,
  SwarmTaskResult,
} from "./types.js";

const VALID_LOAD_STATES = new Set<ModelLoadState>(["ready", "unloaded", "loading", "error"]);

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length > 0);
}

function asPositiveIntArray(val: unknown): number[] {
  if (!Array.isArray(val)) return [];
  const nums = new Set<number>();
  for (const item of val) {
    if (typeof item === "number" && Number.isFinite(item) && item >= 1) {
      nums.add(Math.floor(item));
    }
  }
  return [...nums].sort((a, b) => a - b);
}

function asLoadState(val: unknown, fallback: ModelLoadState): ModelLoadState {
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase() as ModelLoadState;
    if (VALID_LOAD_STATES.has(lower)) return lower;
  }
  return fallback;
}

function asOptionalPosInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.floor(val);
  if (typeof val === "string") {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

function asOptionalFinite(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === "string") {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function normalizeModel(rawEntry: unknown): NormalizedModel | null {
  const entry = asRecord(rawEntry);
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return null;

  const ext = asRecord(entry.cheepinfra);
  const swarmExt = asRecord(ext.swarm ?? entry.swarm);

  const displayName =
    (typeof ext.display_name === "string" && ext.display_name.trim()) ||
    (typeof entry.display_name === "string" && entry.display_name.trim()) ||
    id;

  const status = asLoadState(ext.status ?? entry.status, "ready");
  const effortLevelsRaw = asStringArray(ext.effort_levels ?? entry.effort_levels);
  const effortLevels = effortLevelsRaw.length > 0 ? effortLevelsRaw : ["low", "medium", "high"];
  const rawDefaultEffort =
    (typeof ext.default_effort === "string" && ext.default_effort.trim().toLowerCase()) ||
    (typeof entry.default_effort === "string" && entry.default_effort.trim().toLowerCase()) ||
    "";
  const defaultEffort = effortLevels.includes(rawDefaultEffort)
    ? rawDefaultEffort
    : effortLevels.includes("medium")
      ? "medium"
      : effortLevels[0];

  const contextWindow =
    asOptionalPosInt(ext.context_window ?? entry.context_window) ?? 131072;
  const maxOutputTokens =
    asOptionalPosInt(ext.max_output_tokens ?? entry.max_output_tokens) ?? 16384;

  const maxParallelAgents =
    asOptionalPosInt(swarmExt.max_parallel_agents ?? swarmExt.maxParallelAgents) ?? 8;
  const optimalRaw = asPositiveIntArray(
    swarmExt.optimal_batch_sizes ?? swarmExt.optimalBatchSizes,
  );
  const optimalBatchSizes =
    optimalRaw.length > 0
      ? optimalRaw
      : [1, 4, 8, 16, 32].filter((b) => b <= maxParallelAgents);

  return {
    id,
    displayName,
    status,
    effortLevels,
    defaultEffort,
    contextWindow,
    maxOutputTokens,
    supportsToolCalls:
      typeof ext.supports_tool_calls === "boolean"
        ? ext.supports_tool_calls
        : typeof entry.supports_tool_calls === "boolean"
          ? entry.supports_tool_calls
          : true,
    supportsParallelToolCalls:
      typeof ext.supports_parallel_tool_calls === "boolean"
        ? ext.supports_parallel_tool_calls
        : typeof entry.supports_parallel_tool_calls === "boolean"
          ? entry.supports_parallel_tool_calls
          : true,
    supportsPrefixCache:
      typeof ext.supports_prefix_cache === "boolean"
        ? ext.supports_prefix_cache
        : typeof entry.supports_prefix_cache === "boolean"
          ? entry.supports_prefix_cache
          : true,
    swarm: {
      enabled:
        typeof swarmExt.enabled === "boolean"
          ? swarmExt.enabled
          : maxParallelAgents >= 2,
      maxParallelAgents,
      optimalBatchSizes: optimalBatchSizes.length > 0 ? optimalBatchSizes : [1],
      supportsReasoningContent:
        typeof swarmExt.supports_reasoning_content === "boolean"
          ? swarmExt.supports_reasoning_content
          : true,
    },
  };
}

function normalizeLoadStatus(modelId: string, rawBody: unknown): ModelLoadStatus {
  const obj = asRecord(rawBody);
  const status = asLoadState(obj.status, "ready");
  const rawPct = asOptionalFinite(obj.progress_pct ?? obj.progressPct);
  const progressPct =
    rawPct !== undefined
      ? Math.max(0, Math.min(100, Math.round(rawPct)))
      : status === "ready"
        ? 100
        : 0;
  const etaS = asOptionalFinite(obj.eta_s ?? obj.etaS);
  const message =
    typeof obj.message === "string" && obj.message.trim()
      ? obj.message.trim()
      : status === "ready"
        ? "Ready"
        : status === "loading"
          ? "Loading model weights"
          : undefined;
  const effort =
    typeof obj.effort === "string" && obj.effort.trim()
      ? obj.effort.trim().toLowerCase()
      : undefined;

  return {
    model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : modelId,
    ...(effort ? { effort } : {}),
    status,
    progressPct,
    ...(etaS !== undefined ? { etaS } : {}),
    ...(message ? { message } : {}),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function linkAbortSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Request timed out", "TimeoutError"));
  }, timeoutMs);
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") {
    return true;
  }
  return false;
}

export class CheepInfraClient {
  readonly config: CheepInfraPluginConfig;
  private readonly telemetry: TelemetryTracker;
  private readonly fetchImpl: typeof fetch;
  private cachedModels: NormalizedModel[] = [];
  private cachedAtMs = 0;
  private readonly inflightLoads = new Map<string, Promise<ModelLoadStatus>>();

  constructor(
    config: CheepInfraPluginConfig,
    telemetry: TelemetryTracker = new TelemetryTracker(),
    fetchImpl: typeof fetch = fetch,
  ) {
    this.config = config;
    this.telemetry = telemetry;
    this.fetchImpl = fetchImpl;
  }

  getCachedModels(): NormalizedModel[] {
    return this.cachedModels.map((m) => ({
      ...m,
      effortLevels: [...m.effortLevels],
      swarm: {
        ...m.swarm,
        optimalBatchSizes: [...m.swarm.optimalBatchSizes],
      },
    }));
  }

  getCachedModel(modelId: string): NormalizedModel | undefined {
    const found = this.cachedModels.find((m) => m.id === modelId);
    if (!found) return undefined;
    return {
      ...found,
      effortLevels: [...found.effortLevels],
      swarm: {
        ...found.swarm,
        optimalBatchSizes: [...found.swarm.optimalBatchSizes],
      },
    };
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "x-cheepinfra-client": "opencode-plugin",
      ...(extra ?? {}),
    };
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  private updateCachedModelStatus(modelId: string, status: ModelLoadState): void {
    const target = this.cachedModels.find((m) => m.id === modelId);
    if (target) target.status = status;
  }

  async discoverModels(opts?: {
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<NormalizedModel[]> {
    const now = Date.now();
    if (
      !opts?.force &&
      this.cachedModels.length > 0 &&
      now - this.cachedAtMs < this.config.modelCacheTtlMs
    ) {
      return this.getCachedModels();
    }

    const { signal, cleanup } = linkAbortSignals(opts?.signal, this.config.requestTimeoutMs);
    try {
      const resp = await this.fetchImpl(`${this.config.baseUrl}/models`, {
        method: "GET",
        headers: this.authHeaders({ Accept: "application/json" }),
        signal,
      });
      if (!resp.ok) {
        throw new Error(`cheepinfra /models returned HTTP ${resp.status}`);
      }
      const body = asRecord(await resp.json());
      const rawList = Array.isArray(body.data) ? body.data : [];
      const normalized = rawList
        .map(normalizeModel)
        .filter((m): m is NormalizedModel => m !== null);
      this.cachedModels = normalized;
      this.cachedAtMs = Date.now();
      return this.getCachedModels();
    } finally {
      cleanup();
    }
  }

  async getModelLoadStatus(
    modelId: string,
    signal?: AbortSignal,
  ): Promise<ModelLoadStatus> {
    const { signal: linked, cleanup } = linkAbortSignals(signal, this.config.requestTimeoutMs);
    try {
      const qs = new URLSearchParams({ model: modelId });
      const resp = await this.fetchImpl(`${this.config.baseUrl}/load/status?${qs.toString()}`, {
        method: "GET",
        headers: this.authHeaders({ Accept: "application/json" }),
        signal: linked,
      });
      if (resp.status === 404 || resp.status === 405) {
        return {
          model: modelId,
          status: "ready",
          progressPct: 100,
          message: "Ready",
        };
      }
      if (!resp.ok) {
        throw new Error(`cheepinfra /load/status returned HTTP ${resp.status}`);
      }
      const parsed = normalizeLoadStatus(modelId, await resp.json());
      this.updateCachedModelStatus(modelId, parsed.status);
      return parsed;
    } finally {
      cleanup();
    }
  }

  async ensureModelLoaded(
    modelId: string,
    opts?: {
      effort?: string;
      onProgress?: (status: ModelLoadStatus) => void;
      signal?: AbortSignal;
    },
  ): Promise<ModelLoadStatus> {
    const cached = this.cachedModels.find((m) => m.id === modelId);
    if (cached?.status === "ready") {
      const ready: ModelLoadStatus = {
        model: modelId,
        ...(opts?.effort ? { effort: opts.effort } : {}),
        status: "ready",
        progressPct: 100,
        message: "Ready",
      };
      opts?.onProgress?.(ready);
      return ready;
    }

    const existing = this.inflightLoads.get(modelId);
    if (existing) {
      return existing;
    }

    const promise = this.performModelLoad(modelId, opts).finally(() => {
      this.inflightLoads.delete(modelId);
    });
    this.inflightLoads.set(modelId, promise);
    return promise;
  }

  private async performModelLoad(
    modelId: string,
    opts?: {
      effort?: string;
      onProgress?: (status: ModelLoadStatus) => void;
      signal?: AbortSignal;
    },
  ): Promise<ModelLoadStatus> {
    const deadline = Date.now() + this.config.loadTimeoutMs;
    const { signal: startSignal, cleanup: cleanupStart } = linkAbortSignals(
      opts?.signal,
      this.config.requestTimeoutMs,
    );
    let current: ModelLoadStatus;
    try {
      const resp = await this.fetchImpl(`${this.config.baseUrl}/load`, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
        body: JSON.stringify({
          model: modelId,
          ...(opts?.effort ? { effort: opts.effort } : {}),
        }),
        signal: startSignal,
      });
      if (resp.status === 404 || resp.status === 405) {
        current = {
          model: modelId,
          ...(opts?.effort ? { effort: opts.effort } : {}),
          status: "ready",
          progressPct: 100,
          message: "Ready",
        };
        this.updateCachedModelStatus(modelId, "ready");
        opts?.onProgress?.(current);
        return current;
      }
      if (!resp.ok) {
        throw new Error(`cheepinfra /load returned HTTP ${resp.status}`);
      }
      current = normalizeLoadStatus(modelId, await resp.json());
    } finally {
      cleanupStart();
    }

    this.updateCachedModelStatus(modelId, current.status);
    opts?.onProgress?.(current);
    if (current.status === "ready") return current;
    if (current.status === "error") {
      throw new Error(current.message || `Failed to load model ${modelId}`);
    }

    while (current.status === "loading" || current.status === "unloaded") {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for model ${modelId} to load`);
      }
      await sleep(this.config.loadPollMs, opts?.signal);
      current = await this.getModelLoadStatus(modelId, opts?.signal);
      opts?.onProgress?.(current);
      if (current.status === "ready") {
        this.updateCachedModelStatus(modelId, "ready");
        return current;
      }
      if (current.status === "error") {
        throw new Error(current.message || `Model ${modelId} failed to load`);
      }
    }

    return current;
  }

  async runParallelSwarm(opts: SwarmRunOptions): Promise<SwarmRunResult> {
    const runStartMs = Date.now();
    const runId = createRunId();

    const modelMeta = this.cachedModels.find((m) => m.id === opts.model);
    const maxAgents = Math.max(
      1,
      Math.min(
        modelMeta?.swarm.maxParallelAgents ?? this.config.maxSwarmAgentsCap,
        this.config.maxSwarmAgentsCap,
      ),
    );
    const tasks = deduplicateTasks(opts.tasks, maxAgents);
    if (tasks.length === 0) {
      throw new Error("cheepinfra swarm requires at least one task with a non-empty prompt.");
    }

    const batchSize = tasks.length;
    const effort = (opts.effort ?? this.config.defaultEffort ?? modelMeta?.defaultEffort)?.toLowerCase();
    const sessionId = opts.sessionId ?? runId;
    const cacheKey =
      opts.cacheKey ?? computePrefixCacheKey(this.config.providerId, sessionId, opts.sharedContext);

    if (this.config.autoLoad) {
      opts.onProgress?.({
        phase: "loading",
        completed: 0,
        total: batchSize,
        batchSize: 1,
        message: `Checking model ${opts.model}…`,
      });
      await this.ensureModelLoaded(opts.model, {
        effort,
        signal: opts.signal,
        onProgress: (st) => {
          opts.onProgress?.({
            phase: "loading",
            completed: 0,
            total: batchSize,
            batchSize: 1,
            message:
              st.status === "loading"
                ? `Loading ${opts.model} (${st.progressPct}%)`
                : `Model ${opts.model} ${st.status}`,
          });
        },
      });
    }

    opts.onProgress?.({
      phase: "swarm",
      completed: 0,
      total: batchSize,
      batchSize,
      message: `Dispatching ${batchSize} parallel subagents (B=${batchSize})…`,
    });

    const masterController = new AbortController();
    const onParentAbort = () => masterController.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        masterController.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    let completedCount = 0;
    const sharedPrefix = opts.sharedContext?.trim();

    try {
      const results = await Promise.all(
        tasks.map(async (task, idx): Promise<SwarmTaskResult> => {
          const workerStart = Date.now();
          const indexStr = `${idx + 1}/${batchSize}`;
          const messages: Array<{ role: "system" | "user"; content: string }> = [];
          if (sharedPrefix) {
            messages.push({ role: "system", content: sharedPrefix });
          }
          messages.push({ role: "user", content: task.prompt });

          const payload: Record<string, unknown> = {
            model: opts.model,
            messages,
            stream: true,
            stream_options: { include_usage: true },
            prompt_cache_key: cacheKey,
          };
          if (effort) payload.reasoning_effort = effort;
          if (typeof opts.maxTokens === "number") payload.max_tokens = opts.maxTokens;
          if (typeof opts.temperature === "number") payload.temperature = opts.temperature;

          const { signal: reqSignal, cleanup } = linkAbortSignals(
            masterController.signal,
            this.config.requestTimeoutMs,
          );

          let content = "";
          let reasoning = "";
          let ttftMs: number | null = null;
          let promptTokens = 0;
          let cachedTokens = 0;
          let completionTokens = 0;
          let reportedBatchSize: number | undefined;

          try {
            const resp = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
              method: "POST",
              headers: this.authHeaders({
                "Content-Type": "application/json",
                Accept: "text/event-stream",
                "x-cheepinfra-phase": "subagent",
                "x-cheepinfra-run-id": runId,
                "x-cheepinfra-batch-hint": String(batchSize),
                "x-cheepinfra-agent-index": indexStr,
                "x-cheepinfra-session-id": sessionId,
                "x-cheepinfra-cache-key": cacheKey,
              }),
              body: JSON.stringify(payload),
              signal: reqSignal,
            });

            reportedBatchSize = asOptionalPosInt(
              resp.headers.get("x-cheepinfra-batch-size") ?? undefined,
            );
            const hdrTtft = asOptionalFinite(
              resp.headers.get("x-cheepinfra-ttft-ms") ?? undefined,
            );
            if (hdrTtft !== undefined) ttftMs = hdrTtft;

            if (!resp.ok) {
              throw new Error(`HTTP ${resp.status}`);
            }

            const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
            if (contentType.includes("text/event-stream") && resp.body) {
              const reader = resp.body.getReader();
              const decoder = new TextDecoder();
              let buffer = "";
              let sawDone = false;

              const processLine = (rawLine: string): void => {
                const line = rawLine.trim();
                if (!line.startsWith("data:")) return;
                const dataStr = line.slice(5).trim();
                if (!dataStr) return;
                if (dataStr === "[DONE]") {
                  sawDone = true;
                  return;
                }
                let parsed: Record<string, unknown>;
                try {
                  parsed = asRecord(JSON.parse(dataStr));
                } catch {
                  return;
                }
                const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
                if (choices.length > 0) {
                  const delta = asRecord(asRecord(choices[0]).delta);
                  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
                    reasoning += delta.reasoning_content;
                  }
                  if (typeof delta.content === "string" && delta.content) {
                    if (ttftMs === null) ttftMs = Date.now() - workerStart;
                    content += delta.content;
                  }
                }
                const usage = asRecord(parsed.usage);
                if (Object.keys(usage).length > 0) {
                  const p = asOptionalFinite(usage.prompt_tokens);
                  const c = asOptionalFinite(usage.completion_tokens);
                  const details = asRecord(usage.prompt_tokens_details);
                  const cached = asOptionalFinite(details.cached_tokens);
                  if (p !== undefined) promptTokens = Math.floor(p);
                  if (c !== undefined) completionTokens = Math.floor(c);
                  if (cached !== undefined) cachedTokens = Math.floor(cached);
                }
              };

              while (!sawDone) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() ?? "";
                for (const l of lines) {
                  processLine(l);
                }
              }
              buffer += decoder.decode();
              if (buffer.trim()) {
                for (const l of buffer.split(/\r?\n/)) {
                  processLine(l);
                }
              }
            } else {
              const jsonBody = asRecord(await resp.json());
              const choices = Array.isArray(jsonBody.choices) ? jsonBody.choices : [];
              if (choices.length > 0) {
                const msg = asRecord(asRecord(choices[0]).message);
                if (typeof msg.reasoning_content === "string") reasoning = msg.reasoning_content;
                if (typeof msg.content === "string") {
                  content = msg.content;
                  if (ttftMs === null) ttftMs = Date.now() - workerStart;
                }
              }
              const usage = asRecord(jsonBody.usage);
              if (Object.keys(usage).length > 0) {
                const p = asOptionalFinite(usage.prompt_tokens);
                const c = asOptionalFinite(usage.completion_tokens);
                const details = asRecord(usage.prompt_tokens_details);
                const cached = asOptionalFinite(details.cached_tokens);
                if (p !== undefined) promptTokens = Math.floor(p);
                if (c !== undefined) completionTokens = Math.floor(c);
                if (cached !== undefined) cachedTokens = Math.floor(cached);
              }
            }

            const durationMs = Math.max(1, Date.now() - workerStart);
            const tokPerSec =
              completionTokens > 0
                ? Math.round((completionTokens / (durationMs / 1000)) * 10) / 10
                : null;
            completedCount += 1;
            opts.onProgress?.({
              phase: "swarm",
              completed: completedCount,
              total: batchSize,
              batchSize,
              message: `Completed ${completedCount}/${batchSize}: ${task.title}`,
            });

            return {
              id: task.id,
              title: task.title,
              status: "ok",
              content,
              reasoning,
              ttftMs,
              durationMs,
              promptTokens,
              cachedTokens,
              completionTokens,
              tokPerSec,
              ...(reportedBatchSize !== undefined ? { reportedBatchSize } : {}),
            };
          } catch (err) {
            const durationMs = Math.max(1, Date.now() - workerStart);
            const cancelled = isAbortError(err, opts.signal);
            completedCount += 1;
            opts.onProgress?.({
              phase: "swarm",
              completed: completedCount,
              total: batchSize,
              batchSize,
              message: cancelled
                ? `Cancelled ${task.title} (${completedCount}/${batchSize})`
                : `Failed ${task.title} (${completedCount}/${batchSize})`,
            });
            return {
              id: task.id,
              title: task.title,
              status: cancelled ? "cancelled" : "error",
              content,
              reasoning,
              error: err instanceof Error ? err.message : String(err),
              ttftMs,
              durationMs,
              promptTokens,
              cachedTokens,
              completionTokens,
              tokPerSec: null,
              ...(reportedBatchSize !== undefined ? { reportedBatchSize } : {}),
            };
          } finally {
            cleanup();
          }
        }),
      );

      const totalDurationMs = Math.max(1, Date.now() - runStartMs);
      const totalPromptTokens = results.reduce((acc, r) => acc + r.promptTokens, 0);
      const totalCachedTokens = results.reduce((acc, r) => acc + r.cachedTokens, 0);
      const totalCompletionTokens = results.reduce((acc, r) => acc + r.completionTokens, 0);
      const aggTokPerSec =
        totalCompletionTokens > 0
          ? Math.round((totalCompletionTokens / (totalDurationMs / 1000)) * 10) / 10
          : null;

      const runResult: SwarmRunResult = {
        runId,
        model: opts.model,
        ...(effort ? { effort } : {}),
        batchSize,
        cacheKey,
        durationMs: totalDurationMs,
        totalPromptTokens,
        totalCachedTokens,
        totalCompletionTokens,
        aggTokPerSec,
        results,
      };
      this.telemetry.recordSwarmRun(runResult);
      opts.onProgress?.({
        phase: "done",
        completed: batchSize,
        total: batchSize,
        batchSize,
        message: `Finished ${batchSize} parallel subagents`,
      });
      return runResult;
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}
