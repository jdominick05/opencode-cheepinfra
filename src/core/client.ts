import {
  AutoBatchOptimizer,
  packWaveSize,
  type AutoBatchObservation,
  type AutoBatchRecommendation,
} from "./auto-batch.js";
import {
  computeCanonicalMessagesPrefixFingerprint,
  computeIsolatedCacheKey,
  computePrefixCacheKey,
  createRunId,
  deduplicateTasks,
} from "./cache-key.js";
import {
  GlobalConcurrencyBudget,
  type ConcurrencyLease,
  type ConcurrencyReleaseReason,
} from "./concurrency-budget.js";
import {
  createExperimentSnapshot,
  formatTenantScopedProjectId,
  isValidReasoningEffort,
  type ExperimentConfigSnapshot,
  type ExperimentFallbackEvent,
  type UnsupportedControlNotice,
} from "./experiment.js";
import { computePrefixAmortization, extractSwarmEscalations } from "./hierarchy.js";
import type { ResearchTelemetryRecorder } from "./research-telemetry.js";
import {
  LIVE_PROGRESS_TICK_MS,
  buildLiveSwarmSnapshot,
  createLiveAutoBatchTracker,
  createLiveWorkerTrackers,
  resetLiveWorkerForRetry,
  transitionLiveWorker,
} from "./live-snapshot.js";
import {
  SWARM_PROTOCOL_VERSION,
  buildSwarmRequestHeaders,
  clampPinTtlS,
  computePrefixFingerprint,
  createSwarmId,
  mergeSwarmStreamMeta,
  parseCheepInfraStreamMeta,
  parseSwarmResponseHeaders,
} from "./protocol.js";
import {
  asRecord,
  computeJitteredBackoffMs,
  isAbortError,
  linkAbortSignals,
  parseRetryAfterMs,
  sleep,
  stepDownWaveSize,
} from "./retry.js";
import { computeWaveBarrierMetrics, runMultiTurnSwarmWaves } from "./scheduler.js";
import { SseStreamInspector, extractUsage, hasFirstTokenPayload } from "./sse.js";
import { TelemetryTracker, computeUsageCostBreakdown } from "./telemetry.js";
import type {
  CacheStatus,
  ChatMessage,
  ChatToolDefinition,
  CheepInfraPluginConfig,
  CheepInfraStreamMeta,
  ModelLoadState,
  ModelLoadStatus,
  ModelModalityDetail,
  ModelPrefixCacheInfo,
  ModelPricing,
  NormalizedModel,
  PrefixBarrierMode,
  SwarmRunOptions,
  SwarmRunResult,
  SwarmTaskResult,
  SwarmWaveRunOptions,
  SwarmWaveRunResult,
} from "./types.js";

export { parseRetryAfterMs };

const VALID_LOAD_STATES = new Set<ModelLoadState>(["ready", "unloaded", "loading", "error"]);
const RETRYABLE_HTTP_STATUSES = new Set<number>([429, 502, 503, 504]);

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
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function roundPer1M(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parseModalityString(raw: unknown): { input: string[]; output: string[] } {
  if (typeof raw !== "string" || !raw.trim()) return { input: [], output: [] };
  const [left, right] = raw.toLowerCase().split("->");
  const splitSide = (side?: string): string[] =>
    side
      ? side
          .split(/[+,/\s]+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
  return {
    input: splitSide(left),
    output: splitSide(right),
  };
}

function parseModalityDetails(
  raw: unknown,
): { modalities: string[]; details?: Record<string, ModelModalityDetail> } {
  const obj = asRecord(raw);
  const keys = Object.keys(obj);
  if (keys.length === 0) return { modalities: [] };

  const modalities: string[] = [];
  const details: Record<string, ModelModalityDetail> = {};

  for (const rawKey of keys) {
    const val = obj[rawKey];
    if (val === false || val === null || val === undefined) continue;
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    modalities.push(key);

    if (typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const rawEnc =
        rec.encoding ?? rec.encodings ?? rec.supported_encodings ?? rec.formats;
      const encoding =
        typeof rawEnc === "string"
          ? [rawEnc.trim().toLowerCase()].filter(Boolean)
          : asStringArray(rawEnc);
      details[key] = encoding.length > 0 ? { encoding } : {};
    } else if (typeof val === "string" && val.trim()) {
      details[key] = { encoding: [val.trim().toLowerCase()] };
    } else {
      details[key] = {};
    }
  }

  return {
    modalities,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

function dedupeModalities(lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      const lower = item.trim().toLowerCase();
      if (lower && !seen.has(lower)) {
        seen.add(lower);
        out.push(lower);
      }
    }
  }
  return out.length > 0 ? out : ["text"];
}

function parsePricing(
  entry: Record<string, unknown>,
  ext: Record<string, unknown>,
): ModelPricing | undefined {
  // 1. Explicit per-1M pricing block (cheepinfra.pricing_per_1m or entry.pricing_per_1m)
  const per1M = asRecord(ext.pricing_per_1m ?? entry.pricing_per_1m);
  if (Object.keys(per1M).length > 0) {
    const input = asOptionalFinite(per1M.input ?? per1M.prompt);
    const output = asOptionalFinite(per1M.output ?? per1M.completion);
    if (input !== undefined && output !== undefined) {
      const cacheRead = asOptionalFinite(
        per1M.cache_read ?? per1M.input_cache_read ?? per1M.cached_input,
      );
      const cacheWrite = asOptionalFinite(
        per1M.cache_write ?? per1M.input_cache_write,
      );
      return {
        inputPer1M: roundPer1M(input),
        outputPer1M: roundPer1M(output),
        ...(cacheRead !== undefined ? { cacheReadPer1M: roundPer1M(cacheRead) } : {}),
        ...(cacheWrite !== undefined ? { cacheWritePer1M: roundPer1M(cacheWrite) } : {}),
      };
    }
  }

  // 2. OpenRouter Schema v2.4 pricing (USD per single token, usually numeric strings)
  const rawPricing = asRecord(entry.pricing ?? ext.pricing);
  if (Object.keys(rawPricing).length > 0) {
    const promptPerTok = asOptionalFinite(rawPricing.prompt ?? rawPricing.input);
    const completionPerTok = asOptionalFinite(rawPricing.completion ?? rawPricing.output);
    if (promptPerTok !== undefined && completionPerTok !== undefined) {
      const cacheReadPerTok = asOptionalFinite(
        rawPricing.input_cache_read ?? rawPricing.prompt_cache_read ?? rawPricing.cached_prompt,
      );
      const cacheWritePerTok = asOptionalFinite(
        rawPricing.input_cache_write ?? rawPricing.prompt_cache_write,
      );
      return {
        inputPer1M: roundPer1M(promptPerTok * 1_000_000),
        outputPer1M: roundPer1M(completionPerTok * 1_000_000),
        ...(cacheReadPerTok !== undefined
          ? { cacheReadPer1M: roundPer1M(cacheReadPerTok * 1_000_000) }
          : {}),
        ...(cacheWritePerTok !== undefined
          ? { cacheWritePer1M: roundPer1M(cacheWritePerTok * 1_000_000) }
          : {}),
      };
    }
  }

  return undefined;
}

export function normalizeModel(rawEntry: unknown): NormalizedModel | null {
  const entry = asRecord(rawEntry);
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!id) return null;

  const ext = asRecord(entry.cheepinfra);
  const swarmExt = asRecord(ext.swarm ?? entry.swarm);
  const arch = asRecord(entry.architecture);
  const topProvider = asRecord(entry.top_provider);

  const displayName =
    (typeof ext.display_name === "string" && ext.display_name.trim()) ||
    (typeof entry.display_name === "string" && entry.display_name.trim()) ||
    (typeof entry.name === "string" && entry.name.trim()) ||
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
    asOptionalPosInt(
      ext.context_window ??
        ext.context_length ??
        entry.context_length ??
        topProvider.context_length ??
        entry.context_window,
    ) ?? 131072;

  const maxOutputTokens =
    asOptionalPosInt(
      ext.max_output_tokens ??
        ext.max_completion_tokens ??
        entry.max_output_tokens ??
        topProvider.max_completion_tokens ??
        entry.max_completion_tokens,
    ) ?? 16384;

  const archModality = parseModalityString(arch.modality);
  const detailsParsed = parseModalityDetails(
    entry.input_modalities_details ?? ext.input_modalities_details ?? arch.input_modalities_details,
  );
  const declaredInputMods = [
    asStringArray(ext.input_modalities),
    asStringArray(entry.input_modalities),
    asStringArray(arch.input_modalities),
    archModality.input,
  ];
  const hasDeclaredInput = declaredInputMods.some((arr) => arr.length > 0);
  const inputModalities = hasDeclaredInput
    ? dedupeModalities([...declaredInputMods, detailsParsed.modalities])
    : detailsParsed.modalities.length > 0
      ? dedupeModalities([["text"], detailsParsed.modalities])
      : ["text"];

  const explicitOutputMods = [
    asStringArray(ext.output_modalities),
    asStringArray(entry.output_modalities),
    asStringArray(arch.output_modalities),
    archModality.output,
  ];
  const hasExplicitOutput = explicitOutputMods.some((arr) => arr.length > 0);
  const outputModalities = hasExplicitOutput ? dedupeModalities(explicitOutputMods) : ["text"];

  const pricing = parsePricing(entry, ext);

  const maxParallelAgents =
    asOptionalPosInt(swarmExt.max_parallel_agents ?? swarmExt.maxParallelAgents) ?? 8;
  const optimalRaw = asPositiveIntArray(
    swarmExt.optimal_batch_sizes ?? swarmExt.optimalBatchSizes,
  );
  const optimalBatchSizes =
    optimalRaw.length > 0
      ? optimalRaw
      : [1, 4, 8, 16, 32].filter((b) => b <= maxParallelAgents);
  const recommendedBatchSize = asOptionalPosInt(
    swarmExt.recommended_batch_size ?? swarmExt.recommendedBatchSize,
  );

  const supportsToolCalls =
    typeof ext.supports_tool_calls === "boolean"
      ? ext.supports_tool_calls
      : typeof entry.supports_tool_calls === "boolean"
        ? entry.supports_tool_calls
        : true;

  const supportsParallelToolCalls =
    typeof ext.supports_parallel_tool_calls === "boolean"
      ? ext.supports_parallel_tool_calls
      : typeof entry.supports_parallel_tool_calls === "boolean"
        ? entry.supports_parallel_tool_calls
        : true;

  const supportsPrefixCache =
    typeof ext.supports_prefix_cache === "boolean"
      ? ext.supports_prefix_cache
      : typeof entry.supports_prefix_cache === "boolean"
        ? entry.supports_prefix_cache
        : true;

  const supportsReasoningContent =
    typeof swarmExt.supports_reasoning_content === "boolean"
      ? swarmExt.supports_reasoning_content
      : true;

  const supportsStragglerBoost =
    typeof swarmExt.supports_straggler_boost === "boolean"
      ? swarmExt.supports_straggler_boost
      : typeof swarmExt.supportsStragglerBoost === "boolean"
        ? swarmExt.supportsStragglerBoost
        : undefined;

  const supportsSwarmRelease =
    typeof swarmExt.supports_swarm_release === "boolean"
      ? swarmExt.supports_swarm_release
      : typeof swarmExt.supportsSwarmRelease === "boolean"
        ? swarmExt.supportsSwarmRelease
        : undefined;

  const rawProtocolVersion = ext.protocol_version ?? entry.protocol_version;
  const protocolVersion =
    typeof rawProtocolVersion === "string" && rawProtocolVersion.trim()
      ? rawProtocolVersion.trim()
      : undefined;

  const prefixCacheExt = asRecord(ext.prefix_cache ?? entry.prefix_cache);
  let prefixCache: ModelPrefixCacheInfo | undefined;
  if (Object.keys(prefixCacheExt).length > 0) {
    const pageSizeTokens = asOptionalPosInt(
      prefixCacheExt.page_size_tokens ?? prefixCacheExt.pageSizeTokens,
    );
    const minPrefixTokens = asOptionalPosInt(
      prefixCacheExt.min_prefix_tokens ?? prefixCacheExt.minPrefixTokens,
    );
    const maxPinTtlS = asOptionalFinite(
      prefixCacheExt.max_pin_ttl_s ?? prefixCacheExt.maxPinTtlS,
    );
    const coalesceWindowMs = asOptionalFinite(
      prefixCacheExt.coalesce_window_ms ?? prefixCacheExt.coalesceWindowMs,
    );
    prefixCache = {
      ...(pageSizeTokens !== undefined ? { pageSizeTokens } : {}),
      ...(minPrefixTokens !== undefined ? { minPrefixTokens } : {}),
      ...(maxPinTtlS !== undefined ? { maxPinTtlS: Math.floor(maxPinTtlS) } : {}),
      supportsSingleFlight:
        typeof prefixCacheExt.supports_single_flight === "boolean"
          ? prefixCacheExt.supports_single_flight
          : typeof prefixCacheExt.supportsSingleFlight === "boolean"
            ? prefixCacheExt.supportsSingleFlight
            : false,
      ...(coalesceWindowMs !== undefined ? { coalesceWindowMs } : {}),
      supportsPrefixWarm:
        typeof prefixCacheExt.supports_prefix_warm === "boolean"
          ? prefixCacheExt.supports_prefix_warm
          : typeof prefixCacheExt.supportsPrefixWarm === "boolean"
            ? prefixCacheExt.supportsPrefixWarm
            : false,
      supportsBoundaryMarker:
        typeof prefixCacheExt.supports_boundary_marker === "boolean"
          ? prefixCacheExt.supports_boundary_marker
          : typeof prefixCacheExt.supportsBoundaryMarker === "boolean"
            ? prefixCacheExt.supportsBoundaryMarker
            : false,
    };
  }

  return {
    id,
    displayName,
    status,
    ...(protocolVersion ? { protocolVersion } : {}),
    effortLevels,
    defaultEffort,
    contextWindow,
    maxOutputTokens,
    inputModalities,
    outputModalities,
    ...(detailsParsed.details ? { inputModalitiesDetails: detailsParsed.details } : {}),
    ...(pricing ? { pricing } : {}),
    supportsToolCalls,
    supportsParallelToolCalls,
    supportsPrefixCache,
    ...(prefixCache ? { prefixCache } : {}),
    swarm: {
      enabled:
        typeof swarmExt.enabled === "boolean"
          ? swarmExt.enabled
          : maxParallelAgents >= 2,
      maxParallelAgents,
      optimalBatchSizes: optimalBatchSizes.length > 0 ? optimalBatchSizes : [1],
      ...(recommendedBatchSize !== undefined ? { recommendedBatchSize } : {}),
      supportsReasoningContent,
      ...(supportsStragglerBoost !== undefined ? { supportsStragglerBoost } : {}),
      ...(supportsSwarmRelease !== undefined ? { supportsSwarmRelease } : {}),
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

function cloneModel(m: NormalizedModel): NormalizedModel {
  const clonedDetails = m.inputModalitiesDetails
    ? Object.fromEntries(
        Object.entries(m.inputModalitiesDetails).map(([k, v]) => [
          k,
          v.encoding ? { encoding: [...v.encoding] } : {},
        ]),
      )
    : undefined;

  return {
    ...m,
    effortLevels: [...m.effortLevels],
    inputModalities: [...m.inputModalities],
    outputModalities: [...m.outputModalities],
    ...(clonedDetails ? { inputModalitiesDetails: clonedDetails } : {}),
    ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
    ...(m.prefixCache ? { prefixCache: { ...m.prefixCache } } : {}),
    swarm: {
      ...m.swarm,
      optimalBatchSizes: [...m.swarm.optimalBatchSizes],
    },
  };
}

interface PendingSwarmTask {
  task: {
    id: string;
    title: string;
    prompt: string;
    initialMessages?: ChatMessage[];
  };
  originalIndex: number;
  attempts: number;
}

type WaveWorkerOutcome =
  | {
      kind: "done";
      originalIndex: number;
      result: SwarmTaskResult;
      recommendedBatch?: number;
    }
  | {
      kind: "retry";
      entry: PendingSwarmTask;
      status: number;
      retryAfterMs?: number;
      recommendedBatch?: number;
      isSeedStripRetry?: boolean;
    };

export interface WarmPrefixOptions {
  model: string;
  cacheKey: string;
  prefixHash: string;
  prefixBytes: number;
  prefix: string;
  messages?: ChatMessage[];
  tools?: ChatToolDefinition[];
  swarmId?: string;
  sessionId?: string;
  pinTtlS?: number;
  signal?: AbortSignal;
}

export interface WarmPrefixResult {
  ok: boolean;
  status?: number;
  affinityToken?: string;
  promptTokens?: number;
  pageAlignedTokens?: number;
  prefixAlignedTokens?: number;
  cacheStatus?: CacheStatus;
  pinTtlS?: number;
}

export interface CompleteSwarmOptions {
  reason?: "completed" | "cancelled" | "idle" | "cleanup" | "error";
  cacheKeys?: string[];
  prefixHashes?: string[];
  model?: string;
  sessionId?: string;
  supportsSwarmRelease?: boolean;
}

export class CheepInfraClient {
  readonly config: CheepInfraPluginConfig;
  private readonly telemetry: TelemetryTracker;
  private readonly fetchImpl: typeof fetch;
  private cachedModels: NormalizedModel[] = [];
  private cachedAtMs = 0;
  private readonly inflightLoads = new Map<string, Promise<ModelLoadStatus>>();
  private readonly recommendedBatchByModel = new Map<string, number>();
  private readonly affinityTokens = new Map<string, string>();
  private readonly autoBatch = new AutoBatchOptimizer();
  private readonly concurrencyBudget: GlobalConcurrencyBudget;
  private readonly baseGlobalCap: number;
  private readonly basePerModelCaps: Record<string, number>;
  private readonly baseAutoBatchEnabled: boolean;
  private researchTelemetry?: ResearchTelemetryRecorder;
  private unsubscribeBudgetListener?: () => void;
  private experimentSnapshot?: ExperimentConfigSnapshot;
  private readonly unsupportedControls: UnsupportedControlNotice[] = [];
  private readonly unsupportedControlKeys = new Set<string>();
  private readonly fallbackEvents: ExperimentFallbackEvent[] = [];
  private experimentalAutoBatchTps: boolean;
  private prefixWarmUnsupported = false;
  private swarmReleaseUnsupported = false;

  constructor(
    config: CheepInfraPluginConfig,
    telemetry: TelemetryTracker = new TelemetryTracker(),
    fetchImpl: typeof fetch = fetch,
  ) {
    this.config = config;
    this.telemetry = telemetry;
    this.fetchImpl = fetchImpl;
    this.baseGlobalCap = config.globalMaxActiveSequences;
    this.basePerModelCaps = { ...(config.perModelMaxActiveSequences ?? {}) };
    this.baseAutoBatchEnabled = Boolean(config.experimentalAutoBatchTps);
    this.concurrencyBudget = new GlobalConcurrencyBudget(
      config.globalMaxActiveSequences,
      config.perModelMaxActiveSequences,
    );
    this.experimentalAutoBatchTps = this.baseAutoBatchEnabled;
    if (config.experiment) {
      this.setExperimentSnapshot(createExperimentSnapshot(config.experiment));
    }
    this.telemetry.attachConcurrencyBudget?.(this.concurrencyBudget);
  }

  private restoreBaseControls(): void {
    this.experimentSnapshot = undefined;
    this.experimentalAutoBatchTps = this.baseAutoBatchEnabled;
    this.concurrencyBudget.clearModelMaxActiveSequences();
    this.concurrencyBudget.setMaxActiveSequences(this.baseGlobalCap);
    for (const [modelId, cap] of Object.entries(this.basePerModelCaps)) {
      this.concurrencyBudget.setModelMaxActiveSequences(modelId, cap);
    }
  }

  attachResearchTelemetry(recorder: ResearchTelemetryRecorder): () => void {
    this.detachResearchTelemetry();
    this.researchTelemetry = recorder;
    recorder.setBudgetSnapshotProvider(() => this.concurrencyBudget.snapshot());
    this.unsubscribeBudgetListener = this.concurrencyBudget.subscribe((event) => {
      recorder.recordBudgetTransition(event);
    });
    return () => this.detachResearchTelemetry();
  }

  detachResearchTelemetry(): void {
    if (this.unsubscribeBudgetListener) {
      this.unsubscribeBudgetListener();
      this.unsubscribeBudgetListener = undefined;
    }
    this.researchTelemetry = undefined;
  }

  setExperimentSnapshot(snapshot: ExperimentConfigSnapshot | undefined): void {
    this.restoreBaseControls();
    this.experimentSnapshot = snapshot;
    if (!snapshot) return;
    if (snapshot.config.fixedGlobalConcurrencyCap !== undefined) {
      this.concurrencyBudget.setMaxActiveSequences(snapshot.config.fixedGlobalConcurrencyCap);
    }
    if (snapshot.config.perModelConcurrencyCaps) {
      for (const [modelId, cap] of Object.entries(snapshot.config.perModelConcurrencyCaps)) {
        this.concurrencyBudget.setModelMaxActiveSequences(modelId, cap);
      }
    }
    if (snapshot.config.adaptiveBatching === false) {
      this.experimentalAutoBatchTps = false;
    }
  }

  getExperimentSnapshot(): ExperimentConfigSnapshot | undefined {
    return this.experimentSnapshot;
  }

  recordUnsupportedControl(notice: UnsupportedControlNotice): void {
    const key = `${notice.control}::${notice.reason}`;
    if (!this.unsupportedControlKeys.has(key)) {
      this.unsupportedControlKeys.add(key);
      this.unsupportedControls.push({ ...notice });
    }
    this.researchTelemetry?.recordUnsupportedControl(notice);
  }

  recordFallback(event: {
    kind: string;
    detail: string;
    from?: unknown;
    to?: unknown;
  }): void {
    const full: ExperimentFallbackEvent = {
      tsIso: new Date().toISOString(),
      elapsedMs: 0,
      kind: event.kind,
      detail: event.detail,
      ...(event.from !== undefined ? { from: event.from } : {}),
      ...(event.to !== undefined ? { to: event.to } : {}),
    };
    this.fallbackEvents.push(full);
    this.researchTelemetry?.recordFallback(full);
  }

  getUnsupportedControls(): UnsupportedControlNotice[] {
    return this.unsupportedControls.map((n) => ({ ...n }));
  }

  getFallbackEvents(): ExperimentFallbackEvent[] {
    return this.fallbackEvents.map((e) => ({ ...e }));
  }

  /**
   * Fully resets client runtime state (caches, affinity tokens, auto-batch
   * history, recommended batches, unsupported-endpoint flags, concurrency
   * budget, telemetry, and research telemetry) for zero cross-run bleed-through.
   */
  reset(opts?: { keepModels?: boolean }): void {
    if (!opts?.keepModels) {
      this.cachedModels = [];
      this.cachedAtMs = 0;
    }
    this.inflightLoads.clear();
    this.recommendedBatchByModel.clear();
    this.affinityTokens.clear();
    this.autoBatch.clear();
    this.prefixWarmUnsupported = false;
    this.swarmReleaseUnsupported = false;
    this.unsupportedControls.length = 0;
    this.unsupportedControlKeys.clear();
    this.fallbackEvents.length = 0;
    this.restoreBaseControls();
    this.concurrencyBudget.reset();
    this.telemetry.reset();
    this.researchTelemetry?.reset();
  }

  getConcurrencyBudget(): GlobalConcurrencyBudget {
    return this.concurrencyBudget;
  }

  isExperimentalAutoBatchTpsEnabled(): boolean {
    return this.experimentalAutoBatchTps;
  }

  setExperimentalAutoBatchTps(enabled: boolean): void {
    this.experimentalAutoBatchTps = Boolean(enabled);
  }

  getAutoBatchRecommendation(modelId: string): AutoBatchRecommendation {
    const id = modelId.trim();
    const modelMeta = this.cachedModels.find((m) => m.id === id);
    const expCfg = this.experimentSnapshot?.config ?? this.config.experiment;
    return this.autoBatch.recommend({
      modelId: id,
      modelMeta,
      liveRecommendedBatch: this.getRecommendedBatch(id),
      maxSwarmAgentsCap: this.config.maxSwarmAgentsCap,
      objective: this.config.experimentalAutoBatchObjective,
      ...(expCfg?.avoidDeadZoneBuckets
        ? { avoidDeadZoneBuckets: expCfg.avoidDeadZoneBuckets }
        : {}),
    });
  }

  recordAutoBatchObservation(obs: AutoBatchObservation): void {
    this.autoBatch.recordObservation(obs);
  }

  observeAffinityToken(scopeKey: string, token: string): void {
    const key = scopeKey.trim();
    const val = token.trim();
    if (!key || !val) return;
    this.affinityTokens.set(key, val);
  }

  getAffinityToken(scopeKey: string): string | undefined {
    const key = scopeKey.trim();
    if (!key) return undefined;
    return this.affinityTokens.get(key);
  }

  observeRecommendedBatch(modelId: string, batchSize: number): void {
    const id = modelId.trim();
    if (!id || !Number.isFinite(batchSize) || batchSize < 1) return;
    this.recommendedBatchByModel.set(id, Math.floor(batchSize));
  }

  getRecommendedBatch(modelId: string): number | undefined {
    return this.recommendedBatchByModel.get(modelId.trim());
  }

  getCachedModels(): NormalizedModel[] {
    return this.cachedModels.map(cloneModel);
  }

  getCachedModel(modelId: string): NormalizedModel | undefined {
    const found = this.cachedModels.find((m) => m.id === modelId);
    return found ? cloneModel(found) : undefined;
  }

  isPrefixWarmUnsupported(): boolean {
    return this.prefixWarmUnsupported;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.config.sendExtensionHeaders) {
      headers["x-cheepinfra-client"] = "opencode-plugin";
      headers["x-cheepinfra-protocol"] = SWARM_PROTOCOL_VERSION;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  async warmPrefix(opts: WarmPrefixOptions): Promise<WarmPrefixResult> {
    if (!this.config.sendExtensionHeaders || this.prefixWarmUnsupported) {
      return { ok: false };
    }
    const { signal, cleanup } = linkAbortSignals(opts.signal, this.config.warmTimeoutMs);
    try {
      const extHeaders = buildSwarmRequestHeaders({
        sendExtensionHeaders: this.config.sendExtensionHeaders,
        swarmId: opts.swarmId,
        sessionId: opts.sessionId,
        cacheKey: opts.cacheKey,
        prefixHash: opts.prefixHash,
        prefixBytes: opts.prefixBytes,
        pinTtlS: opts.pinTtlS,
      });
      const resp = await this.fetchImpl(`${this.config.baseUrl}/prefix/warm`, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          Accept: "application/json",
          ...extHeaders,
        }),
        body: JSON.stringify({
          model: opts.model,
          prompt_cache_key: opts.cacheKey,
          prefix_hash: opts.prefixHash,
          prefix_bytes: opts.prefixBytes,
          messages:
            opts.messages && opts.messages.length > 0
              ? opts.messages
              : opts.prefix
                ? [{ role: "system", content: opts.prefix }]
                : [],
          ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
          ...(opts.pinTtlS !== undefined ? { pin_ttl_s: opts.pinTtlS } : {}),
          ...(opts.swarmId ? { swarm_id: opts.swarmId } : {}),
        }),
        signal,
      });
      if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        this.prefixWarmUnsupported = true;
        await resp.body?.cancel().catch(() => undefined);
        return { ok: false, status: resp.status };
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        return { ok: false, status: resp.status };
      }
      const parsedHeaders = parseSwarmResponseHeaders(resp.headers);
      const body = asRecord(await resp.json().catch(() => ({})));
      const rawToken =
        typeof body.affinity_token === "string" && body.affinity_token.trim()
          ? body.affinity_token.trim()
          : parsedHeaders.affinityToken;
      const promptTokens = asOptionalPosInt(body.prompt_tokens ?? body.promptTokens);
      const pageAlignedTokens = asOptionalPosInt(
        body.page_aligned_tokens ?? body.pageAlignedTokens,
      );
      const prefixAlignedTokens =
        pageAlignedTokens ?? parsedHeaders.prefixAlignedTokens;
      const pinTtlS = asOptionalFinite(body.pin_ttl_s ?? body.pinTtlS) ?? parsedHeaders.pinGrantedS;
      const modelMeta = this.cachedModels.find((m) => m.id === opts.model);
      this.telemetry.recordPrefixWarm({
        modelId: opts.model,
        ...(modelMeta?.pricing ? { pricing: modelMeta.pricing } : {}),
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(parsedHeaders.cacheStatus !== undefined
          ? { cacheStatus: parsedHeaders.cacheStatus }
          : {}),
        ...(pinTtlS !== undefined ? { pinGrantedS: pinTtlS } : {}),
        ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
      });
      return {
        ok: true,
        status: resp.status,
        ...(rawToken ? { affinityToken: rawToken } : {}),
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(pageAlignedTokens !== undefined ? { pageAlignedTokens } : {}),
        ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
        ...(parsedHeaders.cacheStatus !== undefined
          ? { cacheStatus: parsedHeaders.cacheStatus }
          : {}),
        ...(pinTtlS !== undefined ? { pinTtlS } : {}),
      };
    } catch {
      return { ok: false };
    } finally {
      cleanup();
    }
  }

  async completeSwarm(swarmId: string, opts?: CompleteSwarmOptions): Promise<boolean> {
    const id = swarmId.trim();
    if (!id) return false;

    const swarmScopeKey = opts?.model ? `${opts.model}\0${id}` : undefined;
    const sessionScopeKey =
      opts?.model && opts?.sessionId ? `${opts.model}\0${opts.sessionId}` : undefined;
    const knownAffinity =
      (swarmScopeKey ? this.affinityTokens.get(swarmScopeKey) : undefined) ??
      (sessionScopeKey ? this.affinityTokens.get(sessionScopeKey) : undefined);

    if (swarmScopeKey) {
      this.affinityTokens.delete(swarmScopeKey);
    }
    if (sessionScopeKey && (opts?.reason === "idle" || opts?.reason === "cleanup")) {
      this.affinityTokens.delete(sessionScopeKey);
    }

    if (!this.config.sendExtensionHeaders) return false;
    if (this.swarmReleaseUnsupported) return false;
    if (opts?.supportsSwarmRelease === false) return false;
    if (opts?.model) {
      const modelMeta = this.cachedModels.find((m) => m.id === opts.model);
      if (modelMeta?.swarm.supportsSwarmRelease === false) return false;
    }

    const { signal, cleanup } = linkAbortSignals(undefined, this.config.releaseTimeoutMs);
    try {
      const extHeaders = buildSwarmRequestHeaders({
        sendExtensionHeaders: this.config.sendExtensionHeaders,
        swarmId: id,
        sessionId: opts?.sessionId,
        affinityToken: knownAffinity,
      });
      const resp = await this.fetchImpl(
        `${this.config.baseUrl}/swarms/${encodeURIComponent(id)}/complete`,
        {
          method: "POST",
          headers: this.authHeaders({
            "Content-Type": "application/json",
            Accept: "application/json",
            ...extHeaders,
          }),
          body: JSON.stringify({
            swarm_id: id,
            reason: opts?.reason ?? "completed",
            ...(opts?.cacheKeys && opts.cacheKeys.length > 0 ? { cache_keys: opts.cacheKeys } : {}),
            ...(opts?.prefixHashes && opts.prefixHashes.length > 0
              ? { prefix_hashes: opts.prefixHashes }
              : {}),
          }),
          signal,
        },
      );
      if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        this.swarmReleaseUnsupported = true;
        await resp.body?.cancel().catch(() => undefined);
        return false;
      }
      await resp.body?.cancel().catch(() => undefined);
      return resp.ok;
    } catch {
      return false;
    } finally {
      cleanup();
    }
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
      if (opts?.force) {
        this.prefixWarmUnsupported = false;
        this.swarmReleaseUnsupported = false;
      }
      for (const m of normalized) {
        if (m.swarm.recommendedBatchSize !== undefined) {
          this.observeRecommendedBatch(m.id, m.swarm.recommendedBatchSize);
        }
        const enforceDiscovered =
          this.experimentSnapshot?.config.enforceDiscoveredModelCaps ??
          this.config.enforceDiscoveredModelCaps ??
          false;
        if (enforceDiscovered && m.swarm.maxParallelAgents >= 1) {
          const explicitCap =
            this.experimentSnapshot?.config.perModelConcurrencyCaps?.[m.id] ??
            this.config.perModelMaxActiveSequences?.[m.id];
          const effectiveModelCap =
            explicitCap !== undefined
              ? Math.min(explicitCap, m.swarm.maxParallelAgents)
              : m.swarm.maxParallelAgents;
          this.concurrencyBudget.setModelMaxActiveSequences(m.id, effectiveModelCap);
        }
      }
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
    const expCfg = this.experimentSnapshot?.config ?? this.config.experiment;
    const cacheSharing = expCfg?.cacheControls?.cacheSharing !== false;
    const cachePinning = expCfg?.cacheControls?.cachePinning !== false;
    const barrierOverride = expCfg?.cacheControls?.prefixBarrier ?? "auto";
    const adaptiveBatching = expCfg?.adaptiveBatching !== false;
    const configuredSeed =
      typeof opts.seed === "number" && Number.isFinite(opts.seed)
        ? Math.floor(opts.seed)
        : typeof expCfg?.seed === "number" && Number.isFinite(expCfg.seed)
          ? Math.floor(expCfg.seed)
          : undefined;
    const effectiveMaxTokens = opts.maxTokens ?? expCfg?.maxOutputTokens;
    const effectiveTemperature = opts.temperature ?? expCfg?.temperature;
    const scopedProjectId = formatTenantScopedProjectId(
      this.config.providerId,
      expCfg?.tenantId,
      expCfg?.experimentId,
    );

    // Never truncate submitted tasks by concurrency or physical batch capacity!
    const tasks = deduplicateTasks(opts.tasks);
    if (tasks.length === 0) {
      throw new Error("cheepinfra swarm requires at least one task with a non-empty prompt.");
    }

    const batchSize = tasks.length;
    this.researchTelemetry?.recordRequestedConcurrency(batchSize);
    const resolvedDepth =
      opts.hierarchyDepth !== undefined
        ? opts.hierarchyDepth
        : opts.role === "solo"
          ? 0
          : 1;
    if (opts.role === "solo" && resolvedDepth === 0 && batchSize === 1) {
      // Solo sequential calls keep observedTreatment === "single_agent" strictly for single-task depth-0 runs.
    } else if (opts.role === "verifier") {
      // Verifier passes must never promote flat_swarm to hierarchical_delegation.
      if (resolvedDepth >= 2) {
        this.researchTelemetry?.recordHierarchicalDelegationObserved();
      }
    } else {
      this.researchTelemetry?.recordSwarmRunObserved(resolvedDepth);
    }
    const effort = (
      expCfg?.reasoningEffort ??
      opts.effort ??
      this.config.defaultEffort ??
      modelMeta?.defaultEffort
    )?.toLowerCase();
    if (expCfg?.strictReasoningEffort === true && !isValidReasoningEffort(effort)) {
      throw new Error(
        `strictReasoningEffort=true requires a valid pinned reasoning_effort (low|medium|high|xhigh) on every /chat/completions dispatch (resolved: ${effort ?? "undefined"}).`,
      );
    }
    const effectiveLcpTokens = opts.lcpTokens ?? expCfg?.lcpTokens;
    const effectivePageSizeTokens = opts.pageSizeTokens ?? expCfg?.pageSizeTokens;
    const effectiveSlidingWindowTokens = opts.slidingWindowTokens ?? expCfg?.slidingWindowTokens;
    const sessionId = opts.sessionId ?? runId;
    const swarmId = opts.swarmId ?? createSwarmId();
    const cacheKey = cacheSharing
      ? opts.cacheKey ??
        computePrefixCacheKey(scopedProjectId, sessionId, opts.sharedContext)
      : computeIsolatedCacheKey({
          experimentId: expCfg?.experimentId,
          runId,
          workerId: "cohort_disabled",
        });
    const swarmScopeKey = `${opts.model}\0${swarmId}`;
    const sessionScopeKey = `${opts.model}\0${sessionId}`;
    let activeAffinityToken = cacheSharing
      ? opts.affinityToken ??
        this.getAffinityToken(swarmScopeKey) ??
        this.getAffinityToken(sessionScopeKey)
      : undefined;
    const recordAffinity = (token: string | undefined) => {
      if (!token || !cacheSharing) return;
      activeAffinityToken = token;
      this.observeAffinityToken(swarmScopeKey, token);
      if (opts.sessionId) {
        this.observeAffinityToken(sessionScopeKey, token);
      }
    };
    if (opts.affinityToken && cacheSharing) {
      recordAffinity(opts.affinityToken);
    }
    const requestedPinTtlS = cachePinning
      ? opts.pinTtlS ?? this.config.defaultSwarmPinTtlS
      : 0;
    const pinTtlS = cachePinning
      ? clampPinTtlS(requestedPinTtlS, modelMeta?.prefixCache?.maxPinTtlS)
      : 0;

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

    const masterController = new AbortController();
    const runState = opts.runState;
    const onParentAbort = () => masterController.abort(opts.signal?.reason);
    const onRunStateAbort = () => masterController.abort(runState?.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        masterController.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    if (runState?.signal) {
      if (runState.signal.aborted) {
        masterController.abort(runState.signal.reason);
      } else {
        runState.signal.addEventListener("abort", onRunStateAbort, { once: true });
      }
    }
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const remainingDeadlineMs =
      runState?.deadlineAtMs !== undefined
        ? runState.deadlineAtMs - Date.now()
        : expCfg?.deadlineMs && expCfg.deadlineMs > 0
          ? expCfg.deadlineMs
          : undefined;
    if (remainingDeadlineMs !== undefined) {
      if (remainingDeadlineMs <= 0) {
        if (!masterController.signal.aborted) {
          this.recordFallback({
            kind: "experiment_deadline_exceeded",
            detail: `Experiment deadline already elapsed before dispatch.`,
          });
          masterController.abort(new DOMException("experiment_deadline_exceeded", "TimeoutError"));
        }
      } else {
        deadlineTimer = setTimeout(() => {
          if (!masterController.signal.aborted) {
            this.recordFallback({
              kind: "experiment_deadline_exceeded",
              detail: `Experiment deadline of ${remainingDeadlineMs}ms elapsed.`,
            });
            masterController.abort(new DOMException("experiment_deadline_exceeded", "TimeoutError"));
          }
        }, Math.max(1, remainingDeadlineMs));
        deadlineTimer.unref?.();
      }
    }
    let localSeedRejected = false;
    let localSeedUnconfirmed = false;
    let localPromptTokens = 0;
    let localCompletionTokens = 0;
    let tokenBudgetExceeded = Boolean(runState?.budgetExceededReason);
    if (tokenBudgetExceeded && !masterController.signal.aborted) {
      masterController.abort(new DOMException(runState!.budgetExceededReason!, "AbortError"));
    }
    const maxPromptBudget = expCfg?.maxPromptTokensBudget;
    const maxTotalBudget = expCfg?.maxTotalTokensBudget;
    const isSeedRejected = () => (runState ? runState.seedRejectedByServer : localSeedRejected);
    const markSeedRejected = () => {
      const first = !isSeedRejected();
      if (runState) runState.seedRejectedByServer = true;
      localSeedRejected = true;
      return first;
    };
    const isSeedUnconfirmed = () =>
      runState ? runState.seedUnconfirmedNoticed : localSeedUnconfirmed;
    const markSeedUnconfirmed = () => {
      if (runState) runState.seedUnconfirmedNoticed = true;
      localSeedUnconfirmed = true;
    };
    const addBudgetUsage = (p: number, c: number) => {
      localPromptTokens += p;
      localCompletionTokens += c;
      if (runState) {
        runState.promptTokensUsed += p;
        runState.totalTokensUsed += p + c;
      }
    };
    const checkTokenBudget = () => {
      if (tokenBudgetExceeded) return;
      const usedPrompt = runState ? runState.promptTokensUsed : localPromptTokens;
      const usedTotal = runState
        ? runState.totalTokensUsed
        : localPromptTokens + localCompletionTokens;
      if (maxPromptBudget !== undefined && usedPrompt > maxPromptBudget) {
        tokenBudgetExceeded = true;
        if (runState) runState.budgetExceededReason = "token_budget_exceeded";
        this.recordFallback({
          kind: "token_budget_exceeded",
          detail: `Prompt tokens (${usedPrompt}) exceeded maxPromptTokensBudget (${maxPromptBudget}).`,
        });
        masterController.abort(new DOMException("token_budget_exceeded", "AbortError"));
      } else if (maxTotalBudget !== undefined && usedTotal > maxTotalBudget) {
        tokenBudgetExceeded = true;
        if (runState) runState.budgetExceededReason = "token_budget_exceeded";
        this.recordFallback({
          kind: "token_budget_exceeded",
          detail: `Total tokens (${usedTotal}) exceeded maxTotalTokensBudget (${maxTotalBudget}).`,
        });
        masterController.abort(new DOMException("token_budget_exceeded", "AbortError"));
      }
    };

    let completedCount = 0;
    const sharedPrefix = opts.sharedContext?.trim();
    const prefixFingerprint = cacheSharing
      ? opts.prefixFingerprint ??
        (sharedPrefix
          ? computePrefixFingerprint(sharedPrefix)
          : tasks[0]?.initialMessages && tasks[0].initialMessages.length > 0
            ? computeCanonicalMessagesPrefixFingerprint(tasks[0].initialMessages)
            : undefined)
      : undefined;
    let barrierMode: PrefixBarrierMode = "none";
    const finalResults: Array<SwarmTaskResult | undefined> = new Array(batchSize);
    const queue: PendingSwarmTask[] = tasks.map((task, idx) => ({
      task,
      originalIndex: idx,
      attempts: 0,
    }));

    const autoBatchEnabled = adaptiveBatching && this.experimentalAutoBatchTps;
    const autoBatchRec = autoBatchEnabled
      ? this.getAutoBatchRecommendation(opts.model)
      : undefined;
    const liveTracker = createLiveAutoBatchTracker(autoBatchRec);
    const fixedWaveCap =
      !adaptiveBatching && expCfg?.fixedGlobalConcurrencyCap
        ? Math.max(1, expCfg.fixedGlobalConcurrencyCap)
        : !adaptiveBatching
          ? Math.max(1, this.config.globalMaxActiveSequences)
          : undefined;
    const hintedBatch = adaptiveBatching
      ? autoBatchRec?.targetBatchSize ??
        this.recommendedBatchByModel.get(opts.model) ??
        modelMeta?.swarm.recommendedBatchSize
      : fixedWaveCap;
    let currentWaveSize =
      hintedBatch !== undefined
        ? Math.max(1, Math.min(batchSize, hintedBatch))
        : batchSize;
    const waveCapCeiling = Math.max(
      batchSize,
      this.config.maxSwarmAgentsCap,
      modelMeta?.swarm.maxParallelAgents ?? 1,
    );
    let waveCount = 0;
    let peakWaveSize = 0;
    let peakSucceededWaveSize = 0;
    let activeInflight = 0;
    let peakSimultaneousAgents = 0;
    let firstWavePromptTokens = 0;
    let firstWaveCachedTokens = 0;
    let firstWaveWorkerCount = 0;
    const firstWaveWorkerPrompts: number[] = [];
    const firstWaveWorkerCached: number[] = [];
    const firstWaveAlignedTokens: number[] = [];
    let currentPhase: "loading" | "warming" | "swarm" | "done" = "swarm";
    let currentWaveId = "w_1";
    let currentWaveBatchSize = currentWaveSize;
    const trackers = createLiveWorkerTrackers(tasks);

    const emitLiveProgress = (
      phase: "loading" | "swarm" | "done",
      waveBatchSize: number,
      message: string,
      snapshotPhase: "loading" | "warming" | "swarm" | "done" = phase,
    ) => {
      if (!opts.onProgress) return;
      currentPhase = snapshotPhase;
      currentWaveBatchSize = waveBatchSize;
      const snapshot = buildLiveSwarmSnapshot({
        runId,
        swarmId,
        sessionId: opts.sessionId,
        rootSessionId: opts.rootSessionId,
        model: opts.model,
        mode: "single_shot",
        executionPath: "runParallelSwarm",
        phase: snapshotPhase,
        waveId: currentWaveId,
        completed: completedCount,
        total: batchSize,
        activeWorkers: Math.max(0, batchSize - completedCount),
        requestedConcurrency: batchSize,
        simultaneousWorkers: activeInflight,
        runStartMs,
        pricing: modelMeta?.pricing,
        ...(liveTracker.target !== undefined
          ? {
              autoBatchTarget: liveTracker.target,
              autoBatchReason: liveTracker.reason,
              autoBatchObjective: liveTracker.objective,
              ...(liveTracker.tasksPerHour !== undefined
                ? { autoBatchTasksPerHour: liveTracker.tasksPerHour }
                : {}),
            }
          : {}),
        trackers,
      });
      opts.onProgress({
        phase,
        completed: completedCount,
        total: batchSize,
        batchSize: waveBatchSize,
        message,
        liveAggTokPerSec: snapshot.liveAggTokPerSec,
        isEstimatedTokPerSec: snapshot.isEstimatedTokPerSec,
        cacheHitPct: snapshot.cacheHitPct,
        snapshot,
      });
    };

    const tickTimer = opts.onProgress
      ? setInterval(() => {
          if (completedCount >= batchSize) return;
          const activeStreaming = trackers.some(
            (t) => t.state === "streaming" || t.state === "warming",
          );
          if (!activeStreaming && activeInflight === 0) return;
          emitLiveProgress(
            currentPhase === "loading" ? "loading" : "swarm",
            currentWaveBatchSize,
            `Swarming (${completedCount}/${batchSize})…`,
            currentPhase,
          );
        }, LIVE_PROGRESS_TICK_MS)
      : undefined;
    tickTimer?.unref?.();

    const markRemainingCancelled = () => {
      for (const pending of queue.splice(0)) {
        completedCount += 1;
        const tr = trackers[pending.originalIndex];
        if (tr && transitionLiveWorker(tr, "cancelled")) {
          tr.error = "Aborted";
          tr.finishedAtMs = Date.now();
        }
        finalResults[pending.originalIndex] = {
          id: pending.task.id,
          title: pending.task.title,
          status: "cancelled",
          content: "",
          reasoning: "",
          error: "Aborted",
          ttftMs: null,
          durationMs: 0,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          tokPerSec: null,
          ...(pending.attempts > 0 ? { retries: pending.attempts } : {}),
        };
      }
    };

    try {
      // 3-tier anti-thundering-herd shared-prefix warmup selection
      // Precedence: Path A (coalesce) -> Path B (explicit warm) -> Path C (leader-stagger)
      if (
        cacheSharing &&
        barrierOverride !== "none" &&
        sharedPrefix &&
        prefixFingerprint &&
        batchSize >= 2 &&
        !masterController.signal.aborted
      ) {
        const supportsSingleFlight =
          this.config.sendExtensionHeaders &&
          modelMeta?.prefixCache?.supportsSingleFlight === true &&
          barrierOverride !== "warm";
        const supportsWarm =
          this.config.sendExtensionHeaders &&
          modelMeta?.prefixCache?.supportsPrefixWarm === true &&
          !this.prefixWarmUnsupported &&
          barrierOverride !== "coalesce";

        if (supportsSingleFlight) {
          barrierMode = "coalesce";
        } else if (supportsWarm && prefixFingerprint.prefixBytes >= this.config.warmThresholdBytes) {
          const warmRes = await this.warmPrefix({
            model: opts.model,
            cacheKey,
            prefixHash: prefixFingerprint.prefixHash,
            prefixBytes: prefixFingerprint.prefixBytes,
            prefix: sharedPrefix,
            swarmId,
            sessionId,
            pinTtlS,
            signal: masterController.signal,
          });
          if (masterController.signal.aborted) {
            markRemainingCancelled();
          } else if (warmRes.ok) {
            barrierMode = "warm";
            recordAffinity(warmRes.affinityToken);
          } else {
            barrierMode = "none";
            this.recordFallback({
              kind: "prefix_warm_fallback",
              detail: "Prefix warmup request failed or was unsupported; falling back to barrierMode=none.",
              from: "warm",
              to: "none",
            });
          }
        } else {
          barrierMode = "none";
        }
      } else if (!cacheSharing || barrierOverride === "none") {
        barrierMode = "none";
      }

      for (const task of tasks) {
        this.researchTelemetry?.spawnAgent({
          agentId: task.id,
          parentAgentId: sessionId,
          rootSessionId: opts.sessionId ?? sessionId,
          depth: resolvedDepth,
          role: opts.role ?? "worker",
        });
      }

      let prefixKnownWarm = barrierMode === "warm" || barrierMode === "coalesce";

      while (queue.length > 0) {
        if (masterController.signal.aborted) {
          markRemainingCancelled();
          break;
        }

        waveCount += 1;
        const waveStartMs = Date.now();
        const waveLimit = autoBatchRec
          ? packWaveSize(queue.length, currentWaveSize, autoBatchRec.optimalBuckets, {
              ...(expCfg?.avoidDeadZoneBuckets
                ? { avoidDeadZoneBuckets: expCfg.avoidDeadZoneBuckets }
                : {}),
            })
          : Math.max(1, Math.min(queue.length, currentWaveSize));
        const wave = queue.splice(0, waveLimit);
        const waveRemaining = wave.length + queue.length;
        if (waveCount === 1) {
          firstWaveWorkerCount = wave.length;
        }
        const waveId = opts.waveId && waveCount === 1 ? opts.waveId : `w_${waveCount}`;
        currentWaveId = waveId;
        if (wave.length > peakWaveSize) peakWaveSize = wave.length;

        const useLeaderStagger =
          cacheSharing &&
          !prefixKnownWarm &&
          wave.length >= 2 &&
          Boolean(sharedPrefix) &&
          Boolean(prefixFingerprint);

        let leaderReady: Promise<void> | undefined;
        let signalLeaderReady: (() => void) | undefined;
        let staggerCleanup: (() => void) | undefined;

        if (useLeaderStagger) {
          let resolved = false;
          let resolveFn!: () => void;
          leaderReady = new Promise<void>((resolve) => {
            resolveFn = resolve;
          });
          const onStaggerAbort = () => {
            signalLeaderReady?.();
          };
          const staggerTimer = setTimeout(() => {
            signalLeaderReady?.();
          }, this.config.leaderStaggerCapMs);
          staggerCleanup = () => {
            clearTimeout(staggerTimer);
            masterController.signal.removeEventListener("abort", onStaggerAbort);
          };
          signalLeaderReady = () => {
            if (resolved) return;
            resolved = true;
            staggerCleanup?.();
            resolveFn();
          };
          if (masterController.signal.aborted) {
            signalLeaderReady();
          } else {
            masterController.signal.addEventListener("abort", onStaggerAbort, { once: true });
          }
        }

        const isSplit = waveCount > 1 || queue.length > 0;
        emitLiveProgress(
          "swarm",
          wave.length,
          isSplit
            ? `Dispatching wave ${waveCount}: ${wave.length} parallel subagents (B=${wave.length})…`
            : `Dispatching ${wave.length} parallel subagents (B=${wave.length})…`,
        );

        let outcomes: WaveWorkerOutcome[];
        try {
          outcomes = await Promise.all(
            wave.map(async (entry, waveIdx): Promise<WaveWorkerOutcome> => {
              const { task, originalIndex, attempts } = entry;
              const tracker = trackers[originalIndex];
              const isLeader = useLeaderStagger && waveIdx === 0;
              if (useLeaderStagger && waveIdx > 0 && leaderReady) {
                await leaderReady;
                if (masterController.signal.aborted) {
                  completedCount += 1;
                  if (transitionLiveWorker(tracker, "cancelled")) {
                    tracker.error = "Aborted";
                    tracker.finishedAtMs = Date.now();
                  }
                  emitLiveProgress(
                    "swarm",
                    wave.length,
                    `Cancelled ${task.title} (${completedCount}/${batchSize})`,
                  );
                  const cancelledResult: SwarmTaskResult = {
                    id: task.id,
                    title: task.title,
                    status: "cancelled",
                    content: "",
                    reasoning: "",
                    error: "Aborted",
                    ttftMs: null,
                    durationMs: 0,
                    promptTokens: 0,
                    cachedTokens: 0,
                    completionTokens: 0,
                    tokPerSec: null,
                    ...(attempts > 0 ? { retries: attempts } : {}),
                  };
                  opts.onWorkerComplete?.(cancelledResult);
                  return {
                    kind: "done",
                    originalIndex,
                    result: cancelledResult,
                  };
                }
              }

              const workerStart = Date.now();
              const indexStr = `${originalIndex + 1}/${batchSize}`;
              const workerCacheKey = cacheSharing
                ? cacheKey
                : computeIsolatedCacheKey({
                    experimentId: expCfg?.experimentId,
                    runId,
                    workerId: task.id,
                    turn: 1,
                    attempt: attempts,
                  });
              const useSeed = configuredSeed !== undefined && !isSeedRejected();
              const messages: ChatMessage[] =
                task.initialMessages && task.initialMessages.length > 0
                  ? task.initialMessages.map((m) => ({ ...m }))
                  : (() => {
                      const msgs: ChatMessage[] = [];
                      if (sharedPrefix) {
                        msgs.push({ role: "system", content: sharedPrefix });
                      }
                      msgs.push({ role: "user", content: task.prompt });
                      return msgs;
                    })();

              const payload: Record<string, unknown> = {
                model: opts.model,
                messages,
                stream: true,
                stream_options: { include_usage: true },
                prompt_cache_key: workerCacheKey,
              };
              if (effort) payload.reasoning_effort = effort;
              if (typeof effectiveMaxTokens === "number") payload.max_tokens = effectiveMaxTokens;
              if (typeof effectiveTemperature === "number") payload.temperature = effectiveTemperature;
              if (useSeed) payload.seed = configuredSeed;

              const { signal: reqSignal, cleanup } = linkAbortSignals(
                masterController.signal,
                this.config.requestTimeoutMs,
              );

              let content = "";
              let reasoning = "";
              let ttftMs: number | null = null;
              let ttftRecorded = false;
              let promptTokens = 0;
              let cachedTokens = 0;
              let completionTokens = 0;
              let reportedBatchSize: number | undefined;
              let recommendedBatch: number | undefined;
              let cacheStatus: CacheStatus | undefined;
              let coalescedWaitMs: number | undefined;
              let pinGrantedS: number | undefined;
              let responseAffinityToken: string | undefined;
              let stragglerBoosted: boolean | undefined;
              let prefixAlignedTokens: number | undefined;
              let prefixUnalignedTokens: number | undefined;
              let queueDepth: number | undefined;
              let physicalBatchOccupancy: number | undefined;
              let compiledBatchBucket: number | undefined;
              let physicalKvSharedPages: number | undefined;
              let acceleratorWideOccupancy: number | undefined;
              let fanoutBudget: number | undefined;
              let backendRequestId: string | undefined;
              let responseId: string | undefined;
              let responseSystemFingerprint: string | undefined;
              let seedAppliedHeader: boolean | undefined;
              let streamMeta: CheepInfraStreamMeta | undefined;
              let countedInflight = false;
              let lease: ConcurrencyLease | undefined;
              let leaseReleaseReason: ConcurrencyReleaseReason = "completed";

              try {
                const extHeaders = buildSwarmRequestHeaders({
                  sendExtensionHeaders: this.config.sendExtensionHeaders,
                  protocolVersion: modelMeta?.protocolVersion,
                  phase: "subagent",
                  runId,
                  batchHint: wave.length,
                  agentIndex: indexStr,
                  sessionId,
                  cacheKey: workerCacheKey,
                  ...(cacheSharing ? { swarmId } : {}),
                  waveId,
                  swarmSize: wave.length,
                  swarmRemaining: waveRemaining,
                  role: opts.role ?? "worker",
                  ...(cacheSharing && prefixFingerprint
                    ? {
                        prefixHash: prefixFingerprint.prefixHash,
                        prefixBytes: prefixFingerprint.prefixBytes,
                        prefixBoundaryMsg: 0,
                      }
                    : {}),
                  prefixBarrier: cacheSharing ? barrierMode : "none",
                  ...(cacheSharing && activeAffinityToken
                    ? { affinityToken: activeAffinityToken }
                    : {}),
                  pinTtlS,
                });

                this.researchTelemetry?.setAgentState(task.id, "blocked_budget", {
                  detail: opts.model,
                });
                lease = await this.concurrencyBudget.acquire({
                  role: opts.role ?? "worker",
                  modelId: opts.model,
                  swarmSize: batchSize,
                  swarmRemaining: waveRemaining,
                  sessionId,
                  swarmId,
                  agentId: task.id,
                  parentAgentId: opts.parentAgentId ?? sessionId,
                  rootSessionId: opts.rootSessionId ?? opts.sessionId ?? sessionId,
                  depth: resolvedDepth,
                  signal: masterController.signal,
                  leaseTimeoutMs: Math.max(this.config.requestTimeoutMs, 60_000),
                });

                activeInflight += 1;
                countedInflight = true;
                if (activeInflight > peakSimultaneousAgents) {
                  peakSimultaneousAgents = activeInflight;
                }
                this.researchTelemetry?.recordActualSimultaneous(activeInflight);
                this.researchTelemetry?.setAgentState(task.id, "warming");
                this.researchTelemetry?.recordRequestStart({
                  agentId: task.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  attempt: attempts,
                  turn: 1,
                  cacheKey: workerCacheKey,
                  swarmId,
                  waveId,
                  ...(useSeed ? { seed: configuredSeed } : {}),
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                });
                if (transitionLiveWorker(tracker, "warming")) {
                  tracker.startedAtMs = workerStart;
                  tracker.streamingStartedAtMs = undefined;
                  tracker.streamedChars = 0;
                  tracker.currentTurnExactTokens = undefined;
                  tracker.turnMaxEffectiveTokens = undefined;
                }
                emitLiveProgress("swarm", wave.length, `Warming ${task.title}…`);

                const resp = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
                  method: "POST",
                  headers: this.authHeaders({
                    "Content-Type": "application/json",
                    Accept: "text/event-stream",
                    ...extHeaders,
                  }),
                  body: JSON.stringify(payload),
                  signal: reqSignal,
                });

                const parsedHeaders = parseSwarmResponseHeaders(resp.headers);
                reportedBatchSize = parsedHeaders.batchSize;
                recommendedBatch = parsedHeaders.recommendedBatchSize;
                backendRequestId = parsedHeaders.requestId;
                seedAppliedHeader = parsedHeaders.seedApplied;
                if (recommendedBatch !== undefined) {
                  this.observeRecommendedBatch(opts.model, recommendedBatch);
                }
                if (parsedHeaders.ttftMs !== undefined) ttftMs = parsedHeaders.ttftMs;
                cacheStatus = parsedHeaders.cacheStatus;
                coalescedWaitMs = parsedHeaders.coalescedWaitMs;
                pinGrantedS = parsedHeaders.pinGrantedS;
                responseAffinityToken = parsedHeaders.affinityToken;
                stragglerBoosted = parsedHeaders.stragglerBoosted;
                prefixAlignedTokens = parsedHeaders.prefixAlignedTokens;
                prefixUnalignedTokens = parsedHeaders.prefixUnalignedTokens;
                queueDepth = parsedHeaders.queueDepth;
                physicalBatchOccupancy = parsedHeaders.physicalBatchOccupancy;
                compiledBatchBucket = parsedHeaders.compiledBatchBucket;
                if (responseAffinityToken) {
                  recordAffinity(responseAffinityToken);
                }

                if (!resp.ok) {
                  if (resp.status === 400 && useSeed) {
                    const errBody = await resp.text().catch(() => "");
                    if (/seed/i.test(errBody)) {
                      const firstRejection = markSeedRejected();
                      leaseReleaseReason = "retry";
                      if (firstRejection) {
                        this.recordUnsupportedControl({
                          control: "seed",
                          requested: configuredSeed,
                          reason: "backend_rejected_seed_parameter",
                        });
                        this.recordFallback({
                          kind: "seed_stripped_retry",
                          detail: "Backend rejected seed parameter with HTTP 400; retrying without seed.",
                          from: configuredSeed,
                          to: null,
                        });
                      }
                      this.researchTelemetry?.recordRequestOutcome({
                        agentId: task.id,
                        role: opts.role ?? "worker",
                        provider: "cheepinfra",
                        model: opts.model,
                        status: "retry",
                        attempt: attempts,
                        httpStatus: resp.status,
                        durationMs: Math.max(1, Date.now() - workerStart),
                        backendRequestId,
                        error: "seed_rejected_400",
                      });
                      return {
                        kind: "retry",
                        entry,
                        status: resp.status,
                        isSeedStripRetry: true,
                        ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                      };
                    }
                    throw new Error(`HTTP ${resp.status}${errBody ? `: ${errBody.slice(0, 200)}` : ""}`);
                  }
                  if (
                    RETRYABLE_HTTP_STATUSES.has(resp.status) &&
                    attempts < this.config.maxRetries &&
                    !masterController.signal.aborted
                  ) {
                    leaseReleaseReason = "retry";
                    await resp.body?.cancel().catch(() => undefined);
                    const retryAfterMs = parseRetryAfterMs(
                      resp.headers.get("retry-after"),
                      this.config.retryMaxDelayMs,
                    );
                    this.researchTelemetry?.recordRequestOutcome({
                      agentId: task.id,
                      role: opts.role ?? "worker",
                      provider: "cheepinfra",
                      model: opts.model,
                      status: "retry",
                      attempt: attempts,
                      httpStatus: resp.status,
                      durationMs: Math.max(1, Date.now() - workerStart),
                      backendRequestId,
                      error: `HTTP ${resp.status}`,
                    });
                    return {
                      kind: "retry",
                      entry,
                      status: resp.status,
                      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                      ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                    };
                  }
                  await resp.body?.cancel().catch(() => undefined);
                  throw new Error(
                    attempts > 0
                      ? `HTTP ${resp.status} after ${attempts} ${attempts === 1 ? "retry" : "retries"}`
                      : `HTTP ${resp.status}`,
                  );
                }

                const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
                if (contentType.includes("text/event-stream") && resp.body) {
                  const reader = resp.body.getReader();
                  const inspector = new SseStreamInspector();
                  let sawDone = false;

                  const onEvent = (evt: {
                    id?: string;
                    systemFingerprint?: string;
                    firstToken: boolean;
                    contentDelta: string;
                    reasoningDelta: string;
                    usage?: {
                      promptTokens?: number;
                      cachedTokens?: number;
                      completionTokens?: number;
                    };
                    cheepinfra?: CheepInfraStreamMeta;
                    done: boolean;
                  }) => {
                    if (evt.done) {
                      sawDone = true;
                      return;
                    }
                    if (evt.id && !responseId) {
                      responseId = evt.id;
                    }
                    if (evt.systemFingerprint && !responseSystemFingerprint) {
                      responseSystemFingerprint = evt.systemFingerprint;
                    }
                    if (evt.firstToken) {
                      prefixKnownWarm = true;
                      const firstTokenNow = Date.now();
                      if (!ttftRecorded) {
                        ttftRecorded = true;
                        if (ttftMs === null) {
                          ttftMs = Math.max(0, firstTokenNow - workerStart);
                        }
                        tracker.ttftMs = ttftMs;
                        this.researchTelemetry?.recordRequestTtft({
                          agentId: task.id,
                          role: opts.role ?? "worker",
                          model: opts.model,
                          ttftMs,
                          backendRequestId: backendRequestId ?? responseId,
                          responseId,
                        });
                      }
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = firstTokenNow;
                      }
                      if (tracker.state !== "streaming" && transitionLiveWorker(tracker, "streaming")) {
                        this.researchTelemetry?.setAgentState(task.id, "streaming");
                        emitLiveProgress("swarm", wave.length, `Streaming ${task.title}…`);
                      }
                      if (isLeader) {
                        signalLeaderReady?.();
                      }
                    }
                    if (evt.reasoningDelta) {
                      reasoning += evt.reasoningDelta;
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = Date.now();
                      }
                      tracker.streamedChars += evt.reasoningDelta.length;
                    }
                    if (evt.contentDelta) {
                      content += evt.contentDelta;
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = Date.now();
                      }
                      tracker.streamedChars += evt.contentDelta.length;
                    }
                    if (evt.usage) {
                      if (evt.usage.promptTokens !== undefined) {
                        promptTokens = evt.usage.promptTokens;
                        tracker.promptTokens = promptTokens;
                      }
                      if (evt.usage.completionTokens !== undefined) {
                        completionTokens = evt.usage.completionTokens;
                        tracker.currentTurnExactTokens = completionTokens;
                      }
                      if (evt.usage.cachedTokens !== undefined) {
                        cachedTokens = evt.usage.cachedTokens;
                        tracker.cachedTokens = cachedTokens;
                      }
                    }
                    if (evt.cheepinfra) {
                      streamMeta = { ...streamMeta, ...evt.cheepinfra };
                    }
                  };

                  while (!sawDone) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (inspector.feed(value, onEvent)) {
                      sawDone = true;
                    }
                  }
                  inspector.finish(onEvent);
                } else {
                  const jsonBody = asRecord(await resp.json());
                  if (typeof jsonBody.id === "string" && jsonBody.id.trim() && !responseId) {
                    responseId = jsonBody.id.trim();
                  }
                  if (
                    typeof jsonBody.system_fingerprint === "string" &&
                    jsonBody.system_fingerprint.trim() &&
                    !responseSystemFingerprint
                  ) {
                    responseSystemFingerprint = jsonBody.system_fingerprint.trim();
                  }
                  prefixKnownWarm = true;
                  if (isLeader) {
                    signalLeaderReady?.();
                  }
                  const choices = Array.isArray(jsonBody.choices) ? jsonBody.choices : [];
                  if (choices.length > 0) {
                    const msg = asRecord(asRecord(choices[0]).message);
                    if (hasFirstTokenPayload(msg) && ttftMs === null) {
                      ttftMs = Math.max(0, Date.now() - workerStart);
                    }
                    if (typeof msg.reasoning_content === "string") {
                      reasoning = msg.reasoning_content;
                    } else if (typeof msg.reasoning === "string") {
                      reasoning = msg.reasoning;
                    } else if (typeof msg.reasoning_text === "string") {
                      reasoning = msg.reasoning_text;
                    }
                    if (typeof msg.content === "string") {
                      content = msg.content;
                    }
                  }
                  const parsedUsage = extractUsage(jsonBody.usage);
                  if (parsedUsage) {
                    if (parsedUsage.promptTokens !== undefined) promptTokens = parsedUsage.promptTokens;
                    if (parsedUsage.completionTokens !== undefined) {
                      completionTokens = parsedUsage.completionTokens;
                    }
                    if (parsedUsage.cachedTokens !== undefined) cachedTokens = parsedUsage.cachedTokens;
                  }
                  const parsedMeta = parseCheepInfraStreamMeta(jsonBody.cheepinfra);
                  if (parsedMeta) {
                    streamMeta = { ...streamMeta, ...parsedMeta };
                  }
                }

                const mergedMeta = mergeSwarmStreamMeta(parsedHeaders, streamMeta);
                reportedBatchSize = mergedMeta.batchSize;
                cacheStatus = mergedMeta.cacheStatus;
                coalescedWaitMs = mergedMeta.coalescedWaitMs;
                stragglerBoosted = mergedMeta.stragglerBoosted;
                prefixAlignedTokens = mergedMeta.prefixAlignedTokens;
                prefixUnalignedTokens = mergedMeta.prefixUnalignedTokens;
                queueDepth = mergedMeta.queueDepth;
                physicalBatchOccupancy = mergedMeta.physicalBatchOccupancy;
                compiledBatchBucket = mergedMeta.compiledBatchBucket;
                physicalKvSharedPages = mergedMeta.physicalKvSharedPages;
                acceleratorWideOccupancy = mergedMeta.acceleratorWideOccupancy;
                fanoutBudget = mergedMeta.fanoutBudget;
                const finalBackendRequestId = backendRequestId ?? responseId;

                if (useSeed && !responseSystemFingerprint && seedAppliedHeader !== true && !isSeedUnconfirmed()) {
                  markSeedUnconfirmed();
                  this.recordUnsupportedControl({
                    control: "seed",
                    requested: configuredSeed,
                    reason: "backend_did_not_confirm_seed_determinism",
                  });
                }

                const durationMs = Math.max(1, Date.now() - workerStart);
                prefixKnownWarm = true;
                const tokPerSec =
                  completionTokens > 0
                    ? Math.round((completionTokens / (durationMs / 1000)) * 10) / 10
                    : null;
                completedCount += 1;
                if (transitionLiveWorker(tracker, "done")) {
                  tracker.finishedAtMs = Date.now();
                  tracker.durationMs = durationMs;
                  tracker.ttftMs = ttftMs;
                  tracker.promptTokens = promptTokens;
                  tracker.cachedTokens = cachedTokens;
                  tracker.currentTurnExactTokens = completionTokens;
                }
                this.researchTelemetry?.recordRequestOutcome({
                  agentId: task.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  status: "ok",
                  attempt: attempts,
                  httpStatus: resp.status,
                  durationMs,
                  ttftMs,
                  backendRequestId: finalBackendRequestId,
                  responseId,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  serverBatchSize: reportedBatchSize,
                  physicalBatchOccupancy,
                  compiledBatchBucket,
                  physicalKvSharedPages,
                  acceleratorWideOccupancy,
                  fanoutBudget,
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                });
                this.researchTelemetry?.setAgentState(task.id, "done");
                emitLiveProgress(
                  "swarm",
                  wave.length,
                  `Completed ${completedCount}/${batchSize}: ${task.title}`,
                );

                const doneResult: SwarmTaskResult = {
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
                  ...(recommendedBatch !== undefined ? { recommendedBatchSize: recommendedBatch } : {}),
                  ...(cacheStatus !== undefined ? { cacheStatus } : {}),
                  ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
                  ...(pinGrantedS !== undefined ? { pinGrantedS } : {}),
                  ...(responseAffinityToken !== undefined
                    ? { affinityToken: responseAffinityToken }
                    : {}),
                  ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
                  ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
                  ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
                  ...(queueDepth !== undefined ? { queueDepth } : {}),
                  ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
                  ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
                  ...(physicalKvSharedPages !== undefined ? { physicalKvSharedPages } : {}),
                  ...(acceleratorWideOccupancy !== undefined
                    ? { acceleratorWideOccupancy }
                    : {}),
                  ...(fanoutBudget !== undefined ? { fanoutBudget } : {}),
                  ...(finalBackendRequestId ? { backendRequestId: finalBackendRequestId } : {}),
                  ...(responseId ? { responseId } : {}),
                  ...(attempts > 0 ? { retries: attempts } : {}),
                };
                opts.onWorkerComplete?.(doneResult);

                return {
                  kind: "done",
                  originalIndex,
                  ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                  result: doneResult,
                };
              } catch (err) {
                const durationMs = Math.max(1, Date.now() - workerStart);
                const cancelled = isAbortError(err, masterController.signal) || isAbortError(err, opts.signal);
                leaseReleaseReason = cancelled ? "abort" : "error";
                const finalBackendRequestId = backendRequestId ?? responseId;
                completedCount += 1;
                const errMsg = err instanceof Error ? err.message : String(err);
                if (transitionLiveWorker(tracker, cancelled ? "cancelled" : "error")) {
                  tracker.error = errMsg;
                  tracker.finishedAtMs = Date.now();
                  tracker.durationMs = durationMs;
                  tracker.ttftMs = ttftMs;
                  tracker.promptTokens = promptTokens;
                  tracker.cachedTokens = cachedTokens;
                  tracker.currentTurnExactTokens = completionTokens;
                }
                this.researchTelemetry?.recordRequestOutcome({
                  agentId: task.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  status: cancelled ? "cancelled" : "error",
                  attempt: attempts,
                  durationMs,
                  ttftMs,
                  backendRequestId: finalBackendRequestId,
                  responseId,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  serverBatchSize: reportedBatchSize,
                  physicalBatchOccupancy,
                  compiledBatchBucket,
                  physicalKvSharedPages,
                  acceleratorWideOccupancy,
                  fanoutBudget,
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                  error: errMsg,
                });
                this.researchTelemetry?.setAgentState(task.id, cancelled ? "cancelled" : "error", {
                  detail: errMsg,
                });
                emitLiveProgress(
                  "swarm",
                  wave.length,
                  cancelled
                    ? `Cancelled ${task.title} (${completedCount}/${batchSize})`
                    : `Failed ${task.title} (${completedCount}/${batchSize})`,
                );
                const errResult: SwarmTaskResult = {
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
                  ...(recommendedBatch !== undefined ? { recommendedBatchSize: recommendedBatch } : {}),
                  ...(cacheStatus !== undefined ? { cacheStatus } : {}),
                  ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
                  ...(pinGrantedS !== undefined ? { pinGrantedS } : {}),
                  ...(responseAffinityToken !== undefined
                    ? { affinityToken: responseAffinityToken }
                    : {}),
                  ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
                  ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
                  ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
                  ...(queueDepth !== undefined ? { queueDepth } : {}),
                  ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
                  ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
                  ...(finalBackendRequestId ? { backendRequestId: finalBackendRequestId } : {}),
                  ...(responseId ? { responseId } : {}),
                  ...(attempts > 0 ? { retries: attempts } : {}),
                };
                opts.onWorkerComplete?.(errResult);
                return {
                  kind: "done",
                  originalIndex,
                  ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                  result: errResult,
                };
              } finally {
                if (countedInflight) {
                  activeInflight = Math.max(0, activeInflight - 1);
                  countedInflight = false;
                }
                if (lease) {
                  lease.release(leaseReleaseReason);
                  lease = undefined;
                }
                if (isLeader) {
                  signalLeaderReady?.();
                }
                cleanup();
              }
            }),
          );
        } finally {
          staggerCleanup?.();
        }

        const toRetry: Array<Extract<WaveWorkerOutcome, { kind: "retry" }>> = [];
        let observedRecBatch: number | undefined;
        let succeededInWave = 0;

        for (const outcome of outcomes) {
          if (outcome.recommendedBatch !== undefined) {
            observedRecBatch =
              observedRecBatch === undefined
                ? outcome.recommendedBatch
                : Math.min(observedRecBatch, outcome.recommendedBatch);
          }
          if (outcome.kind === "done") {
            finalResults[outcome.originalIndex] = outcome.result;
            addBudgetUsage(outcome.result.promptTokens, outcome.result.completionTokens);
            checkTokenBudget();
            if (waveCount === 1) {
              firstWavePromptTokens += outcome.result.promptTokens;
              firstWaveCachedTokens += outcome.result.cachedTokens;
              firstWaveWorkerPrompts.push(outcome.result.promptTokens);
              firstWaveWorkerCached.push(outcome.result.cachedTokens);
              if (
                outcome.result.prefixAlignedTokens !== undefined &&
                outcome.result.prefixAlignedTokens > 0
              ) {
                firstWaveAlignedTokens.push(outcome.result.prefixAlignedTokens);
              }
            }
            if (outcome.result.status === "ok") {
              succeededInWave += 1;
            }
          } else {
            toRetry.push(outcome);
          }
        }
        if (succeededInWave > peakSucceededWaveSize) {
          peakSucceededWaveSize = succeededInWave;
        }

        if (observedRecBatch !== undefined) {
          const prevWaveSize = currentWaveSize;
          if (!adaptiveBatching) {
            if (observedRecBatch < prevWaveSize) {
              this.recordFallback({
                kind: "recommended_batch_ignored_fixed_cap",
                detail: `Server recommended batch ${observedRecBatch} < fixed wave cap ${prevWaveSize}; keeping fixed wave cap because adaptiveBatching=false.`,
                from: prevWaveSize,
                to: observedRecBatch,
              });
            }
          } else {
            currentWaveSize = Math.max(1, Math.min(waveCapCeiling, observedRecBatch));
            if (autoBatchEnabled && currentWaveSize < prevWaveSize) {
              liveTracker.setAutoBatch(currentWaveSize, "backpressure_stepdown");
            }
          }
        }

        const sawSaturationInWave = toRetry.some((r) => r.status === 429 || r.status === 503);
        if (autoBatchEnabled) {
          const waveDurationMs = Math.max(1, Date.now() - waveStartMs);
          let waveCompletionTokens = 0;
          let waveMaxQueueDepth: number | undefined;
          let waveOccSum = 0;
          let waveOccCount = 0;
          for (const outcome of outcomes) {
            if (outcome.kind === "done") {
              waveCompletionTokens += outcome.result.completionTokens;
              if (outcome.result.queueDepth !== undefined) {
                waveMaxQueueDepth =
                  waveMaxQueueDepth === undefined
                    ? outcome.result.queueDepth
                    : Math.max(waveMaxQueueDepth, outcome.result.queueDepth);
              }
              if (outcome.result.physicalBatchOccupancy !== undefined) {
                waveOccSum += outcome.result.physicalBatchOccupancy;
                waveOccCount += 1;
              }
            }
          }
          const waveAggTokPerSec =
            waveCompletionTokens > 0
              ? waveCompletionTokens / (waveDurationMs / 1000)
              : null;
          this.autoBatch.recordObservation({
            modelId: opts.model,
            batchSize: wave.length,
            completedTasks: succeededInWave,
            durationMs: waveDurationMs,
            aggTokPerSec: waveAggTokPerSec,
            hadSaturation: sawSaturationInWave,
            ...(waveMaxQueueDepth !== undefined ? { queueDepth: waveMaxQueueDepth } : {}),
            ...(waveOccCount > 0 ? { physicalBatchOccupancy: waveOccSum / waveOccCount } : {}),
            ...(observedRecBatch !== undefined ? { liveRecommendedBatch: observedRecBatch } : {}),
          });
        }

        if (toRetry.length > 0) {
          const sawSaturation = sawSaturationInWave;
          if (sawSaturation && (observedRecBatch === undefined || observedRecBatch >= wave.length)) {
            const steppedDown = stepDownWaveSize(wave.length, modelMeta);
            if (steppedDown < currentWaveSize) {
              if (!adaptiveBatching) {
                this.recordFallback({
                  kind: "saturation_stepdown",
                  detail: `Saturation (429/503) forced stepdown from ${currentWaveSize} to ${steppedDown} despite adaptiveBatching=false.`,
                  from: currentWaveSize,
                  to: steppedDown,
                });
              }
              currentWaveSize = steppedDown;
              this.observeRecommendedBatch(opts.model, currentWaveSize);
              if (autoBatchEnabled) {
                liveTracker.setAutoBatch(currentWaveSize, "backpressure_stepdown");
              }
            }
          }

          let delayMs = 0;
          for (const item of toRetry) {
            const candidateDelay = computeJitteredBackoffMs(
              item.entry.attempts,
              this.config.retryBaseDelayMs,
              this.config.retryMaxDelayMs,
              item.retryAfterMs,
            );
            if (candidateDelay > delayMs) delayMs = candidateDelay;
          }

          const requeued = toRetry.map((item) => {
            resetLiveWorkerForRetry(trackers[item.entry.originalIndex]);
            return {
              ...item.entry,
              attempts: item.isSeedStripRetry ? item.entry.attempts : item.entry.attempts + 1,
            };
          });
          queue.unshift(...requeued);

          emitLiveProgress(
            "swarm",
            Math.min(queue.length, currentWaveSize),
            `Backpressure detected: retrying ${requeued.length} subtask(s) at B=${Math.min(queue.length, currentWaveSize)} after ${delayMs}ms…`,
          );

          try {
            await sleep(delayMs, masterController.signal);
          } catch (sleepErr) {
            if (isAbortError(sleepErr, opts.signal)) {
              markRemainingCancelled();
              break;
            }
            throw sleepErr;
          }
        }
      }

      const results: SwarmTaskResult[] = finalResults.map((res, idx) => {
        if (res) return res;
        return {
          id: tasks[idx].id,
          title: tasks[idx].title,
          status: "cancelled",
          content: "",
          reasoning: "",
          error: "Aborted",
          ttftMs: null,
          durationMs: 0,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          tokPerSec: null,
        };
      });

      const totalDurationMs = Math.max(1, Date.now() - runStartMs);
      const totalPromptTokens = results.reduce((acc, r) => acc + r.promptTokens, 0);
      const totalCachedTokens = results.reduce((acc, r) => acc + r.cachedTokens, 0);
      const totalCompletionTokens = results.reduce((acc, r) => acc + r.completionTokens, 0);
      const aggTokPerSec =
        totalCompletionTokens > 0
          ? Math.round((totalCompletionTokens / (totalDurationMs / 1000)) * 10) / 10
          : null;

      const succeededDurations = results
        .filter((r) => r.status === "ok" && Number.isFinite(r.durationMs) && r.durationMs > 0)
        .map((r) => r.durationMs);
      const { barrierMs, stragglerRatio } = computeWaveBarrierMetrics(succeededDurations);

      const estimatedInputSavingsUsd =
        modelMeta?.pricing && totalPromptTokens > 0
          ? computeUsageCostBreakdown(
              {
                promptTokens: totalPromptTokens,
                cachedTokens: totalCachedTokens,
                completionTokens: totalCompletionTokens,
              },
              modelMeta.pricing,
            ).inputSavingsUsd
          : undefined;

      const effectiveWaveSize = peakSucceededWaveSize || peakWaveSize || batchSize;
      const serverBatchValues = results
        .map((r) => r.reportedBatchSize)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1);
      const peakServerBatchSize =
        serverBatchValues.length > 0 ? Math.max(...serverBatchValues) : undefined;
      const occupancyValues = results
        .map((r) => r.physicalBatchOccupancy)
        .filter(
          (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1,
        );
      const peakPhysicalBatchOccupancy =
        occupancyValues.length > 0 ? Math.max(...occupancyValues) : undefined;
      const avgPhysicalBatchOccupancy =
        occupancyValues.length > 0
          ? Math.round(
              (occupancyValues.reduce((a, b) => a + b, 0) / occupancyValues.length) * 10000,
            ) / 10000
          : undefined;

      const escalations = extractSwarmEscalations(results);
      if (escalations.length > 0) {
        this.researchTelemetry?.recordEscalation(escalations.length);
      }
      const amortization = computePrefixAmortization({
        totalPromptTokens,
        durationMs: totalDurationMs,
        firstWavePromptTokens,
        firstWaveCachedTokens,
        firstWaveWorkerCount,
        ...(firstWaveWorkerPrompts.length >= 2
          ? {
              workerPromptTokens: firstWaveWorkerPrompts,
              workerCachedTokens: firstWaveWorkerCached,
              ...(effectiveLcpTokens !== undefined ? { lcpTokens: effectiveLcpTokens } : {}),
              ...(effectivePageSizeTokens !== undefined
                ? { pageSizeTokens: effectivePageSizeTokens }
                : {}),
              ...(effectiveSlidingWindowTokens !== undefined
                ? { slidingWindowTokens: effectiveSlidingWindowTokens }
                : {}),
              ...(firstWaveAlignedTokens.length > 0
                ? { measuredAlignedTokens: firstWaveAlignedTokens }
                : {}),
            }
          : {}),
      });
      if (amortization.generalizedPrefixCeiling) {
        this.researchTelemetry?.recordPrefixCeiling(amortization.generalizedPrefixCeiling);
      }
      if (estimatedInputSavingsUsd !== undefined) {
        this.researchTelemetry?.recordEstimatedInputSavingsUsd(estimatedInputSavingsUsd);
      }

      const runResult: SwarmRunResult = {
        runId,
        executionPath: "runParallelSwarm",
        swarmId,
        barrierMode,
        ...(activeAffinityToken ? { affinityToken: activeAffinityToken } : {}),
        model: opts.model,
        ...(effort ? { effort } : {}),
        batchSize,
        requestedConcurrency: batchSize,
        peakSimultaneousAgents,
        ...(peakServerBatchSize !== undefined ? { peakServerBatchSize } : {}),
        ...(peakPhysicalBatchOccupancy !== undefined ? { peakPhysicalBatchOccupancy } : {}),
        ...(avgPhysicalBatchOccupancy !== undefined ? { avgPhysicalBatchOccupancy } : {}),
        effectiveWaveSize,
        waveCount: Math.max(1, waveCount),
        cacheKey,
        durationMs: totalDurationMs,
        totalPromptTokens,
        totalCachedTokens,
        totalCompletionTokens,
        aggTokPerSec,
        ...(barrierMs !== undefined ? { barrierMs } : {}),
        ...(stragglerRatio !== undefined ? { stragglerRatio } : {}),
        ...(estimatedInputSavingsUsd !== undefined ? { estimatedInputSavingsUsd } : {}),
        ...(liveTracker.target !== undefined
          ? {
              autoBatchTarget: liveTracker.target,
              autoBatchReason: liveTracker.reason,
              autoBatchObjective: liveTracker.objective,
            }
          : {}),
        escalations,
        escalationNeeded: escalations.length > 0,
        effectivePromptTokPerSec: amortization.effectivePromptTokPerSec,
        firstWaveCacheHitPct: amortization.firstWaveCacheHitPct,
        firstWaveTheoreticalMaxCachePct: amortization.firstWaveTheoreticalMaxCachePct,
        firstWaveCacheEfficiencyPct: amortization.firstWaveCacheEfficiencyPct,
        ...(amortization.generalizedPrefixCeiling
          ? { generalizedPrefixCeiling: amortization.generalizedPrefixCeiling }
          : {}),
        results,
      };
      this.telemetry.recordSwarmRun(runResult, modelMeta?.pricing);
      if (tickTimer !== undefined) {
        clearInterval(tickTimer);
      }
      emitLiveProgress("done", effectiveWaveSize, `Finished ${batchSize} parallel subagents`, "done");
      return runResult;
    } finally {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
      }
      if (tickTimer !== undefined) {
        clearInterval(tickTimer);
      }
      opts.signal?.removeEventListener("abort", onParentAbort);
      runState?.signal?.removeEventListener("abort", onRunStateAbort);
      if (this.config.sendExtensionHeaders && opts.ephemeral !== false) {
        void this.completeSwarm(swarmId, {
          reason: masterController.signal.aborted ? "cancelled" : "completed",
          cacheKeys: [cacheKey],
          ...(prefixFingerprint ? { prefixHashes: [prefixFingerprint.prefixHash] } : {}),
          model: opts.model,
          sessionId,
        });
      }
    }
  }

  async runSwarmWaves(opts: SwarmWaveRunOptions): Promise<SwarmWaveRunResult> {
    return runMultiTurnSwarmWaves(
      {
        config: this.config,
        telemetry: this.telemetry,
        researchTelemetry: this.researchTelemetry,
        experimentSnapshot: this.experimentSnapshot,
        recordFallback: (event) => this.recordFallback(event),
        recordUnsupportedControl: (notice) => this.recordUnsupportedControl(notice),
        concurrencyBudget: this.concurrencyBudget,
        fetchImpl: this.fetchImpl,
        getCachedModel: (modelId) => this.cachedModels.find((m) => m.id === modelId),
        getRecommendedBatch: (modelId) => this.getRecommendedBatch(modelId),
        observeRecommendedBatch: (modelId, batchSize) =>
          this.observeRecommendedBatch(modelId, batchSize),
        getAffinityToken: (scopeKey) => this.getAffinityToken(scopeKey),
        observeAffinityToken: (scopeKey, token) => this.observeAffinityToken(scopeKey, token),
        authHeaders: (extra) => this.authHeaders(extra),
        ensureModelLoaded: (modelId, loadOpts) => this.ensureModelLoaded(modelId, loadOpts),
        warmPrefix: (warmOpts) => this.warmPrefix(warmOpts),
        isPrefixWarmUnsupported: () => this.prefixWarmUnsupported,
        completeSwarm: (swarmId, completeOpts) => this.completeSwarm(swarmId, completeOpts),
        isExperimentalAutoBatchTpsEnabled: () => this.isExperimentalAutoBatchTpsEnabled(),
        getAutoBatchRecommendation: (modelId) => this.getAutoBatchRecommendation(modelId),
        recordAutoBatchObservation: (obs) => this.recordAutoBatchObservation(obs),
        packWaveSize: (remaining, target, buckets) => {
          const expCfg = this.experimentSnapshot?.config ?? this.config.experiment;
          return packWaveSize(remaining, target, buckets, {
            ...(expCfg?.avoidDeadZoneBuckets
              ? { avoidDeadZoneBuckets: expCfg.avoidDeadZoneBuckets }
              : {}),
          });
        },
      },
      opts,
    );
  }
}
