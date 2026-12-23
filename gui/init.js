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
  return "icon-weaker";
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
    return worker.error ? "error: " + String(worker.error).slice(0, 60) : "error";
  }
  if (worker.state === "cancelled") return "cancelled";
  return "queued";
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
 * @param {any} value
 * @returns {number|null}
 */
function asOptionalNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readServerBatchLabel(telemetry) {
  const serverBatch = telemetry && telemetry.serverReportedBatchSize;
  const peak = serverBatch ? asOptionalNumber(serverBatch.peak) : null;
  if (peak !== null && peak >= 1) return "B=" + String(Math.floor(peak));
  return "unreported";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readOccupancyLabel(telemetry) {
  const occ = telemetry && telemetry.physicalBatchOccupancy;
  const peak = occ ? asOptionalNumber(occ.peak) : null;
  if (peak !== null) {
    const avg = asOptionalNumber(occ.avg);
    const peakPct = (peak * 100).toFixed(1) + "%";
    return avg !== null ? peakPct + " (avg " + (avg * 100).toFixed(1) + "%)" : peakPct;
  }
  return "unreported";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readRequestedLabel(telemetry) {
  const req = telemetry && telemetry.requestedConcurrency;
  const peak = req ? asOptionalNumber(req.peak) : null;
  return peak !== null && peak > 0 ? String(Math.floor(peak)) : "unreported";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readSimultaneousLabel(telemetry) {
  const act = telemetry && telemetry.actualSimultaneousExecution;
  const peak = act ? asOptionalNumber(act.peak) : null;
  return peak !== null && peak > 0 ? String(Math.floor(peak)) : "unreported";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readTreatmentLabel(telemetry) {
  const treatment = telemetry && telemetry.topologyTreatment;
  if (typeof treatment === "string" && treatment) return treatment;
  return "single_agent";
}

/**
 * @param {any} telemetry
 * @returns {string}
 */
function readBudgetLabel(telemetry) {
  const budget = telemetry && telemetry.globalBudget;
  if (!budget) return "unreported";
  const active = asOptionalNumber(budget.currentActive) ?? 0;
  const max = asOptionalNumber(budget.maxActiveSequences);
  const reclaimed = asOptionalNumber(budget.slotReclamations) ?? 0;
  const peak = asOptionalNumber(budget.peakActive) ?? 0;
  if (max === null) return "unreported";
  return (
    String(Math.floor(active)) +
    "/" +
    String(Math.floor(max)) +
    " · peak " +
    String(Math.floor(peak)) +
    " · reclaimed " +
    String(Math.floor(reclaimed))
  );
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
  return share.toFixed(1) + "% delegated";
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
  const passRate = asOptionalNumber(ver.passRate);
  return (
    String(Math.floor(accepted)) +
    "/" +
    String(Math.floor(runs)) +
    " accepted" +
    (passRate !== null ? " (" + passRate.toFixed(1) + "%)" : "")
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
      ui.text(title, { size: 11, color: "text-weaker" }),
      ui.text(value, { size: 13, weight: "semibold", color: "text-strong", tabular: true }),
    ],
  );
}

/**
 * @param {string} label
 * @param {string} value
 * @returns {UiNode}
 */
function metricRow(label, value) {
  return ui.row(
    {
      w: "full",
      justify: "between",
      align: "center",
      py: 3,
    },
    [
      ui.text(label, { size: 12, color: "text-weak" }),
      ui.text(value, { size: 12, weight: "medium", color: "text-strong", mono: true, tabular: true }),
    ],
  );
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Models = ctx.GetService("Models");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  const Sessions = ctx.GetService("Sessions");

  const changed = ctx.CreateSignal();

  /** @type {{
   *   providerId: string,
   *   baseUrl: string,
   *   experimentalAutoBatchTps: boolean,
   *   experimentalAutoBatchObjective: string,
   *   models: ModelSummary[],
   *   autoBatch: AutoBatchSummary | null,
   *   telemetry: Record<string, any> | null,
   *   activeSwarms: Record<string, SwarmSnapshot>,
   *   recentSwarms: SwarmSnapshot[],
   * }} */
  const state = {
    providerId: "cheepinfra",
    baseUrl: "",
    experimentalAutoBatchTps: false,
    experimentalAutoBatchObjective: "tasks_per_hour",
    models: [],
    autoBatch: null,
    telemetry: null,
    activeSwarms: {},
    recentSwarms: [],
  };

  /** @returns {SwarmSnapshot[]} */
  function getActiveList() {
    const out = [];
    const keys = Object.keys(state.activeSwarms);
    for (let i = 0; i < keys.length; i += 1) {
      out.push(state.activeSwarms[keys[i]]);
    }
    return out;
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
        if (!list[i].sessionId) return list[i];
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
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const swarm = list[i];
      if (swarm.sessionId && swarm.sessionId !== sessionId) {
        out.push(swarm);
      }
    }
    return out;
  }

  /**
   * @returns {{ swarm: SwarmSnapshot | null, others: SwarmSnapshot[] }}
   */
  function pickDisplaySwarmState() {
    const routed = Sessions.Routed();
    const routedId = routed ? routed.id : undefined;
    const active = pickActiveSwarm(routedId);
    const others = listOtherActiveSwarms(routedId);
    if (active) {
      return { swarm: active, others };
    }
    if (routedId) {
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (state.recentSwarms[i].sessionId === routedId) return { swarm: state.recentSwarms[i], others };
      }
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (!state.recentSwarms[i].sessionId) return { swarm: state.recentSwarms[i], others };
      }
      return { swarm: null, others };
    }
    return {
      swarm: state.recentSwarms.length > 0 ? state.recentSwarms[0] : null,
      others,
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
    state.activeSwarms[snapshot.runId] = snapshot;
    changed.Fire();
  }

  /**
   * @param {SwarmSnapshot} snapshot
   * @param {Record<string, any>=} telemetry
   */
  function finalizeSwarm(snapshot, telemetry) {
    if (snapshot && snapshot.runId) {
      delete state.activeSwarms[snapshot.runId];
      /** @type {SwarmSnapshot[]} */
      const nextRecent = [snapshot];
      for (let i = 0; i < state.recentSwarms.length; i += 1) {
        if (state.recentSwarms[i].runId !== snapshot.runId) {
          nextRecent.push(state.recentSwarms[i]);
        }
        if (nextRecent.length >= 10) break;
      }
      state.recentSwarms = nextRecent;
    }
    if (telemetry) {
      state.telemetry = telemetry;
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
      const hasBadWorkers = (snapshot.workers || []).some(
        (w) => w.state === "error" || w.state === "cancelled",
      );
      const partial = snapshot.completed < snapshot.total || hasBadWorkers;
      Toast.Success(
        "Swarm finished (" + String(snapshot.completed) + "/" + String(snapshot.total) + ")" + (partial ? " (partial)" : ""),
        summary,
      );
    }
  }

  async function hydrate() {
    try {
      const res = await Server.RpcAsync("cheepinfra", "getStatus", {});
      if (!res || !res.ok || !res.json) return;
      const data = res.json;
      if (typeof data.providerId === "string" && data.providerId) {
        state.providerId = data.providerId;
      }
      if (typeof data.baseUrl === "string") {
        state.baseUrl = data.baseUrl;
      }
      state.experimentalAutoBatchTps = Boolean(data.experimentalAutoBatchTps);
      if (typeof data.experimentalAutoBatchObjective === "string") {
        state.experimentalAutoBatchObjective = data.experimentalAutoBatchObjective;
      }
      if (Array.isArray(data.models)) {
        state.models = data.models;
      }
      state.autoBatch = data.autoBatch || null;
      if (data.telemetry) {
        state.telemetry = data.telemetry;
      }
      /** @type {Record<string, SwarmSnapshot>} */
      const nextActive = {};
      if (Array.isArray(data.activeSwarms)) {
        for (let i = 0; i < data.activeSwarms.length; i += 1) {
          const snap = data.activeSwarms[i];
          if (snap && snap.runId) nextActive[snap.runId] = snap;
        }
      }
      state.activeSwarms = nextActive;
      state.recentSwarms = Array.isArray(data.recentSwarms) ? data.recentSwarms : [];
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
    const prev = state.experimentalAutoBatchTps;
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
        changed.Fire();
        return;
      }
      state.experimentalAutoBatchTps = prev;
      changed.Fire();
      void hydrate();
    } catch (_err) {
      state.experimentalAutoBatchTps = prev;
      changed.Fire();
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
  Server.OnEvent("rpc.cheepinfra.").Connect((evt) => {
    if (!evt || typeof evt.type !== "string") return;
    const payload = evt.data || {};
    if (evt.type === "rpc.cheepinfra.swarm_update") {
      if (payload.snapshot) upsertActiveSwarm(payload.snapshot);
    } else if (evt.type === "rpc.cheepinfra.swarm_complete") {
      finalizeSwarm(payload.snapshot, payload.telemetry);
    } else if (evt.type === "rpc.cheepinfra.telemetry_update") {
      if (payload.telemetry) state.telemetry = payload.telemetry;
      if (typeof payload.experimentalAutoBatchTps === "boolean") {
        state.experimentalAutoBatchTps = payload.experimentalAutoBatchTps;
      }
      if (payload.autoBatch) state.autoBatch = payload.autoBatch;
      changed.Fire();
    }
  });

  Server.Connected.Connect((connected) => {
    if (connected) {
      void hydrate();
    }
  });

  Models.Changed.Connect(() => {
    syncModelBadges();
  });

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
      return view.Memo("swarm-banner", changed.Version(), () => {
        const active = pickActiveSwarm(props.sessionId);
        if (!active) return null;

        const heading =
          active.mode === "waves" && active.turn && active.maxTurns
            ? "Swarming Wave " + String(active.turn) + "/" + String(active.maxTurns)
            : "Swarming…";
        const tpsLabel = formatTps(active.liveAggTokPerSec, active.isEstimatedTokPerSec);
        const progressLabel = String(active.completed) + "/" + String(active.total) + " done";
        const cacheLabel = String(Math.round(active.cacheHitPct || 0)) + "% cached";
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
              ui.text(describeWorkerActivity(w), { size: 11, color: "text-weak", tabular: true }),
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
              ui.row({ align: "center", gap: 6 }, [
                ui.icon("swarm", { size: 14, color: "accent" }),
                ui.loader({ size: 12 }),
                ui.text(heading, { size: 12, weight: "semibold", color: "text-strong" }),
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
              tone: "accent",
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
        label: "cheepinfra · " + String(count) + (count === 1 ? " model" : " models"),
        icon: "swarm",
        title: "cheepinfra models & settings",
      };
    },
    renderMenu: (view) => {
      return view.Memo("pill-menu", changed.Version(), () => {
        const tel = state.telemetry;
        const saved = formatUsd(tel ? asOptionalNumber(tel.estimatedInputSavingsUsd) : 0);
        const cachePct = tel ? Math.round(asOptionalNumber(tel.cacheHitPct) || 0) : 0;
        const modelRows = state.models.slice(0, 6).map((m) =>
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

        return ui.col({ w: 280, pad: 8, gap: 8 }, [
          ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.row({ align: "center", gap: 6 }, [
              ui.icon("swarm", { size: 14, color: "accent" }),
              ui.text("cheepinfra", { size: 13, weight: "semibold", color: "text-strong" }),
            ]),
            ui.badge({
              text: String(cachePct) + "% cache · " + saved,
              variant: cachePct > 0 ? "success" : "neutral",
              mono: true,
            }),
          ]),
          ui.divider(),
          ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
            ui.col({ gap: 1, shrink: true }, [
              ui.text("Experimental Auto-TPS Batching", { size: 12, weight: "medium", color: "text-strong" }),
              ui.text(
                state.autoBatch
                  ? "Target B*=" + String(state.autoBatch.targetBatchSize) + " (" + state.autoBatch.objective + ")"
                  : "Shapes wave size toward peak tasks/hr",
                { size: 11, color: "text-weaker" },
              ),
            ]),
            ui.switch({
              checked: state.experimentalAutoBatchTps,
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
              : [ui.text("No models discovered yet.", { size: 11, color: "text-weaker" })],
          ),
          ui.button({
            w: "full",
            text: "Open Swarm Inspector",
            variant: "primary",
            size: "small",
            onPress: () => {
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
    render: (view) => {
      return view.Memo("swarm-inspector", changed.Version(), () => {
        const displayState = pickDisplaySwarmState();
        const swarm = displayState.swarm;
        const otherActive = displayState.others;
        const tel = state.telemetry;
        const autoBatch = state.autoBatch;

        /** @type {UiNode[]} */
        const sections = [
          ui.row({ w: "full", align: "center", justify: "between" }, [
            ui.row({ align: "center", gap: 6 }, [
              ui.icon("swarm", { size: 16, color: "accent" }),
              ui.text("cheepinfra swarm inspector", { size: 13, weight: "semibold", color: "text-strong" }),
            ]),
            ui.badge({
              text: swarm ? (swarm.phase === "done" ? "completed" : swarm.phase) : "idle",
              variant:
                swarm && (swarm.phase === "error" || swarm.phase === "cancelled")
                  ? "danger"
                  : swarm && swarm.phase === "done"
                    ? "success"
                    : swarm
                      ? "accent"
                      : "neutral",
            }),
          ]),
        ];

        if (swarm) {
          sections.push(
            ui.row({ w: "full", gap: 6, wrap: true }, [
              statCard("Agg Throughput", formatTps(swarm.liveAggTokPerSec, swarm.isEstimatedTokPerSec)),
              statCard("Cache Hit", String(Math.round(swarm.cacheHitPct || 0)) + "%"),
              statCard("Est. Saved", formatUsd(swarm.estimatedInputSavingsUsd)),
              statCard("Mode", swarm.mode + " · " + swarm.executionPath),
            ]),
          );
          sections.push(
            ui.progressBar({
              w: "full",
              height: 5,
              value: swarm.completed,
              max: Math.max(1, swarm.total),
              tone: swarm.phase === "done" ? "success" : "accent",
            }),
          );

          const workerCards = (swarm.workers || []).map((w) =>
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
                  ui.text(
                    w.state === "tool" && w.activeTool
                      ? "tool: " + w.activeTool
                      : describeWorkerActivity(w),
                    { size: 11, color: "text-weak", truncate: true },
                  ),
                  ui.text(
                    "TTFT " +
                      (w.ttftMs !== undefined && w.ttftMs !== null
                        ? String(Math.round(w.ttftMs)) + "ms"
                        : "—") +
                      " · " +
                      formatTps(w.tokPerSec, w.isEstimatedTokPerSec) +
                      " · " +
                      formatElapsed(w.elapsedMs),
                    { size: 11, color: "text-weaker", mono: true, tabular: true },
                  ),
                ]),
              ],
            ),
          );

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
                ui.text(
                  "No active or recent swarm runs for this session yet. Invoke cheepinfra_swarm or delegate to @cheepinfra.",
                  { size: 12, color: "text-weak", wrap: true },
                ),
              ],
            ),
          );
        }

        if (otherActive.length > 0) {
          const otherRows = otherActive.map((o) =>
            ui.row(
              {
                key: "oa-" + o.runId,
                w: "full",
                justify: "between",
                align: "center",
                pad: 6,
                radius: 6,
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
              },
              [
                ui.text(
                  (o.sessionId ? o.sessionId + " · " : "") +
                    String(o.completed) +
                    "/" +
                    String(o.total),
                  { size: 11, color: "text-weak", truncate: true },
                ),
                ui.badge({
                  text: formatTps(o.liveAggTokPerSec, o.isEstimatedTokPerSec),
                  variant: "subtle",
                  mono: true,
                }),
              ],
            ),
          );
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

        sections.push(ui.divider());
        sections.push(
          ui.col({ w: "full", gap: 2 }, [
            ui.text("Batch & Concurrency Metrics", { size: 12, weight: "semibold", color: "text-strong" }),
            metricRow("Requested", readRequestedLabel(tel)),
            metricRow("Actual Simultaneous", readSimultaneousLabel(tel)),
            metricRow("Server Batch", readServerBatchLabel(tel)),
            metricRow("Physical Occupancy", readOccupancyLabel(tel)),
            metricRow("Global Budget", readBudgetLabel(tel)),
          ]),
        );

        sections.push(ui.divider());
        const depthVal = tel ? asOptionalNumber(tel.maxHierarchyDepthObserved) : null;
        const escVal = tel ? asOptionalNumber(tel.escalations) : null;
        sections.push(
          ui.col({ w: "full", gap: 2 }, [
            ui.text("Hierarchy & Research Telemetry", { size: 12, weight: "semibold", color: "text-strong" }),
            metricRow("Topology Treatment", readTreatmentLabel(tel)),
            metricRow("Max Depth", depthVal !== null ? String(Math.floor(depthVal)) : "0"),
            metricRow("Effective Prompt TPS", readAmortizationPromptTpsLabel(tel)),
            metricRow("Wave-1 Cache Efficiency", readWave1EfficiencyLabel(tel)),
            metricRow("Frontier / Delegated", readDelegatedShareLabel(tel)),
            metricRow("Escalations", escVal !== null ? String(Math.floor(escVal)) : "0"),
            metricRow("Verification", readVerificationLabel(tel)),
          ]),
        );

        sections.push(ui.divider());
        const peakTasksStr =
          autoBatch && typeof autoBatch.bestObservedTasksPerHour === "number"
            ? formatInt(autoBatch.bestObservedTasksPerHour) + " tasks/hr"
            : "—";
        const peakTpsStr =
          autoBatch && typeof autoBatch.bestObservedTokPerSec === "number"
            ? formatTps(autoBatch.bestObservedTokPerSec, false)
            : "—";
        sections.push(
          ui.col({ w: "full", gap: 6 }, [
            ui.row({ w: "full", justify: "between", align: "center" }, [
              ui.col({ gap: 1 }, [
                ui.text("Experimental Auto-TPS Batching", { size: 12, weight: "semibold", color: "text-strong" }),
                ui.text(
                  "Objective: " + (autoBatch ? autoBatch.objective : state.experimentalAutoBatchObjective),
                  { size: 11, color: "text-weaker" },
                ),
              ]),
              ui.switch({
                checked: state.experimentalAutoBatchTps,
                onChange: (evt) => {
                  void toggleAutoBatch(Boolean(evt.checked));
                },
              }),
            ]),
            metricRow(
              "Target B*",
              autoBatch
                ? "B*=" + String(autoBatch.targetBatchSize) + " (" + autoBatch.reason + ")"
                : "B*=8 (default)",
            ),
            metricRow("Observed Peak Tasks/hr", peakTasksStr),
            metricRow("Observed Peak Agg TPS", peakTpsStr),
          ]),
        );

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
                ui.text(
                  (typeof m.maxParallelAgents === "number" && m.maxParallelAgents > 0
                    ? "max B=" + String(Math.floor(m.maxParallelAgents))
                    : "max B=—") +
                    (Array.isArray(m.optimalBatchSizes) && m.optimalBatchSizes.length > 0
                      ? " · buckets [" + m.optimalBatchSizes.join(", ") + "]"
                      : ""),
                  { size: 11, color: "text-weaker", mono: true },
                ),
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
              : [ui.text("No models discovered.", { size: 11, color: "text-weaker" })]),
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
