import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SwarmTopologyTracker,
  TelemetryTracker,
  canonicalizeJsonValue,
  canonicalizeToolDefinitions,
  canonicalizeToolMap,
  computeBranchKey,
  computeHierarchicalCacheKey,
  computePrefixFingerprint,
  partitionSystemParts,
  resolveConfig,
  stabilizeChatCompletionsPayload,
} from "../core/index.js";

describe("SwarmTopologyTracker", () => {
  it("tracks root/child/grandchild trees, prevents cycles, and assigns roles accurately", () => {
    const topo = new SwarmTopologyTracker();

    // Solo root
    topo.registerSession("root_1", { agent: "build" });
    const soloCtx = topo.getSessionContext("root_1", { projectId: "proj_a" });
    assert.equal(soloCtx.role, "solo");
    assert.equal(soloCtx.isSwarmCohort, false);
    assert.equal(soloCtx.rootSessionId, "root_1");
    assert.equal(soloCtx.batchHint, 1);

    // Spawn 2 workers + 1 verifier + 1 grandchild
    topo.registerSession("child_w1", { parentId: "root_1", agent: "coder" });
    topo.registerSession("child_w2", { parentId: "root_1", agent: "explore" });
    topo.registerSession("child_v1", { parentId: "root_1", agent: "code-reviewer" });
    topo.registerSession("grand_1", { parentId: "child_w1", agent: "test-runner" });

    // Cycle attempt must be ignored safely
    topo.registerSession("root_1", { parentId: "grand_1" });
    assert.equal(topo.getSessionContext("root_1", { projectId: "proj_a" }).rootSessionId, "root_1");

    const coordCtx = topo.getSessionContext("root_1", { projectId: "proj_a" });
    const w1Ctx = topo.getSessionContext("child_w1", { projectId: "proj_a" });
    const w2Ctx = topo.getSessionContext("child_w2", { projectId: "proj_a" });
    const v1Ctx = topo.getSessionContext("child_v1", { projectId: "proj_a" });
    const g1Ctx = topo.getSessionContext("grand_1", { projectId: "proj_a" });

    assert.equal(coordCtx.role, "coordinator");
    assert.equal(coordCtx.isSwarmCohort, true);
    assert.equal(w1Ctx.role, "worker");
    assert.equal(w2Ctx.role, "worker");
    assert.equal(v1Ctx.role, "verifier");
    assert.equal(g1Ctx.role, "verifier");
    assert.equal(g1Ctx.rootSessionId, "root_1");

    // All sessions share the exact same deterministic swarmId
    assert.match(coordCtx.swarmId, /^swm_[a-f0-9]{16}$/);
    assert.equal(w1Ctx.swarmId, coordCtx.swarmId);
    assert.equal(w2Ctx.swarmId, coordCtx.swarmId);
    assert.equal(v1Ctx.swarmId, coordCtx.swarmId);
    assert.equal(g1Ctx.swarmId, coordCtx.swarmId);

    // Distinct per-session branch keys
    assert.equal(new Set([coordCtx.branchKey, w1Ctx.branchKey, w2Ctx.branchKey, v1Ctx.branchKey, g1Ctx.branchKey]).size, 5);
    assert.equal(coordCtx.batchHint, 4);
    assert.equal(coordCtx.swarmSize, 4);
    assert.equal(coordCtx.swarmRemaining, 4);
    assert.equal(coordCtx.waveId, "w_1");
  });

  it("increments waveId after previous children go idle and handles out-of-order parent registration", () => {
    const topo = new SwarmTopologyTracker();

    // Child arrives before parent is registered with its own parent
    topo.registerSession("c1", { parentId: "mid" });
    topo.registerSession("mid", { parentId: "true_root" });
    assert.equal(topo.getSessionContext("c1").rootSessionId, "true_root");
    assert.equal(topo.getSessionContext("mid").rootSessionId, "true_root");

    // Both children go idle
    topo.setSessionStatus("c1", "idle");
    topo.setSessionStatus("mid", "idle");
    assert.equal(topo.hasActiveChildren("true_root"), false);
    assert.equal(topo.getSessionContext("true_root").role, "solo");

    // New burst begins -> waveId increments
    const prevWave = topo.getSessionContext("true_root").waveId;
    topo.registerSession("c2", { parentId: "true_root" });
    const nextWave = topo.getSessionContext("true_root").waveId;
    assert.notEqual(nextWave, prevWave);
    assert.equal(topo.hasActiveChildren("true_root"), true);

    topo.removeSession("c2");
    assert.equal(topo.hasActiveChildren("true_root"), false);
  });

  it("rejects non-finite hierarchy limits instead of bypassing caps", () => {
    const topo = new SwarmTopologyTracker();
    topo.registerSession("root_nan");
    const check = topo.checkHierarchyLimits("root_nan", 2, {
      maxHierarchyDepth: Number.NaN,
      maxHierarchyTasks: Number.NaN,
    });
    assert.equal(check.allowed, false);
    assert.equal(check.maxHierarchyDepth, 1);
    assert.equal(check.maxHierarchyTasks, 1);
    assert.equal(
      topo.checkAndReserveHierarchyTasks("root_nan", 2, {
        maxHierarchyDepth: Number.NaN,
        maxHierarchyTasks: Number.NaN,
      }).allowed,
      false,
    );
  });

  it("touchRequest does not resurrect expired entries or touch another session's request", () => {
    const topo = new SwarmTopologyTracker();
    topo.registerSession("root_touch");
    topo.registerSession("child_touch", { parentId: "root_touch" });
    topo.beginRequest("root_touch", "r_expired", 500, 1000);
    topo.beginRequest("child_touch", "r_child", 5000, 1000);
    topo.beginRequest("root_touch", "r_long", 10000, 1000);
    assert.equal(topo.getSessionContext("root_touch", { nowMs: 1200 }).batchHint, 3);
    // Expired at t=2000: touch must prune, not extend (child + long remain).
    topo.touchRequest("root_touch", "r_expired", 5000, 2000);
    assert.equal(topo.getSessionContext("root_touch", { nowMs: 2000 }).batchHint, 2);
    // Cross-session end must not remove the child's entry.
    topo.endRequest("root_touch", "r_child", 2000);
    assert.equal(topo.getSessionContext("root_touch", { nowMs: 2000 }).batchHint, 2);
    topo.endRequest("child_touch", "r_child", 2000);
    assert.equal(topo.getSessionContext("root_touch", { nowMs: 2000 }).batchHint, 1);

    // Cross-session touch on a live entry must not extend its expiry.
    const topo2 = new SwarmTopologyTracker();
    topo2.registerSession("root_touch2");
    topo2.registerSession("child_touch2", { parentId: "root_touch2" });
    topo2.beginRequest("child_touch2", "r_a", 5000, 1000);
    topo2.beginRequest("root_touch2", "r_d", 10000, 1000);
    topo2.touchRequest("root_touch2", "r_a", 5000, 2000);
    // At t=6500 r_a has expired (original 6000) but r_d is still live.
    assert.equal(topo2.getSessionContext("root_touch2", { nowMs: 6500 }).batchHint, 1);
  });

  it("prunes stale in-flight requests and computes adaptive tool-loop pinTtlS", () => {
    const topo = new SwarmTopologyTracker();
    topo.registerSession("root_t");

    // Two concurrent in-flight requests at t=1000
    topo.beginRequest("root_t", "r1", 500, 1000);
    topo.beginRequest("root_t", "r2", 5000, 1000);
    let ctx = topo.getSessionContext("root_t", { nowMs: 1200 });
    assert.equal(ctx.isSwarmCohort, true);
    assert.equal(ctx.batchHint, 2);

    // At t=2000, r1 is stale and pruned; r2 remains live
    ctx = topo.getSessionContext("root_t", { nowMs: 2000 });
    assert.equal(ctx.isSwarmCohort, false);
    assert.equal(ctx.batchHint, 1);

    topo.endRequest("root_t", "r2", 2100);
    assert.equal(topo.getSessionContext("root_t", { nowMs: 2100 }).batchHint, 1);

    // Adaptive pinTtlS scales to ceil(2 * recentToolS) and clamps to maxPinTtlS
    assert.equal(
      topo.getSessionContext("root_t", { defaultToolLoopPinTtlS: 15, maxPinTtlS: 60 }).adaptivePinTtlS,
      15,
    );
    topo.recordToolDuration("root_t", 12_200); // 2 * 12.2 = 24.4 -> 25s
    assert.equal(
      topo.getSessionContext("root_t", { defaultToolLoopPinTtlS: 15, maxPinTtlS: 60 }).adaptivePinTtlS,
      25,
    );
    topo.recordToolDuration("root_t", 45_000); // 2 * 45 = 90s -> clamped to 60s
    assert.equal(
      topo.getSessionContext("root_t", { defaultToolLoopPinTtlS: 15, maxPinTtlS: 60 }).adaptivePinTtlS,
      60,
    );
  });
});

describe("hierarchical cache keys", () => {
  it("shares prompt_cache_key across sibling cohort workers with distinct branch keys and isolates solo sessions", () => {
    const a = computeHierarchicalCacheKey({
      projectId: "proj-1",
      rootSessionId: "root-1",
      sessionId: "child-1",
      canonicalPrefix: "SYSTEM+TOOLS",
      isSwarmCohort: true,
    });
    const b = computeHierarchicalCacheKey({
      projectId: "proj-1",
      rootSessionId: "root-1",
      sessionId: "child-2",
      canonicalPrefix: "SYSTEM+TOOLS",
      isSwarmCohort: true,
    });
    assert.match(a.cacheKey, /^ci_v1_[a-f0-9]{8}_[a-f0-9]{8}$/);
    assert.equal(a.cacheKey, b.cacheKey);
    assert.notEqual(a.branchKey, b.branchKey);
    assert.equal(a.branchKey, computeBranchKey("child-1"));

    const solo1 = computeHierarchicalCacheKey({
      projectId: "proj-1",
      rootSessionId: "root-1",
      sessionId: "solo-1",
      canonicalPrefix: "SYSTEM+TOOLS_A",
      isSwarmCohort: false,
    });
    const solo1Changed = computeHierarchicalCacheKey({
      projectId: "proj-1",
      rootSessionId: "root-1",
      sessionId: "solo-1",
      canonicalPrefix: "SYSTEM+TOOLS_B_VOLATILE",
      isSwarmCohort: false,
    });
    const solo2 = computeHierarchicalCacheKey({
      projectId: "proj-1",
      rootSessionId: "root-1",
      sessionId: "solo-2",
      canonicalPrefix: "SYSTEM+TOOLS_A",
      isSwarmCohort: false,
    });
    assert.match(solo1.cacheKey, /^ci_v1_[a-f0-9]{8}_[a-f0-9]{8}$/);
    assert.equal(solo1.cacheKey, solo1Changed.cacheKey);
    assert.notEqual(solo1.cacheKey, solo2.cacheKey);
  });
});

describe("canonical prompt & tool stabilizer", () => {
  it("sorts tool definitions and nested schema keys while preserving enum/required/anyOf order", () => {
    const toolsA = [
      {
        type: "function",
        function: {
          name: "zebra",
          parameters: {
            properties: {
              z: { enum: ["high", "low", "medium"], type: "string" },
              a: { anyOf: [{ type: "number" }, { type: "string" }] },
            },
            required: ["z", "a"],
            type: "object",
          },
        },
      },
      {
        type: "function",
        function: {
          name: "alpha",
          description: "Alpha tool",
          parameters: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } },
        },
      },
    ];
    const toolsB = [
      {
        function: {
          parameters: { properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" },
          description: "Alpha tool",
          name: "alpha",
        },
        type: "function",
      },
      {
        function: {
          parameters: {
            type: "object",
            required: ["z", "a"],
            properties: {
              a: { anyOf: [{ type: "number" }, { type: "string" }] },
              z: { type: "string", enum: ["high", "low", "medium"] },
            },
          },
          name: "zebra",
        },
        type: "function",
      },
    ];

    const canonA = canonicalizeToolDefinitions(toolsA);
    const canonB = canonicalizeToolDefinitions(toolsB);
    assert.equal(JSON.stringify(canonA), JSON.stringify(canonB));

    // Array order preserved
    const zebraParams = (canonA[1] as any).function.parameters;
    assert.deepEqual(zebraParams.required, ["z", "a"]);
    assert.deepEqual(zebraParams.properties.z.enum, ["high", "low", "medium"]);
    assert.deepEqual(zebraParams.properties.a.anyOf, [{ type: "number" }, { type: "string" }]);

    // Payload stabilization produces byte-identical body and prefix hash
    const resA = stabilizeChatCompletionsPayload({
      model: "m",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Task A" },
      ],
      tools: toolsA,
    });
    const resB = stabilizeChatCompletionsPayload({
      model: "m",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Task B" },
      ],
      tools: toolsB,
    });
    assert.equal(resA.mutated, true);
    assert.equal(resA.prefixBoundaryMsg, 0);
    assert.equal(resA.prefixText, resB.prefixText);
    assert.equal(
      computePrefixFingerprint(resA.prefixText).prefixHash,
      computePrefixFingerprint(resB.prefixText).prefixHash,
    );

    // Second pass is a no-op (mutated === false)
    const resAgain = stabilizeChatCompletionsPayload(resA.body);
    assert.equal(resAgain.mutated, false);

    // Tool map canonicalization sorts map keys, entry keys, and nested input schemas
    const toolMapA = canonicalizeToolMap({
      z_tool: { description: "Z", input: { properties: { b: { type: "string" }, a: { type: "number" } }, required: ["b", "a"] } },
      a_tool: { description: "A", input: { type: "object" } },
    });
    const toolMapB = canonicalizeToolMap({
      a_tool: { input: { type: "object" }, description: "A" },
      z_tool: { input: { required: ["b", "a"], properties: { a: { type: "number" }, b: { type: "string" } } }, description: "Z" },
    });
    assert.deepEqual(Object.keys(toolMapA), ["a_tool", "z_tool"]);
    assert.equal(JSON.stringify(toolMapA), JSON.stringify(toolMapB));
    assert.deepEqual(Object.keys((toolMapA.z_tool.input as any).properties), ["a", "b"]);
    assert.deepEqual((toolMapA.z_tool.input as any).required, ["b", "a"]);

    // Non-plain objects pass through safely
    const d = new Date(0);
    assert.equal(canonicalizeJsonValue(d), d);
  });

  it("stable-partitions volatile system parts after static parts without mutating text", () => {
    const parts = [
      { text: "clock-1", metadata: { volatile: true } },
      { text: "static-1", metadata: { source: "base" } },
      { text: "clock-2", metadata: { volatile: true } },
      { text: "static-2", metadata: { source: "guidance" } },
    ];
    const { ordered, staticCount } = partitionSystemParts(parts);
    assert.equal(staticCount, 2);
    assert.deepEqual(
      ordered.map((p) => p.text),
      ["static-1", "static-2", "clock-1", "clock-2"],
    );
  });

  it("resolveConfig defaults stabilizePrompt to true and supports opt-out", () => {
    assert.equal(resolveConfig({}, {}).stabilizePrompt, true);
    assert.equal(resolveConfig({ stabilizePrompt: false }, {}).stabilizePrompt, false);
  });
});

describe("barrier p95 and straggler telemetry", () => {
  it("computes nearest-rank barrier p95 and average straggler ratio and formats receipt", () => {
    const tracker = new TelemetryTracker();
    for (let i = 1; i <= 20; i += 1) {
      tracker.recordWaveBarrier(i * 100, i % 2 === 0 ? 1.5 : 1.0);
    }
    const snap = tracker.snapshot();
    // ceil(0.95 * 20) - 1 = 18 -> 19th element = 1900ms
    assert.equal(snap.barrierP95Ms, 1900);
    assert.equal(snap.avgStragglerRatio, 1.25);

    const receipt = tracker.formatMarkdownReceipt();
    assert.match(receipt, /barrier:.*p95 1900 ms.*avg straggler 1\.25x/);
    assert.equal(/CheepInfra|CHEEPINFRA/.test(receipt), false);
  });
});

describe("hierarchy limits & byte-identical shared context inheritance", () => {
  it("computes cycle-safe depth, enforces depth/task budgets, and preserves leading prefix bytes", () => {
    const tracker = new SwarmTopologyTracker();
    tracker.registerSession("root");
    tracker.registerSession("child_1", { parentId: "root", agent: "cheepinfra" });
    tracker.registerSession("grandchild_1", { parentId: "child_1", agent: "worker" });

    assert.equal(tracker.getSessionDepth("root"), 0);
    assert.equal(tracker.getSessionDepth("child_1"), 1);
    assert.equal(tracker.getSessionDepth("grandchild_1"), 2);
    assert.equal(tracker.getSessionContext("grandchild_1").depth, 2);

    // Depth limits: default maxHierarchyDepth=2 allows spawning from root (0->1) and child (1->2), blocks grandchild (2->3)
    const allowRoot = tracker.checkHierarchyLimits("root", 4, {
      maxHierarchyDepth: 2,
      maxHierarchyTasks: 10,
    });
    assert.equal(allowRoot.allowed, true);
    assert.equal(allowRoot.spawnDepth, 1);

    const allowChild = tracker.checkHierarchyLimits("child_1", 6, {
      maxHierarchyDepth: 2,
      maxHierarchyTasks: 10,
    });
    assert.equal(allowChild.allowed, true);
    assert.equal(allowChild.spawnDepth, 2);

    const denyGrandchild = tracker.checkHierarchyLimits("grandchild_1", 1, {
      maxHierarchyDepth: 2,
      maxHierarchyTasks: 10,
    });
    assert.equal(denyGrandchild.allowed, false);
    assert.match(denyGrandchild.reason ?? "", /depth/i);

    // Cumulative per-root task cap
    assert.equal(tracker.reserveHierarchyTasks("root", 6), 6);
    const denyTasks = tracker.checkHierarchyLimits("child_1", 5, {
      maxHierarchyDepth: 2,
      maxHierarchyTasks: 10,
    });
    assert.equal(denyTasks.allowed, false);
    assert.match(denyTasks.reason ?? "", /task/i);

    // Byte-identical shared context inheritance without duplicating prefix
    const rootPrefix = "CANONICAL_REPO_INDEX_V1";
    tracker.setSessionSharedContext("root", rootPrefix);
    assert.equal(tracker.getInheritedSharedContext("grandchild_1"), rootPrefix);

    const inheritedEmpty = tracker.resolveInheritedSharedContext("child_1", undefined, true);
    assert.equal(inheritedEmpty.inherited, true);
    assert.equal(inheritedEmpty.sharedContext, rootPrefix);

    const inheritedPrepended = tracker.resolveInheritedSharedContext("child_1", "Child scope details", true);
    assert.equal(inheritedPrepended.inherited, true);
    assert.equal(inheritedPrepended.sharedContext, `${rootPrefix}\n\nChild scope details`);
    assert.ok(inheritedPrepended.sharedContext!.startsWith(rootPrefix));

    const alreadyPrefixed = tracker.resolveInheritedSharedContext(
      "child_1",
      `${rootPrefix}\n\nAlready there`,
      true,
    );
    assert.equal(alreadyPrefixed.inherited, true);
    assert.equal(alreadyPrefixed.sharedContext, `${rootPrefix}\n\nAlready there`);

    const optOut = tracker.resolveInheritedSharedContext("child_1", "Isolated context", false);
    assert.equal(optOut.inherited, false);
    assert.equal(optOut.sharedContext, "Isolated context");

    // Cleanup removes stored context
    tracker.removeSession("root");
    assert.equal(tracker.getInheritedSharedContext("root"), undefined);
  });
});
