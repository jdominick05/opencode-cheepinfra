import type {
  ModelPricing,
  NormalizedModel,
  SessionTelemetrySnapshot,
  SwarmRunResult,
} from "./types.js";

function getHeader(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const num = Number(raw.trim());
  return Number.isFinite(num) && num >= 0 ? num : undefined;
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

export class TelemetryTracker {
  private totalRequests = 0;
  private swarmRuns = 0;
  private totalSubagents = 0;
  private peakBatchSize = 0;
  private lastBatchSize = 0;
  private recommendedBatchSize: number | null = null;
  private promptTokens = 0;
  private cachedPromptTokens = 0;
  private completionTokens = 0;
  private ttftSumMs = 0;
  private ttftSamples = 0;
  private lastUpdatedAt: string | null = null;
  private readonly usageByModel = new Map<string, ModelUsageBucket>();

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
    recommendedBatchSize?: number;
  } {
    const batch = parseFiniteNumber(getHeader(headers, "x-cheepinfra-batch-size"));
    const ttft = parseFiniteNumber(getHeader(headers, "x-cheepinfra-ttft-ms"));
    const recommended = parseFiniteNumber(getHeader(headers, "x-cheepinfra-recommended-batch"));

    this.totalRequests += 1;
    if (batch !== undefined && batch > 0) {
      const b = Math.floor(batch);
      this.lastBatchSize = b;
      if (b > this.peakBatchSize) this.peakBatchSize = b;
    }
    if (recommended !== undefined && recommended > 0) {
      this.recommendedBatchSize = Math.floor(recommended);
    }
    if (ttft !== undefined) {
      this.ttftSumMs += ttft;
      this.ttftSamples += 1;
    }
    this.lastUpdatedAt = new Date().toISOString();

    return {
      hasTtftHeader: ttft !== undefined,
      ...(recommended !== undefined && recommended > 0
        ? { recommendedBatchSize: Math.floor(recommended) }
        : {}),
    };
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

    if (
      typeof usage.batchSize === "number" &&
      Number.isFinite(usage.batchSize) &&
      usage.batchSize > 0
    ) {
      const b = Math.floor(usage.batchSize);
      this.lastBatchSize = b;
      if (b > this.peakBatchSize) this.peakBatchSize = b;
    }
    if (typeof usage.ttftMs === "number" && Number.isFinite(usage.ttftMs) && usage.ttftMs >= 0) {
      this.ttftSumMs += usage.ttftMs;
      this.ttftSamples += 1;
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordSwarmRun(run: SwarmRunResult, pricing?: ModelPricing): void {
    this.swarmRuns += 1;
    this.totalSubagents += run.results.length;
    const runBatch = run.effectiveWaveSize ?? run.batchSize;
    if (runBatch > 0) {
      this.lastBatchSize = runBatch;
      if (runBatch > this.peakBatchSize) this.peakBatchSize = runBatch;
    }
    if (run.batchSize > this.peakBatchSize && run.effectiveWaveSize === undefined) {
      this.peakBatchSize = run.batchSize;
    }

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
      if (typeof r.reportedBatchSize === "number" && r.reportedBatchSize > this.peakBatchSize) {
        this.peakBatchSize = Math.floor(r.reportedBatchSize);
      }
      if (typeof r.recommendedBatchSize === "number" && r.recommendedBatchSize > 0) {
        this.recommendedBatchSize = Math.floor(r.recommendedBatchSize);
      }
    }

    this.promptTokens += runPrompt;
    this.cachedPromptTokens += runCached;
    this.completionTokens += runCompletion;
    if (runPrompt > 0 || runCached > 0 || runCompletion > 0) {
      this.accumulateModelUsage(run.model, runPrompt, runCached, runCompletion, pricing);
    }

    this.lastUpdatedAt = new Date().toISOString();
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

    return {
      totalRequests: this.totalRequests,
      swarmRuns: this.swarmRuns,
      totalSubagents: this.totalSubagents,
      peakBatchSize: this.peakBatchSize,
      lastBatchSize: this.lastBatchSize,
      recommendedBatchSize: this.recommendedBatchSize,
      promptTokens: this.promptTokens,
      cachedPromptTokens: this.cachedPromptTokens,
      completionTokens: this.completionTokens,
      cacheHitPct,
      avgTtftMs,
      estimatedInputSavingsUsd: roundedSavings,
      estimatedUncachedInputCostUsd: roundedUncached,
      estimatedActualInputCostUsd: roundedActual,
      estimatedOutputCostUsd: roundedOutput,
      inputSavingsPct,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  formatMarkdownReceipt(opts?: { baseUrl?: string; models?: NormalizedModel[] }): string {
    const snap = this.snapshot(opts?.models);
    const lines: string[] = [
      "### cheepinfra session status",
      "",
    ];
    if (opts?.baseUrl) {
      lines.push(`- **endpoint:** \`${opts.baseUrl}\``);
    }
    const recBatchSuffix =
      snap.recommendedBatchSize !== null ? ` · recommended \`B=${snap.recommendedBatchSize}\`` : "";
    lines.push(
      `- **requests:** ${snap.totalRequests} · **swarm runs:** ${snap.swarmRuns} (${snap.totalSubagents} subagents)`,
      `- **batch size:** peak \`B=${snap.peakBatchSize || 0}\` · last \`B=${snap.lastBatchSize || 0}\`${recBatchSuffix}`,
      `- **tokens:** prompt ${snap.promptTokens.toLocaleString("en-US")} (cached ${snap.cachedPromptTokens.toLocaleString("en-US")}, **${snap.cacheHitPct}%** hit) · completion ${snap.completionTokens.toLocaleString("en-US")}`,
      `- **avg ttft:** ${snap.avgTtftMs !== null ? `${snap.avgTtftMs} ms` : "—"}`,
    );
    if (
      snap.estimatedInputSavingsUsd !== null &&
      snap.estimatedUncachedInputCostUsd !== null &&
      snap.estimatedActualInputCostUsd !== null
    ) {
      const pctPart =
        snap.inputSavingsPct !== null && snap.inputSavingsPct > 0
          ? ` (-${snap.inputSavingsPct}% input spend)`
          : "";
      const outPart =
        snap.estimatedOutputCostUsd !== null
          ? ` · est. output ${formatUsd(snap.estimatedOutputCostUsd)}`
          : "";
      lines.push(
        `- **cache savings (est.):** saved **${formatUsd(snap.estimatedInputSavingsUsd)}**${pctPart} · est. input ${formatUsd(snap.estimatedActualInputCostUsd)} vs ${formatUsd(snap.estimatedUncachedInputCostUsd)} uncached${outPart}`,
      );
    }
    if (opts?.models && opts.models.length > 0) {
      lines.push(
        "",
        "| model | status | modalities | efforts | max parallel | context / out | list price (in / cached / out per 1M) |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const m of opts.models) {
        const mods = (m.inputModalities.length > 0 ? m.inputModalities : ["text"]).join(", ");
        const priceStr = m.pricing
          ? `$${m.pricing.inputPer1M} / ${m.pricing.cacheReadPer1M !== undefined ? `$${m.pricing.cacheReadPer1M}` : "—"} / $${m.pricing.outputPer1M}`
          : "—";
        lines.push(
          `| \`${m.id}\` | ${m.status} | ${mods} | ${m.effortLevels.join(", ")} | ${m.swarm.maxParallelAgents} | ${m.contextWindow.toLocaleString("en-US")} / ${m.maxOutputTokens.toLocaleString("en-US")} | ${priceStr} |`,
        );
      }
    }
    return lines.join("\n");
  }
}
