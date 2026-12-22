import type { AutoBatchObjective, AutoBatchReason } from "./auto-batch.js";
import { computeUsageCostBreakdown } from "./telemetry.js";
import type {
  LiveSwarmSnapshot,
  LiveSwarmWorkerSnapshot,
  LiveSwarmWorkerState,
  ModelPricing,
} from "./types.js";

export const LIVE_PROGRESS_TICK_MS = 160;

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
  finishedAtMs?: number;
  durationMs: number;
  priorExactTokens: number;
  streamedChars: number;
  currentTurnExactTokens?: number;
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

export function resetLiveWorkerForRetry(tracker: LiveWorkerTracker | undefined): void {
  if (!tracker) return;
  tracker.state = "queued";
  tracker.activeTool = undefined;
  tracker.streamedChars = 0;
  tracker.currentTurnExactTokens = undefined;
  tracker.startedAtMs = undefined;
  tracker.finishedAtMs = undefined;
  tracker.error = undefined;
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
  const now = opts.nowMs ?? Date.now();
  const elapsedMs = Math.max(1, now - opts.runStartMs);

  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalEffectiveTokens = 0;
  let anyEstimated = false;

  const workers: LiveSwarmWorkerSnapshot[] = opts.trackers.map((t) => {
    totalPromptTokens += t.promptTokens;
    totalCachedTokens += t.cachedTokens;

    const isFinalPhase = opts.phase === "done";
    const isTerminal = t.state === "done" || t.state === "error" || t.state === "cancelled";

    let effectiveTokens = 0;
    let estimatedTokens = 0;
    let exactTokens: number | undefined;
    let isEstimatedTokPerSec = false;

    if (t.currentTurnExactTokens !== undefined) {
      exactTokens = t.priorExactTokens + t.currentTurnExactTokens;
      effectiveTokens = exactTokens;
      estimatedTokens = exactTokens;
      isEstimatedTokPerSec = false;
    } else if (t.streamedChars > 0 && !isFinalPhase && !isTerminal) {
      const turnEst = estimateTokensFromChars(t.streamedChars);
      estimatedTokens = t.priorExactTokens + turnEst;
      effectiveTokens = estimatedTokens;
      exactTokens = t.priorExactTokens > 0 ? t.priorExactTokens : undefined;
      isEstimatedTokPerSec = true;
    } else if (t.priorExactTokens > 0 || isTerminal || isFinalPhase) {
      exactTokens = t.priorExactTokens;
      effectiveTokens = exactTokens;
      estimatedTokens = exactTokens;
      isEstimatedTokPerSec = false;
    }

    if (isEstimatedTokPerSec) {
      anyEstimated = true;
    }
    totalEffectiveTokens += effectiveTokens;

    const workerElapsedMs =
      t.durationMs > 0
        ? t.durationMs
        : t.startedAtMs !== undefined
          ? Math.max(1, (t.finishedAtMs ?? now) - t.startedAtMs)
          : 0;
    const tokPerSec =
      effectiveTokens > 0 && workerElapsedMs > 0
        ? Math.round((effectiveTokens / (workerElapsedMs / 1000)) * 10) / 10
        : null;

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
      ...(t.turn !== undefined ? { turn: t.turn } : {}),
      ...(t.ttftMs !== undefined ? { ttftMs: t.ttftMs } : {}),
      ...(t.error !== undefined ? { error: t.error } : {}),
    };
  });

  const liveAggTokPerSec =
    totalEffectiveTokens > 0
      ? Math.round((totalEffectiveTokens / (elapsedMs / 1000)) * 10) / 10
      : null;

  const cacheHitPct =
    totalPromptTokens > 0
      ? Math.min(100, Math.round((totalCachedTokens / totalPromptTokens) * 1000) / 10)
      : 0;

  const estimatedInputSavingsUsd =
    opts.pricing && totalPromptTokens > 0
      ? computeUsageCostBreakdown(
          {
            promptTokens: totalPromptTokens,
            cachedTokens: totalCachedTokens,
            completionTokens: totalEffectiveTokens,
          },
          opts.pricing,
        ).inputSavingsUsd
      : undefined;

  return {
    runId: opts.runId,
    swarmId: opts.swarmId,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    model: opts.model,
    mode: opts.mode,
    executionPath: opts.executionPath,
    phase: opts.phase,
    ...(opts.turn !== undefined ? { turn: opts.turn } : {}),
    ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.waveId ? { waveId: opts.waveId } : {}),
    completed: opts.completed,
    total: opts.total,
    activeWorkers: opts.activeWorkers,
    requestedConcurrency: opts.requestedConcurrency,
    simultaneousWorkers: opts.simultaneousWorkers,
    elapsedMs,
    liveAggTokPerSec,
    isEstimatedTokPerSec: opts.phase === "done" ? false : anyEstimated,
    cacheHitPct,
    ...(estimatedInputSavingsUsd !== undefined ? { estimatedInputSavingsUsd } : {}),
    ...(opts.autoBatchTarget !== undefined ? { autoBatchTarget: opts.autoBatchTarget } : {}),
    ...(opts.autoBatchReason !== undefined ? { autoBatchReason: opts.autoBatchReason } : {}),
    ...(opts.autoBatchObjective !== undefined ? { autoBatchObjective: opts.autoBatchObjective } : {}),
    ...(opts.autoBatchTasksPerHour !== undefined
      ? { autoBatchTasksPerHour: opts.autoBatchTasksPerHour }
      : {}),
    workers,
    updatedAt: new Date(now).toISOString(),
  };
}
