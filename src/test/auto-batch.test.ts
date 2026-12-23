import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AutoBatchOptimizer,
  DEFAULT_DEAD_ZONE_BUCKETS,
  filterOptimalBatchBuckets,
  packWaveSize,
} from "../core/auto-batch.js";
import { stepDownWaveSize } from "../core/retry.js";
import { buildDelegationGuidance, buildSubagentSystemPrompt, buildSwarmSystemGuidance } from "../core/prompts.js";
import { resolveConfig, type NormalizedModel } from "../core/types.js";

function makeModel(overrides?: Partial<NormalizedModel["swarm"]> & { id?: string }): NormalizedModel {
  return {
    id: overrides?.id ?? "test/model-a",
    displayName: "Model A",
    status: "ready",
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    contextWindow: 131072,
    maxOutputTokens: 16384,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsToolCalls: true,
    supportsParallelToolCalls: true,
    supportsPrefixCache: true,
    swarm: {
      enabled: true,
      maxParallelAgents: overrides?.maxParallelAgents ?? 32,
      optimalBatchSizes: overrides?.optimalBatchSizes ?? [1, 4, 8, 16, 32],
      ...(overrides?.recommendedBatchSize !== undefined
        ? { recommendedBatchSize: overrides.recommendedBatchSize }
        : {}),
      supportsReasoningContent: true,
    },
  };
}

describe("AutoBatchOptimizer", () => {
  it("defaults cold-start to B=8 sweet spot instead of jumping to max bucket", () => {
    const opt = new AutoBatchOptimizer();
    const model = makeModel({ maxParallelAgents: 32, optimalBatchSizes: [1, 4, 8, 16, 32] });

    const rec = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 32,
    });

    assert.equal(rec.targetBatchSize, 8);
    assert.equal(rec.reason, "default");
    assert.equal(rec.objective, "tasks_per_hour");
    assert.deepEqual(rec.optimalBuckets, [1, 4, 8, 16, 32]);

    // When cap is below 8, falls back to largest bucket <= cap
    const capped = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 6,
    });
    assert.equal(capped.targetBatchSize, 4);
    assert.equal(capped.reason, "default");
  });

  it("honors explicit live or metadata recommendedBatchSize on cold start", () => {
    const opt = new AutoBatchOptimizer();
    const model = makeModel({ recommendedBatchSize: 16 });

    const fromMeta = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 32,
    });
    assert.equal(fromMeta.targetBatchSize, 16);
    assert.equal(fromMeta.reason, "replica_recommended");

    const fromLive = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      liveRecommendedBatch: 4,
      maxSwarmAgentsCap: 32,
    });
    assert.equal(fromLive.targetBatchSize, 4);
    assert.equal(fromLive.reason, "replica_recommended");
  });

  it("prefers B=8 under default tasks_per_hour when B=16 has higher raw agg tok/s but lower tasks/hr", () => {
    const opt = new AutoBatchOptimizer();
    const model = makeModel({ optimalBatchSizes: [1, 4, 8, 16] });

    // B=8: 8 tasks in 30s -> 960 tasks/hr @ 1,200 tok/s
    opt.recordObservation({
      modelId: model.id,
      batchSize: 8,
      completedTasks: 8,
      durationMs: 30_000,
      aggTokPerSec: 1200,
      hadSaturation: false,
    });
    // B=16: 16 tasks in 80s -> 720 tasks/hr @ 1,500 tok/s (tail latency / contention)
    opt.recordObservation({
      modelId: model.id,
      batchSize: 16,
      completedTasks: 16,
      durationMs: 80_000,
      aggTokPerSec: 1500,
      hadSaturation: false,
    });

    const byTasks = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 32,
      objective: "tasks_per_hour",
    });
    assert.equal(byTasks.targetBatchSize, 8);
    assert.equal(byTasks.reason, "empirical_peak_tps");
    assert.equal(byTasks.objective, "tasks_per_hour");
    assert.equal(byTasks.bestObservedTasksPerHour, 960);
    assert.equal(byTasks.bestObservedTokPerSec, 1200);

    const byTps = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 32,
      objective: "agg_tps",
    });
    assert.equal(byTps.targetBatchSize, 16);
    assert.equal(byTps.reason, "empirical_peak_tps");
    assert.equal(byTps.objective, "agg_tps");
    assert.equal(byTps.bestObservedTokPerSec, 1500);
    assert.equal(byTps.bestObservedTasksPerHour, 720);
  });

  it("steps down on saturation, respects cooldown, then probes upward after clean waves", () => {
    const opt = new AutoBatchOptimizer();
    const model = makeModel({ optimalBatchSizes: [1, 4, 8, 16] });

    opt.recordObservation({
      modelId: model.id,
      batchSize: 8,
      tasksPerHour: 900,
      aggTokPerSec: 1100,
      hadSaturation: false,
    });

    // Saturation at B=8 steps down to B=4
    opt.recordObservation({
      modelId: model.id,
      batchSize: 8,
      hadSaturation: true,
    });
    const stepped = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 16,
    });
    assert.equal(stepped.targetBatchSize, 4);
    assert.equal(stepped.reason, "backpressure_stepdown");

    // 1 clean wave stays in backoff
    opt.recordObservation({
      modelId: model.id,
      batchSize: 4,
      tasksPerHour: 600,
      aggTokPerSec: 700,
      hadSaturation: false,
    });
    assert.equal(
      opt.recommend({ modelId: model.id, modelMeta: model, maxSwarmAgentsCap: 16 }).reason,
      "backpressure_stepdown",
    );

    // 2nd clean wave exits backoff back to empirical best (B=8)
    opt.recordObservation({
      modelId: model.id,
      batchSize: 4,
      tasksPerHour: 620,
      aggTokPerSec: 720,
      hadSaturation: false,
    });
    const recovered = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 16,
    });
    assert.equal(recovered.targetBatchSize, 8);
    assert.equal(recovered.reason, "empirical_peak_tps");

    // 2 clean waves at B=8 now trigger upward probe to B=16
    opt.recordObservation({
      modelId: model.id,
      batchSize: 8,
      tasksPerHour: 910,
      aggTokPerSec: 1120,
      hadSaturation: false,
    });
    opt.recordObservation({
      modelId: model.id,
      batchSize: 8,
      tasksPerHour: 920,
      aggTokPerSec: 1130,
      hadSaturation: false,
    });
    const probed = opt.recommend({
      modelId: model.id,
      modelMeta: model,
      maxSwarmAgentsCap: 16,
    });
    assert.equal(probed.targetBatchSize, 16);
    assert.equal(probed.reason, "empirical_peak_tps");
  });

  it("packWaveSize snaps waves onto optimal buckets cleanly and avoids dead-zone B=2", () => {
    assert.equal(packWaveSize(0, 8, [1, 4, 8]), 0);
    assert.equal(packWaveSize(3, 8, [1, 4, 8]), 3);
    assert.equal(packWaveSize(8, 8, [1, 4, 8]), 8);
    assert.equal(packWaveSize(16, 8, [1, 4, 8]), 8);
    assert.equal(packWaveSize(12, 8, [1, 4, 8]), 8);
    assert.equal(packWaveSize(10, 8, [1, 4, 8]), 8);
    assert.equal(packWaveSize(9, 8, [1, 4, 8]), 8);

    // Dead-zone bucket 2 is excluded when B_max >= 4: prefer 1 solo, never pad with fake subtasks.
    assert.deepEqual(DEFAULT_DEAD_ZONE_BUCKETS, [2]);
    assert.deepEqual(filterOptimalBatchBuckets([1, 2, 4, 8], 8), [1, 4, 8]);
    assert.deepEqual(filterOptimalBatchBuckets([2, 4, 8], 8), [1, 4, 8]);
    assert.equal(packWaveSize(2, 8, [1, 2, 4, 8]), 1);
    assert.equal(packWaveSize(2, 8, [1, 4, 8]), 1);
    // Explicitly opting out allows 2.
    assert.equal(packWaveSize(2, 8, [1, 2, 4, 8], { avoidDeadZoneBuckets: [] }), 2);

    // stepDownWaveSize skips dead-zone bucket 2 (16 -> 8 -> 4 -> 1)
    const modelWith2 = makeModel({ maxParallelAgents: 16, optimalBatchSizes: [1, 2, 4, 8, 16] });
    assert.equal(stepDownWaveSize(16, modelWith2), 8);
    assert.equal(stepDownWaveSize(8, modelWith2), 4);
    assert.equal(stepDownWaveSize(4, modelWith2), 1);
    assert.equal(stepDownWaveSize(4), 1);
  });

  it("supports workload-aware cold-start targets and snaps dead-zone hints to 1", () => {
    const opt = new AutoBatchOptimizer();
    const modelWith2 = makeModel({ maxParallelAgents: 8, optimalBatchSizes: [1, 2, 4, 8] });

    const impl = opt.recommend({
      modelId: modelWith2.id,
      modelMeta: modelWith2,
      maxSwarmAgentsCap: 8,
      workloadKind: "implementation",
    });
    assert.equal(impl.targetBatchSize, 1);
    assert.deepEqual(impl.optimalBuckets, [1, 4, 8]);

    const research = opt.recommend({
      modelId: modelWith2.id,
      modelMeta: modelWith2,
      maxSwarmAgentsCap: 8,
      workloadKind: "research",
    });
    assert.equal(research.targetBatchSize, 4);
    assert.deepEqual(research.optimalBuckets, [1, 4, 8]);

    const general = opt.recommend({
      modelId: modelWith2.id,
      modelMeta: modelWith2,
      maxSwarmAgentsCap: 8,
      workloadKind: "general",
    });
    assert.equal(general.targetBatchSize, 1);

    // Live or metadata hint landing on dead-zone bucket 2 snaps down to 1
    const snappedLive = opt.recommend({
      modelId: modelWith2.id,
      modelMeta: modelWith2,
      liveRecommendedBatch: 2,
      maxSwarmAgentsCap: 8,
    });
    assert.equal(snappedLive.targetBatchSize, 1);
    assert.equal(snappedLive.reason, "replica_recommended");
  });

  it("resolveConfig parses experimentalAutoBatchTps, objective, defaultSubagentModel, singleImplementerOnly, and injectDelegationGuidance", () => {
    const def = resolveConfig({}, {});
    assert.equal(def.experimentalAutoBatchTps, false);
    assert.equal(def.experimentalAutoBatchObjective, "tasks_per_hour");
    assert.equal(def.injectDelegationGuidance, true);
    assert.equal(def.defaultSubagentModel, undefined);
    assert.equal(def.singleImplementerOnly, true);

    const optOut = resolveConfig({ singleImplementerOnly: false }, {});
    assert.equal(optOut.singleImplementerOnly, false);

    const envOptOut = resolveConfig({}, { CHEEPINFRA_SINGLE_IMPLEMENTER_ONLY: "false" });
    assert.equal(envOptOut.singleImplementerOnly, false);

    const nested = resolveConfig(
      {
        experimental: { autoBatchTps: true, autoBatchObjective: "agg_tps" },
        defaultSubagentModel: "custom/fast-model",
        injectDelegationGuidance: false,
      },
      {},
    );
    assert.equal(nested.experimentalAutoBatchTps, true);
    assert.equal(nested.experimentalAutoBatchObjective, "agg_tps");
    assert.equal(nested.defaultSubagentModel, "custom/fast-model");
    assert.equal(nested.injectDelegationGuidance, false);

    const fromEnv = resolveConfig(
      {},
      {
        CHEEPINFRA_EXPERIMENTAL_AUTO_BATCH_TPS: "1",
        CHEEPINFRA_EXPERIMENTAL_AUTO_BATCH_OBJECTIVE: "agg_tps",
      },
    );
    assert.equal(fromEnv.experimentalAutoBatchTps, true);
    assert.equal(fromEnv.experimentalAutoBatchObjective, "agg_tps");
  });

  it("prompt helpers reflect Auto-Batch B* target and anti-padding rule", () => {
    const model = makeModel();
    const rec = {
      targetBatchSize: 8,
      reason: "empirical_peak_tps" as const,
      objective: "tasks_per_hour" as const,
      bestObservedTasksPerHour: 960,
      bestObservedTokPerSec: 1200,
      optimalBuckets: [1, 4, 8, 16],
    };
    const guidance = buildSwarmSystemGuidance(model, {
      experimentalAutoBatchTps: true,
      autoBatch: rec,
    });
    assert.match(guidance, /B\*=8/);
    assert.match(guidance, /solo \(B=1\)/i);
    assert.match(guidance, /read-only parallel context acquisition/i);
    assert.match(guidance, /960 tasks\/hr/);
    assert.match(guidance, /1200\.0 tok\/s/);
    assert.match(guidance, /never invent fake or duplicate subtasks/i);

    // Filtered buckets omit dead-zone 2 even when model advertises [1, 2, 4, 8]
    const modelWith2 = makeModel({ maxParallelAgents: 8, optimalBatchSizes: [1, 2, 4, 8] });
    const filteredGuidance = buildSwarmSystemGuidance(modelWith2);
    assert.match(filteredGuidance, /\[1, 4, 8\]/);
    const filteredSubPrompt = buildSubagentSystemPrompt(modelWith2);
    assert.match(filteredSubPrompt, /\[1, 4, 8\]/);

    const subPrompt = buildSubagentSystemPrompt(model, rec);
    assert.match(subPrompt, /cheepinfra_swarm/);
    assert.match(subPrompt, /read-only/i);
    assert.match(subPrompt, /B\*=8/);

    const delegationEmpty = buildDelegationGuidance([]);
    const delegationWithModel = buildDelegationGuidance([model]);
    assert.match(delegationWithModel, /@cheepinfra/);
    assert.equal(delegationWithModel, delegationEmpty, "delegation hint must stay cache-stable across model changes");
  });
});
