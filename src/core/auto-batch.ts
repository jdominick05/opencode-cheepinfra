import type { NormalizedModel } from "./types.js";

export type AutoBatchObjective = "tasks_per_hour" | "agg_tps";

export type AutoBatchWorkloadKind = "implementation" | "research" | "general";

export type AutoBatchReason =
  | "replica_recommended"
  | "empirical_peak_tps"
  | "backpressure_stepdown"
  | "default";

export const DEFAULT_DEAD_ZONE_BUCKETS: readonly number[] = Object.freeze([2]);

export interface AutoBatchRecommendation {
  targetBatchSize: number;
  reason: AutoBatchReason;
  objective: AutoBatchObjective;
  bestObservedTasksPerHour?: number;
  bestObservedTokPerSec?: number;
  optimalBuckets: number[];
}

export interface AutoBatchObservation {
  modelId: string;
  batchSize: number;
  completedTasks?: number;
  durationMs?: number;
  tasksPerHour?: number | null;
  aggTokPerSec?: number | null;
  hadSaturation: boolean;
  queueDepth?: number;
  physicalBatchOccupancy?: number;
  liveRecommendedBatch?: number;
}

const EMA_ALPHA = 0.35;
const DEFAULT_FALLBACK_BUCKETS = [1, 4, 8, 16];
const DEFAULT_COLD_START_SWEET_SPOT = 8;
const RESEARCH_COLD_START_SWEET_SPOT = 4;
const CLEAN_WAVES_BEFORE_PROBE = 2;

interface ModelBucketStats {
  emaTasksPerHour?: number;
  emaTokPerSec?: number;
  samples: number;
  lastUpdatedAtMs: number;
}

interface ModelBatchState {
  buckets: Map<number, ModelBucketStats>;
  cleanWavesSinceSaturation: number;
  inBackoff: boolean;
  lastStepdownTarget?: number;
  lastProbedBucket?: number;
  wavesSinceProbe: number;
}

/**
 * Filters advertised compiled batch-bucket candidates to `<= maxCap` and
 * excludes empirically inefficient dead-zone buckets (default: `[2]` when
 * `maxCap >= 4`) while ensuring solo execution (`1`) always remains eligible.
 */
export function filterOptimalBatchBuckets(
  rawBuckets: readonly number[] | undefined,
  maxCap: number,
  opts?: { avoidDeadZoneBuckets?: readonly number[] },
): number[] {
  const cap = Math.max(1, Math.floor(maxCap));
  const candidates =
    rawBuckets && rawBuckets.length > 0
      ? rawBuckets
          .filter((b) => Number.isFinite(b) && b >= 1 && b <= cap)
          .map((b) => Math.floor(b))
      : DEFAULT_FALLBACK_BUCKETS.filter((b) => b <= cap);

  const unique = [...new Set(candidates)].sort((a, b) => a - b);
  const deadZoneList =
    cap >= 4 ? (opts?.avoidDeadZoneBuckets ?? DEFAULT_DEAD_ZONE_BUCKETS) : [];
  const deadZones = new Set(
    deadZoneList.filter((b) => Number.isFinite(b) && b >= 2).map((b) => Math.floor(b)),
  );

  if (deadZones.size === 0) {
    return unique.length > 0 ? unique : [1];
  }

  const filtered = unique.filter((b) => !deadZones.has(b));
  if (!filtered.includes(1)) {
    filtered.unshift(1);
  }
  return filtered;
}

function normalizeOptimalBuckets(
  modelMeta: NormalizedModel | undefined,
  maxCap: number,
  avoidDeadZoneBuckets?: readonly number[],
): number[] {
  return filterOptimalBatchBuckets(modelMeta?.swarm.optimalBatchSizes, maxCap, {
    avoidDeadZoneBuckets,
  });
}

function clampToCap(value: number, maxCap: number): number {
  return Math.max(1, Math.min(Math.max(1, Math.floor(maxCap)), Math.floor(value)));
}

function pickNearestBucketAtOrBelow(value: number, buckets: number[]): number {
  let chosen = buckets[0] ?? 1;
  for (const b of buckets) {
    if (b <= value) {
      chosen = b;
    } else {
      break;
    }
  }
  return chosen;
}

function pickColdStartSweetSpot(
  buckets: number[],
  maxCap: number,
  desiredSweetSpot: number = DEFAULT_COLD_START_SWEET_SPOT,
): number {
  const sweetCap = Math.min(
    Math.max(1, Math.floor(desiredSweetSpot)),
    Math.max(1, Math.floor(maxCap)),
  );
  if (buckets.includes(sweetCap)) {
    return sweetCap;
  }
  let bestAtOrBelow: number | undefined;
  for (const b of buckets) {
    if (b <= sweetCap) {
      bestAtOrBelow = b;
    } else {
      break;
    }
  }
  if (bestAtOrBelow !== undefined) {
    return bestAtOrBelow;
  }
  return buckets[0] ?? 1;
}

function nextHigherBucket(current: number, buckets: number[]): number | undefined {
  for (const b of buckets) {
    if (b > current) return b;
  }
  return undefined;
}

function nextLowerBucket(current: number, buckets: number[]): number {
  let lower: number | undefined;
  for (const b of buckets) {
    if (b < current) {
      lower = b;
    } else {
      break;
    }
  }
  if (lower !== undefined) return lower;
  return Math.max(1, Math.floor(current / 2));
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/**
 * Snaps a wave dispatch size onto compiled optimal batch buckets (`<= targetBatchSize`)
 * so waves avoid spilling into a mostly-empty padded bucket or dead-zone bucket (default: 2).
 */
export function packWaveSize(
  remainingTasks: number,
  targetBatchSize: number,
  optimalBuckets: number[],
  opts?: { avoidDeadZoneBuckets?: readonly number[] },
): number {
  const remaining = Math.max(0, Math.floor(remainingTasks));
  if (remaining === 0) return 0;

  const target = Math.max(1, Math.floor(targetBatchSize));
  const sorted = [
    ...new Set(optimalBuckets.filter((b) => Number.isFinite(b) && b >= 1).map(Math.floor)),
  ].sort((a, b) => a - b);
  const buckets = sorted.length > 0 ? sorted : [1];
  const deadZoneActive = buckets.some((b) => b >= 4);
  const deadZoneList = deadZoneActive
    ? (opts?.avoidDeadZoneBuckets ?? DEFAULT_DEAD_ZONE_BUCKETS)
    : [];
  const deadZones = new Set(
    deadZoneList.filter((b) => Number.isFinite(b) && b >= 2).map((b) => Math.floor(b)),
  );
  const maxAllowed = Math.min(remaining, target);

  if (remaining <= target) {
    if (deadZones.has(remaining)) {
      return 1;
    }
    return remaining;
  }

  const eligible = buckets.filter((b) => b <= target && !deadZones.has(b));
  if (eligible.length > 0) {
    const largest = eligible[eligible.length - 1];
    const tail = remaining % largest;
    if (tail === 0 || tail >= Math.ceil(largest / 2) || eligible.length === 1) {
      const chosen = Math.min(maxAllowed, largest);
      return deadZones.has(chosen) ? 1 : chosen;
    }
    for (let i = eligible.length - 2; i >= 0; i -= 1) {
      const candidate = eligible[i];
      if (candidate >= 2 && remaining % candidate === 0) {
        const chosen = Math.min(maxAllowed, candidate);
        return deadZones.has(chosen) ? 1 : chosen;
      }
    }
    const chosen = Math.min(maxAllowed, largest);
    return deadZones.has(chosen) ? 1 : chosen;
  }

  return deadZones.has(maxAllowed) ? 1 : Math.max(1, maxAllowed);
}

/**
 * Experimental throughput-oriented batch shaper.
 * Learns the best-performing optimal batch bucket purely from live replica
 * hints and observed effective completed tasks/hour (primary default) or
 * aggregate tok/s (zero hardcoded hardware SKUs).
 */
export class AutoBatchOptimizer {
  private readonly states = new Map<string, ModelBatchState>();

  private getOrCreateState(modelId: string): ModelBatchState {
    const key = modelId.trim() || "__default__";
    let state = this.states.get(key);
    if (!state) {
      state = {
        buckets: new Map(),
        cleanWavesSinceSaturation: 0,
        inBackoff: false,
        wavesSinceProbe: 0,
      };
      this.states.set(key, state);
    }
    return state;
  }

  packWaveSize(
    remainingTasks: number,
    targetBatchSize: number,
    optimalBuckets: number[],
    opts?: { avoidDeadZoneBuckets?: readonly number[] },
  ): number {
    return packWaveSize(remainingTasks, targetBatchSize, optimalBuckets, opts);
  }

  recommend(opts: {
    modelId: string;
    modelMeta?: NormalizedModel;
    liveRecommendedBatch?: number;
    maxSwarmAgentsCap: number;
    objective?: AutoBatchObjective;
    avoidDeadZoneBuckets?: readonly number[];
    workloadKind?: AutoBatchWorkloadKind;
  }): AutoBatchRecommendation {
    const objective: AutoBatchObjective = opts.objective ?? "tasks_per_hour";
    const effectiveCap = Math.max(
      1,
      Math.min(
        opts.modelMeta?.swarm.maxParallelAgents ?? opts.maxSwarmAgentsCap,
        opts.maxSwarmAgentsCap,
      ),
    );
    const deadZoneList =
      effectiveCap >= 4 ? (opts.avoidDeadZoneBuckets ?? DEFAULT_DEAD_ZONE_BUCKETS) : [];
    const deadZones = new Set(
      deadZoneList.filter((b) => Number.isFinite(b) && b >= 2).map((b) => Math.floor(b)),
    );
    const optimalBuckets = normalizeOptimalBuckets(
      opts.modelMeta,
      effectiveCap,
      opts.avoidDeadZoneBuckets,
    );
    const state = this.states.get(opts.modelId.trim() || "__default__");

    const rawLiveHint =
      typeof opts.liveRecommendedBatch === "number" &&
      Number.isFinite(opts.liveRecommendedBatch) &&
      opts.liveRecommendedBatch >= 1
        ? clampToCap(opts.liveRecommendedBatch, effectiveCap)
        : undefined;
    const liveHint =
      rawLiveHint !== undefined
        ? deadZones.has(rawLiveHint)
          ? pickNearestBucketAtOrBelow(rawLiveHint, optimalBuckets)
          : rawLiveHint
        : undefined;
    const rawMetaHint =
      typeof opts.modelMeta?.swarm.recommendedBatchSize === "number" &&
      Number.isFinite(opts.modelMeta.swarm.recommendedBatchSize) &&
      opts.modelMeta.swarm.recommendedBatchSize >= 1
        ? clampToCap(opts.modelMeta.swarm.recommendedBatchSize, effectiveCap)
        : undefined;
    const metaHint =
      rawMetaHint !== undefined
        ? deadZones.has(rawMetaHint)
          ? pickNearestBucketAtOrBelow(rawMetaHint, optimalBuckets)
          : rawMetaHint
        : undefined;

    // 1. Respect active backpressure step-down cooldown before probing upward again.
    if (state?.inBackoff && state.lastStepdownTarget !== undefined) {
      const clampedStepdown = clampToCap(state.lastStepdownTarget, effectiveCap);
      const safeTarget =
        liveHint !== undefined ? Math.min(clampedStepdown, liveHint) : clampedStepdown;
      return {
        targetBatchSize: pickNearestBucketAtOrBelow(safeTarget, optimalBuckets),
        reason: "backpressure_stepdown",
        objective,
        optimalBuckets,
      };
    }

    // 2. Score observed buckets by active objective (primary: tasks/hr, tie-breaker: agg tok/s).
    let bestBucket: number | undefined;
    let bestPrimary: number | undefined;
    let bestSecondary: number | undefined;
    let bestStats: ModelBucketStats | undefined;

    if (state && state.buckets.size > 0) {
      for (const [bucket, stats] of state.buckets.entries()) {
        if (bucket > effectiveCap || deadZones.has(bucket)) continue;
        const primary =
          objective === "tasks_per_hour"
            ? (stats.emaTasksPerHour ?? stats.emaTokPerSec)
            : (stats.emaTokPerSec ?? stats.emaTasksPerHour);
        const secondary =
          objective === "tasks_per_hour"
            ? (stats.emaTokPerSec ?? 0)
            : (stats.emaTasksPerHour ?? 0);
        if (primary === undefined || primary <= 0) continue;

        const isBetter =
          bestPrimary === undefined ||
          primary > bestPrimary ||
          (primary === bestPrimary && secondary > (bestSecondary ?? 0)) ||
          (primary === bestPrimary &&
            secondary === (bestSecondary ?? 0) &&
            (bestBucket === undefined || bucket < bestBucket));

        if (isBetter) {
          bestBucket = bucket;
          bestPrimary = primary;
          bestSecondary = secondary;
          bestStats = stats;
        }
      }
    }

    if (bestBucket !== undefined && bestStats !== undefined) {
      const metrics = {
        ...(bestStats.emaTasksPerHour !== undefined
          ? { bestObservedTasksPerHour: round1(bestStats.emaTasksPerHour) }
          : {}),
        ...(bestStats.emaTokPerSec !== undefined
          ? { bestObservedTokPerSec: round1(bestStats.emaTokPerSec) }
          : {}),
      };

      if (liveHint !== undefined && liveHint < bestBucket) {
        return {
          targetBatchSize: pickNearestBucketAtOrBelow(liveHint, optimalBuckets),
          reason: "backpressure_stepdown",
          objective,
          ...metrics,
          optimalBuckets,
        };
      }

      // Periodically probe one bucket higher when headroom has been clean.
      const ceiling = liveHint !== undefined ? Math.min(effectiveCap, liveHint) : effectiveCap;
      if (
        state &&
        state.cleanWavesSinceSaturation >= CLEAN_WAVES_BEFORE_PROBE &&
        state.wavesSinceProbe >= CLEAN_WAVES_BEFORE_PROBE
      ) {
        const probeCandidate = nextHigherBucket(bestBucket, optimalBuckets);
        if (
          probeCandidate !== undefined &&
          probeCandidate <= ceiling &&
          !state.buckets.has(probeCandidate)
        ) {
          return {
            targetBatchSize: probeCandidate,
            reason: "empirical_peak_tps",
            objective,
            ...metrics,
            optimalBuckets,
          };
        }
      }

      return {
        targetBatchSize: pickNearestBucketAtOrBelow(bestBucket, optimalBuckets),
        reason: "empirical_peak_tps",
        objective,
        ...metrics,
        optimalBuckets,
      };
    }

    // 3. Cold start: honor explicit live/metadata replica recommendations; otherwise use workload-aware sweet spot.
    if (liveHint !== undefined) {
      return {
        targetBatchSize: liveHint,
        reason: "replica_recommended",
        objective,
        optimalBuckets,
      };
    }
    if (metaHint !== undefined) {
      return {
        targetBatchSize: metaHint,
        reason: "replica_recommended",
        objective,
        optimalBuckets,
      };
    }

    const desiredSweetSpot =
      opts.workloadKind === "implementation" || opts.workloadKind === "general"
        ? 1
        : opts.workloadKind === "research"
          ? RESEARCH_COLD_START_SWEET_SPOT
          : DEFAULT_COLD_START_SWEET_SPOT;

    return {
      targetBatchSize: clampToCap(
        pickColdStartSweetSpot(optimalBuckets, effectiveCap, desiredSweetSpot),
        effectiveCap,
      ),
      reason: "default",
      objective,
      optimalBuckets,
    };
  }

  recordObservation(obs: AutoBatchObservation): void {
    const modelId = obs.modelId.trim();
    if (!modelId) return;
    if (!Number.isFinite(obs.batchSize) || obs.batchSize < 1) return;

    const bucket = Math.floor(obs.batchSize);
    const state = this.getOrCreateState(modelId);
    const liveHint =
      typeof obs.liveRecommendedBatch === "number" &&
      Number.isFinite(obs.liveRecommendedBatch) &&
      obs.liveRecommendedBatch >= 1
        ? Math.floor(obs.liveRecommendedBatch)
        : undefined;

    const hitBackpressure =
      obs.hadSaturation || (liveHint !== undefined && liveHint < bucket);

    if (hitBackpressure) {
      const knownBuckets = [...state.buckets.keys(), bucket].sort((a, b) => a - b);
      const stepped =
        liveHint !== undefined && liveHint < bucket
          ? liveHint
          : nextLowerBucket(bucket, knownBuckets);
      state.inBackoff = true;
      state.cleanWavesSinceSaturation = 0;
      state.wavesSinceProbe = 0;
      state.lastStepdownTarget = Math.max(1, stepped);
      return;
    }

    state.cleanWavesSinceSaturation += 1;
    state.wavesSinceProbe += 1;
    if (state.inBackoff && state.cleanWavesSinceSaturation >= CLEAN_WAVES_BEFORE_PROBE) {
      state.inBackoff = false;
      state.lastStepdownTarget = undefined;
    }

    const computedTasksPerHour =
      typeof obs.tasksPerHour === "number" && Number.isFinite(obs.tasksPerHour) && obs.tasksPerHour > 0
        ? obs.tasksPerHour
        : typeof obs.completedTasks === "number" &&
            Number.isFinite(obs.completedTasks) &&
            obs.completedTasks > 0 &&
            typeof obs.durationMs === "number" &&
            Number.isFinite(obs.durationMs) &&
            obs.durationMs > 0
          ? (obs.completedTasks / (obs.durationMs / 1000)) * 3600
          : undefined;

    const validTokPerSec =
      typeof obs.aggTokPerSec === "number" && Number.isFinite(obs.aggTokPerSec) && obs.aggTokPerSec > 0
        ? obs.aggTokPerSec
        : undefined;

    if (computedTasksPerHour !== undefined || validTokPerSec !== undefined) {
      const prev = state.buckets.get(bucket);
      const nextTasksPerHour =
        computedTasksPerHour !== undefined
          ? prev?.emaTasksPerHour !== undefined
            ? EMA_ALPHA * computedTasksPerHour + (1 - EMA_ALPHA) * prev.emaTasksPerHour
            : computedTasksPerHour
          : prev?.emaTasksPerHour;
      const nextTokPerSec =
        validTokPerSec !== undefined
          ? prev?.emaTokPerSec !== undefined
            ? EMA_ALPHA * validTokPerSec + (1 - EMA_ALPHA) * prev.emaTokPerSec
            : validTokPerSec
          : prev?.emaTokPerSec;

      state.buckets.set(bucket, {
        ...(nextTasksPerHour !== undefined ? { emaTasksPerHour: nextTasksPerHour } : {}),
        ...(nextTokPerSec !== undefined ? { emaTokPerSec: nextTokPerSec } : {}),
        samples: (prev?.samples ?? 0) + 1,
        lastUpdatedAtMs: Date.now(),
      });
      if (!prev) {
        state.lastProbedBucket = bucket;
        state.wavesSinceProbe = 0;
      }
    }
  }

  clear(): void {
    this.states.clear();
  }
}
