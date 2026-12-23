import type { ConcurrencyBudgetSnapshot, GlobalConcurrencyBudget } from "./concurrency-budget.js";
import { parseSwarmResponseHeaders } from "./protocol.js";
import type {
  CacheStatus,
  CheepInfraStreamMeta,
  ModelPricing,
  NormalizedModel,
  PrefixAmortizationMetrics,
  SessionTelemetrySnapshot,
  SwarmRunResult,
  SwarmVerificationReport,
  SwarmWaveRunResult,
  TopologyTreatment,
} from "./types.js";

export interface HttpResponseHeaderFlags {
  hasBatchSize?: boolean;
  hasCacheStatus?: boolean;
  hasCoalescedWaitMs?: boolean;
  hasPrefixAlignedTokens?: boolean;
  hasPrefixUnalignedTokens?: boolean;
  hasQueueDepth?: boolean;
  hasStragglerBoostedTrue?: boolean;
  hasPhysicalBatchOccupancy?: boolean;
  hasCompiledBatchBucket?: boolean;
  hasFanoutBudget?: boolean;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function formatUsd(amount: number): string {
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
  if (safe === 0) return "$0.0000";
  if (safe < 1) return `$${safe.toFixed(4)}`;
  if (safe < 100) return `$${safe.toFixed(3)}`;
  return `$${safe.toFixed(2)}`;
}

/**
 * Formats a per-1M-token USD list price with consistent decimals (2–4 decimal places,
 * or up to 6 for tiny non-zero rates), returning `—` for missing or non-finite values.
 */
export function formatPricePer1M(amount: number | undefined): string {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    return "—";
  }
  if (amount === 0) return "$0.00";
  const precision = amount < 0.0001 ? 6 : 4;
  return `$${amount.toFixed(precision).replace(/(\.\d{2,}?)0+$/, "$1")}`;
}

/**
 * Escapes a value for safe inclusion inside a single GFM table cell or heading:
 * collapses newlines into a single space and escapes pipe characters.
 */
export function escapeMdCell(s: string): string {
  return String(s).replace(/(?:\r?\n)+/g, " ").replace(/\|/g, "\\|");
}

/**
 * Formats potentially multi-line text as a Markdown blockquote where every line
 * is prefixed with `> `, with `prefix` placed at the start of the first line.
 */
export function formatBlockquote(prefix: string, text: string): string {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line, idx) => (idx === 0 ? `> ${prefix}${line}` : `> ${line}`))
    .join("\n");
}

export interface UsageCostBreakdown {
  uncachedInputCostUsd: number;
  actualInputCostUsd: number;
  inputSavingsUsd: number;
  outputCostUsd: number;
}

/**
 * Computes customer input/output costs and prefix-caching savings strictly from
 * public list prices returned by `/v1/models`.
 */
export function computeUsageCostBreakdown(
  usage: { promptTokens: number; cachedTokens: number; completionTokens: number },
  pricing: ModelPricing,
): UsageCostBreakdown {
  const prompt = Math.max(0, usage.promptTokens);
  const cached = Math.min(prompt, Math.max(0, usage.cachedTokens));
  const uncached = Math.max(0, prompt - cached);
  const completion = Math.max(0, usage.completionTokens);

  const inputRate = Math.max(0, pricing.inputPer1M);
  const cacheRate =
    pricing.cacheReadPer1M !== undefined ? Math.max(0, pricing.cacheReadPer1M) : inputRate;
  const outputRate = Math.max(0, pricing.outputPer1M);

  const uncachedInputCostUsd = (prompt / 1_000_000) * inputRate;
  const actualInputCostUsd =
    (uncached / 1_000_000) * inputRate + (cached / 1_000_000) * cacheRate;
  const inputSavingsUsd = Math.max(0, (cached / 1_000_000) * Math.max(0, inputRate - cacheRate));
  const outputCostUsd = (completion / 1_000_000) * outputRate;

  return {
    uncachedInputCostUsd: roundUsd(uncachedInputCostUsd),
    actualInputCostUsd: roundUsd(actualInputCostUsd),
    inputSavingsUsd: roundUsd(inputSavingsUsd),
    outputCostUsd: roundUsd(outputCostUsd),
  };
}

interface ModelUsageBucket {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  pricing?: ModelPricing;
}

const MAX_BARRIER_SAMPLES = 200;

function computeNearestRankPercentile(values: number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((pct / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export class TelemetryTracker {
  private totalRequests = 0;
  private swarmRuns = 0;
  private totalSubagents = 0;
  private requestedConcurrencyPeak = 0;
  private requestedConcurrencyLast = 0;
  private actualSimultaneousPeak = 0;
  private actualSimultaneousLast = 0;
  private serverBatchPeak: number | null = null;
  private serverBatchLast: number | null = null;
  private occupancyPeak: number | null = null;
  private occupancyLast: number | null = null;
  private occupancySum = 0;
  private occupancySamples = 0;
  private lastCompiledBatchBucket: number | null = null;
  private recommendedBatchSize: number | null = null;
  private promptTokens = 0;
  private cachedPromptTokens = 0;
  private completionTokens = 0;
  private ttftSumMs = 0;
  private ttftSamples = 0;
  private readonly barrierSamplesMs: number[] = [];
  private readonly stragglerRatioSamples: number[] = [];
  private stragglerBoostCount = 0;
  private prefixAlignedTokens = 0;
  private prefixUnalignedTokens = 0;
  private lastQueueDepth: number | null = null;
  private peakQueueDepth: number | null = null;
  private lastFanoutBudget: number | null = null;
  private backgroundTitleRequests = 0;
  private backgroundTitlePromptTokens = 0;
  private backgroundTitleCachedPromptTokens = 0;
  private backgroundTitleCompletionTokens = 0;
  private cacheStatusCounts: Record<CacheStatus, number> = {
    hit: 0,
    partial: 0,
    miss: 0,
    coalesced: 0,
  };
  private coalescedWaitSumMs = 0;
  private coalescedWaitSamples = 0;
  private lastPinGrantedS: number | null = null;
  private lastUpdatedAt: string | null = null;
  private readonly usageByModel = new Map<string, ModelUsageBucket>();
  private attachedBudget?: GlobalConcurrencyBudget;
  private lastBudgetSnapshot?: ConcurrencyBudgetSnapshot;
  private maxHierarchyDepthObserved = 0;
  private escalations = 0;
  private verificationRuns = 0;
  private verificationAccepted = 0;
  private verificationRejected = 0;
  private frontierRequests = 0;
  private frontierPromptTokens = 0;
  private frontierCachedPromptTokens = 0;
  private frontierCompletionTokens = 0;
  private hasFrontierChildDelegation = false;
  private lastEffectivePromptTokPerSec: number | null = null;
  private peakEffectivePromptTokPerSec: number | null = null;
  private lastFirstWaveCacheHitPct: number | null = null;
  private lastFirstWaveTheoreticalMaxCachePct: number | null = null;
  private lastFirstWaveCacheEfficiencyPct: number | null = null;
  private peakFirstWaveCacheEfficiencyPct: number | null = null;

  attachConcurrencyBudget(budget: GlobalConcurrencyBudget): void {
    this.attachedBudget = budget;
  }

  recordBudgetSnapshot(snapshot: ConcurrencyBudgetSnapshot): void {
    this.lastBudgetSnapshot = { ...snapshot };
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordHierarchyDepth(depth: number): void {
    if (typeof depth !== "number" || !Number.isFinite(depth) || depth < 0) return;
    const d = Math.floor(depth);
    if (d > this.maxHierarchyDepthObserved) {
      this.maxHierarchyDepthObserved = d;
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordEscalations(count: number): void {
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return;
    this.escalations += Math.floor(count);
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordVerification(report: SwarmVerificationReport): void {
    if (!report || report.status === "skipped") return;
    this.verificationRuns += 1;
    if (report.passed && report.status === "accepted") {
      this.verificationAccepted += 1;
    } else {
      this.verificationRejected += 1;
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordFrontierUsage(usage: {
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
  }): void {
    this.frontierRequests += 1;
    const p =
      typeof usage.promptTokens === "number" &&
      Number.isFinite(usage.promptTokens) &&
      usage.promptTokens > 0
        ? Math.floor(usage.promptTokens)
        : 0;
    const rawCached =
      typeof usage.cachedTokens === "number" &&
      Number.isFinite(usage.cachedTokens) &&
      usage.cachedTokens > 0
        ? Math.floor(usage.cachedTokens)
        : 0;
    const cached = p > 0 ? Math.min(p, rawCached) : rawCached;
    const c =
      typeof usage.completionTokens === "number" &&
      Number.isFinite(usage.completionTokens) &&
      usage.completionTokens > 0
        ? Math.floor(usage.completionTokens)
        : 0;
    this.frontierPromptTokens += p;
    this.frontierCachedPromptTokens += cached;
    this.frontierCompletionTokens += c;
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordPrefixAmortization(metrics: Partial<PrefixAmortizationMetrics>): void {
    if (
      typeof metrics.effectivePromptTokPerSec === "number" &&
      Number.isFinite(metrics.effectivePromptTokPerSec) &&
      metrics.effectivePromptTokPerSec >= 0
    ) {
      this.lastEffectivePromptTokPerSec = metrics.effectivePromptTokPerSec;
      if (
        this.peakEffectivePromptTokPerSec === null ||
        metrics.effectivePromptTokPerSec > this.peakEffectivePromptTokPerSec
      ) {
        this.peakEffectivePromptTokPerSec = metrics.effectivePromptTokPerSec;
      }
    }
    if (
      typeof metrics.firstWaveCacheHitPct === "number" &&
      Number.isFinite(metrics.firstWaveCacheHitPct)
    ) {
      this.lastFirstWaveCacheHitPct = metrics.firstWaveCacheHitPct;
    }
    if (
      typeof metrics.firstWaveTheoreticalMaxCachePct === "number" &&
      Number.isFinite(metrics.firstWaveTheoreticalMaxCachePct)
    ) {
      this.lastFirstWaveTheoreticalMaxCachePct = metrics.firstWaveTheoreticalMaxCachePct;
    }
    if (
      typeof metrics.firstWaveCacheEfficiencyPct === "number" &&
      Number.isFinite(metrics.firstWaveCacheEfficiencyPct)
    ) {
      this.lastFirstWaveCacheEfficiencyPct = metrics.firstWaveCacheEfficiencyPct;
      if (
        this.peakFirstWaveCacheEfficiencyPct === null ||
        metrics.firstWaveCacheEfficiencyPct > this.peakFirstWaveCacheEfficiencyPct
      ) {
        this.peakFirstWaveCacheEfficiencyPct = metrics.firstWaveCacheEfficiencyPct;
      }
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordFrontierChildDelegation(): void {
    this.hasFrontierChildDelegation = true;
    this.lastUpdatedAt = new Date().toISOString();
  }

  hasFrontierUsage(): boolean {
    return this.frontierRequests > 0;
  }

  getTopologyTreatment(): TopologyTreatment {
    if (this.maxHierarchyDepthObserved >= 2 || this.hasFrontierChildDelegation) {
      return "hierarchical_delegation";
    }
    if (this.swarmRuns > 0 || this.maxHierarchyDepthObserved >= 1) {
      return "flat_swarm";
    }
    return "single_agent";
  }

  private recordServerBatchSize(batchSize: number | undefined): void {
    if (typeof batchSize !== "number" || !Number.isFinite(batchSize) || batchSize < 1) return;
    const b = Math.floor(batchSize);
    this.serverBatchLast = b;
    if (this.serverBatchPeak === null || b > this.serverBatchPeak) {
      this.serverBatchPeak = b;
    }
  }

  private recordOccupancy(occupancy: number | undefined, bucket?: number): void {
    if (
      typeof occupancy === "number" &&
      Number.isFinite(occupancy) &&
      occupancy >= 0 &&
      occupancy <= 1
    ) {
      this.occupancyLast = occupancy;
      if (this.occupancyPeak === null || occupancy > this.occupancyPeak) {
        this.occupancyPeak = occupancy;
      }
      this.occupancySum += occupancy;
      this.occupancySamples += 1;
    }
    if (typeof bucket === "number" && Number.isFinite(bucket) && bucket >= 1) {
      this.lastCompiledBatchBucket = Math.floor(bucket);
    }
  }

  private recordPrefixAlignment(aligned: number | undefined, unaligned: number | undefined): void {
    if (typeof aligned === "number" && Number.isFinite(aligned) && aligned >= 0) {
      this.prefixAlignedTokens += Math.floor(aligned);
    }
    if (typeof unaligned === "number" && Number.isFinite(unaligned) && unaligned >= 0) {
      this.prefixUnalignedTokens += Math.floor(unaligned);
    }
  }

  private recordQueueDepth(queueDepth: number | undefined): void {
    if (typeof queueDepth !== "number" || !Number.isFinite(queueDepth) || queueDepth < 0) return;
    const q = Math.floor(queueDepth);
    this.lastQueueDepth = q;
    if (this.peakQueueDepth === null || q > this.peakQueueDepth) {
      this.peakQueueDepth = q;
    }
  }

  private recordFanoutBudget(fanoutBudget: number | undefined): void {
    if (typeof fanoutBudget !== "number" || !Number.isFinite(fanoutBudget) || fanoutBudget < 1) {
      return;
    }
    this.lastFanoutBudget = Math.floor(fanoutBudget);
  }

  recordBackgroundTitleRequest(): void {
    this.backgroundTitleRequests += 1;
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordBackgroundTitleUsage(usage: {
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
  }): void {
    const p =
      typeof usage.promptTokens === "number" &&
      Number.isFinite(usage.promptTokens) &&
      usage.promptTokens > 0
        ? Math.floor(usage.promptTokens)
        : 0;
    const rawCached =
      typeof usage.cachedTokens === "number" &&
      Number.isFinite(usage.cachedTokens) &&
      usage.cachedTokens > 0
        ? Math.floor(usage.cachedTokens)
        : 0;
    const cached = p > 0 ? Math.min(p, rawCached) : rawCached;
    const c =
      typeof usage.completionTokens === "number" &&
      Number.isFinite(usage.completionTokens) &&
      usage.completionTokens > 0
        ? Math.floor(usage.completionTokens)
        : 0;
    this.backgroundTitlePromptTokens += p;
    this.backgroundTitleCachedPromptTokens += cached;
    this.backgroundTitleCompletionTokens += c;
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordClientConcurrency(input: { requested?: number; actualSimultaneous?: number }): void {
    if (
      typeof input.requested === "number" &&
      Number.isFinite(input.requested) &&
      input.requested >= 1
    ) {
      const req = Math.floor(input.requested);
      this.requestedConcurrencyLast = req;
      if (req > this.requestedConcurrencyPeak) {
        this.requestedConcurrencyPeak = req;
      }
    }
    if (
      typeof input.actualSimultaneous === "number" &&
      Number.isFinite(input.actualSimultaneous) &&
      input.actualSimultaneous >= 1
    ) {
      const act = Math.floor(input.actualSimultaneous);
      this.actualSimultaneousLast = act;
      if (act > this.actualSimultaneousPeak) {
        this.actualSimultaneousPeak = act;
      }
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  private recordCacheMeta(meta: {
    cacheStatus?: CacheStatus;
    coalescedWaitMs?: number;
    pinGrantedS?: number;
  }): void {
    if (meta.cacheStatus) {
      this.cacheStatusCounts[meta.cacheStatus] += 1;
    }
    if (
      typeof meta.coalescedWaitMs === "number" &&
      Number.isFinite(meta.coalescedWaitMs) &&
      meta.coalescedWaitMs >= 0
    ) {
      this.coalescedWaitSumMs += meta.coalescedWaitMs;
      this.coalescedWaitSamples += 1;
    }
    if (
      typeof meta.pinGrantedS === "number" &&
      Number.isFinite(meta.pinGrantedS) &&
      meta.pinGrantedS >= 0
    ) {
      this.lastPinGrantedS = meta.pinGrantedS;
    }
  }

  private recordExtendedMeta(meta: {
    cacheStatus?: CacheStatus;
    coalescedWaitMs?: number;
    pinGrantedS?: number;
    prefixAlignedTokens?: number;
    prefixUnalignedTokens?: number;
    queueDepth?: number;
    stragglerBoosted?: boolean;
    physicalBatchOccupancy?: number;
    compiledBatchBucket?: number;
    fanoutBudget?: number;
  }): void {
    this.recordCacheMeta(meta);
    this.recordPrefixAlignment(meta.prefixAlignedTokens, meta.prefixUnalignedTokens);
    this.recordQueueDepth(meta.queueDepth);
    if (meta.stragglerBoosted === true) {
      this.stragglerBoostCount += 1;
    }
    this.recordOccupancy(meta.physicalBatchOccupancy, meta.compiledBatchBucket);
    this.recordFanoutBudget(meta.fanoutBudget);
  }

  private accumulateModelUsage(
    modelId: string | undefined,
    promptTokens: number,
    cachedTokens: number,
    completionTokens: number,
    pricing?: ModelPricing,
  ): void {
    const key = (modelId ?? "").trim() || "__default__";
    let bucket = this.usageByModel.get(key);
    if (!bucket) {
      bucket = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
      this.usageByModel.set(key, bucket);
    }
    bucket.promptTokens += promptTokens;
    bucket.cachedTokens += cachedTokens;
    bucket.completionTokens += completionTokens;
    if (pricing) {
      bucket.pricing = { ...pricing };
    }
  }

  recordHttpResponse(headers: Headers | Record<string, string | undefined>): {
    hasTtftHeader: boolean;
    batchSize?: number;
    recommendedBatchSize?: number;
    cacheStatus?: CacheStatus;
    coalescedWaitMs?: number;
    pinGrantedS?: number;
    affinityToken?: string;
    prefixAlignedTokens?: number;
    prefixUnalignedTokens?: number;
    queueDepth?: number;
    stragglerBoosted?: boolean;
    physicalBatchOccupancy?: number;
    compiledBatchBucket?: number;
    fanoutBudget?: number;
    recorded: HttpResponseHeaderFlags;
  } {
    const parsed = parseSwarmResponseHeaders(headers);

    this.totalRequests += 1;
    if (parsed.batchSize !== undefined) {
      this.recordServerBatchSize(parsed.batchSize);
    }
    if (parsed.recommendedBatchSize !== undefined) {
      this.recommendedBatchSize = parsed.recommendedBatchSize;
    }
    if (parsed.ttftMs !== undefined) {
      this.ttftSumMs += parsed.ttftMs;
      this.ttftSamples += 1;
    }
    this.recordExtendedMeta(parsed);
    this.lastUpdatedAt = new Date().toISOString();

    const recorded: HttpResponseHeaderFlags = {
      hasBatchSize: parsed.batchSize !== undefined,
      hasCacheStatus: parsed.cacheStatus !== undefined,
      hasCoalescedWaitMs: parsed.coalescedWaitMs !== undefined,
      hasPrefixAlignedTokens: parsed.prefixAlignedTokens !== undefined,
      hasPrefixUnalignedTokens: parsed.prefixUnalignedTokens !== undefined,
      hasQueueDepth: parsed.queueDepth !== undefined,
      hasStragglerBoostedTrue: parsed.stragglerBoosted === true,
      hasPhysicalBatchOccupancy: parsed.physicalBatchOccupancy !== undefined,
      hasCompiledBatchBucket: parsed.compiledBatchBucket !== undefined,
      hasFanoutBudget: parsed.fanoutBudget !== undefined,
    };

    return {
      hasTtftHeader: parsed.ttftMs !== undefined,
      ...(parsed.batchSize !== undefined ? { batchSize: parsed.batchSize } : {}),
      ...(parsed.recommendedBatchSize !== undefined
        ? { recommendedBatchSize: parsed.recommendedBatchSize }
        : {}),
      ...(parsed.cacheStatus !== undefined ? { cacheStatus: parsed.cacheStatus } : {}),
      ...(parsed.coalescedWaitMs !== undefined
        ? { coalescedWaitMs: parsed.coalescedWaitMs }
        : {}),
      ...(parsed.pinGrantedS !== undefined ? { pinGrantedS: parsed.pinGrantedS } : {}),
      ...(parsed.affinityToken !== undefined ? { affinityToken: parsed.affinityToken } : {}),
      ...(parsed.prefixAlignedTokens !== undefined
        ? { prefixAlignedTokens: parsed.prefixAlignedTokens }
        : {}),
      ...(parsed.prefixUnalignedTokens !== undefined
        ? { prefixUnalignedTokens: parsed.prefixUnalignedTokens }
        : {}),
      ...(parsed.queueDepth !== undefined ? { queueDepth: parsed.queueDepth } : {}),
      ...(parsed.stragglerBoosted !== undefined
        ? { stragglerBoosted: parsed.stragglerBoosted }
        : {}),
      ...(parsed.physicalBatchOccupancy !== undefined
        ? { physicalBatchOccupancy: parsed.physicalBatchOccupancy }
        : {}),
      ...(parsed.compiledBatchBucket !== undefined
        ? { compiledBatchBucket: parsed.compiledBatchBucket }
        : {}),
      ...(parsed.fanoutBudget !== undefined ? { fanoutBudget: parsed.fanoutBudget } : {}),
      recorded,
    };
  }

  /**
   * Records `cheepinfra` metadata parsed from the final SSE chunk or JSON body
   * while skipping any field already recorded from TTFT response headers for
   * the same request (zero double-counting).
   */
  recordStreamMeta(
    meta: CheepInfraStreamMeta,
    recordedHeaders?: HttpResponseHeaderFlags,
  ): void {
    if (!recordedHeaders?.hasBatchSize && meta.batchSize !== undefined) {
      this.recordServerBatchSize(meta.batchSize);
    }
    if (!recordedHeaders?.hasCacheStatus && meta.cacheStatus !== undefined) {
      this.cacheStatusCounts[meta.cacheStatus] += 1;
    }
    if (
      !recordedHeaders?.hasCoalescedWaitMs &&
      typeof meta.coalescedWaitMs === "number" &&
      Number.isFinite(meta.coalescedWaitMs) &&
      meta.coalescedWaitMs >= 0
    ) {
      this.coalescedWaitSumMs += meta.coalescedWaitMs;
      this.coalescedWaitSamples += 1;
    }
    if (!recordedHeaders?.hasPrefixAlignedTokens && meta.prefixAlignedTokens !== undefined) {
      this.recordPrefixAlignment(meta.prefixAlignedTokens, undefined);
    }
    if (!recordedHeaders?.hasPrefixUnalignedTokens && meta.prefixUnalignedTokens !== undefined) {
      this.recordPrefixAlignment(undefined, meta.prefixUnalignedTokens);
    }
    if (!recordedHeaders?.hasQueueDepth && meta.queueDepth !== undefined) {
      this.recordQueueDepth(meta.queueDepth);
    }
    if (!recordedHeaders?.hasStragglerBoostedTrue && meta.stragglerBoosted === true) {
      this.stragglerBoostCount += 1;
    }
    const occToRecord = !recordedHeaders?.hasPhysicalBatchOccupancy
      ? meta.physicalBatchOccupancy
      : undefined;
    const bucketToRecord = !recordedHeaders?.hasCompiledBatchBucket
      ? meta.compiledBatchBucket
      : undefined;
    if (occToRecord !== undefined || bucketToRecord !== undefined) {
      this.recordOccupancy(occToRecord, bucketToRecord);
    }
    if (!recordedHeaders?.hasFanoutBudget && meta.fanoutBudget !== undefined) {
      this.recordFanoutBudget(meta.fanoutBudget);
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordPrefixWarm(meta: {
    modelId?: string;
    pricing?: ModelPricing;
    promptTokens?: number;
    cacheStatus?: CacheStatus;
    pinGrantedS?: number;
    prefixAlignedTokens?: number;
  }): void {
    const p =
      typeof meta.promptTokens === "number" &&
      Number.isFinite(meta.promptTokens) &&
      meta.promptTokens > 0
        ? Math.floor(meta.promptTokens)
        : 0;
    if (p > 0) {
      this.recordUsage({
        ...(meta.modelId ? { modelId: meta.modelId } : {}),
        ...(meta.pricing ? { pricing: meta.pricing } : {}),
        promptTokens: p,
        cachedTokens: 0,
        completionTokens: 0,
      });
    }
    this.recordCacheMeta({
      ...(meta.cacheStatus !== undefined ? { cacheStatus: meta.cacheStatus } : {}),
      ...(meta.pinGrantedS !== undefined ? { pinGrantedS: meta.pinGrantedS } : {}),
    });
    if (meta.prefixAlignedTokens !== undefined) {
      this.recordPrefixAlignment(meta.prefixAlignedTokens, undefined);
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordUsage(usage: {
    modelId?: string;
    pricing?: ModelPricing;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    batchSize?: number;
    ttftMs?: number | null;
  }): void {
    const p =
      typeof usage.promptTokens === "number" &&
      Number.isFinite(usage.promptTokens) &&
      usage.promptTokens > 0
        ? Math.floor(usage.promptTokens)
        : 0;
    const rawCached =
      typeof usage.cachedTokens === "number" &&
      Number.isFinite(usage.cachedTokens) &&
      usage.cachedTokens > 0
        ? Math.floor(usage.cachedTokens)
        : 0;
    const cached = p > 0 ? Math.min(p, rawCached) : rawCached;
    const c =
      typeof usage.completionTokens === "number" &&
      Number.isFinite(usage.completionTokens) &&
      usage.completionTokens > 0
        ? Math.floor(usage.completionTokens)
        : 0;

    if (p > 0) this.promptTokens += p;
    if (cached > 0) this.cachedPromptTokens += cached;
    if (c > 0) this.completionTokens += c;

    if (p > 0 || cached > 0 || c > 0) {
      this.accumulateModelUsage(usage.modelId, p, cached, c, usage.pricing);
    }

    if (usage.batchSize !== undefined) {
      this.recordServerBatchSize(usage.batchSize);
    }
    if (typeof usage.ttftMs === "number" && Number.isFinite(usage.ttftMs) && usage.ttftMs >= 0) {
      this.ttftSumMs += usage.ttftMs;
      this.ttftSamples += 1;
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordWaveBarrier(barrierMs: number, stragglerRatio?: number): void {
    if (Number.isFinite(barrierMs) && barrierMs >= 0) {
      this.barrierSamplesMs.push(barrierMs);
      if (this.barrierSamplesMs.length > MAX_BARRIER_SAMPLES) {
        this.barrierSamplesMs.shift();
      }
    }
    if (typeof stragglerRatio === "number" && Number.isFinite(stragglerRatio) && stragglerRatio > 0) {
      this.stragglerRatioSamples.push(stragglerRatio);
      if (this.stragglerRatioSamples.length > MAX_BARRIER_SAMPLES) {
        this.stragglerRatioSamples.shift();
      }
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordSwarmRun(run: SwarmRunResult, pricing?: ModelPricing): void {
    this.swarmRuns += 1;
    this.totalSubagents += run.results.length;
    this.recordClientConcurrency({
      requested: run.requestedConcurrency,
      actualSimultaneous: run.peakSimultaneousAgents,
    });

    let runPrompt = 0;
    let runCached = 0;
    let runCompletion = 0;

    for (const r of run.results) {
      this.totalRequests += 1;
      const p = r.promptTokens > 0 ? Math.floor(r.promptTokens) : 0;
      const cached = r.cachedTokens > 0 ? Math.min(p > 0 ? p : Math.floor(r.cachedTokens), Math.floor(r.cachedTokens)) : 0;
      const c = r.completionTokens > 0 ? Math.floor(r.completionTokens) : 0;
      runPrompt += p;
      runCached += cached;
      runCompletion += c;

      if (typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) && r.ttftMs >= 0) {
        this.ttftSumMs += r.ttftMs;
        this.ttftSamples += 1;
      }
      if (r.reportedBatchSize !== undefined) {
        this.recordServerBatchSize(r.reportedBatchSize);
      }
      if (typeof r.recommendedBatchSize === "number" && r.recommendedBatchSize > 0) {
        this.recommendedBatchSize = Math.floor(r.recommendedBatchSize);
      }
      this.recordExtendedMeta(r);
    }

    this.promptTokens += runPrompt;
    this.cachedPromptTokens += runCached;
    this.completionTokens += runCompletion;
    if (runPrompt > 0 || runCached > 0 || runCompletion > 0) {
      this.accumulateModelUsage(run.model, runPrompt, runCached, runCompletion, pricing);
    }
    if (typeof run.barrierMs === "number" && Number.isFinite(run.barrierMs) && run.barrierMs >= 0) {
      this.recordWaveBarrier(run.barrierMs, run.stragglerRatio);
    }
    if (typeof run.hierarchyDepth === "number") {
      this.recordHierarchyDepth(run.hierarchyDepth);
    }
    if (Array.isArray(run.escalations) && run.escalations.length > 0) {
      this.recordEscalations(run.escalations.length);
    }
    if (run.verification) {
      this.recordVerification(run.verification);
    }
    this.recordPrefixAmortization({
      effectivePromptTokPerSec: run.effectivePromptTokPerSec ?? undefined,
      firstWaveCacheHitPct: run.firstWaveCacheHitPct ?? undefined,
      firstWaveTheoreticalMaxCachePct: run.firstWaveTheoreticalMaxCachePct ?? undefined,
      firstWaveCacheEfficiencyPct: run.firstWaveCacheEfficiencyPct ?? undefined,
    });

    this.lastUpdatedAt = new Date().toISOString();
  }

  recordSwarmWaveRun(
    run: SwarmWaveRunResult,
    pricing?: ModelPricing,
    extra?: {
      peakWaveSize?: number;
      lastWaveSize?: number;
      requestMeta?: Array<{
        ttftMs: number | null;
        reportedBatchSize?: number;
        recommendedBatchSize?: number;
        cacheStatus?: CacheStatus;
        coalescedWaitMs?: number;
        pinGrantedS?: number;
        prefixAlignedTokens?: number;
        prefixUnalignedTokens?: number;
        queueDepth?: number;
        stragglerBoosted?: boolean;
        physicalBatchOccupancy?: number;
        compiledBatchBucket?: number;
        fanoutBudget?: number;
      }>;
    },
  ): void {
    this.swarmRuns += 1;
    this.totalSubagents += run.results.length;
    this.recordClientConcurrency({
      requested: run.requestedConcurrency,
      actualSimultaneous: run.peakSimultaneousAgents,
    });

    if (extra?.requestMeta && extra.requestMeta.length > 0) {
      for (const req of extra.requestMeta) {
        this.totalRequests += 1;
        if (typeof req.ttftMs === "number" && Number.isFinite(req.ttftMs) && req.ttftMs >= 0) {
          this.ttftSumMs += req.ttftMs;
          this.ttftSamples += 1;
        }
        if (req.reportedBatchSize !== undefined) {
          this.recordServerBatchSize(req.reportedBatchSize);
        }
        if (typeof req.recommendedBatchSize === "number" && req.recommendedBatchSize > 0) {
          this.recommendedBatchSize = Math.floor(req.recommendedBatchSize);
        }
        this.recordExtendedMeta(req);
      }
    } else {
      const turnReqCount = run.turnSummaries.reduce((acc, s) => acc + s.activeWorkers, 0);
      this.totalRequests += turnReqCount > 0 ? turnReqCount : run.results.length;
      for (const r of run.results) {
        if (typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) && r.ttftMs >= 0) {
          this.ttftSumMs += r.ttftMs;
          this.ttftSamples += 1;
        }
        if (r.reportedBatchSize !== undefined) {
          this.recordServerBatchSize(r.reportedBatchSize);
        }
        if (typeof r.recommendedBatchSize === "number" && r.recommendedBatchSize > 0) {
          this.recommendedBatchSize = Math.floor(r.recommendedBatchSize);
        }
        this.recordExtendedMeta(r);
      }
    }

    const runPrompt = Math.max(0, Math.floor(run.totalPromptTokens));
    const rawCached = Math.max(0, Math.floor(run.totalCachedTokens));
    const runCached = runPrompt > 0 ? Math.min(runPrompt, rawCached) : rawCached;
    const runCompletion = Math.max(0, Math.floor(run.totalCompletionTokens));

    this.promptTokens += runPrompt;
    this.cachedPromptTokens += runCached;
    this.completionTokens += runCompletion;
    if (runPrompt > 0 || runCached > 0 || runCompletion > 0) {
      this.accumulateModelUsage(run.model, runPrompt, runCached, runCompletion, pricing);
    }

    let recordedAnyWaveBarrier = false;
    for (const summary of run.turnSummaries) {
      if (
        typeof summary.barrierMs === "number" &&
        Number.isFinite(summary.barrierMs) &&
        summary.barrierMs >= 0
      ) {
        this.recordWaveBarrier(summary.barrierMs, summary.stragglerRatio);
        recordedAnyWaveBarrier = true;
      }
    }
    if (
      !recordedAnyWaveBarrier &&
      typeof run.barrierMs === "number" &&
      Number.isFinite(run.barrierMs) &&
      run.barrierMs >= 0
    ) {
      this.recordWaveBarrier(run.barrierMs, run.stragglerRatio);
    }
    if (typeof run.hierarchyDepth === "number") {
      this.recordHierarchyDepth(run.hierarchyDepth);
    }
    if (Array.isArray(run.escalations) && run.escalations.length > 0) {
      this.recordEscalations(run.escalations.length);
    }
    if (run.verification) {
      this.recordVerification(run.verification);
    }
    this.recordPrefixAmortization({
      effectivePromptTokPerSec: run.effectivePromptTokPerSec ?? undefined,
      firstWaveCacheHitPct: run.firstWaveCacheHitPct ?? undefined,
      firstWaveTheoreticalMaxCachePct: run.firstWaveTheoreticalMaxCachePct ?? undefined,
      firstWaveCacheEfficiencyPct: run.firstWaveCacheEfficiencyPct ?? undefined,
    });

    this.lastUpdatedAt = new Date().toISOString();
  }

  reset(): void {
    this.totalRequests = 0;
    this.swarmRuns = 0;
    this.totalSubagents = 0;
    this.requestedConcurrencyPeak = 0;
    this.requestedConcurrencyLast = 0;
    this.actualSimultaneousPeak = 0;
    this.actualSimultaneousLast = 0;
    this.serverBatchPeak = null;
    this.serverBatchLast = null;
    this.occupancyPeak = null;
    this.occupancyLast = null;
    this.occupancySum = 0;
    this.occupancySamples = 0;
    this.lastCompiledBatchBucket = null;
    this.recommendedBatchSize = null;
    this.promptTokens = 0;
    this.cachedPromptTokens = 0;
    this.completionTokens = 0;
    this.ttftSumMs = 0;
    this.ttftSamples = 0;
    this.barrierSamplesMs.length = 0;
    this.stragglerRatioSamples.length = 0;
    this.stragglerBoostCount = 0;
    this.prefixAlignedTokens = 0;
    this.prefixUnalignedTokens = 0;
    this.lastQueueDepth = null;
    this.peakQueueDepth = null;
    this.lastFanoutBudget = null;
    this.backgroundTitleRequests = 0;
    this.backgroundTitlePromptTokens = 0;
    this.backgroundTitleCachedPromptTokens = 0;
    this.backgroundTitleCompletionTokens = 0;
    this.cacheStatusCounts = { hit: 0, partial: 0, miss: 0, coalesced: 0 };
    this.coalescedWaitSumMs = 0;
    this.coalescedWaitSamples = 0;
    this.lastPinGrantedS = null;
    this.lastUpdatedAt = null;
    this.usageByModel.clear();
    this.lastBudgetSnapshot = undefined;
    this.maxHierarchyDepthObserved = 0;
    this.escalations = 0;
    this.verificationRuns = 0;
    this.verificationAccepted = 0;
    this.verificationRejected = 0;
    this.frontierRequests = 0;
    this.frontierPromptTokens = 0;
    this.frontierCachedPromptTokens = 0;
    this.frontierCompletionTokens = 0;
    this.hasFrontierChildDelegation = false;
    this.lastEffectivePromptTokPerSec = null;
    this.peakEffectivePromptTokPerSec = null;
    this.lastFirstWaveCacheHitPct = null;
    this.lastFirstWaveTheoreticalMaxCachePct = null;
    this.lastFirstWaveCacheEfficiencyPct = null;
    this.peakFirstWaveCacheEfficiencyPct = null;
  }

  snapshot(models?: NormalizedModel[]): SessionTelemetrySnapshot {
    const cacheHitPct =
      this.promptTokens > 0
        ? Math.min(100, Math.round((this.cachedPromptTokens / this.promptTokens) * 1000) / 10)
        : 0;
    const avgTtftMs =
      this.ttftSamples > 0 ? Math.round((this.ttftSumMs / this.ttftSamples) * 10) / 10 : null;

    const pricingByModel = new Map<string, ModelPricing>();
    if (models) {
      for (const m of models) {
        if (m.pricing) pricingByModel.set(m.id, m.pricing);
      }
    }

    let hasPricedUsage = false;
    let uncachedInputCostUsd = 0;
    let actualInputCostUsd = 0;
    let inputSavingsUsd = 0;
    let outputCostUsd = 0;

    for (const [modelId, bucket] of this.usageByModel.entries()) {
      const resolvedPricing = bucket.pricing ?? pricingByModel.get(modelId);
      if (!resolvedPricing) continue;
      hasPricedUsage = true;
      const cost = computeUsageCostBreakdown(bucket, resolvedPricing);
      uncachedInputCostUsd += cost.uncachedInputCostUsd;
      actualInputCostUsd += cost.actualInputCostUsd;
      inputSavingsUsd += cost.inputSavingsUsd;
      outputCostUsd += cost.outputCostUsd;
    }

    const roundedUncached = hasPricedUsage ? roundUsd(uncachedInputCostUsd) : null;
    const roundedActual = hasPricedUsage ? roundUsd(actualInputCostUsd) : null;
    const roundedSavings = hasPricedUsage ? roundUsd(inputSavingsUsd) : null;
    const roundedOutput = hasPricedUsage ? roundUsd(outputCostUsd) : null;
    const inputSavingsPct =
      roundedUncached !== null && roundedUncached > 0 && roundedSavings !== null
        ? Math.min(100, Math.round((roundedSavings / roundedUncached) * 1000) / 10)
        : hasPricedUsage
          ? 0
          : null;

    const totalPrefixTokens = this.prefixAlignedTokens + this.prefixUnalignedTokens;
    const prefixAlignmentPct =
      totalPrefixTokens > 0
        ? Math.min(100, Math.round((this.prefixAlignedTokens / totalPrefixTokens) * 1000) / 10)
        : null;
    const avgOccupancy =
      this.occupancySamples > 0
        ? Math.round((this.occupancySum / this.occupancySamples) * 10000) / 10000
        : null;
    const globalBudget: ConcurrencyBudgetSnapshot = this.attachedBudget
      ? this.attachedBudget.snapshot()
      : this.lastBudgetSnapshot
        ? { ...this.lastBudgetSnapshot }
        : {
            maxActiveSequences: 8,
            currentActive: 0,
            currentQueued: 0,
            peakActive: 0,
            totalAcquires: 0,
            slotReclamations: 0,
            avgQueueWaitMs: 0,
            maxQueueWaitMs: 0,
            perModelActive: {},
            perModelPeak: {},
            perModelCaps: {},
          };
    const frontierTotal = this.frontierPromptTokens + this.frontierCompletionTokens;
    const delegatedTotal = this.promptTokens + this.completionTokens;
    const combinedTotal = frontierTotal + delegatedTotal;
    const delegatedTokenSharePct =
      combinedTotal > 0 ? Math.round((delegatedTotal / combinedTotal) * 1000) / 10 : null;
    const verificationPassRate =
      this.verificationRuns > 0
        ? Math.round((this.verificationAccepted / this.verificationRuns) * 1000) / 10
        : null;

    return {
      totalRequests: this.totalRequests,
      swarmRuns: this.swarmRuns,
      totalSubagents: this.totalSubagents,
      requestedConcurrency: {
        peak: this.requestedConcurrencyPeak,
        last: this.requestedConcurrencyLast,
      },
      actualSimultaneousExecution: {
        peak: this.actualSimultaneousPeak,
        last: this.actualSimultaneousLast,
      },
      serverReportedBatchSize: {
        peak: this.serverBatchPeak,
        last: this.serverBatchLast,
      },
      physicalBatchOccupancy: {
        peak: this.occupancyPeak,
        last: this.occupancyLast,
        avg: avgOccupancy,
        samples: this.occupancySamples,
        lastBucket: this.lastCompiledBatchBucket,
      },
      peakBatchSize: this.serverBatchPeak ?? 0,
      lastBatchSize: this.serverBatchLast ?? 0,
      recommendedBatchSize: this.recommendedBatchSize,
      promptTokens: this.promptTokens,
      cachedPromptTokens: this.cachedPromptTokens,
      completionTokens: this.completionTokens,
      cacheHitPct,
      avgTtftMs,
      barrierP95Ms: computeNearestRankPercentile(this.barrierSamplesMs, 95),
      avgStragglerRatio:
        this.stragglerRatioSamples.length > 0
          ? Math.round(
              (this.stragglerRatioSamples.reduce((a, b) => a + b, 0) /
                this.stragglerRatioSamples.length) *
                100,
            ) / 100
          : null,
      stragglerBoostCount: this.stragglerBoostCount,
      prefixAlignedTokens: this.prefixAlignedTokens,
      prefixUnalignedTokens: this.prefixUnalignedTokens,
      prefixAlignmentPct,
      lastQueueDepth: this.lastQueueDepth,
      peakQueueDepth: this.peakQueueDepth,
      lastFanoutBudget: this.lastFanoutBudget,
      backgroundTitleRequests: this.backgroundTitleRequests,
      backgroundTitleTokens: {
        promptTokens: this.backgroundTitlePromptTokens,
        cachedPromptTokens: this.backgroundTitleCachedPromptTokens,
        completionTokens: this.backgroundTitleCompletionTokens,
      },
      cacheStatusCounts: { ...this.cacheStatusCounts },
      avgCoalescedWaitMs:
        this.coalescedWaitSamples > 0
          ? Math.round((this.coalescedWaitSumMs / this.coalescedWaitSamples) * 10) / 10
          : null,
      lastPinGrantedS: this.lastPinGrantedS,
      estimatedInputSavingsUsd: roundedSavings,
      estimatedUncachedInputCostUsd: roundedUncached,
      estimatedActualInputCostUsd: roundedActual,
      estimatedOutputCostUsd: roundedOutput,
      inputSavingsPct,
      topologyTreatment: this.getTopologyTreatment(),
      maxHierarchyDepthObserved: this.maxHierarchyDepthObserved,
      globalBudget,
      escalations: this.escalations,
      verification: {
        runs: this.verificationRuns,
        accepted: this.verificationAccepted,
        rejected: this.verificationRejected,
        passRate: verificationPassRate,
      },
      frontierTokens: {
        requests: this.frontierRequests,
        promptTokens: this.frontierPromptTokens,
        cachedPromptTokens: this.frontierCachedPromptTokens,
        completionTokens: this.frontierCompletionTokens,
      },
      delegatedTokens: {
        requests: this.totalRequests,
        promptTokens: this.promptTokens,
        cachedPromptTokens: this.cachedPromptTokens,
        completionTokens: this.completionTokens,
      },
      delegatedTokenSharePct,
      prefixAmortization: {
        lastEffectivePromptTokPerSec: this.lastEffectivePromptTokPerSec,
        peakEffectivePromptTokPerSec: this.peakEffectivePromptTokPerSec,
        lastFirstWaveCacheHitPct: this.lastFirstWaveCacheHitPct,
        lastFirstWaveTheoreticalMaxCachePct: this.lastFirstWaveTheoreticalMaxCachePct,
        lastFirstWaveCacheEfficiencyPct: this.lastFirstWaveCacheEfficiencyPct,
        peakFirstWaveCacheEfficiencyPct: this.peakFirstWaveCacheEfficiencyPct,
      },
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  formatMarkdownReceipt(opts?: {
    baseUrl?: string;
    models?: NormalizedModel[];
    autoBatchLine?: string;
  }): string {
    const snap = this.snapshot(opts?.models);
    const lines: string[] = [
      "### cheepinfra session status",
      "",
    ];
    if (opts?.baseUrl) {
      lines.push(`- **endpoint:** \`${opts.baseUrl}\``);
    }
    const recBatchSuffix =
      snap.recommendedBatchSize !== null && Number.isFinite(snap.recommendedBatchSize)
        ? ` · recommended \`B=${snap.recommendedBatchSize}\``
        : "";
    const serverBatchLine =
      snap.serverReportedBatchSize.peak !== null && Number.isFinite(snap.serverReportedBatchSize.peak)
        ? `peak \`B=${snap.serverReportedBatchSize.peak}\` · last \`B=${snap.serverReportedBatchSize.last ?? snap.serverReportedBatchSize.peak}\`${recBatchSuffix}`
        : `— (unreported)${recBatchSuffix}`;
    const fmtPct = (v: number | null) =>
      v !== null && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "—";
    const bucketSuffix =
      snap.physicalBatchOccupancy.lastBucket !== null &&
      Number.isFinite(snap.physicalBatchOccupancy.lastBucket)
        ? ` (bucket \`${snap.physicalBatchOccupancy.lastBucket}\`)`
        : "";
    const occupancyLine =
      snap.physicalBatchOccupancy.samples > 0
        ? `peak \`${fmtPct(snap.physicalBatchOccupancy.peak)}\` · avg \`${fmtPct(snap.physicalBatchOccupancy.avg)}\` · last \`${fmtPct(snap.physicalBatchOccupancy.last)}\`${bucketSuffix}`
        : "— (unreported)";
    const avgWaitMs = Number.isFinite(snap.globalBudget.avgQueueWaitMs)
      ? Math.round(snap.globalBudget.avgQueueWaitMs * 10) / 10
      : 0;
    const cacheSegment =
      snap.promptTokens > 0
        ? `cached ${snap.cachedPromptTokens.toLocaleString("en-US")}, **${Number.isFinite(snap.cacheHitPct) ? snap.cacheHitPct : 0}%** hit`
        : "cached —";
    const avgTtftStr =
      snap.avgTtftMs !== null && Number.isFinite(snap.avgTtftMs) ? `${snap.avgTtftMs} ms` : "—";
    lines.push(
      `- **requests:** ${snap.totalRequests} · **swarm runs:** ${snap.swarmRuns} (${snap.totalSubagents} subagents)`,
      `- **requested concurrency:** peak \`${snap.requestedConcurrency.peak}\` · last \`${snap.requestedConcurrency.last}\``,
      `- **actual simultaneous execution:** peak \`${snap.actualSimultaneousExecution.peak}\` · last \`${snap.actualSimultaneousExecution.last}\``,
      `- **topology treatment:** \`${snap.topologyTreatment}\` · **max hierarchy depth:** \`${snap.maxHierarchyDepthObserved}\``,
      `- **global budget:** \`${snap.globalBudget.currentActive}/${snap.globalBudget.maxActiveSequences}\` active · peak \`${snap.globalBudget.peakActive}\` · queued \`${snap.globalBudget.currentQueued}\` · slot reclamations \`${snap.globalBudget.slotReclamations}\` · avg wait \`${avgWaitMs} ms\``,
      `- **server inference batch size:** ${serverBatchLine}`,
      `- **physical batch occupancy:** ${occupancyLine}`,
      `- **tokens:** prompt ${snap.promptTokens.toLocaleString("en-US")} (${cacheSegment}) · completion ${snap.completionTokens.toLocaleString("en-US")}`,
      `- **avg ttft:** ${avgTtftStr}`,
    );
    if (snap.prefixAlignedTokens > 0 || snap.prefixUnalignedTokens > 0) {
      const totalPfx = snap.prefixAlignedTokens + snap.prefixUnalignedTokens;
      const pctStr =
        snap.prefixAlignmentPct !== null && Number.isFinite(snap.prefixAlignmentPct)
          ? ` (${snap.prefixAlignmentPct}%)`
          : "";
      lines.push(
        `- **prefix alignment:** aligned ${snap.prefixAlignedTokens.toLocaleString("en-US")} / ${totalPfx.toLocaleString("en-US")} tok${pctStr} · unaligned ${snap.prefixUnalignedTokens.toLocaleString("en-US")} tok`,
      );
    }
    if (snap.stragglerBoostCount > 0) {
      lines.push(`- **straggler boosts:** ${snap.stragglerBoostCount}`);
    }
    if (snap.lastQueueDepth !== null || snap.peakQueueDepth !== null) {
      lines.push(
        `- **queue depth:** peak \`${snap.peakQueueDepth ?? 0}\` · last \`${snap.lastQueueDepth ?? 0}\``,
      );
    }
    if (
      (snap.barrierP95Ms !== null && Number.isFinite(snap.barrierP95Ms)) ||
      (snap.avgStragglerRatio !== null && Number.isFinite(snap.avgStragglerRatio))
    ) {
      const barrierParts: string[] = [];
      if (snap.barrierP95Ms !== null && Number.isFinite(snap.barrierP95Ms)) {
        barrierParts.push(`p95 ${snap.barrierP95Ms} ms`);
      }
      if (snap.avgStragglerRatio !== null && Number.isFinite(snap.avgStragglerRatio)) {
        barrierParts.push(`avg straggler ${snap.avgStragglerRatio.toFixed(2)}x`);
      }
      if (barrierParts.length > 0) {
        lines.push(`- **barrier:** ${barrierParts.join(" · ")}`);
      }
    }
    const totalCacheStatuses =
      snap.cacheStatusCounts.hit +
      snap.cacheStatusCounts.partial +
      snap.cacheStatusCounts.miss +
      snap.cacheStatusCounts.coalesced;
    if (
      totalCacheStatuses > 0 ||
      (snap.avgCoalescedWaitMs !== null && Number.isFinite(snap.avgCoalescedWaitMs)) ||
      (snap.lastPinGrantedS !== null && Number.isFinite(snap.lastPinGrantedS))
    ) {
      const parts: string[] = [];
      if (totalCacheStatuses > 0) {
        parts.push(
          `hit ${snap.cacheStatusCounts.hit} · partial ${snap.cacheStatusCounts.partial} · miss ${snap.cacheStatusCounts.miss} · coalesced ${snap.cacheStatusCounts.coalesced}`,
        );
      }
      if (snap.avgCoalescedWaitMs !== null && Number.isFinite(snap.avgCoalescedWaitMs)) {
        parts.push(`avg coalesce wait ${snap.avgCoalescedWaitMs} ms`);
      }
      if (snap.lastPinGrantedS !== null && Number.isFinite(snap.lastPinGrantedS)) {
        parts.push(`last pin ${snap.lastPinGrantedS}s`);
      }
      if (parts.length > 0) {
        lines.push(`- **cache status:** ${parts.join(" · ")}`);
      }
    }
    if (
      snap.estimatedInputSavingsUsd !== null &&
      snap.estimatedUncachedInputCostUsd !== null &&
      snap.estimatedActualInputCostUsd !== null
    ) {
      const pctPart =
        snap.inputSavingsPct !== null &&
        Number.isFinite(snap.inputSavingsPct) &&
        snap.inputSavingsPct > 0
          ? ` (-${snap.inputSavingsPct}% input spend)`
          : "";
      const outPart =
        snap.estimatedOutputCostUsd !== null && Number.isFinite(snap.estimatedOutputCostUsd)
          ? ` · est. output ${formatUsd(snap.estimatedOutputCostUsd)}`
          : "";
      lines.push(
        `- **cache savings (est.):** saved **${formatUsd(snap.estimatedInputSavingsUsd)}**${pctPart} · est. input ${formatUsd(snap.estimatedActualInputCostUsd)} vs ${formatUsd(snap.estimatedUncachedInputCostUsd)} uncached${outPart}`,
      );
    }
    if (
      (snap.prefixAmortization.lastEffectivePromptTokPerSec !== null &&
        Number.isFinite(snap.prefixAmortization.lastEffectivePromptTokPerSec)) ||
      (snap.prefixAmortization.lastFirstWaveCacheEfficiencyPct !== null &&
        Number.isFinite(snap.prefixAmortization.lastFirstWaveCacheEfficiencyPct))
    ) {
      const amortParts: string[] = [];
      if (
        snap.prefixAmortization.lastEffectivePromptTokPerSec !== null &&
        Number.isFinite(snap.prefixAmortization.lastEffectivePromptTokPerSec)
      ) {
        amortParts.push(
          `effective prompt \`${snap.prefixAmortization.lastEffectivePromptTokPerSec.toFixed(1)} tok/s\`` +
            (snap.prefixAmortization.peakEffectivePromptTokPerSec !== null &&
            Number.isFinite(snap.prefixAmortization.peakEffectivePromptTokPerSec)
              ? ` (peak \`${snap.prefixAmortization.peakEffectivePromptTokPerSec.toFixed(1)}\`)`
              : ""),
        );
      }
      if (
        snap.prefixAmortization.lastFirstWaveCacheEfficiencyPct !== null &&
        Number.isFinite(snap.prefixAmortization.lastFirstWaveCacheEfficiencyPct)
      ) {
        amortParts.push(
          `wave-1 cache efficiency \`${snap.prefixAmortization.lastFirstWaveCacheEfficiencyPct.toFixed(2)}%\`` +
            (snap.prefixAmortization.lastFirstWaveCacheHitPct !== null &&
            Number.isFinite(snap.prefixAmortization.lastFirstWaveCacheHitPct) &&
            snap.prefixAmortization.lastFirstWaveTheoreticalMaxCachePct !== null &&
            Number.isFinite(snap.prefixAmortization.lastFirstWaveTheoreticalMaxCachePct)
              ? ` (${snap.prefixAmortization.lastFirstWaveCacheHitPct.toFixed(2)}% / ${snap.prefixAmortization.lastFirstWaveTheoreticalMaxCachePct.toFixed(2)}%)`
              : ""),
        );
      }
      if (amortParts.length > 0) {
        lines.push(`- **prefix amortization:** ${amortParts.join(" · ")}`);
      }
    }
    if (snap.frontierTokens.requests > 0 || snap.delegatedTokenSharePct !== null) {
      const fTotal = snap.frontierTokens.promptTokens + snap.frontierTokens.completionTokens;
      const dTotal = snap.delegatedTokens.promptTokens + snap.delegatedTokens.completionTokens;
      const shareStr =
        snap.delegatedTokenSharePct !== null && Number.isFinite(snap.delegatedTokenSharePct)
          ? `**${snap.delegatedTokenSharePct}%** delegated`
          : "—";
      lines.push(
        `- **frontier vs delegated:** ${shareStr} · frontier ${fTotal.toLocaleString("en-US")} tok (${snap.frontierTokens.requests} req) · delegated ${dTotal.toLocaleString("en-US")} tok (${snap.delegatedTokens.requests} req)`,
      );
    }
    if (snap.escalations > 0) {
      lines.push(`- **escalations:** ${snap.escalations}`);
    }
    if (snap.verification.runs > 0) {
      const rateStr =
        snap.verification.passRate !== null && Number.isFinite(snap.verification.passRate)
          ? ` (${snap.verification.passRate}%)`
          : "";
      lines.push(
        `- **verification:** ${snap.verification.accepted}/${snap.verification.runs} accepted${rateStr} · ${snap.verification.rejected} rejected`,
      );
    }
    if (opts?.autoBatchLine && opts.autoBatchLine.trim()) {
      const trimmed = opts.autoBatchLine.trim();
      lines.push(trimmed.startsWith("- ") ? trimmed : `- **experimental auto-batch:** ${trimmed}`);
    }
    if (opts?.models && opts.models.length > 0) {
      lines.push(
        "",
        "| model | status | modalities | efforts | max parallel | context / out | list price (in / cached / out per 1M) |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const m of opts.models) {
        const mods = escapeMdCell(
          (m.inputModalities.length > 0 ? m.inputModalities : ["text"]).join(", "),
        );
        const efforts = m.effortLevels.length > 0 ? escapeMdCell(m.effortLevels.join(", ")) : "—";
        const priceStr = m.pricing
          ? `${formatPricePer1M(m.pricing.inputPer1M)} / ${formatPricePer1M(m.pricing.cacheReadPer1M)} / ${formatPricePer1M(m.pricing.outputPer1M)}`
          : "—";
        const ctxStr = Number.isFinite(m.contextWindow)
          ? m.contextWindow.toLocaleString("en-US")
          : "—";
        const outStr = Number.isFinite(m.maxOutputTokens)
          ? m.maxOutputTokens.toLocaleString("en-US")
          : "—";
        lines.push(
          `| \`${escapeMdCell(m.id)}\` | ${escapeMdCell(m.status)} | ${mods} | ${efforts} | ${m.swarm.maxParallelAgents} | ${ctxStr} / ${outStr} | ${priceStr} |`,
        );
      }
    }
    return lines.join("\n");
  }
}
