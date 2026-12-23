import type { AutoBatchObjective, AutoBatchReason } from "./auto-batch.js";
import { computeUsageCostBreakdown } from "./telemetry.js";
import type {
  LiveSwarmSnapshot,
  LiveSwarmWorkerSnapshot,
  LiveSwarmWorkerState,
  ModelPricing,
} from "./types.js";

export const LIVE_PROGRESS_TICK_MS = 160;
const MIN_LIVE_ESTIMATE_ELAPSED_MS = 50;
const TERMINAL_WORKER_STATES = new Set<LiveSwarmWorkerState>(["done", "error", "cancelled"]);

function sanitizeNonNeg(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function sanitizeNonNegInt(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function sanitizeOptionalFinite(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.max(1, Math.round(chars / 4));
}

export interface LiveWorkerTracker {
  id: string;
  title: string;
  state: LiveSwarmWorkerState;
  activeTool?: string;
  startedAtMs?: number;
  streamingStartedAtMs?: number;
  finishedAtMs?: number;
  durationMs: number;
  priorExactTokens: number;
  streamedChars: number;
  currentTurnExactTokens?: number;
  turnMaxEffectiveTokens?: number;
  promptTokens: number;
  cachedTokens: number;
  turn?: number;
  ttftMs?: number | null;
  error?: string;
}

export function createLiveWorkerTrackers(
  tasks: Array<{ id: string; title: string }>,
): LiveWorkerTracker[] {
  return tasks.map((task) => ({
    id: task.id,
    title: task.title,
    state: "queued",
    durationMs: 0,
    priorExactTokens: 0,
    streamedChars: 0,
    promptTokens: 0,
    cachedTokens: 0,
  }));
}

export function transitionLiveWorker(
  tracker: LiveWorkerTracker | undefined,
  next: LiveSwarmWorkerState,
): boolean {
  if (!tracker) return false;
  if (TERMINAL_WORKER_STATES.has(tracker.state)) {
    return false;
  }
  tracker.state = next;
  return true;
}

export function resetLiveWorkerForRetry(
  tracker: LiveWorkerTracker | undefined,
  priorTotals?: {
    durationMs?: number;
    promptTokens?: number;
    cachedTokens?: number;
    priorExactTokens?: number;
  },
): void {
  if (!tracker) return;
  tracker.state = "queued";
  tracker.activeTool = undefined;
  tracker.streamedChars = 0;
  tracker.currentTurnExactTokens = undefined;
  tracker.turnMaxEffectiveTokens = undefined;
  tracker.startedAtMs = undefined;
  tracker.streamingStartedAtMs = undefined;
  tracker.finishedAtMs = undefined;
  tracker.ttftMs = undefined;
  tracker.error = undefined;
  tracker.durationMs = sanitizeNonNeg(priorTotals?.durationMs);
  tracker.promptTokens = sanitizeNonNeg(priorTotals?.promptTokens);
  tracker.cachedTokens = sanitizeNonNeg(priorTotals?.cachedTokens);
  tracker.priorExactTokens =
    priorTotals?.priorExactTokens !== undefined
      ? sanitizeNonNeg(priorTotals.priorExactTokens)
      : sanitizeNonNeg(tracker.priorExactTokens);
}

export interface LiveAutoBatchTracker {
  target?: number;
  reason?: AutoBatchReason;
  objective?: AutoBatchObjective;
  tasksPerHour?: number;
  setAutoBatch(target?: number, reason?: AutoBatchReason): void;
}

export function createLiveAutoBatchTracker(initial?: {
  targetBatchSize: number;
  reason: AutoBatchReason;
  objective: AutoBatchObjective;
  bestObservedTasksPerHour?: number;
}): LiveAutoBatchTracker {
  const tracker: LiveAutoBatchTracker = {
    ...(initial
      ? {
          target: initial.targetBatchSize,
          reason: initial.reason,
          objective: initial.objective,
          ...(initial.bestObservedTasksPerHour !== undefined
            ? { tasksPerHour: initial.bestObservedTasksPerHour }
            : {}),
        }
      : {}),
    setAutoBatch(target?: number, reason?: AutoBatchReason) {
      if (target !== undefined) {
        tracker.target = Math.max(1, Math.floor(target));
      }
      if (reason !== undefined) {
        tracker.reason = reason;
      }
    },
  };
  return tracker;
}

export function buildLiveSwarmSnapshot(opts: {
  runId: string;
  swarmId: string;
  sessionId?: string;
  rootSessionId?: string;
  model: string;
  mode: "single_shot" | "waves";
  executionPath: "runParallelSwarm" | "runSwarmWaves";
  phase: LiveSwarmSnapshot["phase"];
  turn?: number;
  maxTurns?: number;
  waveId?: string;
  completed: number;
  total: number;
  activeWorkers: number;
  requestedConcurrency: number;
  simultaneousWorkers: number;
  runStartMs: number;
  nowMs?: number;
  pricing?: ModelPricing;
  autoBatchTarget?: number;
  autoBatchReason?: AutoBatchReason;
  autoBatchObjective?: AutoBatchObjective;
  autoBatchTasksPerHour?: number;
  trackers: LiveWorkerTracker[];
}): LiveSwarmSnapshot {
  const now =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const runStartMs =
    typeof opts.runStartMs === "number" && Number.isFinite(opts.runStartMs)
      ? opts.runStartMs
      : now;
  const elapsedMs = now < runStartMs ? 0 : Math.max(1, now - runStartMs);
  const isFinalPhase = opts.phase === "done";

  const total = sanitizeNonNegInt(opts.total);
  const completed = Math.min(total, sanitizeNonNegInt(opts.completed));
  const activeWorkers = sanitizeNonNegInt(opts.activeWorkers);
  const requestedConcurrency = sanitizeNonNegInt(opts.requestedConcurrency);
  const simultaneousWorkers = sanitizeNonNegInt(opts.simultaneousWorkers);

  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalEffectiveTokens = 0;
  let anyEstimated = false;

  const workers: LiveSwarmWorkerSnapshot[] = opts.trackers.map((t) => {
    const promptTokens = sanitizeNonNeg(t.promptTokens);
    const cachedTokens = sanitizeNonNeg(t.cachedTokens);
    const priorExactTokens = sanitizeNonNeg(t.priorExactTokens);
    const streamedChars = sanitizeNonNeg(t.streamedChars);
    const priorDurationMs = sanitizeNonNeg(t.durationMs);
    const startedAtMs = sanitizeOptionalFinite(t.startedAtMs);
    const streamingStartedAtMs = sanitizeOptionalFinite(t.streamingStartedAtMs);
    const finishedAtMs = sanitizeOptionalFinite(t.finishedAtMs);
    const currentTurnExactTokens =
      typeof t.currentTurnExactTokens === "number" &&
      Number.isFinite(t.currentTurnExactTokens) &&
      t.currentTurnExactTokens >= 0
        ? t.currentTurnExactTokens
        : undefined;

    totalPromptTokens += promptTokens;
    totalCachedTokens += cachedTokens;

    const isTerminal = TERMINAL_WORKER_STATES.has(t.state);
    const isActivelyStreaming = t.state === "streaming" && !isFinalPhase && !isTerminal;

    let effectiveTokens = 0;
    let estimatedTokens = 0;
    let exactTokens: number | undefined;
    let isEstimatedTokPerSec = false;
    let turnEst = 0;

    if (isActivelyStreaming) {
      turnEst = Math.max(
        sanitizeNonNeg(t.turnMaxEffectiveTokens),
        estimateTokensFromChars(streamedChars),
      );
      if (turnEst > 0) {
        t.turnMaxEffectiveTokens = turnEst;
        estimatedTokens = priorExactTokens + turnEst;
        effectiveTokens = estimatedTokens;
        exactTokens = priorExactTokens > 0 ? priorExactTokens : undefined;
        isEstimatedTokPerSec = true;
      } else if (priorExactTokens > 0) {
        exactTokens = priorExactTokens;
        effectiveTokens = exactTokens;
        estimatedTokens = exactTokens;
        isEstimatedTokPerSec = false;
      }
    } else if (currentTurnExactTokens !== undefined) {
      exactTokens = priorExactTokens + currentTurnExactTokens;
      effectiveTokens = exactTokens;
      estimatedTokens = exactTokens;
      isEstimatedTokPerSec = false;
    } else if (streamedChars > 0 && !isFinalPhase && !isTerminal) {
      turnEst = Math.max(
        sanitizeNonNeg(t.turnMaxEffectiveTokens),
        estimateTokensFromChars(streamedChars),
      );
      if (turnEst > 0) {
        t.turnMaxEffectiveTokens = turnEst;
      }
      estimatedTokens = priorExactTokens + turnEst;
      effectiveTokens = estimatedTokens;
      exactTokens = priorExactTokens > 0 ? priorExactTokens : undefined;
      isEstimatedTokPerSec = turnEst > 0;
    } else if (priorExactTokens > 0 || isTerminal || isFinalPhase) {
      exactTokens = priorExactTokens;
      effectiveTokens = exactTokens;
      estimatedTokens = exactTokens;
      isEstimatedTokPerSec = false;
    }

    let workerElapsedMs: number;
    if (!isTerminal && !isFinalPhase) {
      workerElapsedMs =
        startedAtMs !== undefined
          ? priorDurationMs + Math.max(0, now - startedAtMs)
          : priorDurationMs;
    } else if (priorDurationMs > 0) {
      workerElapsedMs = priorDurationMs;
    } else if (startedAtMs !== undefined) {
      workerElapsedMs = Math.max(0, (finishedAtMs ?? now) - startedAtMs);
    } else {
      workerElapsedMs = 0;
    }

    let tokPerSec: number | null;
    if (isActivelyStreaming) {
      const streamStart = streamingStartedAtMs ?? startedAtMs;
      const streamElapsedMs = streamStart !== undefined ? now - streamStart : 0;
      if (
        turnEst > 0 &&
        Number.isFinite(streamElapsedMs) &&
        streamElapsedMs >= MIN_LIVE_ESTIMATE_ELAPSED_MS
      ) {
        const rate = round1(turnEst / (streamElapsedMs / 1000));
        tokPerSec = Number.isFinite(rate) && rate >= 0 ? rate : null;
        isEstimatedTokPerSec = true;
      } else if (priorExactTokens > 0 && workerElapsedMs > 0) {
        const rate = round1(priorExactTokens / (workerElapsedMs / 1000));
        tokPerSec = Number.isFinite(rate) && rate >= 0 ? rate : null;
        isEstimatedTokPerSec = false;
      } else {
        tokPerSec = null;
      }
    } else if (effectiveTokens > 0 && workerElapsedMs > 0) {
      const rate = round1(effectiveTokens / (workerElapsedMs / 1000));
      tokPerSec = Number.isFinite(rate) && rate >= 0 ? rate : null;
    } else {
      tokPerSec = null;
    }

    if (isEstimatedTokPerSec) {
      anyEstimated = true;
    }
    totalEffectiveTokens += effectiveTokens;

    const sanitizedTurn =
      typeof t.turn === "number" && Number.isFinite(t.turn) && t.turn >= 0
        ? Math.floor(t.turn)
        : undefined;
    const sanitizedTtftMs =
      t.ttftMs === null
        ? null
        : typeof t.ttftMs === "number" && Number.isFinite(t.ttftMs) && t.ttftMs >= 0
          ? t.ttftMs
          : undefined;

    return {
      id: t.id,
      title: t.title,
      state: t.state,
      ...(t.activeTool ? { activeTool: t.activeTool } : {}),
      elapsedMs: workerElapsedMs,
      estimatedTokens,
      ...(exactTokens !== undefined ? { exactTokens } : {}),
      tokPerSec,
      isEstimatedTokPerSec,
      ...(sanitizedTurn !== undefined ? { turn: sanitizedTurn } : {}),
      ...(sanitizedTtftMs !== undefined ? { ttftMs: sanitizedTtftMs } : {}),
      ...(t.error !== undefined ? { error: t.error } : {}),
    };
  });

  const streamingWorkers = !isFinalPhase
    ? workers.filter(
        (w) =>
          w.state === "streaming" &&
          w.tokPerSec !== null &&
          Number.isFinite(w.tokPerSec) &&
          w.tokPerSec > 0,
      )
    : [];

  let liveAggTokPerSec: number | null;
  let snapshotIsEstimatedTokPerSec: boolean;

  if (streamingWorkers.length > 0) {
    const sum = streamingWorkers.reduce((acc, w) => acc + (w.tokPerSec as number), 0);
    const rounded = round1(sum);
    liveAggTokPerSec = Number.isFinite(rounded) && rounded > 0 ? rounded : null;
    snapshotIsEstimatedTokPerSec = streamingWorkers.some((w) => w.isEstimatedTokPerSec);
  } else {
    const rawFallback =
      totalEffectiveTokens > 0 && elapsedMs > 0
        ? round1(totalEffectiveTokens / (elapsedMs / 1000))
        : null;
    liveAggTokPerSec =
      rawFallback !== null && Number.isFinite(rawFallback) && rawFallback >= 0
        ? rawFallback
        : null;
    snapshotIsEstimatedTokPerSec = isFinalPhase ? false : anyEstimated;
  }

  const rawCacheHitPct =
    totalPromptTokens > 0
      ? Math.round((totalCachedTokens / totalPromptTokens) * 1000) / 10
      : 0;
  const cacheHitPct = Number.isFinite(rawCacheHitPct)
    ? Math.max(0, Math.min(100, rawCacheHitPct))
    : 0;

  const rawSavings =
    opts.pricing && totalPromptTokens > 0
      ? computeUsageCostBreakdown(
          {
            promptTokens: totalPromptTokens,
            cachedTokens: Math.min(totalPromptTokens, totalCachedTokens),
            completionTokens: totalEffectiveTokens,
          },
          opts.pricing,
        ).inputSavingsUsd
      : undefined;
  const estimatedInputSavingsUsd =
    typeof rawSavings === "number" && Number.isFinite(rawSavings) && rawSavings >= 0
      ? rawSavings
      : undefined;

  const safeDate = new Date(now);
  const updatedAt = Number.isNaN(safeDate.getTime())
    ? new Date().toISOString()
    : safeDate.toISOString();

  const sanitizedOptsTurn =
    typeof opts.turn === "number" && Number.isFinite(opts.turn) && opts.turn >= 0
      ? Math.floor(opts.turn)
      : undefined;
  const sanitizedMaxTurns =
    typeof opts.maxTurns === "number" && Number.isFinite(opts.maxTurns) && opts.maxTurns >= 0
      ? Math.floor(opts.maxTurns)
      : undefined;

  return {
    runId: opts.runId,
    swarmId: opts.swarmId,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.rootSessionId ? { rootSessionId: opts.rootSessionId } : {}),
    model: opts.model,
    mode: opts.mode,
    executionPath: opts.executionPath,
    phase: opts.phase,
    ...(sanitizedOptsTurn !== undefined ? { turn: sanitizedOptsTurn } : {}),
    ...(sanitizedMaxTurns !== undefined ? { maxTurns: sanitizedMaxTurns } : {}),
    ...(opts.waveId ? { waveId: opts.waveId } : {}),
    completed,
    total,
    activeWorkers,
    requestedConcurrency,
    simultaneousWorkers,
    elapsedMs,
    liveAggTokPerSec,
    isEstimatedTokPerSec: snapshotIsEstimatedTokPerSec,
    cacheHitPct,
    ...(estimatedInputSavingsUsd !== undefined ? { estimatedInputSavingsUsd } : {}),
    ...(opts.autoBatchTarget !== undefined ? { autoBatchTarget: opts.autoBatchTarget } : {}),
    ...(opts.autoBatchReason !== undefined ? { autoBatchReason: opts.autoBatchReason } : {}),
    ...(opts.autoBatchObjective !== undefined ? { autoBatchObjective: opts.autoBatchObjective } : {}),
    ...(opts.autoBatchTasksPerHour !== undefined
      ? { autoBatchTasksPerHour: opts.autoBatchTasksPerHour }
      : {}),
    workers,
    updatedAt,
  };
}
