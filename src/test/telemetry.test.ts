import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GlobalConcurrencyBudget,
  TelemetryTracker,
  extractUsage,
  parseSseDataLine,
} from "../core/index.js";

describe("research telemetry & 3-way treatment separation", () => {
  it("promotes topologyTreatment cleanly: single_agent -> flat_swarm -> hierarchical_delegation", () => {
    const t = new TelemetryTracker();
    const budget = new GlobalConcurrencyBudget(8);
    t.attachConcurrencyBudget(budget);

    assert.equal(t.snapshot().topologyTreatment, "single_agent");
    assert.equal(t.snapshot().maxHierarchyDepthObserved, 0);

    // Plain root-level provider alternation (frontier + solo cheepinfra, zero swarms/children) stays single_agent
    t.recordUsage({ promptTokens: 500, cachedTokens: 100, completionTokens: 50 });
    t.recordFrontierUsage({ promptTokens: 400, cachedTokens: 0, completionTokens: 40 });
    assert.equal(t.snapshot().topologyTreatment, "single_agent");

    // Flat swarm (depth 1) promotes to flat_swarm even after frontier usage
    t.recordSwarmRun({
      runId: "run_flat",
      executionPath: "runParallelSwarm",
      model: "model-a",
      batchSize: 4,
      requestedConcurrency: 4,
      peakSimultaneousAgents: 4,
      cacheKey: "ci_v1_flat",
      durationMs: 1000,
      totalPromptTokens: 4000,
      totalCachedTokens: 3000,
      totalCompletionTokens: 400,
      aggTokPerSec: 400,
      hierarchyDepth: 1,
      effectivePromptTokPerSec: 4000,
      firstWaveCacheHitPct: 75,
      firstWaveTheoreticalMaxCachePct: 75,
      firstWaveCacheEfficiencyPct: 100,
      escalations: [
        {
          needed: true,
          reason: "API choice",
          blockingDecision: "REST vs RPC",
          options: ["REST", "RPC"],
        },
      ],
      escalationNeeded: true,
      verification: {
        status: "accepted",
        passed: true,
        checks: [{ name: "test", passed: true, durationMs: 10, summary: "ok" }],
        durationMs: 15,
      },
      results: [
        {
          id: "w1",
          title: "W1",
          status: "ok",
          content: "ok",
          reasoning: "",
          ttftMs: 10,
          durationMs: 100,
          promptTokens: 1000,
          cachedTokens: 750,
          completionTokens: 100,
          tokPerSec: 1000,
        },
      ],
    });

    const flatSnap = t.snapshot();
    assert.equal(flatSnap.topologyTreatment, "flat_swarm");
    assert.equal(flatSnap.maxHierarchyDepthObserved, 1);
    assert.equal(flatSnap.escalations, 1);
    assert.deepEqual(flatSnap.verification, {
      runs: 1,
      accepted: 1,
      rejected: 0,
      passRate: 100,
    });
    assert.equal(flatSnap.prefixAmortization.lastEffectivePromptTokPerSec, 4000);
    assert.equal(flatSnap.prefixAmortization.lastFirstWaveCacheEfficiencyPct, 100);

    // Explicit frontier -> child delegation (or depth >= 2) promotes to hierarchical_delegation
    t.recordFrontierUsage({ promptTokens: 1100, cachedTokens: 500, completionTokens: 60 });
    t.recordFrontierChildDelegation();
    t.recordVerification({
      status: "rejected",
      passed: false,
      checks: [{ name: "lint", passed: false, durationMs: 5, summary: "fail" }],
      durationMs: 10,
    });

    const hierSnap = t.snapshot();
    assert.equal(hierSnap.topologyTreatment, "hierarchical_delegation");
    assert.equal(hierSnap.frontierTokens.requests, 2);
    assert.equal(hierSnap.frontierTokens.promptTokens, 1500);
    assert.equal(hierSnap.frontierTokens.cachedPromptTokens, 500);
    assert.equal(hierSnap.frontierTokens.completionTokens, 100);
    assert.equal(hierSnap.verification.runs, 2);
    assert.equal(hierSnap.verification.accepted, 1);
    assert.equal(hierSnap.verification.rejected, 1);
    assert.equal(hierSnap.verification.passRate, 50);

    // delegated total = (500+50) + (1000+100) = 1650; frontier total = 1600
    assert.equal(hierSnap.delegatedTokenSharePct, 50.8);

    const receipt = t.formatMarkdownReceipt();
    assert.match(receipt, /topology treatment:\*\* `hierarchical_delegation`/);
    assert.match(receipt, /global budget:/);
    assert.match(receipt, /prefix amortization:/);
    assert.match(receipt, /frontier vs delegated:/);
    assert.match(receipt, /escalations:\*\* 1/);
    assert.match(receipt, /verification:\*\* 1\/2 accepted \(50%\)/);
  });

  it("extracts both OpenAI and Anthropic usage shapes including cache_read_input_tokens", () => {
    const oai = extractUsage({
      prompt_tokens: 1200,
      completion_tokens: 300,
      prompt_tokens_details: { cached_tokens: 900 },
    });
    assert.deepEqual(oai, { promptTokens: 1200, completionTokens: 300, cachedTokens: 900 });

    const anthropic = extractUsage({
      input_tokens: 800,
      cache_read_input_tokens: 600,
      output_tokens: 120,
    });
    assert.deepEqual(anthropic, { promptTokens: 800, cachedTokens: 600, completionTokens: 120 });

    const msgStartEvt = parseSseDataLine(
      `data: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 2000,
            cache_read_input_tokens: 1500,
            output_tokens: 0,
          },
        },
      })}`,
    );
    assert.deepEqual(msgStartEvt?.usage, {
      promptTokens: 2000,
      cachedTokens: 1500,
      completionTokens: 0,
    });
  });

  it("reads live globalBudget values from attached GlobalConcurrencyBudget", async () => {
    const t = new TelemetryTracker();
    const budget = new GlobalConcurrencyBudget(2);
    t.attachConcurrencyBudget(budget);

    const l1 = await budget.acquire({ role: "worker" });
    const l2 = await budget.acquire({ role: "worker" });
    assert.equal(t.snapshot().globalBudget.currentActive, 2);
    assert.equal(t.snapshot().globalBudget.maxActiveSequences, 2);
    l1.release("completed");
    l2.release("completed");
    assert.equal(t.snapshot().globalBudget.currentActive, 0);
    assert.equal(t.snapshot().globalBudget.peakActive, 2);
  });
});
