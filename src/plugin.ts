import { Model, Plugin, Provider } from "@opencode/plugin";
import type { SessionRequestKind } from "@opencode/plugin/promise/session";
import type { Registration } from "@opencode/plugin/promise/registration";
import { Effect, Schema, type Types } from "effect";
import {
  CheepInfraClient,
  PATCH_TOOL_NAMES,
  SHELL_TOOL_NAMES,
  ResearchTelemetryRecorder,
  SWARM_PROTOCOL_VERSION,
  SwarmTopologyTracker,
  TelemetryTracker,
  WorkspaceIsolationManager,
  applyExperimentControlsToConfig,
  buildDelegationGuidance,
  buildSubagentSystemPrompt,
  buildSwarmRequestHeaders,
  buildSwarmSystemGuidance,
  buildWorkerPoliciesFromTasks,
  canonicalizeToolMap,
  computeHierarchicalCacheKey,
  computeIsolatedCacheKey,
  computePrefixFingerprint,
  createExperimentSnapshot,
  deduplicateTasks,
  detectWorkingDirParam,
  formatTenantScopedProjectId,
  formatUsd,
  isValidReasoningEffort,
  linkAbortSignals,
  partitionSystemParts,
  resolveConfig,
  rewriteToolArgsForWorktree,
  runIndependentVerification,
  stabilizeChatCompletionsPayload,
  tapResponseStream,
  type ChatMessage,
  type ChatToolDefinition,
  type CheepInfraPluginConfig,
  type ConcurrencyLease,
  type LiveSwarmSnapshot,
  type NormalizedModel,
  type PluginHookAudit,
  type SwarmEscalation,
  type SwarmRunResult,
  type SwarmTaskInput,
  type SwarmVerificationReport,
  type SwarmWaveRunResult,
  type ToolPermissionProfile,
  type VerificationCommandResult,
  type WorkerPatch,
  type WorkerWorkspace,
  type WorkspaceIntegrationReport,
} from "./core/index.js";
import { escapeMdCell, formatBlockquote, formatPricePer1M } from "./core/telemetry.js";
import { cheepinfraRpc } from "./rpc.js";

const SWARM_GUIDANCE_META_KEY = "cheepinfra-swarm-guidance";
const DELEGATION_GUIDANCE_META_KEY = "cheepinfra-delegation-guidance";
const MAX_TRACKED_SESSION_CACHE = 500;
const MAX_RECENT_SWARMS = 10;
const TELEMETRY_EMIT_THROTTLE_MS = 250;
const DEFAULT_WAVE_MAX_TURNS = 6;
const MAX_WAVE_MAX_TURNS = 20;
const DEFAULT_WAVE_TOOL_TIMEOUT_MS = 30_000;
const DEFAULT_WAVE_TOOL_ALLOWLIST = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "ls",
  "search",
  "find",
  "websearch",
]);
const EDIT_WAVE_TOOL_ALLOWLIST = new Set([
  ...DEFAULT_WAVE_TOOL_ALLOWLIST,
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "bash",
]);
const RECURSIVE_TOOL_PATTERN = /^cheepinfra_/i;

function resolveWaveToolAllowlist(opts: {
  explicitTools?: string[];
  permissionProfile: ToolPermissionProfile;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
}): Set<string> {
  let base: Set<string>;
  if (opts.explicitTools !== undefined) {
    base = new Set(opts.explicitTools.map((n) => n.toLowerCase()));
  } else if (opts.permissionProfile === "edit_isolated" || opts.permissionProfile === "full") {
    base = new Set(EDIT_WAVE_TOOL_ALLOWLIST);
  } else {
    base = new Set(DEFAULT_WAVE_TOOL_ALLOWLIST);
  }
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    const expAllowed = new Set(opts.allowedTools.map((n) => n.toLowerCase()));
    base = new Set([...base].filter((name) => expAllowed.has(name)));
  }
  if (opts.deniedTools && opts.deniedTools.length > 0) {
    for (const denied of opts.deniedTools) {
      base.delete(denied.toLowerCase());
    }
  }
  // Always block recursive cheepinfra_* tools regardless of profile.
  for (const name of [...base]) {
    if (RECURSIVE_TOOL_PATTERN.test(name)) {
      base.delete(name);
    }
  }
  return base;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedSet<K>(set: Set<K>, key: K, maxSize: number): void {
  if (set.has(key)) {
    set.delete(key);
  }
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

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
          "x-cheepinfra-protocol": SWARM_PROTOCOL_VERSION,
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

function formatOccupancyMetric(peak?: number | null, avg?: number | null): string {
  if (peak === undefined || peak === null || !Number.isFinite(peak)) return "— (unreported)";
  const peakStr = `${(peak * 100).toFixed(1)}%`;
  if (avg === undefined || avg === null || !Number.isFinite(avg)) return peakStr;
  return `peak ${peakStr} · avg ${(avg * 100).toFixed(1)}%`;
}

function formatEscalationsMarkdown(escalations?: SwarmEscalation[]): string[] {
  if (!escalations || escalations.length === 0) return [];
  const lines: string[] = [
    "",
    formatBlockquote(
      `**escalation needed (${escalations.length}):** `,
      "halt and request frontier/user decision before proceeding.",
    ),
  ];
  for (const esc of escalations) {
    const safeTitle = esc.taskTitle ? escapeMdCell(esc.taskTitle) : undefined;
    const safeWorkerId = esc.workerId ? escapeMdCell(esc.workerId) : undefined;
    const src = safeTitle
      ? `${safeTitle}${safeWorkerId ? ` (\`${safeWorkerId}\`)` : ""}`
      : safeWorkerId ?? "worker";
    const opts =
      esc.options.length > 0
        ? ` · options: ${esc.options.map((o) => o.replace(/(?:\r?\n)+/g, " ")).join(" | ")}`
        : "";
    const files =
      esc.affectedFiles && esc.affectedFiles.length > 0
        ? ` · files: ${esc.affectedFiles.map((f) => f.replace(/(?:\r?\n)+/g, " ")).join(", ")}`
        : "";
    lines.push(
      formatBlockquote(`- **${src}:** `, `${esc.blockingDecision} — ${esc.reason}${opts}${files}`),
    );
  }
  return lines;
}

function formatVerificationMarkdown(report?: SwarmVerificationReport): string[] {
  if (!report || report.status === "skipped") return [];
  const durStr = Number.isFinite(report.durationMs)
    ? `${(report.durationMs / 1000).toFixed(2)}s`
    : "—";
  const lines: string[] = [
    `- **verification:** \`${report.status}\` (${report.passed ? "passed" : "failed-closed"} · ${durStr})${report.verifierSummary ? ` — ${report.verifierSummary}` : ""}`,
  ];
  for (const c of report.checks) {
    const exitPart = c.exitCode !== undefined ? ` (exit ${c.exitCode})` : "";
    lines.push(`  - [${c.passed ? "pass" : "fail"}] \`${c.command ?? c.name}\`${exitPart}: ${c.summary}`);
  }
  return lines;
}

function formatAmortizationLine(result: {
  effectivePromptTokPerSec?: number | null;
  firstWaveCacheHitPct?: number | null;
  firstWaveTheoreticalMaxCachePct?: number | null;
  firstWaveCacheEfficiencyPct?: number | null;
  inheritedSharedContext?: boolean;
  hierarchyDepth?: number;
  topologyTreatment?: string;
}): string | undefined {
  const parts: string[] = [];
  if (
    result.effectivePromptTokPerSec !== undefined &&
    result.effectivePromptTokPerSec !== null &&
    Number.isFinite(result.effectivePromptTokPerSec)
  ) {
    parts.push(`effective prompt \`${result.effectivePromptTokPerSec.toFixed(1)} tok/s\``);
  }
  if (
    result.firstWaveCacheEfficiencyPct !== undefined &&
    result.firstWaveCacheEfficiencyPct !== null &&
    Number.isFinite(result.firstWaveCacheEfficiencyPct)
  ) {
    parts.push(
      `wave-1 cache efficiency \`${result.firstWaveCacheEfficiencyPct.toFixed(2)}%\`` +
        (result.firstWaveCacheHitPct !== null &&
        result.firstWaveCacheHitPct !== undefined &&
        Number.isFinite(result.firstWaveCacheHitPct) &&
        result.firstWaveTheoreticalMaxCachePct !== null &&
        result.firstWaveTheoreticalMaxCachePct !== undefined &&
        Number.isFinite(result.firstWaveTheoreticalMaxCachePct)
          ? ` (${result.firstWaveCacheHitPct.toFixed(2)}% / ${result.firstWaveTheoreticalMaxCachePct.toFixed(2)}%)`
          : ""),
    );
  }
  if (result.hierarchyDepth !== undefined && Number.isFinite(result.hierarchyDepth)) {
    parts.push(`depth \`${result.hierarchyDepth}\``);
  }
  if (result.inheritedSharedContext) {
    parts.push(`inherited prefix`);
  }
  if (result.topologyTreatment) {
    parts.push(`treatment \`${result.topologyTreatment}\``);
  }
  return parts.length > 0 ? `- **hierarchy & amortization:** ${parts.join(" · ")}` : undefined;
}

function formatSwarmMarkdown(result: SwarmRunResult, telemetry: TelemetryTracker): string {
  const snap = telemetry.snapshot();
  const durStr = Number.isFinite(result.durationMs)
    ? `${(result.durationMs / 1000).toFixed(2)}s`
    : "—";
  const tpsStr =
    result.aggTokPerSec !== null && Number.isFinite(result.aggTokPerSec)
      ? `${result.aggTokPerSec.toFixed(1)} tok/s`
      : "—";
  const cacheHitStr =
    result.totalPromptTokens > 0 && Number.isFinite(result.totalPromptTokens)
      ? `${((result.totalCachedTokens / result.totalPromptTokens) * 100).toFixed(1)}% (${result.totalCachedTokens.toLocaleString("en-US")}/${result.totalPromptTokens.toLocaleString("en-US")})`
      : "—";

  const waveInfo =
    result.waveCount && result.waveCount > 1
      ? ` (${result.waveCount} waves @ \`B=${result.effectiveWaveSize ?? result.batchSize}\`)`
      : "";
  const savingsPart =
    result.estimatedInputSavingsUsd !== undefined &&
    Number.isFinite(result.estimatedInputSavingsUsd) &&
    result.estimatedInputSavingsUsd > 0
      ? ` · **cache savings (est.):** ${formatUsd(result.estimatedInputSavingsUsd)}`
      : "";
  const barrierPart =
    result.barrierMs !== undefined && Number.isFinite(result.barrierMs)
      ? ` · **barrier:** ${Math.round(result.barrierMs)} ms${result.stragglerRatio !== undefined && Number.isFinite(result.stragglerRatio) ? ` (${result.stragglerRatio.toFixed(2)}x straggler)` : ""}`
      : "";
  const serverBatchStr =
    result.peakServerBatchSize !== undefined && Number.isFinite(result.peakServerBatchSize)
      ? `\`B=${result.peakServerBatchSize}\``
      : "— (unreported)";
  const occupancyStr = formatOccupancyMetric(
    result.peakPhysicalBatchOccupancy,
    result.avgPhysicalBatchOccupancy,
  );
  const autoBatchPart =
    result.autoBatchTarget !== undefined && Number.isFinite(result.autoBatchTarget)
      ? ` · **auto-batch:** \`B*=${result.autoBatchTarget}\` (${result.autoBatchReason ?? "default"})`
      : "";
  const sessionServerBatchStr =
    snap.serverReportedBatchSize.peak !== null && Number.isFinite(snap.serverReportedBatchSize.peak)
      ? `\`B=${snap.serverReportedBatchSize.peak}\``
      : "— (unreported)";

  const lines: string[] = [
    `### cheepinfra swarm receipt`,
    `- **run:** \`${escapeMdCell(result.runId)}\` · **path:** \`${result.executionPath}\` · **model:** \`${escapeMdCell(result.model)}\`${result.effort ? ` · **effort:** \`${escapeMdCell(result.effort)}\`` : ""}`,
    `- **batch:** \`B=${result.batchSize}\`${waveInfo}${autoBatchPart} · **throughput:** ${tpsStr} · **cache hit:** ${cacheHitStr}${savingsPart}${barrierPart} · **duration:** ${durStr}`,
    `- **requested concurrency:** \`${result.requestedConcurrency}\` · **actual simultaneous execution:** \`${result.peakSimultaneousAgents}\` · **server batch:** ${serverBatchStr} · **physical occupancy:** ${occupancyStr}`,
    `- **session peak:** server ${sessionServerBatchStr} · requested \`${snap.requestedConcurrency.peak}\` · simultaneous \`${snap.actualSimultaneousExecution.peak}\` · **total subagents:** ${snap.totalSubagents}`,
  ];
  const amortLine = formatAmortizationLine(result);
  if (amortLine) lines.push(amortLine);
  lines.push(...formatVerificationMarkdown(result.verification));
  lines.push(...formatEscalationsMarkdown(result.escalations));
  lines.push("");

  for (const r of result.results) {
    const icon = r.status === "ok" ? "ok" : r.status === "cancelled" ? "cancelled" : "error";
    const statsParts: string[] = [
      Number.isFinite(r.durationMs) ? `${(r.durationMs / 1000).toFixed(2)}s` : "—",
    ];
    if (r.ttftMs !== null && Number.isFinite(r.ttftMs)) statsParts.push(`ttft ${Math.round(r.ttftMs)}ms`);
    if (r.tokPerSec !== null && Number.isFinite(r.tokPerSec)) statsParts.push(`${r.tokPerSec.toFixed(1)} tok/s`);
    lines.push(`#### [${icon}] ${escapeMdCell(r.title)} (\`${escapeMdCell(r.id)}\` · ${statsParts.join(" · ")})`);
    if (r.status === "error") {
      lines.push(formatBlockquote("error: ", r.error ?? "unknown error"));
    } else if (r.status === "cancelled") {
      lines.push(formatBlockquote("", "cancelled before completion"));
    } else {
      lines.push(r.content.trim() || "_(empty response)_");
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function formatSwarmWaveMarkdown(
  result: SwarmWaveRunResult,
  telemetry: TelemetryTracker,
  workspaceIntegration?: string,
): string {
  const snap = telemetry.snapshot();
  const durStr = Number.isFinite(result.durationMs)
    ? `${(result.durationMs / 1000).toFixed(2)}s`
    : "—";
  const tpsStr =
    result.aggTokPerSec !== null && Number.isFinite(result.aggTokPerSec)
      ? `${result.aggTokPerSec.toFixed(1)} tok/s`
      : "—";
  const cacheHitStr =
    result.totalPromptTokens > 0 && Number.isFinite(result.totalPromptTokens)
      ? `${((result.totalCachedTokens / result.totalPromptTokens) * 100).toFixed(1)}% (${result.totalCachedTokens.toLocaleString("en-US")}/${result.totalPromptTokens.toLocaleString("en-US")})`
      : "—";
  const savingsPart =
    result.estimatedInputSavingsUsd !== undefined &&
    Number.isFinite(result.estimatedInputSavingsUsd) &&
    result.estimatedInputSavingsUsd > 0
      ? ` · **cache savings (est.):** ${formatUsd(result.estimatedInputSavingsUsd)}`
      : "";
  const barrierPart =
    result.barrierMs !== undefined && Number.isFinite(result.barrierMs)
      ? ` · **barrier:** ${Math.round(result.barrierMs)} ms${result.stragglerRatio !== undefined && Number.isFinite(result.stragglerRatio) ? ` (${result.stragglerRatio.toFixed(2)}x straggler)` : ""}`
      : "";
  const serverBatchStr =
    result.peakServerBatchSize !== undefined && Number.isFinite(result.peakServerBatchSize)
      ? `\`B=${result.peakServerBatchSize}\``
      : "— (unreported)";
  const occupancyStr = formatOccupancyMetric(
    result.peakPhysicalBatchOccupancy,
    result.avgPhysicalBatchOccupancy,
  );
  const autoBatchPart =
    result.autoBatchTarget !== undefined && Number.isFinite(result.autoBatchTarget)
      ? ` · **auto-batch:** \`B*=${result.autoBatchTarget}\` (${result.autoBatchReason ?? "default"})`
      : "";
  const sessionServerBatchStr =
    snap.serverReportedBatchSize.peak !== null && Number.isFinite(snap.serverReportedBatchSize.peak)
      ? `\`B=${snap.serverReportedBatchSize.peak}\``
      : "— (unreported)";

  const lines: string[] = [
    `### cheepinfra swarm waves receipt`,
    `- **run:** \`${escapeMdCell(result.runId)}\` · **path:** \`${result.executionPath}\` · **model:** \`${escapeMdCell(result.model)}\`${result.effort ? ` · **effort:** \`${escapeMdCell(result.effort)}\`` : ""}`,
    `- **waves:** ${result.wavesExecuted} · **turns:** ${result.turnsExecuted} · **tool calls:** ${result.totalToolCallsExecuted} · **barrier mode:** \`${result.barrierMode}\``,
    `- **batch:** \`B=${result.batchSize}\`${autoBatchPart} · **throughput:** ${tpsStr} · **cache hit:** ${cacheHitStr}${savingsPart}${barrierPart} · **duration:** ${durStr}`,
    `- **requested concurrency:** \`${result.requestedConcurrency}\` · **actual simultaneous execution:** \`${result.peakSimultaneousAgents}\` · **server batch:** ${serverBatchStr} · **physical occupancy:** ${occupancyStr}`,
    `- **session peak:** server ${sessionServerBatchStr} · requested \`${snap.requestedConcurrency.peak}\` · simultaneous \`${snap.actualSimultaneousExecution.peak}\` · **total subagents:** ${snap.totalSubagents}`,
  ];
  const amortLine = formatAmortizationLine(result);
  if (amortLine) lines.push(amortLine);
  if (workspaceIntegration && workspaceIntegration.trim()) {
    const trimmed = workspaceIntegration.trim();
    lines.push(trimmed.startsWith("- ") ? trimmed : `- **workspace isolation:** ${trimmed}`);
  }
  lines.push(...formatVerificationMarkdown(result.verification));
  lines.push(...formatEscalationsMarkdown(result.escalations));

  if (result.turnSummaries.length > 0) {
    lines.push("", "| turn | wave | active | simultaneous | tool calls | tool barrier | wave barrier | straggler |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const s of result.turnSummaries) {
      const toolBarrierStr = Number.isFinite(s.toolBarrierMs)
        ? `${Math.round(s.toolBarrierMs)} ms`
        : "—";
      const waveBarrierStr =
        s.barrierMs !== undefined && Number.isFinite(s.barrierMs)
          ? `${Math.round(s.barrierMs)} ms`
          : "—";
      const stragglerStr =
        s.stragglerRatio !== undefined && Number.isFinite(s.stragglerRatio)
          ? `${s.stragglerRatio.toFixed(2)}x`
          : "—";
      lines.push(
        `| ${s.turn} | \`${escapeMdCell(s.waveId)}\` | ${s.activeWorkers} | ${s.peakSimultaneousAgents ?? "—"} | ${s.toolCallsExecuted} | ${toolBarrierStr} | ${waveBarrierStr} | ${stragglerStr} |`,
      );
    }
  }

  lines.push("");
  for (const r of result.results) {
    const statsParts: string[] = [
      `${r.turns}t`,
      `${r.toolCallsExecuted} tools`,
      Number.isFinite(r.durationMs) ? `${(r.durationMs / 1000).toFixed(2)}s` : "—",
    ];
    if (r.ttftMs !== null && Number.isFinite(r.ttftMs)) statsParts.push(`ttft ${Math.round(r.ttftMs)}ms`);
    if (r.tokPerSec !== null && Number.isFinite(r.tokPerSec)) statsParts.push(`${r.tokPerSec.toFixed(1)} tok/s`);
    lines.push(`#### [${r.status}] ${escapeMdCell(r.title)} (\`${escapeMdCell(r.id)}\` · ${statsParts.join(" · ")})`);
    if (r.status === "error") {
      lines.push(formatBlockquote("error: ", r.error ?? "unknown error"));
    } else if (r.status === "cancelled") {
      lines.push(formatBlockquote("", "cancelled before completion"));
    } else if (r.status === "max_turns") {
      lines.push(r.content.trim() || `_(reached max_turns after ${r.turns} turns)_`);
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
    const mods = escapeMdCell(
      (m.inputModalities.length > 0 ? m.inputModalities : ["text"]).join(", "),
    );
    const efforts = m.effortLevels.length > 0 ? escapeMdCell(m.effortLevels.join(", ")) : "—";
    const batches =
      m.swarm.optimalBatchSizes.length > 0
        ? `[${m.swarm.optimalBatchSizes.join(", ")}]`
        : "—";
    const ctxStr = Number.isFinite(m.contextWindow)
      ? m.contextWindow.toLocaleString("en-US")
      : "—";
    const outStr = Number.isFinite(m.maxOutputTokens)
      ? m.maxOutputTokens.toLocaleString("en-US")
      : "—";
    const priceStr = m.pricing
      ? `${formatPricePer1M(m.pricing.inputPer1M)} / ${formatPricePer1M(m.pricing.cacheReadPer1M)} / ${formatPricePer1M(m.pricing.outputPer1M)}`
      : "—";
    lines.push(
      `| \`${escapeMdCell(m.id)}\` | ${escapeMdCell(m.status)} | ${mods} | ${efforts} | ${m.swarm.maxParallelAgents} | ${batches} | ${ctxStr} / ${outStr} | ${priceStr} | ${m.supportsToolCalls ? "yes" : "no"} | ${m.supportsPrefixCache ? "yes" : "no"} |`,
    );
  }
  return lines.join("\n");
}

function parseSwarmInput(
  raw: unknown,
  defaultRequireVerification: boolean = false,
  defaultToolPermissions: ToolPermissionProfile = "read_only",
): {
  tasks: SwarmTaskInput[];
  mode: "single_shot" | "waves";
  tools?: string[];
  toolPermissions: ToolPermissionProfile;
  workspaceIsolation: boolean;
  allowMultiImplementer?: boolean;
  maxTurns: number;
  toolTimeoutMs: number;
  sharedContext?: string;
  inheritSharedContext: boolean;
  requireVerification: boolean;
  verificationCommands?: string[];
  verificationPrompt?: string;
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
    const rawRoleType =
      typeof item.role_type === "string" && item.role_type.trim()
        ? item.role_type.trim()
        : typeof item.roleType === "string" && item.roleType.trim()
          ? item.roleType.trim()
          : undefined;
    const rawAllowedFiles = item.allowed_write_files ?? item.allowedWriteFiles;
    let allowedWriteFiles: string[] | undefined;
    if (rawAllowedFiles !== undefined) {
      if (!Array.isArray(rawAllowedFiles)) {
        throw new Error(`Task "${title}" \`allowed_write_files\` must be an array of strings.`);
      }
      allowedWriteFiles = rawAllowedFiles
        .filter((f): f is string => typeof f === "string")
        .map((f) => f.trim())
        .filter((f) => f.length > 0);
    }
    return {
      id,
      title,
      prompt,
      ...(rawRoleType ? { roleType: rawRoleType } : {}),
      ...(allowedWriteFiles !== undefined ? { allowedWriteFiles } : {}),
    };
  });

  let tools: string[] | undefined;
  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) {
      throw new Error("cheepinfra_swarm `tools` must be an array of tool name strings.");
    }
    tools = obj.tools
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  let mode: "single_shot" | "waves";
  if (obj.mode === undefined) {
    mode = tools !== undefined && tools.length > 0 ? "waves" : "single_shot";
  } else if (obj.mode === "single_shot" || obj.mode === "waves") {
    mode = obj.mode;
  } else {
    throw new Error(`Invalid mode "${String(obj.mode)}": expected "single_shot" or "waves".`);
  }

  const rawMaxTurns =
    typeof obj.max_turns === "number" && Number.isFinite(obj.max_turns)
      ? Math.floor(obj.max_turns)
      : DEFAULT_WAVE_MAX_TURNS;
  const maxTurns = Math.max(1, Math.min(MAX_WAVE_MAX_TURNS, rawMaxTurns));

  const toolTimeoutMs =
    typeof obj.tool_timeout_ms === "number" &&
    Number.isFinite(obj.tool_timeout_ms) &&
    obj.tool_timeout_ms > 0
      ? Math.floor(obj.tool_timeout_ms)
      : DEFAULT_WAVE_TOOL_TIMEOUT_MS;

  const inheritSharedContext =
    typeof obj.inherit_shared_context === "boolean" ? obj.inherit_shared_context : true;
  const requireVerification =
    typeof obj.require_verification === "boolean"
      ? obj.require_verification
      : defaultRequireVerification;
  let verificationCommands: string[] | undefined;
  if (obj.verification_commands !== undefined) {
    if (!Array.isArray(obj.verification_commands)) {
      throw new Error("cheepinfra_swarm `verification_commands` must be an array of command strings.");
    }
    verificationCommands = obj.verification_commands
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  const verificationPrompt =
    typeof obj.verification_prompt === "string" && obj.verification_prompt.trim()
      ? obj.verification_prompt.trim()
      : undefined;

  const rawToolPermissions =
    typeof obj.tool_permissions === "string" ? obj.tool_permissions.trim().toLowerCase() : undefined;
  let toolPermissions: ToolPermissionProfile = defaultToolPermissions;
  if (rawToolPermissions !== undefined) {
    if (
      rawToolPermissions === "read_only" ||
      rawToolPermissions === "edit_isolated" ||
      rawToolPermissions === "full"
    ) {
      toolPermissions = rawToolPermissions;
    } else {
      throw new Error(
        `Invalid tool_permissions "${String(obj.tool_permissions)}": expected "read_only", "edit_isolated", or "full".`,
      );
    }
  }
  const workspaceIsolation =
    typeof obj.workspace_isolation === "boolean"
      ? obj.workspace_isolation
      : toolPermissions === "edit_isolated";
  const allowMultiImplementer =
    typeof obj.allow_multi_implementer === "boolean"
      ? obj.allow_multi_implementer
      : typeof obj.allowMultiImplementer === "boolean"
        ? obj.allowMultiImplementer
        : undefined;

  return {
    tasks,
    mode,
    ...(tools !== undefined ? { tools } : {}),
    toolPermissions,
    workspaceIsolation,
    ...(allowMultiImplementer !== undefined ? { allowMultiImplementer } : {}),
    maxTurns,
    toolTimeoutMs,
    sharedContext: typeof obj.shared_context === "string" ? obj.shared_context : undefined,
    inheritSharedContext,
    requireVerification,
    ...(verificationCommands !== undefined ? { verificationCommands } : {}),
    ...(verificationPrompt !== undefined ? { verificationPrompt } : {}),
    model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined,
    effort: typeof obj.effort === "string" && obj.effort.trim() ? obj.effort.trim() : undefined,
    maxTokens:
      typeof obj.max_tokens === "number" && Number.isFinite(obj.max_tokens) && obj.max_tokens > 0
        ? Math.floor(obj.max_tokens)
        : undefined,
  };
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeJsonSchemaObject(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObjectRecord(value)) return undefined;
  if (value.type === "object") {
    return value;
  }
  if (isPlainObjectRecord(value.properties)) {
    return value.type === undefined ? { type: "object", ...value } : value;
  }
  if (
    Array.isArray(value.anyOf) ||
    Array.isArray(value.oneOf) ||
    Array.isArray(value.allOf)
  ) {
    return value;
  }
  return undefined;
}

/**
 * Extracts a plain JSON Schema object from any OpenCode `Tool.ValueSchema`
 * form: Effect `Schema.Codec`, `StandardSchemaV1` with `~standard.jsonSchema.input`,
 * or a plain JSON Schema object. Returns `undefined` for unconvertible inputs.
 */
function extractJsonSchemaParameters(input: unknown): Record<string, unknown> | undefined {
  if (!input || (typeof input !== "object" && typeof input !== "function") || Array.isArray(input)) {
    return undefined;
  }

  // 1. Effect Schema.Codec (built-in OpenCode v2 tools)
  if (Schema.isSchema(input)) {
    try {
      const doc = Schema.toJsonSchemaDocument(input);
      if (!isPlainObjectRecord(doc?.schema)) return undefined;
      const schema: Record<string, unknown> = { ...doc.schema };
      if (
        isPlainObjectRecord(doc.definitions) &&
        Object.keys(doc.definitions).length > 0 &&
        schema.$defs === undefined
      ) {
        schema.$defs = doc.definitions;
      }
      return normalizeJsonSchemaObject(schema);
    } catch {
      return undefined;
    }
  }

  // 2. StandardSchemaV1 with JSON Schema input converter
  const standard = (
    input as { "~standard"?: { jsonSchema?: { input?: unknown } } }
  )["~standard"];
  const jsonSchemaInput = standard?.jsonSchema?.input;
  if (typeof jsonSchemaInput === "function") {
    for (const target of ["draft-2020-12", "draft-07"] as const) {
      try {
        const converted = (jsonSchemaInput as (opts: { target: string }) => unknown)({
          target,
        });
        const normalized = normalizeJsonSchemaObject(converted);
        if (normalized) return normalized;
      } catch {
        // Try fallback JSON Schema draft target.
      }
    }
    return undefined;
  }

  // 3. Plain JSON Schema object
  return normalizeJsonSchemaObject(input);
}

function formatRegisteredToolResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result === null || result === undefined) return "";
  if (typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.content === "string") {
      return rec.content;
    }
    if (Array.isArray(rec.content)) {
      const textParts: string[] = [];
      for (const block of rec.content) {
        if (typeof block === "string") {
          textParts.push(block);
        } else if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string") {
            textParts.push(b.text);
          }
        }
      }
      return textParts.length > 0 ? textParts.join("\n") : JSON.stringify(rec.content);
    }
    if (rec.output !== undefined) {
      return typeof rec.output === "string" ? rec.output : JSON.stringify(rec.output);
    }
  }
  return JSON.stringify(result);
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

function pickPrimaryModel(
  models: NormalizedModel[],
  preferredId?: string,
): NormalizedModel | undefined {
  if (preferredId) {
    const matched = models.find((m) => m.id === preferredId);
    if (matched) return matched;
  }
  return models.find((m) => m.status === "ready") ?? models[0];
}

function formatLiveProgressTitle(p: {
  phase: string;
  completed: number;
  total: number;
  turn?: number;
  liveAggTokPerSec?: number | null;
  isEstimatedTokPerSec?: boolean;
}): string {
  const rate = p.liveAggTokPerSec;
  const roundedRate =
    typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? Math.round(rate) : 0;
  const tpsText =
    roundedRate > 0
      ? ` ${p.isEstimatedTokPerSec ? "~" : ""}${roundedRate.toLocaleString("en-US")} tok/s`
      : "";
  if (p.phase === "done") {
    return `Swarm complete${tpsText} (${p.completed}/${p.total})`;
  }
  if (p.phase === "loading") {
    return `Loading model (${p.completed}/${p.total})…`;
  }
  if (p.phase === "warming") {
    return `Warming prefix (${p.completed}/${p.total})…`;
  }
  if (p.phase === "tools") {
    return `Running tools${p.turn ? ` T${p.turn}` : ""}${tpsText} (${p.completed}/${p.total})…`;
  }
  return `Swarming…${tpsText} (${p.completed}/${p.total})`;
}

function serializeModelsForRpc(models: NormalizedModel[]) {
  return models.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    status: m.status,
    maxParallelAgents: m.swarm.maxParallelAgents,
    optimalBatchSizes: [...m.swarm.optimalBatchSizes],
    ...(m.swarm.recommendedBatchSize !== undefined
      ? { recommendedBatchSize: m.swarm.recommendedBatchSize }
      : {}),
    ...(m.pricing ? { inputPer1M: m.pricing.inputPer1M } : {}),
    ...(m.pricing?.cacheReadPer1M !== undefined
      ? { cacheReadPer1M: m.pricing.cacheReadPer1M }
      : {}),
    ...(m.pricing ? { outputPer1M: m.pricing.outputPer1M } : {}),
  }));
}

export function createCheepInfraPlugin(overrides?: Partial<CheepInfraPluginConfig>): Plugin.Plugin {
  return Plugin.define({
    id: "cheepinfra",
    async setup(ctx) {
      const rawMergedConfig = mergeConfigOverrides(
        resolveConfig(ctx.options as Record<string, unknown>, process.env),
        overrides,
      );
      const experimentSnapshot = rawMergedConfig.experiment
        ? createExperimentSnapshot(rawMergedConfig.experiment)
        : undefined;
      const config = experimentSnapshot
        ? applyExperimentControlsToConfig(rawMergedConfig, experimentSnapshot)
        : rawMergedConfig;
      const telemetry = new TelemetryTracker();
      const topology = new SwarmTopologyTracker();
      const client = new CheepInfraClient(config, telemetry);
      const researchTelemetry = experimentSnapshot
        ? new ResearchTelemetryRecorder({
            experimentId: experimentSnapshot.experimentId,
            pluginVersion: "0.6.2",
            configSnapshot: experimentSnapshot,
            budgetSnapshotProvider: () => client.getConcurrencyBudget().snapshot(),
          })
        : undefined;
      if (experimentSnapshot) {
        client.setExperimentSnapshot(experimentSnapshot);
        researchTelemetry?.setParentSuspensionMode("native_stream_end_release");
        researchTelemetry?.startExperiment(experimentSnapshot);
        client.attachResearchTelemetry(researchTelemetry!);
      }
      telemetry.attachConcurrencyBudget(client.getConcurrencyBudget());
      const registrations: Registration[] = [];
      const requestStartTimes = new WeakMap<Request, number>();
      const requestKindsByReq = new WeakMap<Request, SessionRequestKind | string>();
      const requestTokensByReq = new WeakMap<Request, { sessionId: string; token: string }>();
      const requestLeasesByReq = new WeakMap<Request, ConcurrencyLease>();
      const pluginHookAudit: PluginHookAudit = {
        providerIdMatched: false,
        systemGuidanceInjected: false,
        registeredTools: [],
        delegationToolsStripped: false,
        firstTurnPromptTokens: null,
        reasoningEffortSent: null,
      };
      const buildPluginHookAuditSnapshot = (): PluginHookAudit => ({
        ...pluginHookAudit,
        registeredTools: [...pluginHookAudit.registeredTools],
      });
      const syncHookAudit = (): void => {
        researchTelemetry?.recordPluginHookAudit(buildPluginHookAuditSnapshot());
      };
      const activeLeasesByToken = new Map<string, ConcurrencyLease>();
      const pendingReqTokensBySession = new Map<string, string[]>();
      const toolStartTimes = new Map<string, number>();
      const sessionPrefixes = new Map<
        string,
        { prefixHash: string; prefixBytes: number; cacheKey: string }
      >();
      const completedSessionLookups = new Set<string>();
      const pendingSessionLookups = new Map<string, Promise<void>>();
      const activePrimaryTokens = new Map<string, { sessionId: string; expiresAtMs: number }>();
      const nativeLeaseTimeoutMs = config.requestTimeoutMs;
      const primaryTokenTtlMs = config.requestTimeoutMs;
      const touchPrimaryActivity = (
        sessionId: string | undefined,
        token: string | undefined,
        lease?: ConcurrencyLease,
      ): void => {
        lease?.touch(nativeLeaseTimeoutMs);
        if (token) {
          const entry = activePrimaryTokens.get(token);
          if (entry) {
            entry.expiresAtMs = Date.now() + primaryTokenTtlMs;
          }
        }
        if (sessionId && token) {
          topology.touchRequest(sessionId, token, primaryTokenTtlMs);
        }
      };
      const pruneActivePrimaryTokens = (now = Date.now()): void => {
        for (const [tok, entry] of activePrimaryTokens.entries()) {
          if (entry.expiresAtMs <= now) {
            activePrimaryTokens.delete(tok);
            const expiredLease = activeLeasesByToken.get(tok);
            if (expiredLease) {
              activeLeasesByToken.delete(tok);
              expiredLease.release("timeout");
            }
            topology.endRequest(entry.sessionId, tok);
          }
        }
      };
      const warmedNativePrefixes = new Set<string>();
      const inflightNativeWarms = new Map<string, Promise<boolean>>();
      const activeSessions = new Map<
        string,
        { swarmId: string; modelId: string; cacheKey: string }
      >();
      const activeSwarms = new Map<string, LiveSwarmSnapshot>();
      const recentSwarms: LiveSwarmSnapshot[] = [];
      let rpcEmit:
        | {
            emit: (event: string, data: Record<string, unknown>) => Promise<void>;
          }
        | undefined;
      let lastTelemetryEmitMs = 0;
      let telemetryThrottleTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingTelemetryIncludeModels = false;
      let lastEmittedModelsKey = "";
      let inFlightStatusDiscover: Promise<void> | undefined;
      let lastStatusDiscoverAttemptMs = 0;
      const GET_STATUS_DISCOVER_TIMEOUT_MS = 2_500;
      const GET_STATUS_DISCOVER_COOLDOWN_MS = 10_000;

      const emitRpcSafe = (event: string, data: Record<string, unknown>): void => {
        if (!rpcEmit || disposed) return;
        try {
          void Promise.resolve(rpcEmit.emit(event, data)).catch(() => undefined);
        } catch {
          // RPC emission must never break inference or tool execution.
        }
      };

      const buildAutoBatchSummary = (modelId?: string) => {
        const models = client.getCachedModels();
        const target = pickPrimaryModel(models, modelId ?? config.defaultSubagentModel);
        if (!target) return undefined;
        const rec = client.getAutoBatchRecommendation(target.id);
        return {
          targetBatchSize: rec.targetBatchSize,
          reason: rec.reason,
          objective: rec.objective,
          ...(rec.bestObservedTasksPerHour !== undefined
            ? { bestObservedTasksPerHour: rec.bestObservedTasksPerHour }
            : {}),
          ...(rec.bestObservedTokPerSec !== undefined
            ? { bestObservedTokPerSec: rec.bestObservedTokPerSec }
            : {}),
          optimalBuckets: [...rec.optimalBuckets],
        };
      };

      const flushTelemetryUpdate = (includeModels: boolean): void => {
        if (disposed) return;
        lastTelemetryEmitMs = Date.now();
        const models = client.getCachedModels();
        const modelsKey = models.map((m) => `${m.id}:${m.status}`).join("|");
        const shouldIncludeModels =
          includeModels || (models.length > 0 && modelsKey !== lastEmittedModelsKey);
        if (shouldIncludeModels) {
          lastEmittedModelsKey = modelsKey;
        }
        const autoBatch = buildAutoBatchSummary();
        emitRpcSafe("telemetry_update", {
          telemetry: telemetry.snapshot(models),
          experimentalAutoBatchTps: client.isExperimentalAutoBatchTpsEnabled(),
          ...(autoBatch ? { autoBatch } : {}),
          pluginHookAudit: buildPluginHookAuditSnapshot(),
          ...(shouldIncludeModels ? { models: serializeModelsForRpc(models) } : {}),
        });
      };

      const emitTelemetryUpdate = (force = false, opts?: { includeModels?: boolean }): void => {
        if (disposed) return;
        if (opts?.includeModels) {
          pendingTelemetryIncludeModels = true;
        }
        const now = Date.now();
        const elapsed = now - lastTelemetryEmitMs;
        if (force || elapsed >= TELEMETRY_EMIT_THROTTLE_MS) {
          if (telemetryThrottleTimer !== undefined) {
            clearTimeout(telemetryThrottleTimer);
            telemetryThrottleTimer = undefined;
          }
          const includeModels = pendingTelemetryIncludeModels;
          pendingTelemetryIncludeModels = false;
          flushTelemetryUpdate(includeModels);
          return;
        }
        if (telemetryThrottleTimer === undefined) {
          const remainingMs = Math.max(1, TELEMETRY_EMIT_THROTTLE_MS - elapsed);
          telemetryThrottleTimer = setTimeout(() => {
            telemetryThrottleTimer = undefined;
            if (disposed) return;
            const includeModels = pendingTelemetryIncludeModels;
            pendingTelemetryIncludeModels = false;
            flushTelemetryUpdate(includeModels);
          }, remainingMs);
          telemetryThrottleTimer.unref?.();
        }
      };

      const recordSwarmSnapshot = (snapshot: LiveSwarmSnapshot): void => {
        if (snapshot.phase === "done") {
          activeSwarms.delete(snapshot.runId);
          const existingIdx = recentSwarms.findIndex((s) => s.runId === snapshot.runId);
          if (existingIdx >= 0) recentSwarms.splice(existingIdx, 1);
          recentSwarms.unshift(snapshot);
          while (recentSwarms.length > MAX_RECENT_SWARMS) {
            recentSwarms.pop();
          }
          emitRpcSafe("swarm_complete", {
            snapshot,
            telemetry: telemetry.snapshot(client.getCachedModels()),
          });
        } else {
          activeSwarms.set(snapshot.runId, snapshot);
          emitRpcSafe("swarm_update", { snapshot });
        }
      };

      const projectId = formatTenantScopedProjectId(
        ctx.location.project.id,
        experimentSnapshot?.config.tenantId,
        experimentSnapshot?.config.experimentId,
      );
      const expCacheSharing = experimentSnapshot?.config.cacheControls.cacheSharing !== false;
      const expCachePinning = experimentSnapshot?.config.cacheControls.cachePinning !== false;
      const expPrefixInheritance =
        experimentSnapshot?.config.cacheControls.prefixInheritance !== false;
      const titleHelperPolicy = experimentSnapshot?.config.titleHelperPolicy ?? "default";
      const titleHelperMaxTokens =
        experimentSnapshot?.config.titleHelperMaxTokens ?? (titleHelperPolicy === "cap" ? 16 : undefined);
      const delegationDisabled =
        experimentSnapshot?.config.assignedTreatment === "single_agent" ||
        experimentSnapshot?.config.delegationEnabled === false;
      let reqTokenSeq = 0;
      let disposed = false;
      const eventController = new AbortController();
      let eventIterator: AsyncIterator<unknown> | undefined;

      const pushPendingReqToken = (sessionId: string, token: string): void => {
        let list = pendingReqTokensBySession.get(sessionId);
        if (!list) {
          list = [];
          pendingReqTokensBySession.set(sessionId, list);
        }
        list.push(token);
      };

      const shiftPendingReqToken = (sessionId: string): string | undefined => {
        const list = pendingReqTokensBySession.get(sessionId);
        if (!list || list.length === 0) return undefined;
        const token = list.shift();
        if (list.length === 0) {
          pendingReqTokensBySession.delete(sessionId);
        }
        return token;
      };

      const ensureSessionRegistered = async (sessionId: string, agent?: string): Promise<void> => {
        if (!sessionId) return;
        const inflight = pendingSessionLookups.get(sessionId);
        if (inflight) {
          await inflight;
          if (agent) topology.registerSession(sessionId, { agent });
          return;
        }
        const hasKnownNode = topology.hasSession(sessionId);
        if (hasKnownNode) {
          if (agent) topology.registerSession(sessionId, { agent });
          return;
        }
        if (
          !completedSessionLookups.has(sessionId) &&
          typeof ctx.session?.get === "function"
        ) {
          const lookup = (async () => {
            let currentId: string | undefined = sessionId;
            const seen = new Set<string>();
            let depth = 0;
            while (currentId && depth < 4 && !seen.has(currentId)) {
              seen.add(currentId);
              depth += 1;
              const info: { parentID?: unknown; agent?: unknown } | undefined = await ctx.session
                .get({ sessionID: currentId as Parameters<typeof ctx.session.get>[0]["sessionID"] })
                .catch(() => undefined);
              if (!info) break;
              const parentId: string | undefined = info.parentID ? String(info.parentID) : undefined;
              const infoAgent: string | undefined = info.agent
                ? String(info.agent)
                : currentId === sessionId
                  ? agent
                  : undefined;
              topology.registerSession(currentId, {
                ...(parentId ? { parentId } : {}),
                ...(infoAgent ? { agent: infoAgent } : {}),
              });
              addBoundedSet(completedSessionLookups, currentId, MAX_TRACKED_SESSION_CACHE);
              if (!parentId || topology.getNode(parentId)?.parentId || completedSessionLookups.has(parentId)) {
                break;
              }
              currentId = parentId;
            }
          })().finally(() => {
            addBoundedSet(completedSessionLookups, sessionId, MAX_TRACKED_SESSION_CACHE);
            pendingSessionLookups.delete(sessionId);
          });
          pendingSessionLookups.set(sessionId, lookup);
          await lookup;
        }
        topology.registerSession(sessionId, agent ? { agent } : undefined);
      };

      const handleSessionEvent = (rawEvent: unknown): void => {
        if (!rawEvent || typeof rawEvent !== "object") return;
        const evt = rawEvent as { type?: unknown; data?: Record<string, unknown> };
        const data = evt.data;
        if (!data || typeof data !== "object") return;
        const sessionId = typeof data.sessionID === "string" ? data.sessionID : undefined;
        if (!sessionId) return;

        switch (evt.type) {
          case "session.created": {
            const parentId = typeof data.parentID === "string" ? data.parentID : undefined;
            const agent = typeof data.agent === "string" ? data.agent : undefined;
            topology.registerSession(sessionId, {
              ...(parentId ? { parentId } : {}),
              ...(agent ? { agent } : {}),
            });
            addBoundedSet(completedSessionLookups, sessionId, MAX_TRACKED_SESSION_CACHE);
            break;
          }
          case "session.status": {
            const statusObj = data.status as { type?: unknown } | undefined;
            const statusType = statusObj?.type;
            if (statusType === "busy" || statusType === "idle" || statusType === "retry") {
              topology.setSessionStatus(sessionId, statusType);
            }
            break;
          }
          case "session.idle": {
            topology.setSessionStatus(sessionId, "idle");
            break;
          }
          case "session.deleted": {
            topology.removeSession(sessionId);
            sessionPrefixes.delete(sessionId);
            completedSessionLookups.delete(sessionId);
            pendingSessionLookups.delete(sessionId);
            pendingReqTokensBySession.delete(sessionId);
            for (const [tok, entry] of activePrimaryTokens.entries()) {
              if (entry.sessionId === sessionId) {
                activePrimaryTokens.delete(tok);
                const lease = activeLeasesByToken.get(tok);
                if (lease) {
                  lease.release("cleanup");
                  activeLeasesByToken.delete(tok);
                }
              }
            }
            pruneActivePrimaryTokens();
            activeSessions.delete(sessionId);
            const needle = `\0${sessionId}\0`;
            for (const key of warmedNativePrefixes) {
              if (key.includes(needle)) warmedNativePrefixes.delete(key);
            }
            for (const key of inflightNativeWarms.keys()) {
              if (key.includes(needle)) inflightNativeWarms.delete(key);
            }
            break;
          }
          default:
            break;
        }
      };

      if (typeof ctx.event?.subscribe === "function") {
        void (async () => {
          try {
            const stream = ctx.event.subscribe({
              types: ["session.created", "session.status", "session.idle", "session.deleted"],
              signal: eventController.signal,
            });
            eventIterator = stream[Symbol.asyncIterator]();
            while (!disposed) {
              const step = await eventIterator.next();
              if (step.done || disposed) break;
              handleSessionEvent(step.value);
            }
          } catch {
            // Event stream aborted or closed during shutdown.
          }
        })().catch(() => undefined);
      }

      // Best-effort startup discovery — never block/crash OpenCode startup when offline.
      await client.discoverModels().catch(() => []);

      // 0. Register portable server <-> desktop RPC channel (guarded for older hosts or duplicate hot-reload)
      if (typeof ctx.rpc?.register === "function") {
        try {
          const rpcReg = await ctx.rpc.register(cheepinfraRpc, {
            getStatus: async (_input, rpcCtx) => {
              let models = client.getCachedModels();
              if (models.length === 0 && !disposed) {
                const now = Date.now();
                if (
                  !inFlightStatusDiscover &&
                  now - lastStatusDiscoverAttemptMs >= GET_STATUS_DISCOVER_COOLDOWN_MS
                ) {
                  lastStatusDiscoverAttemptMs = now;
                  const discoverController = new AbortController();
                  const onDisposeAbort = () => discoverController.abort();
                  eventController.signal.addEventListener("abort", onDisposeAbort, { once: true });
                  const timeoutHandle = setTimeout(
                    () => discoverController.abort(),
                    GET_STATUS_DISCOVER_TIMEOUT_MS,
                  );
                  timeoutHandle.unref?.();
                  inFlightStatusDiscover = client
                    .discoverModels({ signal: discoverController.signal })
                    .then((discovered) => {
                      if (!disposed && discovered.length > 0) {
                        emitTelemetryUpdate(false, { includeModels: true });
                      }
                    })
                    .catch(() => undefined)
                    .finally(() => {
                      clearTimeout(timeoutHandle);
                      eventController.signal.removeEventListener("abort", onDisposeAbort);
                      inFlightStatusDiscover = undefined;
                    });
                }
                if (inFlightStatusDiscover) {
                  const activeDiscover = inFlightStatusDiscover;
                  if (rpcCtx?.signal) {
                    if (!rpcCtx.signal.aborted) {
                      await new Promise<void>((resolve) => {
                        const onRpcAbort = () => resolve();
                        rpcCtx.signal!.addEventListener("abort", onRpcAbort, { once: true });
                        void activeDiscover.finally(() => {
                          rpcCtx.signal!.removeEventListener("abort", onRpcAbort);
                          resolve();
                        });
                      });
                    }
                  } else {
                    await activeDiscover;
                  }
                  models = client.getCachedModels();
                }
              }
              const autoBatch = buildAutoBatchSummary();
              return {
                providerId: config.providerId,
                baseUrl: config.baseUrl,
                experimentalAutoBatchTps: client.isExperimentalAutoBatchTpsEnabled(),
                experimentalAutoBatchObjective: config.experimentalAutoBatchObjective,
                models: serializeModelsForRpc(models),
                ...(autoBatch ? { autoBatch } : {}),
                telemetry: telemetry.snapshot(models) as unknown as Record<string, unknown>,
                pluginHookAudit: buildPluginHookAuditSnapshot(),
                activeSwarms: [...activeSwarms.values()],
                recentSwarms: [...recentSwarms],
              };
            },
            listActiveSwarms: async () => ({
              activeSwarms: [...activeSwarms.values()],
              recentSwarms: [...recentSwarms],
            }),
            setExperimentalAutoBatchTps: async (input) => {
              const enabled = Boolean((input as { enabled?: unknown } | undefined)?.enabled);
              client.setExperimentalAutoBatchTps(enabled);
              if (typeof ctx.agent?.reload === "function") {
                void ctx.agent.reload().catch(() => undefined);
              }
              const autoBatch = buildAutoBatchSummary();
              emitTelemetryUpdate(true);
              return {
                enabled,
                ...(autoBatch ? { autoBatch } : {}),
              };
            },
          });
          registrations.push(rpcReg);
          rpcEmit = rpcReg.events as unknown as {
            emit: (event: string, data: Record<string, unknown>) => Promise<void>;
          };
        } catch {
          rpcEmit = undefined;
        }
      }

      // 0b. Dynamically bind @cheepinfra subagent model & system prompt (without clobbering user pins or custom prompts)
      let pluginManagedAgentModel: { providerID: string; id: string } | undefined;
      let pluginManagedAgentSystem: string | undefined;
      if (typeof ctx.agent?.transform === "function") {
        registrations.push(
          await ctx.agent.transform((editor) => {
            const existing = editor.get("cheepinfra");
            if (!existing) return;
            const discovered = client.getCachedModels();
            const target = pickPrimaryModel(discovered, config.defaultSubagentModel);
            const autoBatchEnabled = client.isExperimentalAutoBatchTpsEnabled();
            const autoBatchRec =
              autoBatchEnabled && target
                ? client.getAutoBatchRecommendation(target.id)
                : undefined;
            const nextSystem = buildSubagentSystemPrompt(target, autoBatchRec);
            editor.update("cheepinfra", (draft) => {
              if (target) {
                const pinnedModel = draft.model;
                const isPluginManaged =
                  pluginManagedAgentModel !== undefined &&
                  pinnedModel !== undefined &&
                  String(pinnedModel.providerID) === pluginManagedAgentModel.providerID &&
                  String(pinnedModel.id) === pluginManagedAgentModel.id;
                if (!pinnedModel || isPluginManaged) {
                  draft.model = {
                    providerID: Provider.ID.make(config.providerId),
                    id: Model.ID.make(target.id),
                  };
                  pluginManagedAgentModel = {
                    providerID: config.providerId,
                    id: target.id,
                  };
                }
              }
              if (!draft.system || draft.system === pluginManagedAgentSystem) {
                draft.system = nextSystem;
                pluginManagedAgentSystem = nextSystem;
              }
            });
          }),
        );
      }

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
                  "x-cheepinfra-protocol": SWARM_PROTOCOL_VERSION,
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
            const sessionId = String(input.sessionID);
            const agent = input.agent ? String(input.agent) : undefined;
            const prevProviderMatched = pluginHookAudit.providerIdMatched;
            const prevGuidanceInjected = pluginHookAudit.systemGuidanceInjected;
            pluginHookAudit.providerIdMatched = true;
            await ensureSessionRegistered(sessionId, agent);
            const modelMeta = client.getCachedModel(String(input.model.id));

            if (config.injectSystemGuidance && !delegationDisabled) {
              const alreadyInjected = input.system.some(
                (part) =>
                  (part.metadata as Record<string, unknown> | undefined)?.source === SWARM_GUIDANCE_META_KEY,
              );
              if (!alreadyInjected) {
                const autoBatchEnabled = client.isExperimentalAutoBatchTpsEnabled();
                const autoBatchRec = autoBatchEnabled
                  ? client.getAutoBatchRecommendation(String(input.model.id))
                  : undefined;
                const guidance = buildSwarmSystemGuidance(modelMeta, {
                  experimentalAutoBatchTps: autoBatchEnabled,
                  ...(autoBatchRec ? { autoBatch: autoBatchRec } : {}),
                });
                input.system.push({
                  type: "text",
                  text: guidance,
                  metadata: { source: SWARM_GUIDANCE_META_KEY },
                });
                pluginHookAudit.systemGuidanceInjected = true;
              }
            }
            syncHookAudit();
            if (
              !prevProviderMatched ||
              prevGuidanceInjected !== pluginHookAudit.systemGuidanceInjected
            ) {
              emitTelemetryUpdate(false);
            }

            let staticSystemParts = input.system;
            if (config.stabilizePrompt) {
              const { ordered, staticCount } = partitionSystemParts(input.system);
              input.system.splice(0, input.system.length, ...ordered);
              staticSystemParts = ordered.slice(0, staticCount);
              if (input.tools && typeof input.tools === "object") {
                input.tools = canonicalizeToolMap(input.tools);
              }
            }

            const prefixSegments: string[] = [];
            for (const part of staticSystemParts) {
              if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
                prefixSegments.push(part.text);
              }
            }
            if (input.tools && typeof input.tools === "object" && Object.keys(input.tools).length > 0) {
              prefixSegments.push(`tools:${JSON.stringify(input.tools)}`);
            }
            const prefixText = prefixSegments.join("\n\0\n");

            const fp = prefixText ? computePrefixFingerprint(prefixText) : undefined;
            const topo = topology.getSessionContext(sessionId, {
              projectId,
              defaultToolLoopPinTtlS: config.defaultToolLoopPinTtlS,
              maxPinTtlS: modelMeta?.prefixCache?.maxPinTtlS,
            });
            const { cacheKey } = computeHierarchicalCacheKey({
              projectId,
              rootSessionId: topo.rootSessionId,
              sessionId,
              ...(fp ? { canonicalPrefix: fp.prefixHash } : {}),
              isSwarmCohort: topo.isSwarmCohort,
            });

            if (fp) {
              setBoundedMap(
                sessionPrefixes,
                sessionId,
                {
                  prefixHash: fp.prefixHash,
                  prefixBytes: fp.prefixBytes,
                  cacheKey,
                },
                MAX_TRACKED_SESSION_CACHE,
              );
            }

            if (input.options.prompt_cache_key === undefined) {
              input.options.prompt_cache_key = cacheKey;
            }
          },
          { providerID: config.providerId },
        ),
      );

      // 2b. Cross-provider delegation hint (strictly non-invasive for other providers)
      registrations.push(
        await ctx.session.hook("context", async (input) => {
          if (String(input.model.providerID) === config.providerId) return;
          if (!config.injectDelegationGuidance || delegationDisabled) return;
          const sessionId = String(input.sessionID);
          if (topology.getNode(sessionId)?.parentId) return;
          const alreadyInjected = input.system.some(
            (part) =>
              (part.metadata as Record<string, unknown> | undefined)?.source ===
              DELEGATION_GUIDANCE_META_KEY,
          );
          if (alreadyInjected) return;
          const guidance = buildDelegationGuidance();
          input.system.push({
            type: "text",
            text: guidance,
            metadata: { source: DELEGATION_GUIDANCE_META_KEY },
          });
        }),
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
            const agent = input.agent ? String(input.agent) : undefined;
            await ensureSessionRegistered(sessionId, agent);
            const modelMeta = client.getCachedModel(modelId);
            const isPrimary = input.kind === "primary";

            let matchedTokenRef = "";
            if (isPrimary) {
              const reqToken = `req_${++reqTokenSeq}`;
              matchedTokenRef = reqToken;
              topology.beginRequest(sessionId, reqToken, config.requestTimeoutMs);
              pushPendingReqToken(sessionId, reqToken);
            }

            const topo = topology.getSessionContext(sessionId, {
              projectId,
              defaultToolLoopPinTtlS: config.defaultToolLoopPinTtlS,
              maxPinTtlS: modelMeta?.prefixCache?.maxPinTtlS,
            });
            if (isPrimary) {
              const now = Date.now();
              pruneActivePrimaryTokens(now);
              activePrimaryTokens.set(matchedTokenRef, {
                sessionId,
                expiresAtMs: now + primaryTokenTtlMs,
              });
              telemetry.recordClientConcurrency({
                requested: topo.isSwarmCohort ? topo.swarmSize : 1,
                actualSimultaneous: activePrimaryTokens.size,
              });
            }
            const cachedPrefix = sessionPrefixes.get(sessionId);
            const { cacheKey } = computeHierarchicalCacheKey({
              projectId,
              rootSessionId: topo.rootSessionId,
              sessionId,
              ...(cachedPrefix?.prefixHash ? { canonicalPrefix: cachedPrefix.prefixHash } : {}),
              isSwarmCohort: topo.isSwarmCohort,
            });

            let active = activeSessions.get(topo.rootSessionId);
            if (isPrimary) {
              if (!active) {
                active = { swarmId: topo.swarmId, modelId, cacheKey };
                activeSessions.set(topo.rootSessionId, active);
              } else {
                active.modelId = modelId;
                active.cacheKey = cacheKey;
              }
            }

            const pinTtlS = isPrimary && expCachePinning ? topo.adaptivePinTtlS : 0;
            const affinityToken = expCacheSharing
              ? client.getAffinityToken(`${modelId}\0${topo.rootSessionId}`)
              : undefined;
            const effectiveCacheKey = expCacheSharing
              ? cacheKey
              : computeIsolatedCacheKey({
                  experimentId: experimentSnapshot?.experimentId,
                  runId: matchedTokenRef || sessionId,
                  workerId: sessionId,
                });
            const extHeaders = buildSwarmRequestHeaders({
              sendExtensionHeaders: config.sendExtensionHeaders,
              phase: mapRequestKindToPhase(input.kind),
              sessionId,
              cacheKey: effectiveCacheKey,
              batchHint: topo.batchHint,
              ...(expCacheSharing
                ? { swarmId: topo.isSwarmCohort ? topo.swarmId : (active?.swarmId ?? topo.swarmId) }
                : {}),
              ...(expCacheSharing && topo.isSwarmCohort
                ? {
                    rootSessionId: topo.rootSessionId,
                    branchKey: topo.branchKey,
                    waveId: topo.waveId,
                    swarmSize: topo.swarmSize,
                    swarmRemaining: topo.swarmRemaining,
                  }
                : {}),
              role: topo.role,
              ...(expCacheSharing && cachedPrefix
                ? {
                    prefixHash: cachedPrefix.prefixHash,
                    prefixBytes: cachedPrefix.prefixBytes,
                  }
                : {}),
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
            pluginHookAudit.providerIdMatched = true;
            const startedAt = Date.now();
            const sessionId = String(input.sessionID);
            const isPrimary = input.kind === "primary";
            const matchedToken = isPrimary ? shiftPendingReqToken(sessionId) : undefined;
            requestStartTimes.set(input.request, startedAt);
            if (input.kind !== undefined) {
              requestKindsByReq.set(input.request, input.kind);
            }
            if (matchedToken) {
              requestTokensByReq.set(input.request, { sessionId, token: matchedToken });
            }
            let acquiredLease: ConcurrencyLease | undefined;
            if (isPrimary) {
              const topoForLease = topology.getSessionContext(sessionId, { projectId });
              const nodeForLease = topology.getNode(sessionId);
              if (topoForLease.depth >= 1 && telemetry.hasFrontierUsage()) {
                telemetry.recordFrontierChildDelegation();
              }
              try {
                acquiredLease = await client.getConcurrencyBudget().acquire({
                  role: topoForLease.role,
                  ...(input.model?.id ? { modelId: String(input.model.id) } : {}),
                  swarmSize: topoForLease.swarmSize,
                  swarmRemaining: topoForLease.swarmRemaining,
                  sessionId,
                  swarmId: topoForLease.swarmId,
                  agentId: sessionId,
                  ...(nodeForLease?.parentId ? { parentAgentId: nodeForLease.parentId } : {}),
                  rootSessionId: topoForLease.rootSessionId,
                  depth: topoForLease.depth,
                  signal: input.request.signal,
                  leaseTimeoutMs: nativeLeaseTimeoutMs,
                });
                requestLeasesByReq.set(input.request, acquiredLease);
                if (matchedToken) {
                  activeLeasesByToken.set(matchedToken, acquiredLease);
                }
                touchPrimaryActivity(sessionId, matchedToken, acquiredLease);
              } catch {
                // Leave request unleased if aborted while waiting for slot.
              }
            }
            let strictEffortError: Error | undefined;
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
                  const parsed = JSON.parse(rawText) as Record<string, unknown>;
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const stabilized = stabilizeChatCompletionsPayload(parsed, {
                      stabilizePrompt: config.stabilizePrompt,
                    });
                    const body = stabilized.body;
                    let mutated = stabilized.mutated;
                    const resolvedModelId = input.model?.id
                      ? String(input.model.id)
                      : typeof body.model === "string" && body.model.trim()
                        ? body.model.trim()
                        : undefined;
                    const modelMeta = resolvedModelId
                      ? client.getCachedModel(resolvedModelId)
                      : undefined;
                    const topo = topology.getSessionContext(sessionId, {
                      projectId,
                      defaultToolLoopPinTtlS: config.defaultToolLoopPinTtlS,
                      maxPinTtlS: modelMeta?.prefixCache?.maxPinTtlS,
                    });
                    const fp = stabilized.prefixText
                      ? computePrefixFingerprint(stabilized.prefixText)
                      : undefined;

                    if (body.prompt_cache_key === undefined) {
                      const canonicalPrefix =
                        fp?.prefixHash ?? sessionPrefixes.get(sessionId)?.prefixHash;
                      const { cacheKey } = computeHierarchicalCacheKey({
                        projectId,
                        rootSessionId: topo.rootSessionId,
                        sessionId,
                        ...(canonicalPrefix ? { canonicalPrefix } : {}),
                        isSwarmCohort: topo.isSwarmCohort,
                      });
                      body.prompt_cache_key = cacheKey;
                      mutated = true;
                    }
                    // Explicit reasoning_effort pinning
                    const pinnedEffort = experimentSnapshot?.config.reasoningEffort;
                    const targetEffort = (
                      pinnedEffort ??
                      config.defaultEffort ??
                      modelMeta?.defaultEffort
                    )?.toLowerCase();
                    if (
                      experimentSnapshot?.config.strictReasoningEffort === true &&
                      !isValidReasoningEffort(targetEffort)
                    ) {
                      strictEffortError = new Error(
                        `strictReasoningEffort=true requires a valid pinned reasoning_effort (low|medium|high|xhigh) on every /chat/completions dispatch (resolved: ${targetEffort ?? "undefined"}).`,
                      );
                      throw strictEffortError;
                    }
                    const prevEffortSent = pluginHookAudit.reasoningEffortSent;
                    if (pinnedEffort) {
                      if (body.reasoning_effort !== pinnedEffort) {
                        body.reasoning_effort = pinnedEffort;
                        mutated = true;
                      }
                      pluginHookAudit.reasoningEffortSent = pinnedEffort;
                    } else if (targetEffort && body.reasoning_effort === undefined) {
                      body.reasoning_effort = targetEffort;
                      mutated = true;
                      pluginHookAudit.reasoningEffortSent = targetEffort;
                    } else if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
                      pluginHookAudit.reasoningEffortSent = body.reasoning_effort.trim().toLowerCase();
                    }
                    syncHookAudit();
                    if (prevEffortSent !== pluginHookAudit.reasoningEffortSent) {
                      emitTelemetryUpdate(false);
                    }

                    // Title-helper controls (cap / suppress)
                    if (input.kind === "title") {
                      if (titleHelperPolicy === "cap") {
                        const cap = titleHelperMaxTokens ?? 16;
                        const existingMax =
                          typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens)
                            ? Math.floor(body.max_tokens)
                            : undefined;
                        body.max_tokens = existingMax !== undefined ? Math.min(existingMax, cap) : cap;
                        if (
                          typeof body.max_completion_tokens === "number" &&
                          Number.isFinite(body.max_completion_tokens)
                        ) {
                          body.max_completion_tokens = Math.min(
                            Math.floor(body.max_completion_tokens),
                            cap,
                          );
                        }
                        mutated = true;
                      } else if (titleHelperPolicy === "suppress") {
                        client.recordFallback({
                          kind: "title_helper_host_emitted_under_suppress",
                          detail:
                            'Host emitted a kind="title" request while titleHelperPolicy="suppress"; capping max_tokens=1 and isolating from primary aggregates.',
                        });
                        body.max_tokens = 1;
                        if (body.max_completion_tokens !== undefined) {
                          body.max_completion_tokens = 1;
                        }
                        mutated = true;
                      }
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

                    if (config.sendExtensionHeaders) {
                      let targetHeaders = nextHeaders;
                      const ensureTargetHeaders = (): Headers => {
                        if (!targetHeaders) {
                          targetHeaders = new Headers(req.headers);
                        }
                        return targetHeaders;
                      };

                      if (fp) {
                        const th = ensureTargetHeaders();
                        th.set("x-cheepinfra-prefix-hash", fp.prefixHash);
                        th.set("x-cheepinfra-prefix-bytes", String(fp.prefixBytes));
                        if (stabilized.prefixBoundaryMsg !== undefined) {
                          th.set(
                            "x-cheepinfra-prefix-boundary-msg",
                            String(stabilized.prefixBoundaryMsg),
                          );
                        }
                        headersChanged = true;
                      }

                      if (topo.isSwarmCohort) {
                        const th = ensureTargetHeaders();
                        const supportsSingleFlight =
                          modelMeta?.prefixCache?.supportsSingleFlight === true;
                        const canWarmNative =
                          Boolean(resolvedModelId) &&
                          modelMeta?.prefixCache?.supportsPrefixWarm === true &&
                          !client.isPrefixWarmUnsupported() &&
                          Boolean(fp) &&
                          fp!.prefixBytes >= config.warmThresholdBytes &&
                          stabilized.prefixBoundaryMsg !== undefined &&
                          Array.isArray(body.messages);

                        if (canWarmNative && resolvedModelId && fp) {
                          const warmKey = `${resolvedModelId}\0${topo.rootSessionId}\0${fp.prefixHash}`;
                          const rootAffinityScope = `${resolvedModelId}\0${topo.rootSessionId}`;
                          let warmOk = warmedNativePrefixes.has(warmKey);
                          if (!warmOk) {
                            let warmPromise = inflightNativeWarms.get(warmKey);
                            if (!warmPromise) {
                              const warmMessages = (body.messages as ChatMessage[]).slice(
                                0,
                                stabilized.prefixBoundaryMsg! + 1,
                              );
                              const warmTools =
                                Array.isArray(body.tools) && body.tools.length > 0
                                  ? (body.tools as ChatToolDefinition[])
                                  : undefined;
                              const warmCacheKey =
                                typeof body.prompt_cache_key === "string"
                                  ? body.prompt_cache_key
                                  : computeHierarchicalCacheKey({
                                      projectId,
                                      rootSessionId: topo.rootSessionId,
                                      sessionId,
                                      canonicalPrefix: fp.prefixHash,
                                      isSwarmCohort: true,
                                    }).cacheKey;
                              warmPromise = client
                                .warmPrefix({
                                  model: resolvedModelId,
                                  cacheKey: warmCacheKey,
                                  prefixHash: fp.prefixHash,
                                  prefixBytes: fp.prefixBytes,
                                  prefix: stabilized.prefixText,
                                  messages: warmMessages,
                                  ...(warmTools ? { tools: warmTools } : {}),
                                  swarmId: topo.swarmId,
                                  sessionId: topo.rootSessionId,
                                  pinTtlS: topo.adaptivePinTtlS,
                                })
                                .then((res) => {
                                  if (!res.ok) return false;
                                  if (res.affinityToken) {
                                    client.observeAffinityToken(
                                      rootAffinityScope,
                                      res.affinityToken,
                                    );
                                  }
                                  addBoundedSet(
                                    warmedNativePrefixes,
                                    warmKey,
                                    MAX_TRACKED_SESSION_CACHE,
                                  );
                                  return true;
                                })
                                .catch(() => false)
                                .finally(() => {
                                  inflightNativeWarms.delete(warmKey);
                                });
                              inflightNativeWarms.set(warmKey, warmPromise);
                            }
                            warmOk = await warmPromise;
                          }

                          if (warmOk) {
                            th.set("x-cheepinfra-prefix-barrier", "warm");
                            const latestAffinity = client.getAffinityToken(rootAffinityScope);
                            if (latestAffinity) {
                              th.set("x-cheepinfra-affinity-token", latestAffinity);
                            }
                          } else {
                            th.set(
                              "x-cheepinfra-prefix-barrier",
                              supportsSingleFlight ? "coalesce" : "none",
                            );
                          }
                        } else {
                          th.set(
                            "x-cheepinfra-prefix-barrier",
                            supportsSingleFlight ? "coalesce" : "none",
                          );
                        }
                        headersChanged = true;
                      }

                      if (targetHeaders) {
                        nextHeaders = targetHeaders;
                      }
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
                if (input.kind !== undefined) {
                  requestKindsByReq.set(input.request, input.kind);
                }
                if (matchedToken) {
                  requestTokensByReq.set(input.request, { sessionId, token: matchedToken });
                }
                if (acquiredLease) {
                  requestLeasesByReq.set(input.request, acquiredLease);
                }
              }
            } catch (err) {
              if (strictEffortError) {
                throw err;
              }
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
            const sessionId = input.sessionID ? String(input.sessionID) : undefined;
            const trackedReq = input.request ? requestTokensByReq.get(input.request) : undefined;
            const trackedLease = input.request ? requestLeasesByReq.get(input.request) : undefined;
            const trackedKind =
              input.kind ?? (input.request ? requestKindsByReq.get(input.request) : undefined);
            if (input.request) {
              requestTokensByReq.delete(input.request);
              requestLeasesByReq.delete(input.request);
              requestKindsByReq.delete(input.request);
            }
            const isPrimary = trackedKind === undefined || trackedKind === "primary";
            const isIsolatedTitleHelper =
              trackedKind === "title" &&
              (titleHelperPolicy === "cap" || titleHelperPolicy === "suppress");
            const endSessionId = trackedReq?.sessionId ?? (isPrimary ? sessionId : undefined);
            const endToken = trackedReq?.token ?? (isPrimary && sessionId ? shiftPendingReqToken(sessionId) : undefined);
            let endedInflight = false;
            const endInflightOnce = (releaseReason: "completed" | "error" | "abort" | "cleanup" = "completed") => {
              if (endedInflight) return;
              endedInflight = true;
              const leaseToRelease =
                trackedLease ?? (endToken ? activeLeasesByToken.get(endToken) : undefined);
              if (endToken) {
                activeLeasesByToken.delete(endToken);
                activePrimaryTokens.delete(endToken);
              }
              if (leaseToRelease) {
                leaseToRelease.release(releaseReason);
              }
              if (endSessionId && endToken) {
                pruneActivePrimaryTokens();
                topology.endRequest(endSessionId, endToken);
              }
            };

            if (isIsolatedTitleHelper) {
              telemetry.recordBackgroundTitleRequest();
              if (!input.response.ok || !input.response.body) {
                endInflightOnce(input.response.ok ? "completed" : "error");
                return;
              }
              const originalResponse = input.response;
              const tappedResponse = tapResponseStream(originalResponse, {
                startMs:
                  (input.request ? requestStartTimes.get(input.request) : undefined) ?? Date.now(),
                onComplete: ({ usage, hasUsage }) => {
                  endInflightOnce();
                  if (!hasUsage) return;
                  telemetry.recordBackgroundTitleUsage(usage);
                },
              });
              input.response = tappedResponse;
              if (tappedResponse === originalResponse) {
                endInflightOnce();
              }
              return;
            }

            const headerInfo = telemetry.recordHttpResponse(input.response.headers);
            const modelId = input.model?.id ? String(input.model.id) : undefined;
            if (headerInfo.recommendedBatchSize !== undefined && modelId) {
              client.observeRecommendedBatch(modelId, headerInfo.recommendedBatchSize);
            }
            if (headerInfo.affinityToken && modelId && sessionId) {
              const topo = topology.getSessionContext(sessionId, { projectId });
              client.observeAffinityToken(
                `${modelId}\0${topo.rootSessionId}`,
                headerInfo.affinityToken,
              );
            }
            if (!input.response.ok || !input.response.body) {
              endInflightOnce(input.response.ok ? "completed" : "error");
              return;
            }

            const startMs =
              (input.request ? requestStartTimes.get(input.request) : undefined) ?? Date.now();
            const activeLease =
              trackedLease ?? (endToken ? activeLeasesByToken.get(endToken) : undefined);
            touchPrimaryActivity(endSessionId, endToken, activeLease);
            const originalResponse = input.response;
            const tappedResponse = tapResponseStream(originalResponse, {
              startMs,
              onChunk: () => {
                touchPrimaryActivity(endSessionId, endToken, activeLease);
              },
              onComplete: ({ ttftMs, usage, hasUsage, cheepinfra }) => {
                endInflightOnce();
                if (cheepinfra) {
                  telemetry.recordStreamMeta(cheepinfra, headerInfo.recorded);
                }
                const pricing = modelId ? client.getCachedModel(modelId)?.pricing : undefined;
                const recordTtft = !headerInfo.hasTtftHeader && ttftMs !== null ? ttftMs : null;
                if (!hasUsage && recordTtft === null) return;
                if (
                  isPrimary &&
                  pluginHookAudit.firstTurnPromptTokens === null &&
                  typeof usage.promptTokens === "number" &&
                  usage.promptTokens > 0
                ) {
                  pluginHookAudit.firstTurnPromptTokens = Math.floor(usage.promptTokens);
                  syncHookAudit();
                }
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
                emitTelemetryUpdate(false);
              },
            });
            input.response = tappedResponse;
            if (tappedResponse === originalResponse) {
              endInflightOnce();
            }
          },
          { providerID: config.providerId },
        ),
      );

      // 2c. Cross-provider read-only usage observation (strictly non-invasive for other providers)
      registrations.push(
        await ctx.session.hook("http.response", async (input) => {
          try {
            if (String(input.model?.providerID) === config.providerId) return;
            if (!input.response?.ok || !input.response?.body) return;
            const originalResponse = input.response;
            const tappedResponse = tapResponseStream(originalResponse, {
              startMs: Date.now(),
              onComplete: ({ usage, hasUsage }) => {
                if (!hasUsage) return;
                telemetry.recordFrontierUsage(usage);
                emitTelemetryUpdate(false);
              },
            });
            input.response = tappedResponse;
          } catch {
            // Read-only frontier observation must never interfere with non-cheepinfra providers.
          }
        }),
      );

      registrations.push(
        await ctx.session.hook("experimental.idle", async (input) => {
          const sessionId = String(input.sessionID);
          topology.setSessionStatus(sessionId, "idle");
          if (input.background.length > 0) return;
          const topo = topology.getSessionContext(sessionId, { projectId });
          if (topology.hasActiveChildren(topo.rootSessionId)) return;
          const activeKey = activeSessions.has(topo.rootSessionId) ? topo.rootSessionId : sessionId;
          const active = activeSessions.get(activeKey);
          if (!active) return;
          activeSessions.delete(activeKey);
          void client.completeSwarm(active.swarmId, {
            reason: "idle",
            cacheKeys: [active.cacheKey],
            model: active.modelId,
            sessionId: topo.rootSessionId,
          });
        }),
      );

      if (typeof ctx.tool?.hook === "function") {
        registrations.push(
          await ctx.tool.hook("execute.before", (input) => {
            toolStartTimes.set(String(input.id), Date.now());
          }),
        );
        registrations.push(
          await ctx.tool.hook("execute.after", (input) => {
            const callId = String(input.id);
            const startMs = toolStartTimes.get(callId);
            if (startMs !== undefined) {
              toolStartTimes.delete(callId);
              topology.recordToolDuration(String(input.sessionID), Math.max(1, Date.now() - startMs));
            }
          }),
        );
      }

      // 3. Register custom tools: cheepinfra_swarm & cheepinfra_models
      registrations.push(
        await ctx.tool.transform((editor) => {
          pluginHookAudit.registeredTools = [];
          if (delegationDisabled) {
            pluginHookAudit.delegationToolsStripped = true;
          } else {
            pluginHookAudit.delegationToolsStripped = false;
            pluginHookAudit.registeredTools.push("cheepinfra_swarm");
            editor.add({
            name: "cheepinfra_swarm",
            description:
              "Execute multiple independent coding/exploration/review subtasks concurrently as a batched parallel inference request with shared prefix KV-caching.",
            input: {
              type: "object",
              properties: {
                tasks: {
                  type: "array",
                  description: "Independent subtasks to run in parallel (bounded by maxHierarchyTasks).",
                  minItems: 1,
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string", description: "Optional stable identifier for the subtask." },
                      title: { type: "string", description: "Short label for the subtask." },
                      prompt: { type: "string", description: "Self-contained prompt for this subtask." },
                      role_type: {
                        type: "string",
                        description:
                          "Optional worker role type (e.g. source_discovery, dependency_tracer, test_investigator, architecture_analyst, implementer_core).",
                      },
                      allowed_write_files: {
                        type: "array",
                        items: { type: "string" },
                        description:
                          "Optional strict relative file allowlist for writable workers. Read-only workers omit or pass [].",
                      },
                    },
                    required: ["title", "prompt"],
                  },
                },
                mode: {
                  type: "string",
                  enum: ["single_shot", "waves"],
                  description:
                    'Execution mode: "single_shot" runs one parallel fan-out via runParallelSwarm; "waves" runs multi-turn tool-capable waves via runSwarmWaves. Defaults to "waves" when `tools` is provided, otherwise "single_shot".',
                },
                tools: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    'Optional allowlist of registered OpenCode tool names to expose inside mode="waves". Defaults to read-only workspace tools (read, glob, grep, list, ls, search, find, websearch). cheepinfra_* tools are always blocked.',
                },
                tool_permissions: {
                  type: "string",
                  enum: ["read_only", "edit_isolated", "full"],
                  description:
                    'Tool permission profile for mode="waves" (default "read_only"). "edit_isolated" and "full" enable edit/write/patch/apply_patch/multiedit/bash through the host tool runner while keeping cheepinfra_* blocked.',
                },
                workspace_isolation: {
                  type: "boolean",
                  description:
                    'When true (default when tool_permissions="edit_isolated"), isolate concurrent edits in detached git worktrees and integrate patches cleanly after completion.',
                },
                allow_multi_implementer: {
                  type: "boolean",
                  description:
                    "Optional explicit opt-in to allow >1 scoped_source writable worker in the same swarm wave (default false; single-implementer guardrail fails closed).",
                },
                max_turns: {
                  type: "integer",
                  minimum: 1,
                  maximum: 20,
                  description: 'Maximum turns per worker when mode="waves" (default 6, clamped 1..20).',
                },
                tool_timeout_ms: {
                  type: "integer",
                  minimum: 100,
                  description: 'Per-tool-call timeout in milliseconds when mode="waves" (default 30000).',
                },
                shared_context: {
                  type: "string",
                  description:
                    "Identical repo/file context prepended to every subtask so cheepinfra reuses the KV-cache prefix across the batch.",
                },
                inherit_shared_context: {
                  type: "boolean",
                  description:
                    "When true (default), prepend any ancestor session canonical shared_context verbatim so nested swarms preserve byte-identical prefix KV-caching.",
                },
                require_verification: {
                  type: "boolean",
                  description:
                    "When true, run an independent fail-closed verifier pass (x-cheepinfra-role: verifier) and any verification_commands before accepting results.",
                },
                verification_commands: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Optional shell commands executed through the host OpenCode shell tool as part of the independent verification gate.",
                },
                verification_prompt: {
                  type: "string",
                  description:
                    "Optional acceptance criteria prompt supplied to the independent verifier pass.",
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
              if (delegationDisabled) {
                throw new Error(
                  `Delegation is disabled under assignedTreatment="${experimentSnapshot?.config.assignedTreatment ?? "single_agent"}".`,
                );
              }
              const parsed = parseSwarmInput(
                rawInput,
                config.requireVerification,
                experimentSnapshot?.config.toolPermissions ?? "read_only",
              );
              const sessionId = String(toolCtx.sessionID);
              if (!topology.hasSession(sessionId)) {
                await ensureSessionRegistered(sessionId);
              }

              const limitCheck = topology.checkAndReserveHierarchyTasks(
                sessionId,
                parsed.tasks.length,
                {
                  maxHierarchyDepth: config.maxHierarchyDepth,
                  maxHierarchyTasks: config.maxHierarchyTasks,
                },
              );
              if (!limitCheck.allowed) {
                throw new Error(limitCheck.reason ?? "cheepinfra hierarchy limit exceeded.");
              }

              let dispatched = false;
              let activeRunId: string | undefined;
              let lastSnapshot: LiveSwarmSnapshot | undefined;
              let emittedComplete = false;
              let resolvedRootSessionId: string | undefined;
              const trackSwarmSnapshot = (rawSnapshot: LiveSwarmSnapshot): void => {
                const snapshot: LiveSwarmSnapshot =
                  rawSnapshot.rootSessionId || !resolvedRootSessionId
                    ? rawSnapshot
                    : { ...rawSnapshot, rootSessionId: resolvedRootSessionId };
                activeRunId = snapshot.runId;
                lastSnapshot = snapshot;
                if (snapshot.phase === "done") {
                  emittedComplete = true;
                }
                recordSwarmSnapshot(snapshot);
              };
              const reservedTasks = limitCheck.requestedTasks;
              const runTreatment =
                limitCheck.spawnDepth >= 2 ? "hierarchical_delegation" : "flat_swarm";

              try {
              let models = client.getCachedModels();
              if (models.length === 0) {
                models = await client.discoverModels({ signal: toolCtx.signal }).catch(() => []);
                if (models.length > 0) {
                  emitTelemetryUpdate(true, { includeModels: true });
                }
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

              const modelMeta = client.getCachedModel(targetModel);
              const topo = topology.getSessionContext(sessionId, {
                projectId,
                defaultToolLoopPinTtlS: config.defaultToolLoopPinTtlS,
                maxPinTtlS: modelMeta?.prefixCache?.maxPinTtlS,
              });
              resolvedRootSessionId = topo.rootSessionId;
              const inheritedCtx = topology.resolveInheritedSharedContext(
                sessionId,
                parsed.sharedContext,
                expPrefixInheritance ? parsed.inheritSharedContext : false,
              );
              const resolvedSharedContext = inheritedCtx.sharedContext;
              if (resolvedSharedContext) {
                topology.setSessionSharedContext(sessionId, resolvedSharedContext);
              }

              const { cacheKey } = computeHierarchicalCacheKey({
                projectId,
                rootSessionId: topo.rootSessionId,
                sessionId,
                canonicalPrefix: resolvedSharedContext ?? topo.rootSessionId,
                isSwarmCohort: true,
              });
              const rootAffinityToken = client.getAffinityToken(
                `${targetModel}\0${topo.rootSessionId}`,
              );

              const shouldVerify =
                parsed.requireVerification ||
                (parsed.verificationCommands !== undefined &&
                  parsed.verificationCommands.length > 0) ||
                Boolean(parsed.verificationPrompt);

              const maybeRunVerification = async (
                workerSummary: string,
                listedToolsCache?: ReadonlyArray<{
                  id: string;
                  name?: string;
                  execute: (args: any, ctx: any) => Promise<unknown>;
                }>,
                runAffinityToken?: string,
              ): Promise<SwarmVerificationReport | undefined> => {
                if (!shouldVerify) return undefined;
                const listedTools =
                  listedToolsCache ??
                  (typeof ctx.tool?.list === "function" ? await ctx.tool.list() : []);
                const shellTool = listedTools.find((t) => {
                  const id = typeof t.id === "string" ? t.id.trim().toLowerCase() : "";
                  const name =
                    typeof (t as { name?: unknown }).name === "string"
                      ? String((t as { name?: string }).name).trim().toLowerCase()
                      : "";
                  return id === "bash" || id === "shell" || name === "bash" || name === "shell";
                });
                const readExitCode = (obj: Record<string, unknown> | undefined): number | undefined => {
                  if (!obj) return undefined;
                  for (const key of ["exitCode", "exit_code", "code", "status", "exit"]) {
                    const val = obj[key];
                    if (typeof val === "number" && Number.isFinite(val)) {
                      return Math.floor(val);
                    }
                  }
                  return undefined;
                };
                const parseCommandResult = (rawOut: unknown): VerificationCommandResult => {
                  if (rawOut && typeof rawOut === "object" && !Array.isArray(rawOut)) {
                    const rec = rawOut as Record<string, unknown>;
                    const metaRec =
                      rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
                        ? (rec.metadata as Record<string, unknown>)
                        : undefined;
                    const summaryText = formatRegisteredToolResult(rawOut).slice(0, 400).trim();
                    if (rec.isError === true || rec.error || metaRec?.error) {
                      return {
                        passed: false,
                        summary: summaryText || String(rec.error ?? metaRec?.error ?? "command failed"),
                      };
                    }
                    const exitCode = readExitCode(rec) ?? readExitCode(metaRec);
                    if (exitCode !== undefined) {
                      return {
                        passed: exitCode === 0,
                        exitCode,
                        summary: summaryText || (exitCode === 0 ? "exited 0" : `exited ${exitCode}`),
                      };
                    }
                    if (typeof rec.passed === "boolean") {
                      return {
                        passed: rec.passed,
                        summary: summaryText || (rec.passed ? "passed" : "failed"),
                      };
                    }
                    if (typeof rec.ok === "boolean") {
                      return {
                        passed: rec.ok,
                        summary: summaryText || (rec.ok ? "ok" : "failed"),
                      };
                    }
                    return {
                      passed: false,
                      summary: summaryText
                        ? `Missing explicit exit code or pass status (fail-closed): ${summaryText}`
                        : "Command output lacked an explicit exit code or pass status (fail-closed).",
                    };
                  }
                  const summaryText = formatRegisteredToolResult(rawOut).slice(0, 400).trim();
                  return {
                    passed: false,
                    summary: summaryText
                      ? `Unstructured command output without exit code (fail-closed): ${summaryText}`
                      : "Command returned no exit code or structured pass status (fail-closed).",
                  };
                };

                const report = await runIndependentVerification({
                  client,
                  model: targetModel,
                  sharedContext: resolvedSharedContext,
                  swarmId: topo.swarmId,
                  sessionId,
                  cacheKey,
                  affinityToken: runAffinityToken ?? rootAffinityToken,
                  workerSummary,
                  verificationCommands: parsed.verificationCommands,
                  verificationPrompt: parsed.verificationPrompt,
                  toolTimeoutMs: parsed.toolTimeoutMs,
                  signal: toolCtx.signal,
                  executeCommand: shellTool
                    ? async (command, { signal, timeoutMs }) => {
                        const effectiveTimeoutMs = Math.max(10, Math.floor(timeoutMs));
                        const timeoutMsg = `Verification command timed out after ${effectiveTimeoutMs}ms`;
                        const { signal: linkedSignal, cleanup, didTimeout } = linkAbortSignals(
                          signal,
                          effectiveTimeoutMs,
                          timeoutMsg,
                        );
                        try {
                          const execOut = await new Promise<unknown>((resolve, reject) => {
                            const onAbort = () => {
                              reject(
                                didTimeout()
                                  ? new DOMException(timeoutMsg, "TimeoutError")
                                  : new DOMException("Aborted", "AbortError"),
                              );
                            };
                            if (linkedSignal.aborted) {
                              onAbort();
                              return;
                            }
                            linkedSignal.addEventListener("abort", onAbort, { once: true });
                            Promise.resolve()
                              .then(() => {
                                if (typeof toolCtx.tool?.call === "function") {
                                  const invoked: unknown = toolCtx.tool.call(shellTool.id, {
                                    command,
                                  });
                                  return Effect.isEffect(invoked)
                                    ? Effect.runPromise(
                                        invoked as Effect.Effect<unknown, unknown>,
                                        { signal: linkedSignal },
                                      )
                                    : Promise.resolve(invoked);
                                }
                                return shellTool.execute(
                                  { command } as Parameters<typeof shellTool.execute>[0],
                                  { ...toolCtx, signal: linkedSignal },
                                );
                              })
                              .then(
                                (val) => {
                                  linkedSignal.removeEventListener("abort", onAbort);
                                  resolve(val);
                                },
                                (err) => {
                                  linkedSignal.removeEventListener("abort", onAbort);
                                  reject(err);
                                },
                              );
                          });
                          return parseCommandResult(execOut);
                        } finally {
                          cleanup();
                        }
                      }
                    : undefined,
                });
                telemetry.recordVerification(report);
                return report;
              };

              if (parsed.mode === "waves") {
                const listedTools =
                  typeof ctx.tool?.list === "function" ? await ctx.tool.list() : [];
                const allowSet = resolveWaveToolAllowlist({
                  explicitTools: parsed.tools,
                  permissionProfile: parsed.toolPermissions,
                  allowedTools: experimentSnapshot?.config.allowedTools,
                  deniedTools: experimentSnapshot?.config.deniedTools,
                });
                const availableNonRecursive: string[] = [];
                const bridgedDefs: ChatToolDefinition[] = [];
                const bridgedMap = new Map<
                  string,
                  (typeof listedTools)[number]
                >();
                const bridgedParamsMap = new Map<string, Record<string, unknown>>();
                const refusedForIsolation: string[] = [];

                for (const registered of listedTools) {
                  const rawId = typeof registered.id === "string" ? registered.id.trim() : "";
                  const rawName =
                    typeof (registered as { name?: unknown }).name === "string"
                      ? String((registered as { name?: string }).name).trim()
                      : "";
                  const effectiveName = rawName || rawId;
                  if (!effectiveName) continue;
                  if (
                    (rawId && RECURSIVE_TOOL_PATTERN.test(rawId)) ||
                    (rawName && RECURSIVE_TOOL_PATTERN.test(rawName))
                  ) {
                    continue;
                  }
                  availableNonRecursive.push(effectiveName);
                  const matched =
                    (rawName && allowSet.has(rawName.toLowerCase())) ||
                    (rawId && allowSet.has(rawId.toLowerCase()));
                  if (!matched) continue;
                  const params = extractJsonSchemaParameters(registered.input);
                  if (!params) continue;
                  const lookupKey = effectiveName.toLowerCase();
                  if (bridgedMap.has(lookupKey)) continue;
                  if (
                    parsed.workspaceIsolation &&
                    (SHELL_TOOL_NAMES.has(lookupKey) || PATCH_TOOL_NAMES.has(lookupKey)) &&
                    !detectWorkingDirParam(params)
                  ) {
                    refusedForIsolation.push(effectiveName);
                    continue;
                  }
                  bridgedMap.set(lookupKey, registered);
                  bridgedParamsMap.set(lookupKey, params);
                  bridgedDefs.push({
                    type: "function",
                    function: {
                      name: effectiveName,
                      ...(typeof registered.description === "string" &&
                      registered.description.trim()
                        ? { description: registered.description.trim() }
                        : {}),
                      parameters: params,
                    },
                  });
                }

                if (bridgedDefs.length === 0) {
                  const requestedDesc =
                    parsed.tools !== undefined
                      ? `requested [${parsed.tools.join(", ")}]`
                      : `default read-only allowlist [${[...DEFAULT_WAVE_TOOL_ALLOWLIST].join(", ")}]`;
                  const availableDesc =
                    availableNonRecursive.length > 0
                      ? `[${availableNonRecursive.join(", ")}]`
                      : "(none)";
                  const refusedDesc =
                    refusedForIsolation.length > 0
                      ? `; refused under workspace_isolation (missing workdir/cwd param): [${refusedForIsolation.join(", ")}]`
                      : "";
                  throw new Error(
                    `cheepinfra_swarm mode="waves" resolved zero compatible JSON-schema tools (${requestedDesc}; available non-recursive tools: ${availableDesc}${refusedDesc}).`,
                  );
                }

                dispatched = true;
                telemetry.recordHierarchyDepth(limitCheck.spawnDepth);
                if (limitCheck.currentDepth >= 1 && telemetry.hasFrontierUsage()) {
                  telemetry.recordFrontierChildDelegation();
                }

                let workspaceIntegration: WorkspaceIntegrationReport | undefined;
                let worktreeManager: WorkspaceIsolationManager | undefined;
                let isolationRepoDir: string | undefined;
                const allocatedWorkspaces: WorkerWorkspace[] = [];
                const workerWorkspaces = new Map<string, string>();
                if (parsed.workspaceIsolation) {
                  isolationRepoDir =
                    (ctx.location as { directory?: string; worktree?: string; project?: { directory?: string } })
                      .worktree ??
                    (ctx.location as { directory?: string }).directory ??
                    process.cwd();
                  worktreeManager = new WorkspaceIsolationManager({ repoDir: isolationRepoDir });
                  // Fail closed before dispatching modifying workers into a non-git directory.
                  await worktreeManager.verifyGitRepo();
                }

                try {
                const normalizedTasks = deduplicateTasks(parsed.tasks);
                const hasOwnershipFields = normalizedTasks.some(
                  (t) =>
                    t.roleType !== undefined ||
                    (Array.isArray(t.allowedWriteFiles) && t.allowedWriteFiles.length > 0),
                );
                const workerPolicies =
                  hasOwnershipFields || parsed.toolPermissions === "read_only"
                    ? buildWorkerPoliciesFromTasks(normalizedTasks, { readOnlyByDefault: true })
                    : undefined;
                if (worktreeManager) {
                  for (let i = 0; i < normalizedTasks.length; i += 1) {
                    const t = normalizedTasks[i];
                    const ws = await worktreeManager.createWorkerWorkspace({
                      workerId: t.id,
                      taskIndex: i,
                      taskTitle: t.title,
                    });
                    allocatedWorkspaces.push(ws);
                    workerWorkspaces.set(t.id, ws.worktreePath);
                  }
                }

                const waveResult = await client.runSwarmWaves({
                  model: targetModel,
                  tasks: normalizedTasks,
                  tools: bridgedDefs,
                  workerWorkspaces,
                  ...(workerPolicies ? { workerPolicies } : {}),
                  singleImplementerOnly: config.singleImplementerOnly,
                  ...(parsed.allowMultiImplementer !== undefined
                    ? { allowMultiImplementer: parsed.allowMultiImplementer }
                    : {}),
                  requireDirtyCheck: Boolean(worktreeManager),
                  sharedContext: resolvedSharedContext,
                  maxTurns: parsed.maxTurns,
                  toolTimeoutMs: parsed.toolTimeoutMs,
                  effort: parsed.effort ?? config.defaultEffort,
                  maxTokens: parsed.maxTokens,
                  sessionId,
                  rootSessionId: topo.rootSessionId,
                  swarmId: topo.swarmId,
                  cacheKey,
                  affinityToken: rootAffinityToken,
                  signal: toolCtx.signal,
                  executeTool: async ({ workerId, toolCall, args, parseError, worktreePath, signal }) => {
                    const toolName = toolCall.function.name;
                    if (parseError) {
                      return JSON.stringify({ error: `Invalid tool arguments: ${parseError}` });
                    }
                    if (RECURSIVE_TOOL_PATTERN.test(toolName)) {
                      return JSON.stringify({
                        error: `Tool "${toolName}" is blocked to prevent recursive swarm execution.`,
                      });
                    }
                    const lookupKey = toolName.toLowerCase();
                    const matchedTool = bridgedMap.get(lookupKey);
                    if (!matchedTool) {
                      return JSON.stringify({
                        error: `Tool "${toolName}" is not permitted in cheepinfra_swarm waves.`,
                      });
                    }
                    let effectiveArgs = args;
                    if (worktreeManager && isolationRepoDir) {
                      const effectiveWorktreePath = worktreePath ?? workerWorkspaces.get(workerId);
                      if (!effectiveWorktreePath) {
                        throw new Error(
                          `Missing isolated worktree mapping for worker "${workerId}" under workspace_isolation (fail-closed).`,
                        );
                      }
                      const isShellTool = SHELL_TOOL_NAMES.has(lookupKey);
                      const isPatchTool = PATCH_TOOL_NAMES.has(lookupKey);
                      const workingDirKey = detectWorkingDirParam(bridgedParamsMap.get(lookupKey));
                      if ((isShellTool || isPatchTool) && !workingDirKey) {
                        return JSON.stringify({
                          error: `Tool "${toolName}" is refused under workspace_isolation because its schema declares neither "workdir" nor "cwd" (fail-closed).`,
                        });
                      }
                      try {
                        effectiveArgs = rewriteToolArgsForWorktree(
                          args,
                          isolationRepoDir,
                          effectiveWorktreePath,
                          {
                            ...(workingDirKey ? { workingDirKey } : {}),
                            isShellTool,
                            isPatchTool,
                          },
                        );
                      } catch (err) {
                        return JSON.stringify({
                          error: err instanceof Error ? err.message : String(err),
                        });
                      }
                    }
                    const activeWt = worktreePath ?? workerWorkspaces.get(workerId);
                    let execOut: unknown;
                    if (typeof toolCtx.tool?.call === "function") {
                      const invoked: unknown = toolCtx.tool.call(matchedTool.id, effectiveArgs);
                      execOut = Effect.isEffect(invoked)
                        ? await Effect.runPromise(
                            invoked as Effect.Effect<unknown, unknown>,
                            { signal },
                          )
                        : await Promise.resolve(invoked);
                    } else {
                      execOut = await matchedTool.execute(
                        effectiveArgs as Parameters<typeof matchedTool.execute>[0],
                        {
                          ...toolCtx,
                          ...(activeWt ? { cwd: activeWt, directory: activeWt } : {}),
                          signal,
                        },
                      );
                    }
                    return formatRegisteredToolResult(execOut);
                  },
                  onProgress: (p) => {
                    if (p.snapshot) {
                      trackSwarmSnapshot(p.snapshot);
                    }
                    void toolCtx.progress({
                      title: formatLiveProgressTitle(p),
                      phase: p.phase,
                      turn: p.turn,
                      waveId: p.waveId,
                      completed: p.completed,
                      total: p.total,
                      activeWorkers: p.activeWorkers,
                      batchSize: p.batchSize,
                      ...(p.liveAggTokPerSec !== undefined ? { liveAggTokPerSec: p.liveAggTokPerSec } : {}),
                      ...(p.isEstimatedTokPerSec !== undefined
                        ? { isEstimatedTokPerSec: p.isEstimatedTokPerSec }
                        : {}),
                      ...(p.cacheHitPct !== undefined ? { cacheHitPct: p.cacheHitPct } : {}),
                      message: p.message,
                    });
                  },
                });

                if (worktreeManager) {
                  const capturedPatches: WorkerPatch[] = [];
                  for (const ws of allocatedWorkspaces) {
                    capturedPatches.push(await worktreeManager.captureWorkerPatch(ws));
                  }
                  workspaceIntegration = await worktreeManager.integratePatches(capturedPatches, {
                    expectedWorkerCount: allocatedWorkspaces.length,
                  });
                }

                waveResult.inheritedSharedContext = inheritedCtx.inherited;
                waveResult.hierarchyDepth = limitCheck.spawnDepth;
                const workerSummary = waveResult.results
                  .map((r) => `[${r.status}] ${r.title} (${r.id}):\n${r.content.slice(0, 1200)}`)
                  .join("\n\n");
                const verification = await maybeRunVerification(
                  workerSummary,
                  listedTools,
                  waveResult.affinityToken,
                );
                if (verification) {
                  waveResult.verification = verification;
                }
                waveResult.topologyTreatment = runTreatment;
                emitTelemetryUpdate(true);

                const worktreeSummary = workspaceIntegration
                  ? `\`${workspaceIntegration.integrated ? "integrated" : "conflict"}\` (${workspaceIntegration.mergedFiles.length} merged · ${workspaceIntegration.conflicts.length} conflict(s))`
                  : undefined;

                return {
                  content: formatSwarmWaveMarkdown(waveResult, telemetry, worktreeSummary),
                  metadata: {
                    runId: waveResult.runId,
                    executionPath: waveResult.executionPath,
                    swarmId: waveResult.swarmId,
                    model: waveResult.model,
                    batchSize: waveResult.batchSize,
                    requestedConcurrency: waveResult.requestedConcurrency,
                    peakSimultaneousAgents: waveResult.peakSimultaneousAgents,
                    ...(waveResult.peakServerBatchSize !== undefined
                      ? { peakServerBatchSize: waveResult.peakServerBatchSize }
                      : {}),
                    ...(waveResult.peakPhysicalBatchOccupancy !== undefined
                      ? { peakPhysicalBatchOccupancy: waveResult.peakPhysicalBatchOccupancy }
                      : {}),
                    ...(waveResult.avgPhysicalBatchOccupancy !== undefined
                      ? { avgPhysicalBatchOccupancy: waveResult.avgPhysicalBatchOccupancy }
                      : {}),
                    ...(waveResult.autoBatchTarget !== undefined
                      ? { autoBatchTarget: waveResult.autoBatchTarget }
                      : {}),
                    ...(waveResult.autoBatchReason !== undefined
                      ? { autoBatchReason: waveResult.autoBatchReason }
                      : {}),
                    ...(waveResult.autoBatchObjective !== undefined
                      ? { autoBatchObjective: waveResult.autoBatchObjective }
                      : {}),
                    barrierMode: waveResult.barrierMode,
                    wavesExecuted: waveResult.wavesExecuted,
                    turnsExecuted: waveResult.turnsExecuted,
                    totalToolCallsExecuted: waveResult.totalToolCallsExecuted,
                    turnSummaries: waveResult.turnSummaries,
                    cacheKey: waveResult.cacheKey,
                    durationMs: waveResult.durationMs,
                    totalPromptTokens: waveResult.totalPromptTokens,
                    totalCachedTokens: waveResult.totalCachedTokens,
                    totalCompletionTokens: waveResult.totalCompletionTokens,
                    aggTokPerSec: waveResult.aggTokPerSec,
                    inheritedSharedContext: waveResult.inheritedSharedContext,
                    hierarchyDepth: waveResult.hierarchyDepth,
                    topologyTreatment: waveResult.topologyTreatment,
                    toolPermissions: parsed.toolPermissions,
                    effectivePromptTokPerSec: waveResult.effectivePromptTokPerSec ?? null,
                    firstWaveCacheHitPct: waveResult.firstWaveCacheHitPct ?? null,
                    firstWaveTheoreticalMaxCachePct:
                      waveResult.firstWaveTheoreticalMaxCachePct ?? null,
                    firstWaveCacheEfficiencyPct: waveResult.firstWaveCacheEfficiencyPct ?? null,
                    escalationNeeded: Boolean(waveResult.escalationNeeded),
                    escalations: waveResult.escalations ?? [],
                    ...(verification ? { verification } : {}),
                    ...(workspaceIntegration ? { workspaceIntegration } : {}),
                  },
                };
                } finally {
                  if (worktreeManager) {
                    await worktreeManager.cleanupAll().catch(() => undefined);
                  }
                }
              }

              dispatched = true;
              telemetry.recordHierarchyDepth(limitCheck.spawnDepth);
              if (limitCheck.currentDepth >= 1 && telemetry.hasFrontierUsage()) {
                telemetry.recordFrontierChildDelegation();
              }

              const result = await client.runParallelSwarm({
                model: targetModel,
                tasks: parsed.tasks,
                sharedContext: resolvedSharedContext,
                effort: parsed.effort ?? config.defaultEffort,
                maxTokens: parsed.maxTokens,
                sessionId,
                rootSessionId: topo.rootSessionId,
                swarmId: topo.swarmId,
                cacheKey,
                affinityToken: rootAffinityToken,
                signal: toolCtx.signal,
                onProgress: (p) => {
                  if (p.snapshot) {
                    trackSwarmSnapshot(p.snapshot);
                  }
                  void toolCtx.progress({
                    title: formatLiveProgressTitle(p),
                    phase: p.phase,
                    completed: p.completed,
                    total: p.total,
                    batchSize: p.batchSize,
                    ...(p.liveAggTokPerSec !== undefined ? { liveAggTokPerSec: p.liveAggTokPerSec } : {}),
                    ...(p.isEstimatedTokPerSec !== undefined
                      ? { isEstimatedTokPerSec: p.isEstimatedTokPerSec }
                      : {}),
                    ...(p.cacheHitPct !== undefined ? { cacheHitPct: p.cacheHitPct } : {}),
                    message: p.message,
                  });
                },
              });

              result.inheritedSharedContext = inheritedCtx.inherited;
              result.hierarchyDepth = limitCheck.spawnDepth;
              const workerSummary = result.results
                .map((r) => `[${r.status}] ${r.title} (${r.id}):\n${r.content.slice(0, 1200)}`)
                .join("\n\n");
              const verification = await maybeRunVerification(
                workerSummary,
                undefined,
                result.affinityToken,
              );
              if (verification) {
                result.verification = verification;
              }
              result.topologyTreatment = runTreatment;
              emitTelemetryUpdate(true);

              return {
                content: formatSwarmMarkdown(result, telemetry),
                metadata: {
                  runId: result.runId,
                  executionPath: result.executionPath,
                  model: result.model,
                  batchSize: result.batchSize,
                  requestedConcurrency: result.requestedConcurrency,
                  peakSimultaneousAgents: result.peakSimultaneousAgents,
                  ...(result.peakServerBatchSize !== undefined
                    ? { peakServerBatchSize: result.peakServerBatchSize }
                    : {}),
                  ...(result.peakPhysicalBatchOccupancy !== undefined
                    ? { peakPhysicalBatchOccupancy: result.peakPhysicalBatchOccupancy }
                    : {}),
                  ...(result.avgPhysicalBatchOccupancy !== undefined
                    ? { avgPhysicalBatchOccupancy: result.avgPhysicalBatchOccupancy }
                    : {}),
                  ...(result.autoBatchTarget !== undefined
                    ? { autoBatchTarget: result.autoBatchTarget }
                    : {}),
                  ...(result.autoBatchReason !== undefined
                    ? { autoBatchReason: result.autoBatchReason }
                    : {}),
                  ...(result.autoBatchObjective !== undefined
                    ? { autoBatchObjective: result.autoBatchObjective }
                    : {}),
                  cacheKey: result.cacheKey,
                  durationMs: result.durationMs,
                  totalPromptTokens: result.totalPromptTokens,
                  totalCachedTokens: result.totalCachedTokens,
                  totalCompletionTokens: result.totalCompletionTokens,
                  aggTokPerSec: result.aggTokPerSec,
                  inheritedSharedContext: result.inheritedSharedContext,
                  hierarchyDepth: result.hierarchyDepth,
                  topologyTreatment: result.topologyTreatment,
                  effectivePromptTokPerSec: result.effectivePromptTokPerSec ?? null,
                  firstWaveCacheHitPct: result.firstWaveCacheHitPct ?? null,
                  firstWaveTheoreticalMaxCachePct:
                    result.firstWaveTheoreticalMaxCachePct ?? null,
                  firstWaveCacheEfficiencyPct: result.firstWaveCacheEfficiencyPct ?? null,
                  escalationNeeded: Boolean(result.escalationNeeded),
                  escalations: result.escalations ?? [],
                  ...(result.verification ? { verification: result.verification } : {}),
                },
              };
              } catch (err) {
                if (!dispatched) {
                  topology.releaseHierarchyTasks(sessionId, reservedTasks);
                }
                throw err;
              } finally {
                if (activeRunId && (activeSwarms.has(activeRunId) || !emittedComplete)) {
                  const base = lastSnapshot ?? activeSwarms.get(activeRunId);
                  activeSwarms.delete(activeRunId);
                  if (base) {
                    const terminalState: "cancelled" | "error" = toolCtx.signal?.aborted
                      ? "cancelled"
                      : "error";
                    const workers = base.workers.map((w) => {
                      if (w.state === "done" || w.state === "error" || w.state === "cancelled") {
                        return w;
                      }
                      return {
                        ...w,
                        state: terminalState,
                        ...(terminalState === "error" && !w.error
                          ? { error: "Swarm terminated before completion" }
                          : {}),
                      };
                    });
                    const completed = workers.filter(
                      (w) => w.state === "done" || w.state === "error" || w.state === "cancelled",
                    ).length;
                    const terminalSnapshot: LiveSwarmSnapshot = {
                      ...base,
                      ...(resolvedRootSessionId && !base.rootSessionId
                        ? { rootSessionId: resolvedRootSessionId }
                        : {}),
                      phase: "done",
                      activeWorkers: 0,
                      completed,
                      workers,
                      updatedAt: new Date().toISOString(),
                    };
                    emittedComplete = true;
                    recordSwarmSnapshot(terminalSnapshot);
                  }
                }
              }
            },
          });
          }

          pluginHookAudit.registeredTools.push("cheepinfra_models");
          syncHookAudit();
          editor.add({
            name: "cheepinfra_models",
            description:
              "List discovered cheepinfra models and their batch/thinking capabilities, or explicitly warm/load a model before use.",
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
              if (typeof ctx.agent?.reload === "function") {
                await ctx.agent.reload().catch(() => undefined);
              }
              emitTelemetryUpdate(true, { includeModels: true });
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
              let liveRefreshFailed = false;
              const models = await client.discoverModels().catch(() => {
                liveRefreshFailed = true;
                return client.getCachedModels();
              });
              if (!liveRefreshFailed) {
                emitTelemetryUpdate(true, { includeModels: true });
              }
              let autoBatchLine: string | undefined;
              if (client.isExperimentalAutoBatchTpsEnabled()) {
                const autoBatch = buildAutoBatchSummary();
                if (autoBatch) {
                  const peakParts: string[] = [];
                  if (
                    autoBatch.bestObservedTasksPerHour !== undefined &&
                    Number.isFinite(autoBatch.bestObservedTasksPerHour)
                  ) {
                    peakParts.push(
                      `peak ${Math.round(autoBatch.bestObservedTasksPerHour).toLocaleString("en-US")} tasks/hr`,
                    );
                  }
                  if (
                    autoBatch.bestObservedTokPerSec !== undefined &&
                    Number.isFinite(autoBatch.bestObservedTokPerSec)
                  ) {
                    peakParts.push(`peak ${autoBatch.bestObservedTokPerSec.toFixed(1)} tok/s`);
                  }
                  const suffix = peakParts.length > 0 ? ` · ${peakParts.join(" · ")}` : "";
                  autoBatchLine = `- **experimental auto-batch:** enabled · target \`B*=${autoBatch.targetBatchSize}\` (${autoBatch.reason}, objective \`${autoBatch.objective}\`)${suffix}`;
                }
              }
              let receipt = telemetry.formatMarkdownReceipt({
                baseUrl: config.baseUrl,
                models,
                ...(autoBatchLine ? { autoBatchLine } : {}),
              });
              if (liveRefreshFailed) {
                const endpointLine = `- **endpoint:** \`${config.baseUrl}\``;
                if (receipt.includes(endpointLine)) {
                  receipt = receipt.replace(
                    endpointLine,
                    `${endpointLine} (cached — live refresh failed)`,
                  );
                } else {
                  receipt = `${receipt}\n\n- **models:** (cached — live refresh failed)`;
                }
              }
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
        disposed = true;
        if (telemetryThrottleTimer !== undefined) {
          clearTimeout(telemetryThrottleTimer);
          telemetryThrottleTimer = undefined;
        }
        pendingTelemetryIncludeModels = false;
        lastEmittedModelsKey = "";
        eventController.abort();
        void eventIterator?.return?.().catch(() => undefined);
        eventIterator = undefined;
        toolStartTimes.clear();
        sessionPrefixes.clear();
        completedSessionLookups.clear();
        pendingSessionLookups.clear();
        pendingReqTokensBySession.clear();
        activePrimaryTokens.clear();
        for (const lease of activeLeasesByToken.values()) {
          lease.release("cleanup");
        }
        activeLeasesByToken.clear();
        warmedNativePrefixes.clear();
        inflightNativeWarms.clear();
        for (const [sessionId, active] of activeSessions.entries()) {
          void client.completeSwarm(active.swarmId, {
            reason: "cleanup",
            cacheKeys: [active.cacheKey],
            model: active.modelId,
            sessionId,
          });
        }
        activeSessions.clear();
        activeSwarms.clear();
        recentSwarms.length = 0;
        client.detachResearchTelemetry();
        rpcEmit = undefined;
        for (const reg of registrations.reverse()) {
          await reg.dispose().catch(() => undefined);
        }
      };
    },
  });
}

export const cheepinfraPlugin = createCheepInfraPlugin();

export default cheepinfraPlugin;
