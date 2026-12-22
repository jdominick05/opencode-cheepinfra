import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeIsolatedCacheKey, deduplicateTasks } from "../core/index.js";

describe("cache-key & workload equivalence", () => {
  it("deduplicateTasks preserves 100% of valid tasks when no limit is provided", () => {
    const input = Array.from({ length: 100 }, (_, i) => ({
      id: i % 2 === 0 ? "dup" : `t_${i}`,
      title: `Task ${i}`,
      prompt: `Prompt ${i}`,
    }));
    const out = deduplicateTasks(input);
    assert.equal(out.length, 100);
    assert.equal(new Set(out.map((t) => t.id)).size, 100);
  });

  it("deduplicateTasks throws explicitly when strictLimit is enabled and exceeded", () => {
    const input = Array.from({ length: 5 }, (_, i) => ({
      id: `t${i}`,
      title: `T${i}`,
      prompt: `P${i}`,
    }));
    assert.throws(
      () => deduplicateTasks(input, { maxTotalTasks: 4, strictLimit: true }),
      /Submitted task count \(5\) exceeds configured task limit \(4\)/,
    );
  });

  it("computeIsolatedCacheKey produces distinct keys per worker/turn/attempt", () => {
    const k1 = computeIsolatedCacheKey({ experimentId: "e1", runId: "r1", workerId: "w1", turn: 1 });
    const k2 = computeIsolatedCacheKey({ experimentId: "e1", runId: "r1", workerId: "w2", turn: 1 });
    const k3 = computeIsolatedCacheKey({ experimentId: "e1", runId: "r1", workerId: "w1", turn: 2 });
    assert.match(k1, /^ci_iso_[a-f0-9]{16}$/);
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);
  });
});
