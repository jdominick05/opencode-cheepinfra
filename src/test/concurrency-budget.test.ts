import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GlobalConcurrencyBudget,
  PRIORITY_COORDINATOR,
  PRIORITY_STRAGGLER,
  PRIORITY_VERIFIER,
  PRIORITY_WORKER,
  computeSequencePriority,
} from "../core/index.js";

describe("GlobalConcurrencyBudget", () => {
  it("computes priority tiers correctly (verifier > straggler > coordinator > worker/solo)", () => {
    assert.equal(computeSequencePriority({ role: "verifier" }), PRIORITY_VERIFIER);
    assert.equal(
      computeSequencePriority({ role: "worker", swarmSize: 16, swarmRemaining: 2 }),
      PRIORITY_STRAGGLER,
    );
    assert.equal(
      computeSequencePriority({ role: "worker", swarmSize: 8, swarmRemaining: 2 }),
      PRIORITY_STRAGGLER,
    );
    assert.equal(
      computeSequencePriority({ role: "worker", swarmSize: 20, swarmRemaining: 3 }),
      PRIORITY_STRAGGLER,
    );
    assert.equal(
      computeSequencePriority({ role: "worker", swarmSize: 20, swarmRemaining: 4 }),
      PRIORITY_WORKER,
    );
    assert.equal(computeSequencePriority({ role: "coordinator" }), PRIORITY_COORDINATOR);
    assert.equal(computeSequencePriority({ role: "worker" }), PRIORITY_WORKER);
    assert.equal(computeSequencePriority({ role: "solo" }), PRIORITY_WORKER);
    assert.equal(computeSequencePriority({ priority: 99, role: "worker" }), 99);
    assert.ok(PRIORITY_VERIFIER > PRIORITY_STRAGGLER);
    assert.ok(PRIORITY_STRAGGLER > PRIORITY_COORDINATOR);
    assert.ok(PRIORITY_COORDINATOR > PRIORITY_WORKER);
  });

  it("enforces strict B=8 cap across 16 concurrent acquires and tracks slot reclamations", async () => {
    const budget = new GlobalConcurrencyBudget(8);
    let activeNow = 0;
    let maxObservedActive = 0;

    await Promise.all(
      Array.from({ length: 16 }, async () => {
        const lease = await budget.acquire({ role: "worker" });
        activeNow += 1;
        if (activeNow > maxObservedActive) maxObservedActive = activeNow;
        await new Promise((r) => setTimeout(r, 15));
        activeNow -= 1;
        lease.release("completed");
        // Idempotent second release must be a no-op.
        lease.release("completed");
      }),
    );

    assert.equal(maxObservedActive, 8);
    const snap = budget.snapshot();
    assert.equal(snap.maxActiveSequences, 8);
    assert.equal(snap.currentActive, 0);
    assert.equal(snap.currentQueued, 0);
    assert.equal(snap.peakActive, 8);
    assert.equal(snap.totalAcquires, 16);
    assert.equal(snap.slotReclamations, 8);
    assert.ok(snap.avgQueueWaitMs >= 0);
    assert.ok(snap.maxQueueWaitMs >= snap.avgQueueWaitMs);
  });

  it("admits queued waiters in priority order (verifier > straggler > coordinator > worker) with FIFO ties", async () => {
    const budget = new GlobalConcurrencyBudget(1);
    const holder = await budget.acquire({ role: "worker" });

    const order: string[] = [];
    const waitAndRecord = (label: string, opts: Parameters<GlobalConcurrencyBudget["acquire"]>[0]) =>
      budget.acquire(opts).then((lease) => {
        order.push(label);
        lease.release("completed");
      });

    const p1 = waitAndRecord("worker-1", { role: "worker" });
    const p2 = waitAndRecord("coordinator-1", { role: "coordinator" });
    const p3 = waitAndRecord("worker-2", { role: "worker" });
    const p4 = waitAndRecord("straggler-1", { role: "worker", swarmSize: 8, swarmRemaining: 1 });
    const p5 = waitAndRecord("verifier-1", { role: "verifier" });
    const p6 = waitAndRecord("verifier-2", { role: "verifier" });

    assert.equal(budget.snapshot().currentQueued, 6);
    holder.release("completed");
    await Promise.all([p1, p2, p3, p4, p5, p6]);

    assert.deepEqual(order, [
      "verifier-1",
      "verifier-2",
      "straggler-1",
      "coordinator-1",
      "worker-1",
      "worker-2",
    ]);
  });

  it("cancels aborted queued waiters cleanly without leaking slots", async () => {
    const budget = new GlobalConcurrencyBudget(1);
    const holder = await budget.acquire({ role: "worker" });
    const ac = new AbortController();

    const abortedPromise = budget.acquire({ role: "worker", signal: ac.signal });
    const nextPromise = budget.acquire({ role: "worker" });

    assert.equal(budget.snapshot().currentQueued, 2);
    ac.abort(new DOMException("cancelled", "AbortError"));

    await assert.rejects(abortedPromise, (err: unknown) => err instanceof Error && err.name === "AbortError");
    assert.equal(budget.snapshot().currentQueued, 1);

    holder.release("completed");
    const nextLease = await nextPromise;
    assert.equal(budget.snapshot().currentActive, 1);
    nextLease.release("completed");
    assert.equal(budget.snapshot().currentActive, 0);
  });

  it("rejects immediately when AbortSignal is already aborted", async () => {
    const budget = new GlobalConcurrencyBudget(4);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      budget.acquire({ signal: ac.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(budget.snapshot().totalAcquires, 0);
  });

  it("auto-releases leaked leases via safety timeout and keeps event loop alive while waiters queue", async () => {
    const budget = new GlobalConcurrencyBudget(1);
    const leaked = await budget.acquire({ role: "worker", leaseTimeoutMs: 25 });
    let woke = false;
    const waiterPromise = budget.acquire({ role: "verifier" }).then((lease) => {
      woke = true;
      return lease;
    });

    const next = await waiterPromise;
    assert.equal(woke, true);
    assert.equal(leaked.released, true);
    assert.equal(budget.snapshot().slotReclamations, 1);
    next.release("completed");
    assert.equal(budget.snapshot().currentActive, 0);
  });

  it("resets the inactivity safety watchdog on lease.touch() so active leases keep their slot past leaseTimeoutMs", async () => {
    const budget = new GlobalConcurrencyBudget(1);
    const active = await budget.acquire({ role: "worker", leaseTimeoutMs: 40 });
    let waiterAdmitted = false;
    const waiterPromise = budget.acquire({ role: "worker" }).then((lease) => {
      waiterAdmitted = true;
      return lease;
    });

    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      active.touch();
      assert.equal(active.released, false);
      assert.equal(waiterAdmitted, false);
    }

    active.release("completed");
    const next = await waiterPromise;
    assert.equal(waiterAdmitted, true);
    assert.equal(budget.snapshot().slotReclamations, 1);
    next.release("completed");
    assert.equal(budget.snapshot().currentActive, 0);
  });

  it("wakes queued waiters when setMaxActiveSequences increases capacity", async () => {
    const budget = new GlobalConcurrencyBudget(1);
    const l1 = await budget.acquire({ role: "worker" });
    const p2 = budget.acquire({ role: "worker" });
    assert.equal(budget.snapshot().currentQueued, 1);

    budget.setMaxActiveSequences(2);
    const l2 = await p2;
    assert.equal(budget.snapshot().currentActive, 2);
    l1.release("completed");
    l2.release("completed");
    assert.equal(budget.snapshot().currentActive, 0);
  });

  it("emits timestamped transition events and resets cleanly ignoring stale releases", async () => {
    const events: string[] = [];
    const budget = new GlobalConcurrencyBudget(2, { "m-strict": 1 });
    const unsub = budget.subscribe((evt) => {
      events.push(evt.type);
    });
    const stale = await budget.acquire({ modelId: "m-strict", role: "worker" });
    const queuedPromise = budget.acquire({ modelId: "m-strict", role: "worker" });
    assert.equal(budget.snapshot().currentQueued, 1);
    assert.equal(budget.getEffectiveModelCap("m-strict"), 1);

    budget.reset();
    await assert.rejects(queuedPromise, /reset/i);
    // Late release from pre-reset lease must be ignored safely
    stale.release("completed");
    unsub();

    const snap = budget.snapshot();
    assert.equal(snap.currentActive, 0);
    assert.equal(snap.currentQueued, 0);
    assert.equal(snap.totalAcquires, 0);
    assert.equal(events.includes("acquire"), true);
    assert.equal(events.includes("enqueue"), true);
    assert.equal(events.includes("abort"), true);
  });
});
