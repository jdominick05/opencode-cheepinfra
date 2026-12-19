import type {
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

export class TelemetryTracker {
  private totalRequests = 0;
  private swarmRuns = 0;
  private totalSubagents = 0;
  private peakBatchSize = 0;
  private lastBatchSize = 0;
  private promptTokens = 0;
  private cachedPromptTokens = 0;
  private completionTokens = 0;
  private ttftSumMs = 0;
  private ttftSamples = 0;
  private lastUpdatedAt: string | null = null;

  recordHttpResponse(headers: Headers | Record<string, string | undefined>): void {
    const batch = parseFiniteNumber(getHeader(headers, "x-cheepinfra-batch-size"));
    const ttft = parseFiniteNumber(getHeader(headers, "x-cheepinfra-ttft-ms"));

    this.totalRequests += 1;
    if (batch !== undefined && batch > 0) {
      const b = Math.floor(batch);
      this.lastBatchSize = b;
      if (b > this.peakBatchSize) this.peakBatchSize = b;
    }
    if (ttft !== undefined) {
      this.ttftSumMs += ttft;
      this.ttftSamples += 1;
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  recordUsage(usage: {
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    batchSize?: number;
    ttftMs?: number | null;
  }): void {
    if (typeof usage.promptTokens === "number" && Number.isFinite(usage.promptTokens) && usage.promptTokens > 0) {
      this.promptTokens += Math.floor(usage.promptTokens);
    }
    if (typeof usage.cachedTokens === "number" && Number.isFinite(usage.cachedTokens) && usage.cachedTokens > 0) {
      this.cachedPromptTokens += Math.floor(usage.cachedTokens);
    }
    if (
      typeof usage.completionTokens === "number" &&
      Number.isFinite(usage.completionTokens) &&
      usage.completionTokens > 0
    ) {
      this.completionTokens += Math.floor(usage.completionTokens);
    }
    if (typeof usage.batchSize === "number" && Number.isFinite(usage.batchSize) && usage.batchSize > 0) {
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

  recordSwarmRun(run: SwarmRunResult): void {
    this.swarmRuns += 1;
    this.totalSubagents += run.results.length;
    if (run.batchSize > 0) {
      this.lastBatchSize = run.batchSize;
      if (run.batchSize > this.peakBatchSize) this.peakBatchSize = run.batchSize;
    }
    for (const r of run.results) {
      this.totalRequests += 1;
      if (r.promptTokens > 0) this.promptTokens += Math.floor(r.promptTokens);
      if (r.cachedTokens > 0) this.cachedPromptTokens += Math.floor(r.cachedTokens);
      if (r.completionTokens > 0) this.completionTokens += Math.floor(r.completionTokens);
      if (typeof r.ttftMs === "number" && Number.isFinite(r.ttftMs) && r.ttftMs >= 0) {
        this.ttftSumMs += r.ttftMs;
        this.ttftSamples += 1;
      }
      if (typeof r.reportedBatchSize === "number" && r.reportedBatchSize > this.peakBatchSize) {
        this.peakBatchSize = Math.floor(r.reportedBatchSize);
      }
    }
    this.lastUpdatedAt = new Date().toISOString();
  }

  snapshot(): SessionTelemetrySnapshot {
    const cacheHitPct =
      this.promptTokens > 0
        ? Math.min(100, Math.round((this.cachedPromptTokens / this.promptTokens) * 1000) / 10)
        : 0;
    const avgTtftMs =
      this.ttftSamples > 0 ? Math.round((this.ttftSumMs / this.ttftSamples) * 10) / 10 : null;
    return {
      totalRequests: this.totalRequests,
      swarmRuns: this.swarmRuns,
      totalSubagents: this.totalSubagents,
      peakBatchSize: this.peakBatchSize,
      lastBatchSize: this.lastBatchSize,
      promptTokens: this.promptTokens,
      cachedPromptTokens: this.cachedPromptTokens,
      completionTokens: this.completionTokens,
      cacheHitPct,
      avgTtftMs,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  formatMarkdownReceipt(opts?: { baseUrl?: string; models?: NormalizedModel[] }): string {
    const snap = this.snapshot();
    const lines: string[] = [
      "### cheepinfra session status",
      "",
    ];
    if (opts?.baseUrl) {
      lines.push(`- **endpoint:** \`${opts.baseUrl}\``);
    }
    lines.push(
      `- **requests:** ${snap.totalRequests} · **swarm runs:** ${snap.swarmRuns} (${snap.totalSubagents} subagents)`,
      `- **batch size:** peak \`B=${snap.peakBatchSize || 0}\` · last \`B=${snap.lastBatchSize || 0}\``,
      `- **tokens:** prompt ${snap.promptTokens.toLocaleString("en-US")} (cached ${snap.cachedPromptTokens.toLocaleString("en-US")}, **${snap.cacheHitPct}%** hit) · completion ${snap.completionTokens.toLocaleString("en-US")}`,
      `- **avg ttft:** ${snap.avgTtftMs !== null ? `${snap.avgTtftMs} ms` : "—"}`,
    );
    if (opts?.models && opts.models.length > 0) {
      lines.push(
        "",
        "| model | status | efforts (thinking) | max parallel | optimal batches | context |",
        "| --- | --- | --- | --- | --- | --- |",
      );
      for (const m of opts.models) {
        lines.push(
          `| \`${m.id}\` | ${m.status} | ${m.effortLevels.join(", ")} | ${m.swarm.maxParallelAgents} | [${m.swarm.optimalBatchSizes.join(", ")}] | ${m.contextWindow.toLocaleString("en-US")} |`,
        );
      }
    }
    return lines.join("\n");
  }
}
