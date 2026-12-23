import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLiveSwarmSnapshot,
  createLiveAutoBatchTracker,
  createLiveWorkerTrackers,
  estimateTokensFromChars,
  resetLiveWorkerForRetry,
  transitionLiveWorker,
  type LiveWorkerTracker,
} from "../core/live-snapshot.js";

function makeBaseOpts(
  overrides: Partial<Parameters<typeof buildLiveSwarmSnapshot>[0]> = {},
): Parameters<typeof buildLiveSwarmSnapshot>[0] {
  return {
    runId: "run_test_1",
    swarmId: "swarm_test_1",
    model: "model-a",
    mode: "waves",
    executionPath: "runSwarmWaves",
    phase: "wave",
    completed: 0,
    total: 1,
    activeWorkers: 1,
    requestedConcurrency: 4,
    simultaneousWorkers: 1,
    runStartMs: 1_000,
    nowMs: 2_000,
    trackers: [],
    ...overrides,
  };
}

function makeTracker(overrides: Partial<LiveWorkerTracker> = {}): LiveWorkerTracker {
  return {
    id: "w1",
    title: "Worker 1",
    state: "queued",
    durationMs: 0,
    priorExactTokens: 0,
    streamedChars: 0,
    promptTokens: 0,
    cachedTokens: 0,
    ...overrides,
  };
}

describe("live-snapshot", () => {
  describe("multi-turn workerElapsedMs", () => {
    it("ticks continuously for an active worker with prior-turn durationMs and active startedAtMs", () => {
      const tracker = makeTracker({
        state: "streaming",
        durationMs: 1_200,
        startedAtMs: 5_000,
        streamingStartedAtMs: 5_100,
        priorExactTokens: 120,
        streamedChars: 80,
      });

      const snap1 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 3_000,
          nowMs: 5_400,
          trackers: [tracker],
        }),
      );
      assert.equal(snap1.workers[0]?.elapsedMs, 1_600);

      const snap2 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 3_000,
          nowMs: 6_250,
          trackers: [tracker],
        }),
      );
      assert.equal(snap2.workers[0]?.elapsedMs, 2_450);

      // Tool-calling active state also keeps ticking on top of prior durationMs
      tracker.state = "tool";
      tracker.activeTool = "read";
      const snap3 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "tools",
          runStartMs: 3_000,
          nowMs: 7_000,
          trackers: [tracker],
        }),
      );
      assert.equal(snap3.workers[0]?.elapsedMs, 3_200);
      assert.equal(snap3.workers[0]?.activeTool, "read");
    });

    it("holds prior durationMs for an active worker before startedAtMs is set", () => {
      const tracker = makeTracker({
        state: "queued",
        durationMs: 950,
      });

      const snap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 1_000,
          nowMs: 4_000,
          trackers: [tracker],
        }),
      );
      assert.equal(snap.workers[0]?.elapsedMs, 950);
    });

    it("preserves exact durationMs or computes (finishedAtMs ?? now) - startedAtMs for terminal workers and phase === 'done'", () => {
      const terminalWithDuration = makeTracker({
        id: "w-done-dur",
        state: "done",
        durationMs: 1_850,
        startedAtMs: 1_000,
        finishedAtMs: 2_900,
      });
      const terminalWithFinishedAt = makeTracker({
        id: "w-err-fin",
        state: "error",
        durationMs: 0,
        startedAtMs: 1_000,
        finishedAtMs: 1_750,
        error: "timeout",
      });
      const terminalWithNowFallback = makeTracker({
        id: "w-cancel-now",
        state: "cancelled",
        durationMs: 0,
        startedAtMs: 1_200,
      });
      const terminalNoTimestamps = makeTracker({
        id: "w-done-zero",
        state: "done",
        durationMs: 0,
      });

      const activePhaseSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          total: 4,
          completed: 4,
          runStartMs: 1_000,
          nowMs: 3_000,
          trackers: [
            terminalWithDuration,
            terminalWithFinishedAt,
            terminalWithNowFallback,
            terminalNoTimestamps,
          ],
        }),
      );
      assert.equal(activePhaseSnap.workers[0]?.elapsedMs, 1_850);
      assert.equal(activePhaseSnap.workers[1]?.elapsedMs, 750);
      assert.equal(activePhaseSnap.workers[2]?.elapsedMs, 1_800);
      assert.equal(activePhaseSnap.workers[3]?.elapsedMs, 0);

      // When phase === "done", even a worker whose state was not flipped to terminal
      // preserves its exact durationMs rather than continuing to tick.
      const stillStreaming = makeTracker({
        id: "w-final-phase",
        state: "streaming",
        durationMs: 2_300,
        startedAtMs: 1_000,
      });
      const donePhaseFallback = makeTracker({
        id: "w-final-fallback",
        state: "streaming",
        durationMs: 0,
        startedAtMs: 1_500,
        finishedAtMs: 2_100,
      });

      const donePhaseSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "done",
          total: 2,
          completed: 2,
          runStartMs: 1_000,
          nowMs: 9_000,
          trackers: [stillStreaming, donePhaseFallback],
        }),
      );
      assert.equal(donePhaseSnap.workers[0]?.elapsedMs, 2_300);
      assert.equal(donePhaseSnap.workers[1]?.elapsedMs, 600);
    });
  });

  describe("live TPS & liveAggTokPerSec vs done exact aggTokPerSec", () => {
    it("uses streamingStartedAtMs (or startedAtMs fallback) with the 50ms minimum guard", () => {
      // Uses streamingStartedAtMs (ignoring earlier startedAtMs queue/TTFT time)
      const withStreamStart = makeTracker({
        id: "w-stream-start",
        state: "streaming",
        startedAtMs: 1_000,
        streamingStartedAtMs: 2_000,
        streamedChars: 400, // 100 estimated tokens
      });
      // Falls back to startedAtMs when streamingStartedAtMs is undefined
      const withStartedFallback = makeTracker({
        id: "w-started-fallback",
        state: "streaming",
        startedAtMs: 2_000,
        streamedChars: 200, // 50 estimated tokens
      });

      const snap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "swarm",
          total: 2,
          runStartMs: 1_000,
          nowMs: 2_500, // 500ms since streamStart
          trackers: [withStreamStart, withStartedFallback],
        }),
      );
      assert.equal(snap.workers[0]?.tokPerSec, 200);
      assert.equal(snap.workers[0]?.isEstimatedTokPerSec, true);
      assert.equal(snap.workers[1]?.tokPerSec, 100);
      assert.equal(snap.workers[1]?.isEstimatedTokPerSec, true);

      // Below 50ms guard with no prior exact tokens -> null (prevents sub-ms spikes)
      const sub50NoPrior = makeTracker({
        id: "w-sub50",
        state: "streaming",
        startedAtMs: 2_000,
        streamingStartedAtMs: 2_460, // 40ms elapsed < 50ms
        streamedChars: 120,
      });
      // Below 50ms guard with prior exact tokens -> falls back to prior exact rate
      const sub50WithPrior = makeTracker({
        id: "w-sub50-prior",
        state: "streaming",
        durationMs: 1_000,
        startedAtMs: 2_460,
        streamingStartedAtMs: 2_470, // 30ms elapsed < 50ms
        priorExactTokens: 208,
        streamedChars: 80,
      });
      // Exactly at 50ms threshold -> computes live estimated rate
      const at50 = makeTracker({
        id: "w-at50",
        state: "streaming",
        startedAtMs: 2_450,
        streamingStartedAtMs: 2_450, // 50ms elapsed === 50ms
        streamedChars: 40, // 10 est tokens -> 200 tok/s
      });

      const guardSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          total: 3,
          runStartMs: 1_000,
          nowMs: 2_500,
          trackers: [sub50NoPrior, sub50WithPrior, at50],
        }),
      );
      assert.equal(guardSnap.workers[0]?.tokPerSec, null);
      // priorExactTokens=208, workerElapsedMs = 1000 + (2500 - 2460) = 1040ms -> 200.0 tok/s
      assert.equal(guardSnap.workers[1]?.tokPerSec, 200);
      assert.equal(guardSnap.workers[1]?.isEstimatedTokPerSec, false);
      assert.equal(guardSnap.workers[2]?.tokPerSec, 200);
      assert.equal(guardSnap.workers[2]?.isEstimatedTokPerSec, true);
    });

    it("computes liveAggTokPerSec as the sum of actively streaming workers even when other workers are tool or done", () => {
      const stream1 = makeTracker({
        id: "w1",
        state: "streaming",
        startedAtMs: 1_000,
        streamingStartedAtMs: 2_000,
        streamedChars: 332, // 83 est tokens over 600ms -> 138.3 tok/s
      });
      const stream2 = makeTracker({
        id: "w2",
        state: "streaming",
        startedAtMs: 1_000,
        streamingStartedAtMs: 2_000,
        streamedChars: 244, // 61 est tokens over 600ms -> 101.7 tok/s
      });
      const inTool = makeTracker({
        id: "w3",
        state: "tool",
        activeTool: "grep",
        durationMs: 500,
        startedAtMs: 2_100,
        priorExactTokens: 500, // 500 tok / 1.0s = 500 tok/s (must NOT be added to streaming sum)
      });
      const finished = makeTracker({
        id: "w4",
        state: "done",
        durationMs: 1_000,
        priorExactTokens: 900, // 900 tok/s (must NOT be added to streaming sum)
      });

      const snap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          total: 4,
          completed: 1,
          activeWorkers: 3,
          runStartMs: 1_000,
          nowMs: 2_600,
          trackers: [stream1, stream2, inTool, finished],
        }),
      );

      assert.equal(snap.workers[0]?.tokPerSec, 138.3);
      assert.equal(snap.workers[1]?.tokPerSec, 101.7);
      assert.equal(snap.workers[2]?.tokPerSec, 500);
      assert.equal(snap.workers[3]?.tokPerSec, 900);
      assert.equal(snap.liveAggTokPerSec, 240);
      assert.equal(snap.isEstimatedTokPerSec, true);
    });

    it("falls back to totalEffectiveTokens / elapsedMs when no workers are streaming or when phase === 'done'", () => {
      const toolWorker = makeTracker({
        id: "w1",
        state: "tool",
        activeTool: "read",
        durationMs: 1_000,
        startedAtMs: 2_000,
        priorExactTokens: 300,
      });
      const doneWorker = makeTracker({
        id: "w2",
        state: "done",
        durationMs: 1_500,
        priorExactTokens: 450,
      });

      const noStreamingSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "tools",
          total: 2,
          completed: 1,
          activeWorkers: 1,
          runStartMs: 1_000,
          nowMs: 3_500, // elapsedMs = 2500ms -> 750 / 2.5 = 300.0
          trackers: [toolWorker, doneWorker],
        }),
      );
      assert.equal(noStreamingSnap.liveAggTokPerSec, 300);
      assert.equal(noStreamingSnap.isEstimatedTokPerSec, false);

      // On phase === "done", always uses exact totalEffectiveTokens / (elapsedMs / 1000)
      // and forces isEstimatedTokPerSec === false even if a tracker state remained "streaming".
      const finalWorkerA = makeTracker({
        id: "w1",
        state: "done",
        durationMs: 1_800,
        priorExactTokens: 200,
        currentTurnExactTokens: 150,
      });
      const finalWorkerB = makeTracker({
        id: "w2",
        state: "streaming",
        durationMs: 2_000,
        startedAtMs: 1_000,
        streamingStartedAtMs: 1_100,
        streamedChars: 800,
        priorExactTokens: 100,
        currentTurnExactTokens: 150,
      });

      const doneSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "done",
          total: 2,
          completed: 2,
          activeWorkers: 0,
          runStartMs: 1_000,
          nowMs: 3_000, // elapsedMs = 2000ms -> (350 + 250) / 2.0 = 300.0
          trackers: [finalWorkerA, finalWorkerB],
        }),
      );
      assert.equal(doneSnap.workers[0]?.exactTokens, 350);
      assert.equal(doneSnap.workers[1]?.exactTokens, 250);
      assert.equal(doneSnap.liveAggTokPerSec, 300);
      assert.equal(doneSnap.isEstimatedTokPerSec, false);
    });
  });

  describe("mid-stream usage monotonicity", () => {
    it("holds monotonic chars/4 estimates during active streaming even if smaller interim currentTurnExactTokens arrives, then promotes when streaming ends", () => {
      const tracker = makeTracker({
        state: "streaming",
        startedAtMs: 1_000,
        streamingStartedAtMs: 1_000,
        priorExactTokens: 50,
        streamedChars: 400, // 100 est tokens
      });

      const tick1 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 1_000,
          nowMs: 1_500,
          trackers: [tracker],
        }),
      );
      assert.equal(tracker.turnMaxEffectiveTokens, 100);
      assert.equal(tick1.workers[0]?.estimatedTokens, 150);
      assert.equal(tick1.workers[0]?.exactTokens, 50);
      assert.equal(tick1.workers[0]?.isEstimatedTokPerSec, true);

      // Smaller interim SSE usage chunk arrives mid-stream (and even if streamedChars is lower)
      tracker.currentTurnExactTokens = 40;
      tracker.streamedChars = 320; // chars/4 = 80 < turnMaxEffectiveTokens (100)

      const tick2 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 1_000,
          nowMs: 2_000,
          trackers: [tracker],
        }),
      );
      assert.equal(tracker.turnMaxEffectiveTokens, 100);
      assert.equal(tick2.workers[0]?.estimatedTokens, 150);
      assert.equal(tick2.workers[0]?.exactTokens, 50);
      assert.equal(tick2.workers[0]?.isEstimatedTokPerSec, true);

      // More chars arrive -> estimate advances monotonically
      tracker.streamedChars = 600; // 150 est tokens
      const tick3 = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 1_000,
          nowMs: 2_500,
          trackers: [tracker],
        }),
      );
      assert.equal(tracker.turnMaxEffectiveTokens, 150);
      assert.equal(tick3.workers[0]?.estimatedTokens, 200);
      assert.equal(tick3.workers[0]?.isEstimatedTokPerSec, true);

      // Streaming ends -> transitioning to "tool" promotes exact currentTurnExactTokens
      tracker.currentTurnExactTokens = 135;
      tracker.state = "tool";
      const toolSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "tools",
          runStartMs: 1_000,
          nowMs: 2_600,
          trackers: [tracker],
        }),
      );
      assert.equal(toolSnap.workers[0]?.exactTokens, 185);
      assert.equal(toolSnap.workers[0]?.estimatedTokens, 185);
      assert.equal(toolSnap.workers[0]?.isEstimatedTokPerSec, false);

      // Terminal state also promotes exact tokens
      const termTracker = makeTracker({
        state: "done",
        durationMs: 1_000,
        priorExactTokens: 20,
        streamedChars: 800,
        turnMaxEffectiveTokens: 200,
        currentTurnExactTokens: 170,
      });
      const termSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          runStartMs: 1_000,
          nowMs: 2_000,
          trackers: [termTracker],
        }),
      );
      assert.equal(termSnap.workers[0]?.exactTokens, 190);
      assert.equal(termSnap.workers[0]?.estimatedTokens, 190);
      assert.equal(termSnap.workers[0]?.isEstimatedTokPerSec, false);

      // phase === "done" promotes exact tokens even if tracker.state is still "streaming"
      const finalPhaseTracker = makeTracker({
        state: "streaming",
        durationMs: 1_000,
        priorExactTokens: 10,
        streamedChars: 400,
        turnMaxEffectiveTokens: 100,
        currentTurnExactTokens: 85,
      });
      const finalSnap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "done",
          runStartMs: 1_000,
          nowMs: 2_000,
          trackers: [finalPhaseTracker],
        }),
      );
      assert.equal(finalSnap.workers[0]?.exactTokens, 95);
      assert.equal(finalSnap.workers[0]?.estimatedTokens, 95);
      assert.equal(finalSnap.workers[0]?.isEstimatedTokPerSec, false);
    });
  });

  describe("resetLiveWorkerForRetry", () => {
    it("clears transient streaming/retry fields and zeroes totals when priorTotals is omitted", () => {
      const tracker = makeTracker({
        state: "error",
        activeTool: "edit",
        startedAtMs: 1_000,
        streamingStartedAtMs: 1_100,
        finishedAtMs: 2_000,
        durationMs: 1_000,
        priorExactTokens: 42,
        streamedChars: 512,
        currentTurnExactTokens: 128,
        turnMaxEffectiveTokens: 130,
        promptTokens: 3_000,
        cachedTokens: 2_500,
        ttftMs: 140,
        error: "transient 503",
      });

      resetLiveWorkerForRetry(tracker);

      assert.equal(tracker.state, "queued");
      assert.equal(tracker.activeTool, undefined);
      assert.equal(tracker.startedAtMs, undefined);
      assert.equal(tracker.streamingStartedAtMs, undefined);
      assert.equal(tracker.finishedAtMs, undefined);
      assert.equal(tracker.ttftMs, undefined);
      assert.equal(tracker.error, undefined);
      assert.equal(tracker.streamedChars, 0);
      assert.equal(tracker.currentTurnExactTokens, undefined);
      assert.equal(tracker.turnMaxEffectiveTokens, undefined);
      assert.equal(tracker.durationMs, 0);
      assert.equal(tracker.promptTokens, 0);
      assert.equal(tracker.cachedTokens, 0);
      assert.equal(tracker.priorExactTokens, 42);

      // Does not throw when tracker is undefined
      assert.doesNotThrow(() => resetLiveWorkerForRetry(undefined));
    });

    it("restores provided priorTotals while clearing current-turn streaming/retry fields", () => {
      const tracker = makeTracker({
        state: "streaming",
        activeTool: "bash",
        startedAtMs: 5_000,
        streamingStartedAtMs: 5_200,
        finishedAtMs: 6_000,
        durationMs: 9_999,
        priorExactTokens: 999,
        streamedChars: 640,
        currentTurnExactTokens: 160,
        turnMaxEffectiveTokens: 160,
        promptTokens: 8_000,
        cachedTokens: 6_000,
        ttftMs: 200,
        error: "socket hang up",
      });

      resetLiveWorkerForRetry(tracker, {
        durationMs: 1_250,
        promptTokens: 2_400,
        cachedTokens: 1_800,
        priorExactTokens: 310,
      });

      assert.equal(tracker.state, "queued");
      assert.equal(tracker.activeTool, undefined);
      assert.equal(tracker.startedAtMs, undefined);
      assert.equal(tracker.streamingStartedAtMs, undefined);
      assert.equal(tracker.finishedAtMs, undefined);
      assert.equal(tracker.ttftMs, undefined);
      assert.equal(tracker.error, undefined);
      assert.equal(tracker.streamedChars, 0);
      assert.equal(tracker.currentTurnExactTokens, undefined);
      assert.equal(tracker.turnMaxEffectiveTokens, undefined);
      assert.equal(tracker.durationMs, 1_250);
      assert.equal(tracker.promptTokens, 2_400);
      assert.equal(tracker.cachedTokens, 1_800);
      assert.equal(tracker.priorExactTokens, 310);

      // Negative / non-finite priorTotals are sanitized to 0
      resetLiveWorkerForRetry(tracker, {
        durationMs: -50,
        promptTokens: Number.NaN,
        cachedTokens: Number.POSITIVE_INFINITY,
        priorExactTokens: Number.NEGATIVE_INFINITY,
      });
      assert.equal(tracker.durationMs, 0);
      assert.equal(tracker.promptTokens, 0);
      assert.equal(tracker.cachedTokens, 0);
      assert.equal(tracker.priorExactTokens, 0);
    });
  });

  describe("input sanitization, clamping & clock skew", () => {
    it("sanitizes NaN, Infinity, -Infinity, and negative inputs without emitting invalid numbers", () => {
      const corruptTracker = makeTracker({
        state: "streaming",
        durationMs: Number.NaN,
        priorExactTokens: Number.NEGATIVE_INFINITY,
        streamedChars: Number.POSITIVE_INFINITY,
        currentTurnExactTokens: -10,
        turnMaxEffectiveTokens: Number.NaN,
        promptTokens: -500,
        cachedTokens: Number.POSITIVE_INFINITY,
        startedAtMs: Number.NaN,
        streamingStartedAtMs: Number.POSITIVE_INFINITY,
        finishedAtMs: Number.NEGATIVE_INFINITY,
        turn: -2,
        ttftMs: Number.NaN,
      });

      const snap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          turn: Number.NaN,
          maxTurns: Number.POSITIVE_INFINITY,
          completed: Number.NaN,
          total: -5,
          activeWorkers: Number.POSITIVE_INFINITY,
          requestedConcurrency: -1,
          simultaneousWorkers: Number.NEGATIVE_INFINITY,
          runStartMs: Number.NaN,
          nowMs: Number.POSITIVE_INFINITY,
          trackers: [corruptTracker],
        }),
      );

      assert.equal(snap.completed, 0);
      assert.equal(snap.total, 0);
      assert.equal(snap.activeWorkers, 0);
      assert.equal(snap.requestedConcurrency, 0);
      assert.equal(snap.simultaneousWorkers, 0);
      assert.equal(Number.isFinite(snap.elapsedMs), true);
      assert.equal(snap.elapsedMs >= 0, true);
      assert.equal(snap.liveAggTokPerSec, null);
      assert.equal(snap.cacheHitPct, 0);
      assert.equal(snap.turn, undefined);
      assert.equal(snap.maxTurns, undefined);
      assert.equal(Number.isNaN(Date.parse(snap.updatedAt)), false);

      const worker = snap.workers[0];
      assert.ok(worker);
      assert.equal(worker.elapsedMs, 0);
      assert.equal(worker.estimatedTokens, 0);
      assert.equal(worker.exactTokens, undefined);
      assert.equal(worker.tokPerSec, null);
      assert.equal(worker.turn, undefined);
      assert.equal(worker.ttftMs, undefined);

      assert.equal(estimateTokensFromChars(Number.NaN), 0);
      assert.equal(estimateTokensFromChars(Number.POSITIVE_INFINITY), 0);
      assert.equal(estimateTokensFromChars(-20), 0);
      assert.equal(estimateTokensFromChars(0), 0);
      assert.equal(estimateTokensFromChars(1), 1);
      assert.equal(estimateTokensFromChars(400), 100);
    });

    it("clamps cacheHitPct to [0, 100] and completed to [0, total]", () => {
      const overCached = makeTracker({
        state: "done",
        durationMs: 1_000,
        promptTokens: 1_000,
        cachedTokens: 2_500, // exceeds promptTokens
        priorExactTokens: 100,
      });

      const snapOver = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "done",
          completed: 9,
          total: 4,
          pricing: { inputPer1M: 2, cacheReadPer1M: 0.5, outputPer1M: 6 },
          trackers: [overCached],
        }),
      );
      assert.equal(snapOver.cacheHitPct, 100);
      assert.equal(snapOver.completed, 4);
      assert.equal(snapOver.total, 4);
      assert.equal(typeof snapOver.estimatedInputSavingsUsd, "number");
      assert.equal(Number.isFinite(snapOver.estimatedInputSavingsUsd), true);
      assert.equal((snapOver.estimatedInputSavingsUsd ?? -1) >= 0, true);

      const snapUnder = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          completed: -3,
          total: 4,
          trackers: [
            makeTracker({
              promptTokens: 1_000,
              cachedTokens: -200,
            }),
          ],
        }),
      );
      assert.equal(snapUnder.cacheHitPct, 0);
      assert.equal(snapUnder.completed, 0);
    });

    it("handles clock skew (nowMs < runStartMs and nowMs < startedAtMs) without negative values or division by zero", () => {
      const skewedStreaming = makeTracker({
        id: "w-skew-stream",
        state: "streaming",
        startedAtMs: 10_500,
        streamingStartedAtMs: 10_600,
        streamedChars: 400,
      });
      const skewedDone = makeTracker({
        id: "w-skew-done",
        state: "done",
        startedAtMs: 10_500,
        durationMs: 0,
        priorExactTokens: 150,
      });

      const snap = buildLiveSwarmSnapshot(
        makeBaseOpts({
          phase: "wave",
          total: 2,
          runStartMs: 10_000,
          nowMs: 8_000, // earlier than both runStartMs and worker startedAtMs
          trackers: [skewedStreaming, skewedDone],
        }),
      );

      assert.equal(snap.elapsedMs, 0);
      assert.equal(snap.workers[0]?.elapsedMs, 0);
      assert.equal(snap.workers[0]?.tokPerSec, null);
      assert.equal(snap.workers[1]?.elapsedMs, 0);
      assert.equal(snap.workers[1]?.tokPerSec, null);
      assert.equal(snap.liveAggTokPerSec, null);
    });
  });

  describe("rootSessionId", () => {
    it("emits rootSessionId when provided and omits it when undefined", () => {
      const withRoot = buildLiveSwarmSnapshot(
        makeBaseOpts({
          sessionId: "ses_child_1",
          rootSessionId: "ses_root_1",
        }),
      );
      assert.equal(withRoot.rootSessionId, "ses_root_1");
      assert.equal("rootSessionId" in withRoot, true);

      const withoutRoot = buildLiveSwarmSnapshot(
        makeBaseOpts({
          sessionId: "ses_child_1",
          rootSessionId: undefined,
        }),
      );
      assert.equal(withoutRoot.rootSessionId, undefined);
      assert.equal("rootSessionId" in withoutRoot, false);
    });
  });

  describe("transitionLiveWorker", () => {
    it("allows valid non-terminal transitions and returns true", () => {
      const [tracker] = createLiveWorkerTrackers([{ id: "w1", title: "Task 1" }]);
      assert.ok(tracker);
      assert.equal(tracker.state, "queued");

      assert.equal(transitionLiveWorker(tracker, "warming"), true);
      assert.equal(tracker.state, "warming");

      assert.equal(transitionLiveWorker(tracker, "streaming"), true);
      assert.equal(tracker.state, "streaming");

      assert.equal(transitionLiveWorker(tracker, "tool"), true);
      assert.equal(tracker.state, "tool");

      assert.equal(transitionLiveWorker(tracker, "streaming"), true);
      assert.equal(tracker.state, "streaming");

      assert.equal(transitionLiveWorker(tracker, "done"), true);
      assert.equal(tracker.state, "done");
    });

    it("blocks overwrites of terminal states (done, error, cancelled) without mutating tracker.state", () => {
      const terminalStates = ["done", "error", "cancelled"] as const;
      const targetStates = [
        "queued",
        "warming",
        "streaming",
        "tool",
        "done",
        "error",
        "cancelled",
      ] as const;

      for (const terminal of terminalStates) {
        const tracker = makeTracker({ state: "streaming" });
        assert.equal(transitionLiveWorker(tracker, terminal), true);
        assert.equal(tracker.state, terminal);

        for (const next of targetStates) {
          assert.equal(transitionLiveWorker(tracker, next), false);
          assert.equal(tracker.state, terminal);
        }
      }
    });

    it("returns false safely for undefined tracker", () => {
      assert.equal(transitionLiveWorker(undefined, "streaming"), false);
    });
  });

  describe("createLiveAutoBatchTracker", () => {
    it("initializes and updates target (floored >= 1) and reason", () => {
      const ab = createLiveAutoBatchTracker({
        targetBatchSize: 6,
        reason: "empirical_peak_tps",
        objective: "tasks_per_hour",
        bestObservedTasksPerHour: 120,
      });
      assert.equal(ab.target, 6);
      assert.equal(ab.reason, "empirical_peak_tps");
      assert.equal(ab.objective, "tasks_per_hour");
      assert.equal(ab.tasksPerHour, 120);

      ab.setAutoBatch(0, "backpressure_stepdown");
      assert.equal(ab.target, 1);
      assert.equal(ab.reason, "backpressure_stepdown");
    });
  });
});
