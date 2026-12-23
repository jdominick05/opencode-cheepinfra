// @ts-check
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

/**
 * @typedef {object} WorkerSnapshot
 * @property {string} id
 * @property {string} title
 * @property {string} state
 * @property {string=} activeTool
 * @property {number} elapsedMs
 * @property {number} estimatedTokens
 * @property {number=} exactTokens
 * @property {number|null} tokPerSec
 * @property {boolean} isEstimatedTokPerSec
 * @property {number=} turn
 * @property {number|null=} ttftMs
 * @property {string=} error
 */

/**
 * @typedef {object} SwarmSnapshot
 * @property {string} runId
 * @property {string} swarmId
 * @property {string=} sessionId
 * @property {string=} rootSessionId
 * @property {string} model
 * @property {string} mode
 * @property {string} executionPath
 * @property {string} phase
 * @property {number=} turn
 * @property {number=} maxTurns
 * @property {string=} waveId
 * @property {number} completed
 * @property {number} total
 * @property {number} activeWorkers
 * @property {number} requestedConcurrency
 * @property {number} simultaneousWorkers
 * @property {number} elapsedMs
 * @property {number|null} liveAggTokPerSec
 * @property {boolean} isEstimatedTokPerSec
 * @property {number} cacheHitPct
 * @property {number=} estimatedInputSavingsUsd
 * @property {number=} autoBatchTarget
 * @property {string=} autoBatchReason
 * @property {string=} autoBatchObjective
 * @property {number=} autoBatchTasksPerHour
 * @property {WorkerSnapshot[]} workers
 * @property {string} updatedAt
 */

/**
 * @typedef {object} PluginHookAuditSummary
 * @property {boolean} providerIdMatched
 * @property {boolean} systemGuidanceInjected
 * @property {string[]} registeredTools
 * @property {boolean} delegationToolsStripped
 * @property {number|null} firstTurnPromptTokens
 * @property {string|null} reasoningEffortSent
 */

/**
 * @typedef {object} ModelSummary
 * @property {string} id
 * @property {string} displayName
 * @property {string} status
 * @property {number} maxParallelAgents
 * @property {number[]} optimalBatchSizes
 * @property {number=} recommendedBatchSize
 * @property {number=} inputPer1M
 * @property {number=} cacheReadPer1M
 * @property {number=} outputPer1M
 */

/**
 * @typedef {object} AutoBatchSummary
 * @property {number} targetBatchSize
 * @property {string} reason
 * @property {string} objective
 * @property {number=} bestObservedTasksPerHour
 * @property {number=} bestObservedTokPerSec
 * @property {number[]} optimalBuckets
 */

/**
 * @param {number} n
 * @returns {string}
 */
function formatInt(n) {
  const rounded = Math.round(Number.isFinite(n) ? n : 0);
  const str = String(Math.abs(rounded));
  const sign = rounded < 0 ? "-" : "";
  let out = "";
  for (let i = 0; i < str.length; i += 1) {
    if (i > 0 && (str.length - i) % 3 === 0) out += ",";
    out += str[i];
  }
  return sign + out;
}

/**
 * @param {number|null|undefined} amount
 * @returns {string}
 */
function formatUsd(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "$" + amount.toFixed(4);
  if (amount < 0.1) return "$" + amount.toFixed(3);
  return "$" + amount.toFixed(2);
}

/**
 * @param {number|null|undefined} ms
 * @returns {string}
 */
function formatElapsed(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "0.0s";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds >= 3600) {
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }
  if (totalSeconds >= 60) {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return m + ":" + String(s).padStart(2, "0");
  }
  return (ms / 1000).toFixed(1) + "s";
}

/**
 * @param {number|null|undefined} tps
 * @param {boolean=} estimated
 * @returns {string}
 */
function formatTps(tps, estimated) {
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return "—";
  return (estimated ? "~" : "") + formatInt(tps) + " tok/s";
}

/**
 * @param {string} state
 * @returns {"neutral" | "accent" | "subtle" | "warning" | "danger" | "success"}
 */
function workerBadgeVariant(state) {
  if (state === "done") return "success";
  if (state === "streaming") return "accent";
  if (state === "tool") return "warning";
  if (state === "error" || state === "cancelled") return "danger";
  return "neutral";
}

/**
 * @param {string} state
 * @returns {SemanticToken}
 */
function workerDotColor(state) {
  if (state === "done") return "status-success";
  if (state === "streaming") return "accent";
  if (state === "tool") return "status-warning";
  if (state === "error" || state === "cancelled") return "status-danger";
  if (state === "warming") return "status-info";
  return "icon-weak";
}

/**
 * @param {string | undefined} raw
 * @returns {string}
 */
function humanizeSnakeCase(raw) {
  if (!raw) return "—";
  const words = String(raw)
    .split("_")
    .filter((w) => w.length > 0);
  if (words.length === 0) return "—";
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const lower = words[i].toLowerCase();
    if (lower === "tps") {
      out.push("TPS");
    } else if (i === 0) {
      out.push(lower.charAt(0).toUpperCase() + lower.slice(1));
    } else {
      out.push(lower);
    }
  }
  return out.join(" ");
}

/**
 * @param {string | undefined} err
 * @param {number} maxLen
 * @returns {string}
 */
function formatTruncatedError(err, maxLen) {
  if (!err) return "error";
  const clean = String(err).replace(/\s+/g, " ").trim();
  if (!clean) return "error";
  if (clean.length > maxLen) {
    return "error: " + clean.slice(0, maxLen) + "…";
  }
  return "error: " + clean;
}

/**
 * @param {WorkerSnapshot} worker
 * @returns {string}
 */
function describeWorkerActivity(worker) {
  if (worker.state === "tool") {
    return worker.activeTool ? "running " + worker.activeTool : "running tool";
  }
  if (worker.state === "streaming") {
    return worker.tokPerSec && worker.tokPerSec > 0
      ? "streaming " + formatTps(worker.tokPerSec, worker.isEstimatedTokPerSec)
      : "streaming…";
  }
  if (worker.state === "warming") return "warming…";
  if (worker.state === "done") return "done " + formatElapsed(worker.elapsedMs);
  if (worker.state === "error") {
    return formatTruncatedError(worker.error, 56);
  }
  if (worker.state === "cancelled") return "cancelled";
  return "queued";
}

/**
 * Clean left-side detail for Inspector worker cards without duplicating tok/s or elapsed.
 * @param {WorkerSnapshot} worker
 * @returns {string}
 */
function describeInspectorWorkerDetail(worker) {
  if (worker.state === "tool") {
    return worker.activeTool ? "tool: " + worker.activeTool : "running tool";
  }
  if (worker.state === "streaming") return "streaming…";
  if (worker.state === "warming") return "warming prefix…";
  if (worker.state === "done") return "completed";
  if (worker.state === "error") {
    return formatTruncatedError(worker.error, 60);
  }
  if (worker.state === "cancelled") return "cancelled";
  return "queued";
}

/**
 * @param {WorkerSnapshot} worker
 * @returns {string}
 */
function formatInspectorWorkerMeta(worker) {
  const parts = [];
  if (typeof worker.turn === "number" && Number.isFinite(worker.turn) && worker.turn > 0) {
    parts.push("T" + String(Math.floor(worker.turn)));
  }
  parts.push(
    "TTFT " +
      (worker.ttftMs !== undefined && worker.ttftMs !== null
        ? String(Math.round(worker.ttftMs)) + "ms"
        : "—"),
  );
  parts.push(formatTps(worker.tokPerSec, worker.isEstimatedTokPerSec));
  const exactTok =
    typeof worker.exactTokens === "number" && Number.isFinite(worker.exactTokens) && worker.exactTokens > 0
      ? worker.exactTokens
      : null;
  const estTok =
    typeof worker.estimatedTokens === "number" && Number.isFinite(worker.estimatedTokens) && worker.estimatedTokens > 0
      ? worker.estimatedTokens
      : null;
  if (exactTok !== null) {
    parts.push(formatInt(exactTok) + " tok");
  } else if (estTok !== null) {
    parts.push("~" + formatInt(estTok) + " tok");
  }
  parts.push(formatElapsed(worker.elapsedMs));
  return parts.join(" · ");
}

/**
 * @param {SwarmSnapshot} snapshot
 * @returns {{ errorCount: number, cancelledCount: number, failedCount: number, allFailed: boolean, partial: boolean, clean: boolean }}
 */
function classifySwarmOutcome(snapshot) {
  const workers = Array.isArray(snapshot.workers) ? snapshot.workers : [];
  let errorCount = 0;
  let cancelledCount = 0;
  for (let i = 0; i < workers.length; i += 1) {
    const st = workers[i].state;
    if (st === "error") errorCount += 1;
    else if (st === "cancelled") cancelledCount += 1;
  }
  const failedCount = errorCount + cancelledCount;
  const total = typeof snapshot.total === "number" && Number.isFinite(snapshot.total) ? snapshot.total : 0;
  const completed =
    typeof snapshot.completed === "number" && Number.isFinite(snapshot.completed) ? snapshot.completed : 0;
  const allFailed =
    (total > 0 && completed === 0) ||
    (workers.length > 0 && failedCount === workers.length);
  const partial = !allFailed && (completed < total || failedCount > 0);
  const clean = !allFailed && !partial;
  return { errorCount, cancelledCount, failedCount, allFailed, partial, clean };
}

/**
 * @param {SwarmSnapshot} active
 * @returns {string}
 */
function formatBannerHeading(active) {
  if (active.phase === "loading") return "Loading model…";
  if (active.phase === "warming") return "Warming prefix…";
  if (active.phase === "tools") {
    return active.turn ? "Running tools T" + String(active.turn) + "…" : "Running tools…";
  }
  if (active.mode === "waves" && active.turn && active.maxTurns) {
    return "Swarming Wave " + String(active.turn) + "/" + String(active.maxTurns);
  }
  return "Swarming";
}

/**
 * @param {string | undefined | null} iso
 * @returns {number}
 */
function parseTimestampMs(iso) {
  if (typeof iso !== "string" || !iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * @param {SwarmSnapshot} incoming
 * @param {SwarmSnapshot | undefined} existing
 * @returns {boolean}
 */
function isFresherSnapshot(incoming, existing) {
  if (!existing) return true;
  const incMs = parseTimestampMs(incoming.updatedAt);
  const extMs = parseTimestampMs(existing.updatedAt);
  if (incMs === 0 && extMs === 0) return true;
  return incMs >= extMs;
}

/**
 * @param {ModelSummary} model
 * @returns {string|null}
 */
function buildModelBadgeLabel(model) {
  const parts = [];
  if (model.maxParallelAgents && model.maxParallelAgents >= 2) {
    parts.push("B=" + String(Math.floor(model.maxParallelAgents)));
  }
  if (
    typeof model.inputPer1M === "number" &&
    model.inputPer1M > 0 &&
    typeof model.cacheReadPer1M === "number" &&
    model.cacheReadPer1M >= 0 &&
    model.cacheReadPer1M < model.inputPer1M
  ) {
    const pct = Math.round(((model.inputPer1M - model.cacheReadPer1M) / model.inputPer1M) * 100);
    if (pct > 0) parts.push("-" + String(pct) + "% cache");
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * @param {ModelSummary} m
 * @returns {string}
 */
function formatModelDetail(m) {
  const parts = [];
  parts.push(
    typeof m.maxParallelAgents === "number" && m.maxParallelAgents > 0
      ? "max B=" + String(Math.floor(m.maxParallelAgents))
      : "max B=—",
  );
  if (typeof m.recommendedBatchSize === "number" && Number.isFinite(m.recommendedBatchSize) && m.recommendedBatchSize > 0) {
    parts.push("rec B=" + String(Math.floor(m.recommendedBatchSize)));
  }
  if (Array.isArray(m.optimalBatchSizes) && m.optimalBatchSizes.length > 0) {
    parts.push("buckets [" + m.optimalBatchSizes.join(", ") + "]");
  }
  if (typeof m.inputPer1M === "number" && Number.isFinite(m.inputPer1M)) {
    const priceParts = ["$" + m.inputPer1M.toFixed(2) + " in"];
    if (typeof m.cacheReadPer1M === "number" && Number.isFinite(m.cacheReadPer1M)) {
      priceParts.push("$" + m.cacheReadPer1M.toFixed(2) + " cache");
    }
    if (typeof m.outputPer1M === "number" && Number.isFinite(m.outputPer1M)) {
      priceParts.push("$" + m.outputPer1M.toFixed(2) + " out");
    }
    parts.push(priceParts.join(" / ") + " per 1M");
  }
  return parts.join(" · ");
}

/**
 * @param {any} value
 * @returns {number|null}
 */
function asOptionalNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * @param {number} peak
 * @param {number | null} last
 * @param {string=} prefix
 * @returns {string}
 */
function formatPeakLast(peak, last, prefix) {
  const p = Math.floor(peak);
  const head = (prefix || "") + String(p);
  if (last !== null && last > 0 && Math.floor(last) !== p) {
    return head + " (last " + String(Math.floor(last)) + ")";
  }
  return head;
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readServerBatchLabel(telemetry) {
  const serverBatch = telemetry && telemetry.serverReportedBatchSize;
  const peak = serverBatch ? asOptionalNumber(serverBatch.peak) : null;
  const last = serverBatch ? asOptionalNumber(serverBatch.last) : null;
  if (peak !== null && peak >= 1) return formatPeakLast(peak, last, "B=");
  return "unreported";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readOccupancyLabel(telemetry) {
  const occ = telemetry && telemetry.physicalBatchOccupancy;
  const samples = occ ? asOptionalNumber(occ.samples) : null;
  const peak = occ ? asOptionalNumber(occ.peak) : null;
  if (peak !== null && samples !== null && samples > 0) {
    const avg = asOptionalNumber(occ.avg);
    const peakPct = (peak * 100).toFixed(1) + "%";
    const nPart = "n=" + String(Math.floor(samples));
    return avg !== null
      ? peakPct + " (avg " + (avg * 100).toFixed(1) + "%, " + nPart + ")"
      : peakPct + " (" + nPart + ")";
  }
  return "unreported";
}

/**
 * @param {any} telemetry
 * @param {SwarmSnapshot | null=} swarm
 * @returns {string}
 */
function readRequestedLabel(telemetry, swarm) {
  const req = telemetry && telemetry.requestedConcurrency;
  const telPeak = req ? asOptionalNumber(req.peak) : null;
  const telLast = req ? asOptionalNumber(req.last) : null;
  const swarmVal = swarm ? asOptionalNumber(swarm.requestedConcurrency) : null;
  if (telPeak !== null && telPeak > 0) {
    const peak = Math.max(Math.floor(telPeak), swarmVal && swarmVal > 0 ? Math.floor(swarmVal) : 0);
    const last =
      swarmVal !== null && swarmVal > 0
        ? Math.floor(swarmVal)
        : telLast !== null && telLast > 0
          ? Math.floor(telLast)
          : peak;
    return formatPeakLast(peak, last);
  }
  if (swarmVal !== null && swarmVal > 0) {
    return String(Math.floor(swarmVal));
  }
  return "unreported";
}

/**
 * @param {any} telemetry
 * @param {SwarmSnapshot | null=} swarm
 * @returns {string}
 */
function readSimultaneousLabel(telemetry, swarm) {
  const act = telemetry && telemetry.actualSimultaneousExecution;
  const telPeak = act ? asOptionalNumber(act.peak) : null;
  const telLast = act ? asOptionalNumber(act.last) : null;
  const swarmVal = swarm ? asOptionalNumber(swarm.simultaneousWorkers) : null;
  if (telPeak !== null && telPeak > 0) {
    const peak = Math.max(Math.floor(telPeak), swarmVal && swarmVal > 0 ? Math.floor(swarmVal) : 0);
    const last =
      swarmVal !== null && swarmVal > 0
        ? Math.floor(swarmVal)
        : telLast !== null && telLast > 0
          ? Math.floor(telLast)
          : peak;
    return formatPeakLast(peak, last);
  }
  if (swarmVal !== null && swarmVal > 0) {
    return String(Math.floor(swarmVal));
  }
  return "unreported";
}

/**
 * @param {any} telemetry
 * @returns {{ label: string, raw: string | undefined }}
 */
function readTreatmentInfo(telemetry) {
  const totalReq = telemetry ? asOptionalNumber(telemetry.totalRequests) || 0 : 0;
  if (!telemetry || totalReq <= 0) {
    return { label: "—", raw: undefined };
  }
  const treatment = telemetry.topologyTreatment;
  if (typeof treatment === "string" && treatment) {
    return { label: humanizeSnakeCase(treatment), raw: treatment };
  }
  return { label: "—", raw: undefined };
}

/**
 * @param {any} telemetry
 * @param {number=} liveActiveCount
 * @returns {string}
 */
function readBudgetLabel(telemetry, liveActiveCount) {
  const liveActive =
    typeof liveActiveCount === "number" && Number.isFinite(liveActiveCount) && liveActiveCount > 0
      ? Math.floor(liveActiveCount)
      : 0;
  const budget = telemetry && telemetry.globalBudget;
  if (!budget) return liveActive > 0 ? String(liveActive) + " active" : "unreported";
  const max = asOptionalNumber(budget.maxActiveSequences);
  if (max === null) return liveActive > 0 ? String(liveActive) + " active" : "unreported";
  const budgetActive = asOptionalNumber(budget.currentActive) ?? 0;
  const active = Math.min(max, Math.max(budgetActive, liveActive));
  const totalAcquires = asOptionalNumber(budget.totalAcquires) ?? 0;
  if (totalAcquires === 0 && active === 0) {
    return "idle (0/" + String(Math.floor(max)) + ")";
  }
  const reclaimed = asOptionalNumber(budget.slotReclamations) ?? 0;
  const peak = Math.max(asOptionalNumber(budget.peakActive) ?? 0, active);
  const queued = asOptionalNumber(budget.currentQueued) ?? 0;
  const avgWait = asOptionalNumber(budget.avgQueueWaitMs) ?? 0;
  const parts = [
    String(Math.floor(active)) + "/" + String(Math.floor(max)),
    "peak " + String(Math.floor(peak)),
    "reclaimed " + String(Math.floor(reclaimed)),
  ];
  if (queued > 0) {
    parts.push(String(Math.floor(queued)) + " queued");
  }
  if (avgWait > 0) {
    parts.push("avg wait " + String(Math.round(avgWait)) + "ms");
  }
  return parts.join(" · ");
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readAmortizationPromptTpsLabel(telemetry) {
  const amort = telemetry && telemetry.prefixAmortization;
  const last = amort ? asOptionalNumber(amort.lastEffectivePromptTokPerSec) : null;
  if (last === null) return "—";
  const peak = amort ? asOptionalNumber(amort.peakEffectivePromptTokPerSec) : null;
  return peak !== null && peak > last
    ? formatInt(last) + " tok/s (peak " + formatInt(peak) + ")"
    : formatInt(last) + " tok/s";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readWave1EfficiencyLabel(telemetry) {
  const amort = telemetry && telemetry.prefixAmortization;
  const eff = amort ? asOptionalNumber(amort.lastFirstWaveCacheEfficiencyPct) : null;
  if (eff === null) return "—";
  const hit = amort ? asOptionalNumber(amort.lastFirstWaveCacheHitPct) : null;
  const theo = amort ? asOptionalNumber(amort.lastFirstWaveTheoreticalMaxCachePct) : null;
  if (hit !== null && theo !== null) {
    return eff.toFixed(1) + "% (" + hit.toFixed(1) + "% / " + theo.toFixed(1) + "%)";
  }
  return eff.toFixed(1) + "%";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readDelegatedShareLabel(telemetry) {
  const share = telemetry ? asOptionalNumber(telemetry.delegatedTokenSharePct) : null;
  if (share === null) return "—";
  const clampedDelegated = Math.max(0, Math.min(100, share));
  const frontier = Math.max(0, 100 - clampedDelegated);
  return frontier.toFixed(1) + "% frontier · " + clampedDelegated.toFixed(1) + "% delegated";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readVerificationLabel(telemetry) {
  const ver = telemetry && telemetry.verification;
  if (!ver) return "—";
  const runs = asOptionalNumber(ver.runs) || 0;
  if (runs <= 0) return "—";
  const accepted = asOptionalNumber(ver.accepted) || 0;
  const rejected = asOptionalNumber(ver.rejected);
  const passRate = asOptionalNumber(ver.passRate);
  return (
    String(Math.floor(accepted)) +
    "/" +
    String(Math.floor(runs)) +
    " accepted" +
    (passRate !== null ? " (" + passRate.toFixed(1) + "%)" : "") +
    (rejected !== null ? " · " + String(Math.floor(rejected)) + " rejected" : "")
  );
}

/**
 * @param {string} title
 * @param {string} value
 * @returns {UiNode}
 */
function statCard(title, value) {
  return ui.col(
    {
      grow: 1,
      minW: 92,
      pad: 8,
      gap: 2,
      radius: 6,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.text(title, { size: 11, color: "text-weak" }),
      ui.text(value, { size: 13, weight: "semibold", color: "text-strong", tabular: true, truncate: true }),
    ],
  );
}

/**
 * @param {string} label
 * @param {string} value
 * @param {string=} help
 * @returns {UiNode}
 */
function metricRow(label, value, help) {
  /** @type {UiTextProps} */
  const valueProps = {
    size: 12,
    weight: "medium",
    color: "text-strong",
    mono: true,
    tabular: true,
    truncate: true,
    shrink: true,
  };
  if (help) {
    valueProps.help = help;
  }
  return ui.row(
    {
      w: "full",
      justify: "between",
      align: "center",
      gap: 8,
      py: 3,
    },
    [
      ui.text(label, { size: 12, color: "text-weak", shrink: false }),
      ui.text(value, valueProps),
    ],
  );
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Models = ctx.GetService("Models");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  const Sessions = ctx.GetService("Sessions");

  /** @type {PopoverService | null} */
  let Popover = null;
  try {
    Popover = ctx.GetService("Popover");
  } catch (_err) {
    Popover = null;
  }

  const changed = ctx.CreateSignal();

  const MAX_COMPLETED_RUN_IDS = 64;
  const STALE_ACTIVE_SWARM_MS = 300000;

  /** @type {string[]} */
  const completedRunOrder = [];
  /** @type {Record<string, boolean>} */
  const completedRunSet = {};
  let hydrateSeq = 0;
  let modelsHydrateFallbackTried = false;

  /** @type {Connection[]} */
  const connections = [];

  /** @type {{
   *   providerId: string,
   *   baseUrl: string,
   *   experimentalAutoBatchTps: boolean,
   *   experimentalAutoBatchObjective: string,
   *   autoBatchPending: boolean,
   *   models: ModelSummary[],
   *   autoBatch: AutoBatchSummary | null,
   *   telemetry: Record<string, any> | null,
   *   pluginHookAudit: PluginHookAuditSummary | null,
   *   activeSwarms: Record<string, SwarmSnapshot>,
   *   recentSwarms: SwarmSnapshot[],
   * }} */
  const state = {
    providerId: "cheepinfra",
    baseUrl: "",
    experimentalAutoBatchTps: false,
    experimentalAutoBatchObjective: "tasks_per_hour",
    autoBatchPending: false,
    models: [],
    autoBatch: null,
    telemetry: null,
    pluginHookAudit: null,
    activeSwarms: {},
    recentSwarms: [],
  };

  /**
   * @param {string} title
   * @param {string=} description
   */
  function showErrorToast(title, description) {
    if (!Toast) return;
    if (typeof Toast.Error === "function") {
      Toast.Error(title, description);
    } else if (typeof Toast.Show === "function") {
      Toast.Show({ title, description, variant: "error" });
    }
  }

  /**
   * @param {string} title
   * @param {string=} description
   */
  function showInfoToast(title, description) {
    if (!Toast) return;
    if (typeof Toast.Info === "function") {
      Toast.Info(title, description);
    } else if (typeof Toast.Show === "function") {
      Toast.Show({ title, description, variant: "default" });
    }
  }

  /**
   * @param {string} title
   * @param {string=} description
   */
  function showSuccessToast(title, description) {
    if (!Toast) return;
    if (typeof Toast.Success === "function") {
      Toast.Success(title, description);
    } else if (typeof Toast.Show === "function") {
      Toast.Show({ title, description, variant: "success" });
    }
  }

  /**
   * @param {string} runId
   */
  function markRunCompleted(runId) {
    if (!runId) return;
    if (!completedRunSet[runId]) {
      completedRunSet[runId] = true;
      completedRunOrder.push(runId);
      while (completedRunOrder.length > MAX_COMPLETED_RUN_IDS) {
        const oldest = completedRunOrder.shift();
        if (oldest) delete completedRunSet[oldest];
      }
    }
  }

  /**
   * @param {string} runId
   * @returns {boolean}
   */
  function isRunCompleted(runId) {
    return Boolean(runId && completedRunSet[runId]);
  }

  /**
   * @returns {boolean}
   */
  function pruneStaleActiveSwarms() {
    const nowMs = Date.now();
    const keys = Object.keys(state.activeSwarms);
    let removed = false;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const snap = state.activeSwarms[k];
      if (!snap || isRunCompleted(k)) {
        delete state.activeSwarms[k];
        removed = true;
        continue;
      }
      const ts = parseTimestampMs(snap.updatedAt);
      if (ts > 0 && nowMs - ts > STALE_ACTIVE_SWARM_MS) {
        delete state.activeSwarms[k];
        removed = true;
      }
    }
    return removed;
  }

  /**
   * @param {SwarmSnapshot} snapshot
   */
  function mergeRecentSwarm(snapshot) {
    if (!snapshot || !snapshot.runId) return;
    /** @type {SwarmSnapshot[]} */
    const next = [];
    let replaced = false;
    for (let i = 0; i < state.recentSwarms.length; i += 1) {
      const existing = state.recentSwarms[i];
      if (existing.runId === snapshot.runId) {
        next.push(isFresherSnapshot(snapshot, existing) ? snapshot : existing);
        replaced = true;
      } else {
        next.push(existing);
      }
    }
    if (!replaced) {
      next.unshift(snapshot);
    }
    next.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
    state.recentSwarms = next.slice(0, 10);
  }

  /** @returns {SwarmSnapshot[]} */
  function getActiveList() {
    const nowMs = Date.now();
    /** @type {SwarmSnapshot[]} */
    const out = [];
    const keys = Object.keys(state.activeSwarms);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const snap = state.activeSwarms[k];
      if (!snap || isRunCompleted(k)) continue;
      const ts = parseTimestampMs(snap.updatedAt);
      if (ts > 0 && nowMs - ts > STALE_ACTIVE_SWARM_MS) continue;
      out.push(snap);
    }
    out.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
    return out;
  }

  /**
   * @param {SwarmSnapshot | null | undefined} snapshot
   * @param {string | undefined} sid
   * @returns {boolean}
   */
  function isDelegatedView(snapshot, sid) {
    return Boolean(sid && snapshot && snapshot.sessionId && snapshot.sessionId !== sid);
  }

  /**
   * @param {string=} sessionId
   * @returns {SwarmSnapshot | null}
   */
  function pickActiveSwarm(sessionId) {
    const list = getActiveList();
    if (list.length === 0) return null;
    if (sessionId) {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].sessionId === sessionId) return list[i];
      }
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].rootSessionId === sessionId) return list[i];
      }
      for (let i = 0; i < list.length; i += 1) {
        if (!list[i].sessionId && !list[i].rootSessionId) return list[i];
      }
      return null;
    }
    return list[0];
  }

  /**
   * @param {string=} sessionId
   * @returns {SwarmSnapshot[]}
   */
  function listOtherActiveSwarms(sessionId) {
    if (!sessionId) return [];
    const list = getActiveList();
    /** @type {SwarmSnapshot[]} */
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const swarm = list[i];
      const hasOwner = Boolean(swarm.sessionId || swarm.rootSessionId);
      if (hasOwner && swarm.sessionId !== sessionId && swarm.rootSessionId !== sessionId) {
        out.push(swarm);
      }
    }
    return out;
  }

  /**
   * @param {string=} sessionId
   * @returns {SwarmSnapshot | null}
   */
  function pickInspectorSwarm(sessionId) {
    const active = pickActiveSwarm(sessionId);
    if (active) return active;
    if (sessionId) {
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (state.recentSwarms[i].sessionId === sessionId) return state.recentSwarms[i];
      }
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (state.recentSwarms[i].rootSessionId === sessionId) return state.recentSwarms[i];
      }
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (!state.recentSwarms[i].sessionId && !state.recentSwarms[i].rootSessionId) {
          return state.recentSwarms[i];
        }
      }
      return null;
    }
    return state.recentSwarms.length > 0 ? state.recentSwarms[0] : null;
  }

  /**
   * @param {string=} sessionId
   * @returns {{ swarm: SwarmSnapshot | null, others: SwarmSnapshot[] }}
   */
  function pickDisplaySwarmState(sessionId) {
    const sid = sessionId || undefined;
    return {
      swarm: pickInspectorSwarm(sid),
      others: listOtherActiveSwarms(sid),
    };
  }

  function syncModelBadges() {
    /** @type {ModelBadge[]} */
    const badges = [];
    for (let i = 0; i < state.models.length; i += 1) {
      const m = state.models[i];
      const label = buildModelBadgeLabel(m);
      if (label) {
        badges.push({
          providerId: state.providerId,
          modelId: m.id,
          label,
        });
      }
    }
    Models.SetBadges(badges);
  }

  /**
   * @param {SwarmSnapshot} snapshot
   */
  function upsertActiveSwarm(snapshot) {
    if (!snapshot || !snapshot.runId) return;
    if (isRunCompleted(snapshot.runId)) return;
    const ts = parseTimestampMs(snapshot.updatedAt);
    if (ts > 0 && Date.now() - ts > STALE_ACTIVE_SWARM_MS) return;
    const existing = state.activeSwarms[snapshot.runId];
    if (!isFresherSnapshot(snapshot, existing)) return;
    state.activeSwarms[snapshot.runId] = snapshot;
    pruneStaleActiveSwarms();
    changed.Fire();
  }

  /**
   * @param {SwarmSnapshot} snapshot
   * @param {Record<string, any>=} telemetry
   */
  function finalizeSwarm(snapshot, telemetry) {
    if (snapshot && snapshot.runId) {
      markRunCompleted(snapshot.runId);
      delete state.activeSwarms[snapshot.runId];
      mergeRecentSwarm(snapshot);
    }
    if (telemetry) {
      state.telemetry = telemetry;
    } else {
      void hydrate();
    }
    changed.Fire();

    if (snapshot) {
      const tps = formatTps(snapshot.liveAggTokPerSec, snapshot.isEstimatedTokPerSec);
      const cacheStr = String(Math.round(snapshot.cacheHitPct || 0)) + "% cached";
      const savingsPart =
        typeof snapshot.estimatedInputSavingsUsd === "number" &&
        snapshot.estimatedInputSavingsUsd > 0
          ? " · saved " + formatUsd(snapshot.estimatedInputSavingsUsd)
          : "";
      const summary = tps + " · " + cacheStr + savingsPart;
      const outcome = classifySwarmOutcome(snapshot);
      const ratio = "(" + String(snapshot.completed) + "/" + String(snapshot.total) + ")";
      if (outcome.allFailed) {
        showErrorToast("Swarm failed " + ratio, summary);
      } else if (outcome.partial) {
        showInfoToast("Swarm finished " + ratio + " (partial)", summary);
      } else {
        showSuccessToast("Swarm finished " + ratio, summary);
      }
    }
  }

  async function hydrate() {
    const seq = ++hydrateSeq;
    const reqStartedAtMs = Date.now();
    try {
      const res = await Server.RpcAsync("cheepinfra", "getStatus", {});
      if (seq !== hydrateSeq) return;
      if (!res || !res.ok || !res.json) return;
      const data = res.json;
      if (typeof data.providerId === "string" && data.providerId) {
        state.providerId = data.providerId;
      }
      if (typeof data.baseUrl === "string") {
        state.baseUrl = data.baseUrl;
      }
      if (!state.autoBatchPending) {
        state.experimentalAutoBatchTps = Boolean(data.experimentalAutoBatchTps);
      }
      if (typeof data.experimentalAutoBatchObjective === "string") {
        state.experimentalAutoBatchObjective = data.experimentalAutoBatchObjective;
      }
      if (Array.isArray(data.models)) {
        state.models = data.models;
        if (data.models.length > 0) {
          modelsHydrateFallbackTried = false;
        }
      }
      state.autoBatch = data.autoBatch || null;
      if (data.telemetry) {
        state.telemetry = data.telemetry;
      }
      if (data.pluginHookAudit && typeof data.pluginHookAudit === "object") {
        state.pluginHookAudit = data.pluginHookAudit;
      }

      if (Array.isArray(data.recentSwarms)) {
        for (let i = 0; i < data.recentSwarms.length; i += 1) {
          const snap = data.recentSwarms[i];
          if (snap && snap.runId) {
            if (snap.phase === "done") {
              markRunCompleted(snap.runId);
              delete state.activeSwarms[snap.runId];
            }
            mergeRecentSwarm(snap);
          }
        }
      }

      /** @type {Record<string, SwarmSnapshot>} */
      const incomingActive = {};
      if (Array.isArray(data.activeSwarms)) {
        for (let i = 0; i < data.activeSwarms.length; i += 1) {
          const snap = data.activeSwarms[i];
          if (snap && snap.runId && !isRunCompleted(snap.runId)) {
            incomingActive[snap.runId] = snap;
          }
        }
      }

      /** @type {Record<string, SwarmSnapshot>} */
      const nextActive = {};
      const incomingKeys = Object.keys(incomingActive);
      for (let i = 0; i < incomingKeys.length; i += 1) {
        const runId = incomingKeys[i];
        const inc = incomingActive[runId];
        const ext = state.activeSwarms[runId];
        nextActive[runId] = isFresherSnapshot(inc, ext) ? inc : ext;
      }
      const existingKeys = Object.keys(state.activeSwarms);
      for (let i = 0; i < existingKeys.length; i += 1) {
        const runId = existingKeys[i];
        if (nextActive[runId] || isRunCompleted(runId)) continue;
        const ext = state.activeSwarms[runId];
        const extTs = parseTimestampMs(ext && ext.updatedAt);
        if (ext && extTs > reqStartedAtMs) {
          nextActive[runId] = ext;
        }
      }
      state.activeSwarms = nextActive;
      pruneStaleActiveSwarms();
      syncModelBadges();
      changed.Fire();
    } catch (_err) {
      // Offline or server plugin unavailable.
    }
  }

  /**
   * @param {boolean} enabled
   */
  async function toggleAutoBatch(enabled) {
    if (state.autoBatchPending) return;
    const prev = state.experimentalAutoBatchTps;
    state.autoBatchPending = true;
    state.experimentalAutoBatchTps = enabled;
    changed.Fire();
    try {
      const res = await Server.RpcAsync("cheepinfra", "setExperimentalAutoBatchTps", {
        enabled,
      });
      if (res && res.ok && res.json) {
        state.experimentalAutoBatchTps = Boolean(res.json.enabled);
        if (res.json.autoBatch) {
          state.autoBatch = res.json.autoBatch;
        }
        state.autoBatchPending = false;
        changed.Fire();
        return;
      }
      state.experimentalAutoBatchTps = prev;
      state.autoBatchPending = false;
      changed.Fire();
      const errDetail =
        res && typeof res.error === "string" && res.error
          ? res.error
          : "Server rejected Auto-Batch change.";
      showErrorToast("Could not update Auto-Batch", errDetail);
      void hydrate();
    } catch (err) {
      state.experimentalAutoBatchTps = prev;
      state.autoBatchPending = false;
      changed.Fire();
      const errDetail =
        err && typeof err === "object" && "message" in err && typeof err.message === "string"
          ? err.message
          : "Connection error while updating Auto-Batch.";
      showErrorToast("Could not update Auto-Batch", errDetail);
      void hydrate();
    }
  }

  /**
   * @param {string} modelId
   * @returns {ModelSummary | null}
   */
  function findModelSummary(modelId) {
    for (let i = 0; i < state.models.length; i += 1) {
      if (state.models[i].id === modelId) return state.models[i];
    }
    return null;
  }

  /**
   * @param {string | undefined} modelId
   * @param {number} cacheReadTokens
   * @returns {number | null}
   */
  function estimateFooterSavings(modelId, cacheReadTokens) {
    if (!modelId || cacheReadTokens <= 0) return null;
    const model = findModelSummary(modelId);
    if (!model || typeof model.inputPer1M !== "number") return null;
    const cacheRate = typeof model.cacheReadPer1M === "number" ? model.cacheReadPer1M : model.inputPer1M;
    const diff = model.inputPer1M - cacheRate;
    if (diff <= 0) return null;
    return (cacheReadTokens / 1000000) * diff;
  }

  // Subscribe to server RPC events
  const rpcConn = Server.OnEvent("rpc.cheepinfra.").Connect((evt) => {
    if (!evt || typeof evt.type !== "string") return;
    const payload = evt.data || {};
    if (evt.type === "rpc.cheepinfra.swarm_update") {
      if (payload.snapshot) upsertActiveSwarm(payload.snapshot);
    } else if (evt.type === "rpc.cheepinfra.swarm_complete") {
      finalizeSwarm(payload.snapshot, payload.telemetry);
    } else if (evt.type === "rpc.cheepinfra.telemetry_update") {
      if (payload.telemetry) state.telemetry = payload.telemetry;
      if (typeof payload.experimentalAutoBatchTps === "boolean" && !state.autoBatchPending) {
        state.experimentalAutoBatchTps = payload.experimentalAutoBatchTps;
      }
      if (payload.autoBatch) state.autoBatch = payload.autoBatch;
      if (payload.pluginHookAudit && typeof payload.pluginHookAudit === "object") {
        state.pluginHookAudit = payload.pluginHookAudit;
      }
      if (Array.isArray(payload.models)) {
        state.models = payload.models;
        if (payload.models.length > 0) {
          modelsHydrateFallbackTried = false;
        }
        syncModelBadges();
      } else if (state.models.length === 0 && !modelsHydrateFallbackTried) {
        modelsHydrateFallbackTried = true;
        void hydrate();
      }
      changed.Fire();
    }
  });
  if (rpcConn) connections.push(rpcConn);

  const serverConn = Server.Connected.Connect((connected) => {
    if (connected) {
      modelsHydrateFallbackTried = false;
      void hydrate();
    }
  });
  if (serverConn) connections.push(serverConn);

  const modelsConn = Models.Changed.Connect(() => {
    syncModelBadges();
  });
  if (modelsConn) connections.push(modelsConn);

  if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
    const routedConn = Sessions.RoutedChanged.Connect(() => {
      changed.Fire();
    });
    if (routedConn) connections.push(routedConn);
  }

  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      for (let i = 0; i < connections.length; i += 1) {
        const conn = connections[i];
        if (conn && typeof conn.Disconnect === "function") {
          conn.Disconnect();
        }
      }
      connections.length = 0;
    });
  }

  void hydrate();

  // Command to toggle the Swarm Inspector panel
  ctx.AddCommand({
    id: "swarm-inspector",
    title: "Open cheepinfra Swarm Inspector",
    description: "Inspect active and recent parallel swarm waves, cache savings, and Auto-Batch target.",
    keywords: "cheepinfra swarm batch cache telemetry tps",
    group: "cheepinfra",
    run: () => {
      Layout.TogglePanel("swarm-inspector");
    },
  });

  // 1. Live Swarm Banner + Compact Worker Strip (composer.before)
  ctx.AddSlot({
    id: "swarm-banner",
    at: "composer.before",
    order: 10,
    render: (view, props) => {
      const sid = (props && props.sessionId) || "";
      const isDraft = Boolean(props && props.draft);
      const memoVersion =
        String(sid) + ":" + String(isDraft) + ":" + String(changed.Version());
      return view.Memo("swarm-banner", memoVersion, () => {
        if (isDraft) return null;
        const active = pickActiveSwarm(sid || undefined);
        if (!active) return null;

        const heading = formatBannerHeading(active);
        const tpsLabel = formatTps(active.liveAggTokPerSec, active.isEstimatedTokPerSec);
        const progressLabel = String(active.completed) + "/" + String(active.total) + " done";
        const cacheLabel = String(Math.round(active.cacheHitPct || 0)) + "% cached";
        const delegated = isDelegatedView(active, sid || undefined);
        const outcome = classifySwarmOutcome(active);
        const workers = Array.isArray(active.workers) ? active.workers : [];
        const visibleWorkers = workers.slice(0, 8);
        const overflow = Math.max(0, workers.length - visibleWorkers.length);

        /** @type {UiNode[]} */
        const workerNodes = visibleWorkers.map((w) =>
          ui.row(
            {
              key: "w-" + w.id,
              align: "center",
              gap: 4,
              px: 6,
              py: 2,
              radius: 4,
              fill: "surface-2",
              border: "border-weak",
              borderWidth: 1,
            },
            [
              ui.box({
                w: 6,
                h: 6,
                radius: 3,
                fill: workerDotColor(w.state),
              }),
              ui.text(w.title, { size: 11, weight: "medium", color: "text-strong", truncate: true, maxW: 110 }),
              ui.text(describeWorkerActivity(w), {
                size: 11,
                color: "text-weak",
                tabular: true,
                truncate: true,
                maxW: 160,
              }),
            ],
          ),
        );
        if (overflow > 0) {
          workerNodes.push(
            ui.badge({
              text: "+" + String(overflow) + " more",
              variant: "subtle",
            }),
          );
        }
        if (workers.length === 0) {
          workerNodes.push(
            ui.text("Waiting for workers…", { size: 11, color: "text-weak" }),
          );
        }

        const bannerProgressTone =
          outcome.errorCount > 0 ? (active.completed === 0 ? "danger" : "warning") : "accent";

        return ui.col(
          {
            w: "full",
            pad: 8,
            gap: 6,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
              ui.row({ align: "center", gap: 6, wrap: true, shrink: true }, [
                ui.icon("swarm", { size: 14, color: "accent" }),
                ui.loader({ size: 12 }),
                ui.text(heading, { size: 12, weight: "semibold", color: "text-strong" }),
                delegated ? ui.badge({ text: "delegated", variant: "subtle" }) : null,
                outcome.errorCount > 0
                  ? ui.badge({
                      text:
                        "⚠ " +
                        String(outcome.errorCount) +
                        (outcome.errorCount === 1 ? " error" : " errors"),
                      variant: "danger",
                    })
                  : null,
                ui.badge({ text: tpsLabel, variant: "accent", mono: true }),
                ui.text(progressLabel, { size: 12, color: "text-weak", tabular: true }),
                ui.text(cacheLabel, { size: 12, color: "status-success", tabular: true }),
              ]),
              ui.button({
                text: "Inspect",
                size: "small",
                variant: "outline",
                onPress: () => {
                  Layout.OpenPanel("swarm-inspector");
                },
              }),
            ]),
            ui.progressBar({
              w: "full",
              height: 4,
              value: active.completed,
              max: Math.max(1, active.total),
              tone: bannerProgressTone,
            }),
            workerNodes.length > 0
              ? ui.row({ w: "full", wrap: true, gap: 4, align: "center" }, workerNodes)
              : null,
          ],
        );
      });
    },
  });

  // 2. Always-On Composer Pill (cheepinfra-pill)
  ctx.AddComposerPill({
    id: "cheepinfra-pill",
    order: 20,
    show: (props) => {
      void changed.Version();
      const active = pickActiveSwarm(props.sessionId);
      if (active) {
        const tps = formatTps(active.liveAggTokPerSec, active.isEstimatedTokPerSec);
        return {
          label:
            "Swarming " +
            String(active.completed) +
            "/" +
            String(active.total) +
            " · " +
            tps,
          icon: "swarm",
          tone: "accent",
          title: "cheepinfra swarm status",
        };
      }

      const tel = state.telemetry;
      const totalReq = tel ? asOptionalNumber(tel.totalRequests) : 0;
      if (tel && totalReq && totalReq > 0) {
        const cachePct = Math.round(asOptionalNumber(tel.cacheHitPct) || 0);
        const saved = formatUsd(asOptionalNumber(tel.estimatedInputSavingsUsd));
        return {
          label: "cheepinfra · " + String(cachePct) + "% cache · " + saved + " saved",
          icon: "swarm",
          title: "cheepinfra session summary",
        };
      }

      const count = state.models.length;
      return {
        label:
          count === 0
            ? "cheepinfra · ready"
            : "cheepinfra · " + String(count) + (count === 1 ? " model" : " models"),
        icon: "swarm",
        title: "cheepinfra models & settings",
      };
    },
    renderMenu: (view) => {
      return view.Memo("pill-menu", changed.Version(), () => {
        const tel = state.telemetry;
        const totalReq = tel ? asOptionalNumber(tel.totalRequests) || 0 : 0;
        const hasActivity = totalReq > 0;
        const saved = formatUsd(tel ? asOptionalNumber(tel.estimatedInputSavingsUsd) : 0);
        const cachePct = tel ? Math.round(asOptionalNumber(tel.cacheHitPct) || 0) : 0;
        const visibleModels = state.models.slice(0, 6);
        const hiddenModels = Math.max(0, state.models.length - visibleModels.length);
        /** @type {UiNode[]} */
        const modelRows = visibleModels.map((m) =>
          ui.row({ key: "pm-" + m.id, w: "full", justify: "between", align: "center", py: 2 }, [
            ui.text(m.displayName || m.id, { size: 12, color: "text-base", truncate: true, maxW: 170 }),
            ui.badge({
              text:
                typeof m.maxParallelAgents === "number" && m.maxParallelAgents > 0
                  ? "B=" + String(Math.floor(m.maxParallelAgents))
                  : "—",
              variant: m.status === "ready" ? "subtle" : "neutral",
              mono: true,
            }),
          ]),
        );
        if (hiddenModels > 0) {
          modelRows.push(
            ui.text("+" + String(hiddenModels) + " more in Inspector", {
              size: 11,
              color: "text-weak",
            }),
          );
        }

        return ui.col({ w: "full", minW: 240, maxW: 300, pad: 8, gap: 8 }, [
          ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.row({ align: "center", gap: 6 }, [
              ui.icon("swarm", { size: 14, color: "accent" }),
              ui.text("cheepinfra", { size: 13, weight: "semibold", color: "text-strong" }),
            ]),
            ui.badge({
              text: hasActivity ? String(cachePct) + "% cache · " + saved : "idle",
              variant: hasActivity && cachePct > 0 ? "success" : "neutral",
              mono: hasActivity,
            }),
          ]),
          ui.divider(),
          ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
            ui.col({ gap: 1, shrink: true }, [
              ui.text("Experimental Auto-TPS Batching", { size: 12, weight: "medium", color: "text-strong" }),
              ui.text(
                state.autoBatch
                  ? "Target B*=" +
                      String(state.autoBatch.targetBatchSize) +
                      " (" +
                      humanizeSnakeCase(state.autoBatch.objective) +
                      ")"
                  : "Shapes wave size toward peak tasks/hr",
                { size: 11, color: "text-weak" },
              ),
            ]),
            ui.switch({
              checked: state.experimentalAutoBatchTps,
              disabled: state.autoBatchPending,
              onChange: (evt) => {
                void toggleAutoBatch(Boolean(evt.checked));
              },
            }),
          ]),
          ui.divider(),
          ui.col(
            { gap: 2 },
            modelRows.length > 0
              ? modelRows
              : [ui.text("No models discovered yet.", { size: 11, color: "text-weak" })],
          ),
          ui.button({
            w: "full",
            text: "Open Swarm Inspector",
            variant: "primary",
            size: "small",
            onPress: () => {
              if (Popover && typeof Popover.Close === "function") {
                Popover.Close();
              }
              Layout.OpenPanel("swarm-inspector");
            },
          }),
        ]);
      });
    },
  });

  // 3. Toggleable Swarm Inspector Panel
  ctx.AddPanel({
    id: "swarm-inspector",
    title: "cheepinfra swarm",
    description: "Live wave metrics, worker status, batch telemetry, and Auto-Batch tuning.",
    icon: "swarm",
    pane: "side",
    width: 360,
    order: 40,
    render: (view, props) => {
      const routed = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
      const sid = (props && props.sessionId) || (routed && routed.id) || "";
      const memoVersion = String(sid) + ":" + String(changed.Version());
      return view.Memo("swarm-inspector", memoVersion, () => {
        const displayState = pickDisplaySwarmState(sid || undefined);
        const swarm = displayState.swarm;
        const otherActive = displayState.others;
        const tel = state.telemetry;
        const autoBatch = state.autoBatch;
        const delegated = isDelegatedView(swarm, sid || undefined);
        const outcome = swarm ? classifySwarmOutcome(swarm) : null;

        /** @type {string} */
        let statusBadgeText = "idle";
        /** @type {"neutral" | "accent" | "subtle" | "warning" | "danger" | "success"} */
        let statusBadgeVariant = "neutral";
        if (swarm && outcome) {
          if (swarm.phase === "done") {
            if (outcome.allFailed) {
              statusBadgeText = "failed";
              statusBadgeVariant = "danger";
            } else if (outcome.partial) {
              statusBadgeText = "partial";
              statusBadgeVariant = "warning";
            } else {
              statusBadgeText = "completed";
              statusBadgeVariant = "success";
            }
          } else {
            statusBadgeText = swarm.phase;
            statusBadgeVariant = outcome.errorCount > 0 ? "warning" : "accent";
          }
        }

        /** @type {UiNode[]} */
        const sections = [
          ui.row({ w: "full", align: "center", justify: "between", gap: 6 }, [
            ui.row({ align: "center", gap: 6, shrink: true }, [
              ui.icon("swarm", { size: 16, color: "accent" }),
              ui.text("cheepinfra swarm inspector", {
                size: 13,
                weight: "semibold",
                color: "text-strong",
                truncate: true,
              }),
              delegated ? ui.badge({ text: "delegated", variant: "subtle" }) : null,
            ]),
            ui.badge({
              text: statusBadgeText,
              variant: statusBadgeVariant,
            }),
          ]),
        ];

        if (swarm && outcome) {
          const liveCachePct = asOptionalNumber(swarm.cacheHitPct) ?? 0;
          const savedValue =
            typeof swarm.estimatedInputSavingsUsd === "number" &&
            Number.isFinite(swarm.estimatedInputSavingsUsd)
              ? formatUsd(swarm.estimatedInputSavingsUsd)
              : "—";
          const modeLabel =
            swarm.mode === "single_shot"
              ? "single-shot"
              : swarm.mode === "waves"
                ? "waves"
                : humanizeSnakeCase(swarm.mode);

          /** @type {"accent" | "success" | "warning" | "danger" | "neutral"} */
          let progressTone = "accent";
          if (swarm.phase === "done") {
            progressTone = outcome.allFailed ? "danger" : outcome.partial ? "warning" : "success";
          } else if (outcome.errorCount > 0) {
            progressTone = swarm.completed === 0 ? "danger" : "warning";
          }

          sections.push(
            ui.row({ w: "full", gap: 6, wrap: true }, [
              statCard("Agg Throughput", formatTps(swarm.liveAggTokPerSec, swarm.isEstimatedTokPerSec)),
              statCard("Cache Hit", liveCachePct.toFixed(1) + "%"),
              statCard("Est. Saved", savedValue),
              statCard("Mode", modeLabel),
            ]),
          );
          sections.push(
            ui.progressBar({
              w: "full",
              height: 5,
              value: swarm.completed,
              max: Math.max(1, swarm.total),
              tone: progressTone,
            }),
          );

          const allWorkers = Array.isArray(swarm.workers) ? swarm.workers : [];
          const visibleWorkers = allWorkers.slice(0, 16);
          const hiddenWorkers = Math.max(0, allWorkers.length - visibleWorkers.length);
          /** @type {UiNode[]} */
          const workerCards = visibleWorkers.map((w) =>
            ui.col(
              {
                key: "ic-" + w.id,
                w: "full",
                pad: 8,
                gap: 4,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.row({ w: "full", justify: "between", align: "center", gap: 6 }, [
                  ui.text(w.title, { size: 12, weight: "medium", color: "text-strong", truncate: true }),
                  ui.badge({ text: w.state, variant: workerBadgeVariant(w.state) }),
                ]),
                ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
                  ui.text(describeInspectorWorkerDetail(w), {
                    size: 11,
                    color: w.state === "error" ? "status-danger" : "text-weak",
                    truncate: true,
                    shrink: true,
                  }),
                  ui.text(formatInspectorWorkerMeta(w), {
                    size: 11,
                    color: "text-weak",
                    mono: true,
                    tabular: true,
                    shrink: false,
                  }),
                ]),
              ],
            ),
          );
          if (hiddenWorkers > 0) {
            workerCards.push(
              ui.text("+" + String(hiddenWorkers) + " more workers", {
                size: 11,
                color: "text-weak",
              }),
            );
          }

          sections.push(
            ui.col({ w: "full", gap: 4 }, [
              ui.text(
                "Workers (" + String(swarm.completed) + "/" + String(swarm.total) + ")",
                { size: 12, weight: "semibold", color: "text-strong" },
              ),
              ...(workerCards.length > 0
                ? workerCards
                : [
                    ui.text("No worker reports yet.", {
                      size: 11,
                      color: "text-weak",
                    }),
                  ]),
            ]),
          );
        } else {
          const emptyCopy =
            otherActive.length > 0
              ? "No active or recent swarm runs in this session. " +
                String(otherActive.length) +
                (otherActive.length === 1 ? " other session is" : " other sessions are") +
                " currently active below."
              : "No active or recent swarm runs for this session yet. Invoke cheepinfra_swarm or delegate to @cheepinfra.";
          sections.push(
            ui.box(
              {
                w: "full",
                pad: 12,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(emptyCopy, { size: 12, color: "text-weak", wrap: true }),
              ],
            ),
          );
        }

        if (otherActive.length > 0) {
          const otherRows = otherActive.map((o) => {
            const parts = [];
            if (o.sessionId) parts.push(o.sessionId);
            if (o.model) parts.push(o.model);
            if (o.phase) parts.push(o.phase);
            parts.push(String(o.completed) + "/" + String(o.total));
            return ui.row(
              {
                key: "oa-" + o.runId,
                w: "full",
                justify: "between",
                align: "center",
                pad: 6,
                gap: 6,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(parts.join(" · "), {
                  size: 11,
                  color: "text-base",
                  truncate: true,
                  shrink: true,
                }),
                ui.badge({
                  text: formatTps(o.liveAggTokPerSec, o.isEstimatedTokPerSec),
                  variant: "subtle",
                  mono: true,
                }),
              ],
            );
          });
          sections.push(
            ui.col({ w: "full", gap: 4 }, [
              ui.text(
                "Other active sessions (" + String(otherActive.length) + ")",
                { size: 12, weight: "semibold", color: "text-weak" },
              ),
              ...otherRows,
            ]),
          );
        }

        let liveGlobalActive = 0;
        const activeSwarmList = Object.values(state.activeSwarms);
        for (let i = 0; i < activeSwarmList.length; i += 1) {
          const sim = asOptionalNumber(activeSwarmList[i].simultaneousWorkers);
          if (sim !== null && sim > 0) liveGlobalActive += Math.floor(sim);
        }
        if (liveGlobalActive === 0 && swarm && swarm.phase !== "done") {
          const swarmSim = asOptionalNumber(swarm.simultaneousWorkers);
          if (swarmSim !== null && swarmSim > 0) liveGlobalActive = Math.floor(swarmSim);
        }

        sections.push(ui.divider());
        sections.push(
          ui.col({ w: "full", gap: 2 }, [
            ui.text("Batch & Concurrency Metrics", { size: 12, weight: "semibold", color: "text-strong" }),
            metricRow("Requested", readRequestedLabel(tel, swarm)),
            metricRow("Actual Simultaneous", readSimultaneousLabel(tel, swarm)),
            metricRow("Server Batch", readServerBatchLabel(tel)),
            metricRow("Physical Occupancy", readOccupancyLabel(tel)),
            metricRow("Global Budget", readBudgetLabel(tel, liveGlobalActive)),
          ]),
        );

        sections.push(ui.divider());
        const isMeasured = Boolean(tel && (asOptionalNumber(tel.totalRequests) || 0) > 0);
        const treatmentInfo = readTreatmentInfo(tel);
        const depthVal = isMeasured && tel ? asOptionalNumber(tel.maxHierarchyDepthObserved) : null;
        const escVal = isMeasured && tel ? asOptionalNumber(tel.escalations) : null;
        sections.push(
          ui.col({ w: "full", gap: 2 }, [
            ui.text("Hierarchy & Research Telemetry", { size: 12, weight: "semibold", color: "text-strong" }),
            metricRow("Topology Treatment", treatmentInfo.label, treatmentInfo.raw),
            metricRow("Max Depth", depthVal !== null ? String(Math.floor(depthVal)) : "—"),
            metricRow("Effective Prompt TPS", isMeasured ? readAmortizationPromptTpsLabel(tel) : "—"),
            metricRow("Wave-1 Cache Efficiency", isMeasured ? readWave1EfficiencyLabel(tel) : "—"),
            metricRow("Frontier / Delegated", isMeasured ? readDelegatedShareLabel(tel) : "—"),
            metricRow("Escalations", escVal !== null ? String(Math.floor(escVal)) : "—"),
            metricRow("Verification", isMeasured ? readVerificationLabel(tel) : "—"),
          ]),
        );

        sections.push(ui.divider());
        const effectiveAutoBatchTarget =
          swarm && typeof swarm.autoBatchTarget === "number" && Number.isFinite(swarm.autoBatchTarget)
            ? swarm.autoBatchTarget
            : autoBatch &&
                typeof autoBatch.targetBatchSize === "number" &&
                Number.isFinite(autoBatch.targetBatchSize)
              ? autoBatch.targetBatchSize
              : null;
        const effectiveAutoBatchReason =
          swarm && typeof swarm.autoBatchReason === "string" && swarm.autoBatchReason
            ? swarm.autoBatchReason
            : autoBatch && typeof autoBatch.reason === "string" && autoBatch.reason
              ? autoBatch.reason
              : null;
        const effectiveAutoBatchObjective =
          swarm && typeof swarm.autoBatchObjective === "string" && swarm.autoBatchObjective
            ? swarm.autoBatchObjective
            : autoBatch && typeof autoBatch.objective === "string" && autoBatch.objective
              ? autoBatch.objective
              : state.experimentalAutoBatchObjective;

        const targetBLabel =
          effectiveAutoBatchTarget !== null
            ? "B*=" +
              String(Math.floor(effectiveAutoBatchTarget)) +
              (effectiveAutoBatchReason ? " (" + humanizeSnakeCase(effectiveAutoBatchReason) + ")" : "")
            : "—";

        const rawPeakTasks =
          autoBatch &&
          typeof autoBatch.bestObservedTasksPerHour === "number" &&
          Number.isFinite(autoBatch.bestObservedTasksPerHour) &&
          autoBatch.bestObservedTasksPerHour > 0
            ? autoBatch.bestObservedTasksPerHour
            : swarm &&
                typeof swarm.autoBatchTasksPerHour === "number" &&
                Number.isFinite(swarm.autoBatchTasksPerHour) &&
                swarm.autoBatchTasksPerHour > 0
              ? swarm.autoBatchTasksPerHour
              : null;
        const peakTasksStr = rawPeakTasks !== null ? formatInt(rawPeakTasks) + " tasks/hr" : "—";

        const rawPeakTps =
          autoBatch &&
          typeof autoBatch.bestObservedTokPerSec === "number" &&
          Number.isFinite(autoBatch.bestObservedTokPerSec) &&
          autoBatch.bestObservedTokPerSec > 0
            ? autoBatch.bestObservedTokPerSec
            : null;
        const peakTpsStr = rawPeakTps !== null ? formatTps(rawPeakTps, false) : "—";

        sections.push(
          ui.col({ w: "full", gap: 6 }, [
            ui.row({ w: "full", justify: "between", align: "center" }, [
              ui.col({ gap: 1, shrink: true }, [
                ui.text("Experimental Auto-TPS Batching", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.text("Objective: " + humanizeSnakeCase(effectiveAutoBatchObjective), {
                  size: 11,
                  color: "text-weak",
                  help: effectiveAutoBatchObjective,
                }),
              ]),
              ui.switch({
                checked: state.experimentalAutoBatchTps,
                disabled: state.autoBatchPending,
                onChange: (evt) => {
                  void toggleAutoBatch(Boolean(evt.checked));
                },
              }),
            ]),
            metricRow("Target B*", targetBLabel, effectiveAutoBatchReason || undefined),
            metricRow("Observed Peak Tasks/hr", peakTasksStr),
            metricRow("Observed Peak Agg TPS", peakTpsStr),
          ]),
        );

        if (state.pluginHookAudit) {
          const audit = state.pluginHookAudit;
          const toolsList = Array.isArray(audit.registeredTools) ? audit.registeredTools : [];
          const toolsLabel = toolsList.length > 0 ? toolsList.join(", ") : "none";
          const turn1Label =
            typeof audit.firstTurnPromptTokens === "number" && Number.isFinite(audit.firstTurnPromptTokens)
              ? formatInt(audit.firstTurnPromptTokens) + " tok"
              : "—";
          const effortLabel =
            typeof audit.reasoningEffortSent === "string" && audit.reasoningEffortSent
              ? audit.reasoningEffortSent
              : "—";
          sections.push(ui.divider());
          sections.push(
            ui.col({ w: "full", gap: 2 }, [
              ui.text("Hook Audit", { size: 12, weight: "semibold", color: "text-strong" }),
              metricRow("Provider", audit.providerIdMatched ? "matched" : "unmatched"),
              metricRow("Guidance", audit.systemGuidanceInjected ? "injected" : "not injected"),
              metricRow("Tools", toolsLabel),
              metricRow("Delegation Stripped", audit.delegationToolsStripped ? "yes" : "no"),
              metricRow("Turn-1 Prompt", turn1Label),
              metricRow("Reasoning Effort", effortLabel),
            ]),
          );
        }

        sections.push(ui.divider());
        const modelRows = state.models.map((m) =>
          ui.row(
            {
              key: "im-" + m.id,
              w: "full",
              justify: "between",
              align: "center",
              py: 3,
              gap: 6,
            },
            [
              ui.col({ gap: 1, shrink: true }, [
                ui.text(m.displayName || m.id, { size: 12, color: "text-strong", truncate: true }),
                ui.text(formatModelDetail(m), { size: 11, color: "text-weak", mono: true, wrap: true }),
              ]),
              ui.badge({
                text: m.status,
                variant: m.status === "ready" ? "success" : "neutral",
              }),
            ],
          ),
        );
        sections.push(
          ui.col({ w: "full", gap: 2 }, [
            ui.text(
              "Discovered Models (" + String(state.models.length) + ")",
              { size: 12, weight: "semibold", color: "text-strong" },
            ),
            ...(modelRows.length > 0
              ? modelRows
              : [ui.text("No models discovered.", { size: 11, color: "text-weak" })]),
          ]),
        );

        return ui.col({ w: "full", h: "full", pad: 12, gap: 10, scrollY: true }, sections);
      });
    },
  });

  // 5. Message Footer Cache Savings Chip (session.message.footer)
  ctx.AddSlot({
    id: "turn-footer",
    at: "session.message.footer",
    order: 20,
    render: (view, props) => {
      return view.Memo(
        "tf-" + props.messageId,
        String(props.completed) + ":" + String(props.cacheReadTokens) + ":" + String(changed.Version()),
        () => {
          if (!props.completed) return null;
          if (props.provider !== state.providerId) return null;
          if (!props.cacheReadTokens || props.cacheReadTokens <= 0) return null;
          const totalInput = Math.max(props.inputTokens || 0, props.cacheReadTokens);
          const pct = totalInput > 0 ? Math.round((props.cacheReadTokens / totalInput) * 100) : 0;
          const savings = estimateFooterSavings(props.model, props.cacheReadTokens);
          const text =
            savings !== null && savings > 0
              ? String(pct) + "% cached · saved " + formatUsd(savings)
              : String(pct) + "% cached";
          return ui.row({ align: "center", gap: 4 }, [
            ui.badge({
              text,
              variant: "success",
              icon: "swarm",
              mono: true,
            }),
          ]);
        },
      );
    },
  });
});
