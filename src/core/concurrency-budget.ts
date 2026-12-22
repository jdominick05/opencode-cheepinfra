import type { SwarmRole } from "./types.js";

export const PRIORITY_VERIFIER = 30;
export const PRIORITY_STRAGGLER = 20;
export const PRIORITY_COORDINATOR = 10;
export const PRIORITY_WORKER = 0;

export type ConcurrencyReleaseReason =
  | "completed"
  | "error"
  | "abort"
  | "retry"
  | "tool_barrier"
  | "timeout"
  | "cleanup";

export type BudgetTransitionType = "acquire" | "enqueue" | "release" | "reclaim" | "abort";

export interface BudgetTransitionEvent {
  type: BudgetTransitionType;
  tsMs: number;
  currentActive: number;
  currentQueued: number;
  leaseId?: number;
  agentId?: string;
  parentAgentId?: string;
  rootSessionId?: string;
  depth?: number;
  sessionId?: string;
  modelId?: string;
  role?: SwarmRole;
  priority?: number;
  waitedMs?: number;
  reason?: ConcurrencyReleaseReason | string;
}

export type BudgetTransitionListener = (event: BudgetTransitionEvent) => void;

export interface ConcurrencyAcquireOptions {
  priority?: number;
  role?: SwarmRole;
  modelId?: string;
  swarmSize?: number;
  swarmRemaining?: number;
  sessionId?: string;
  swarmId?: string;
  agentId?: string;
  parentAgentId?: string;
  rootSessionId?: string;
  depth?: number;
  signal?: AbortSignal;
  leaseTimeoutMs?: number;
}

export interface ConcurrencyLease {
  readonly leaseId: number;
  readonly priority: number;
  readonly modelId?: string;
  readonly acquiredAtMs: number;
  readonly waitedMs: number;
  readonly released: boolean;
  /** Resets the inactivity safety watchdog timer while the lease remains active. */
  touch(nextTimeoutMs?: number): void;
  release(reason?: ConcurrencyReleaseReason): void;
}

export interface ConcurrencyBudgetSnapshot {
  maxActiveSequences: number;
  currentActive: number;
  currentQueued: number;
  peakActive: number;
  totalAcquires: number;
  slotReclamations: number;
  avgQueueWaitMs: number;
  maxQueueWaitMs: number;
  perModelActive: Record<string, number>;
  perModelPeak: Record<string, number>;
  perModelCaps: Record<string, number>;
}

interface WaiterEntry {
  priority: number;
  role?: SwarmRole;
  modelId?: string;
  agentId?: string;
  parentAgentId?: string;
  rootSessionId?: string;
  depth?: number;
  sessionId?: string;
  seq: number;
  enqueuedAtMs: number;
  leaseTimeoutMs?: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (lease: ConcurrencyLease) => void;
  reject: (err: unknown) => void;
}

function createAbortError(signal?: AbortSignal, fallbackMessage?: string): DOMException {
  const reason = signal?.reason;
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : fallbackMessage ?? "Aborted while waiting for concurrency slot";
  return new DOMException(msg, "AbortError");
}

function isNearBarrierStraggler(swarmSize?: number, swarmRemaining?: number): boolean {
  if (
    typeof swarmSize !== "number" ||
    !Number.isFinite(swarmSize) ||
    typeof swarmRemaining !== "number" ||
    !Number.isFinite(swarmRemaining)
  ) {
    return false;
  }
  if (swarmSize < 2 || swarmRemaining < 1) return false;
  const threshold = Math.max(2, Math.floor(0.15 * swarmSize));
  return swarmRemaining <= threshold;
}

/**
 * Computes admission priority for a sequence competing for the global active
 * sequence budget. Higher values are admitted first; equal priorities are FIFO.
 */
export function computeSequencePriority(opts?: {
  priority?: number;
  role?: SwarmRole;
  swarmSize?: number;
  swarmRemaining?: number;
}): number {
  if (typeof opts?.priority === "number" && Number.isFinite(opts.priority)) {
    return opts.priority;
  }
  if (opts?.role === "verifier") {
    return PRIORITY_VERIFIER;
  }
  if (isNearBarrierStraggler(opts?.swarmSize, opts?.swarmRemaining)) {
    return PRIORITY_STRAGGLER;
  }
  if (opts?.role === "coordinator") {
    return PRIORITY_COORDINATOR;
  }
  return PRIORITY_WORKER;
}

function normalizeModelId(modelId?: string): string | undefined {
  if (typeof modelId !== "string") return undefined;
  const trimmed = modelId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Unified priority-ordered async semaphore enforcing one global active sequence
 * cap (`B`) across all models, subject to optional stricter per-model caps.
 *
 * Uses a single priority-sorted waiter queue and checks both global and
 * per-model capacity atomically before admitting any waiter — eliminating
 * two-semaphore slot-holding deadlocks and cross-model head-of-line blocking.
 */
export class GlobalConcurrencyBudget {
  private maxActive: number;
  private currentActive = 0;
  private peakActive = 0;
  private totalAcquires = 0;
  private slotReclamations = 0;
  private totalWaitMs = 0;
  private waitSamples = 0;
  private maxWaitMs = 0;
  private seqCounter = 0;
  private leaseIdCounter = 0;
  private generation = 0;
  private readonly waiters: WaiterEntry[] = [];
  private readonly activeLeaseTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly modelCaps = new Map<string, number>();
  private readonly modelActive = new Map<string, number>();
  private readonly modelPeak = new Map<string, number>();
  private readonly listeners = new Set<BudgetTransitionListener>();

  constructor(maxActiveSequences: number = 8, modelCaps?: Record<string, number>) {
    this.maxActive = Math.max(
      1,
      Math.floor(Number.isFinite(maxActiveSequences) ? maxActiveSequences : 8),
    );
    if (modelCaps) {
      for (const [modelId, cap] of Object.entries(modelCaps)) {
        if (typeof cap === "number" && Number.isFinite(cap) && cap >= 1) {
          this.setModelMaxActiveSequences(modelId, cap);
        }
      }
    }
  }

  subscribe(listener: BudgetTransitionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BudgetTransitionEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observers must never break concurrency scheduling.
      }
    }
  }

  private syncLeaseTimerRefs(): void {
    const hasWaiters = this.waiters.length > 0;
    for (const timer of this.activeLeaseTimers) {
      if (hasWaiters) {
        timer.ref?.();
      } else {
        timer.unref?.();
      }
    }
  }

  getMaxActiveSequences(): number {
    return this.maxActive;
  }

  setMaxActiveSequences(n: number): void {
    if (!Number.isFinite(n)) return;
    this.maxActive = Math.max(1, Math.floor(n));
    this.drainWaiters(false);
  }

  setModelMaxActiveSequences(modelId: string, cap: number): void {
    const id = normalizeModelId(modelId);
    if (!id || !Number.isFinite(cap)) return;
    this.modelCaps.set(id, Math.max(1, Math.floor(cap)));
    this.drainWaiters(false);
  }

  clearModelMaxActiveSequences(modelId?: string): void {
    if (modelId === undefined) {
      this.modelCaps.clear();
    } else {
      const id = normalizeModelId(modelId);
      if (id) this.modelCaps.delete(id);
    }
    this.drainWaiters(false);
  }

  getModelMaxActiveSequences(modelId: string): number | undefined {
    const id = normalizeModelId(modelId);
    return id ? this.modelCaps.get(id) : undefined;
  }

  getEffectiveModelCap(modelId?: string): number {
    const id = normalizeModelId(modelId);
    if (!id) return this.maxActive;
    const modelCap = this.modelCaps.get(id);
    return modelCap !== undefined ? Math.min(this.maxActive, modelCap) : this.maxActive;
  }

  private getModelActive(modelId?: string): number {
    const id = normalizeModelId(modelId);
    if (!id) return 0;
    return this.modelActive.get(id) ?? 0;
  }

  private isEligible(modelId?: string): boolean {
    if (this.currentActive >= this.maxActive) return false;
    if (modelId) {
      return this.getModelActive(modelId) < this.getEffectiveModelCap(modelId);
    }
    return true;
  }

  private createLease(
    priority: number,
    waitedMs: number,
    opts?: {
      modelId?: string;
      role?: SwarmRole;
      agentId?: string;
      parentAgentId?: string;
      rootSessionId?: string;
      depth?: number;
      sessionId?: string;
      leaseTimeoutMs?: number;
      fromRelease?: boolean;
    },
  ): ConcurrencyLease {
    const acquiredAtMs = Date.now();
    const leaseId = ++this.leaseIdCounter;
    const modelId = opts?.modelId;
    const role = opts?.role;
    const lineageFields = {
      ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      ...(opts?.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
      ...(opts?.rootSessionId ? { rootSessionId: opts.rootSessionId } : {}),
      ...(opts?.depth !== undefined ? { depth: opts.depth } : {}),
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    };
    const leaseGen = this.generation;

    this.currentActive += 1;
    this.totalAcquires += 1;
    if (this.currentActive > this.peakActive) {
      this.peakActive = this.currentActive;
    }
    if (modelId) {
      const nextModelActive = (this.modelActive.get(modelId) ?? 0) + 1;
      this.modelActive.set(modelId, nextModelActive);
      const prevPeak = this.modelPeak.get(modelId) ?? 0;
      if (nextModelActive > prevPeak) {
        this.modelPeak.set(modelId, nextModelActive);
      }
    }

    this.emit({
      type: opts?.fromRelease ? "reclaim" : "acquire",
      tsMs: acquiredAtMs,
      currentActive: this.currentActive,
      currentQueued: this.waiters.length,
      leaseId,
      ...lineageFields,
      ...(modelId ? { modelId } : {}),
      ...(role ? { role } : {}),
      priority,
      waitedMs,
    });

    let released = false;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    const defaultTimeoutMs =
      typeof opts?.leaseTimeoutMs === "number" &&
      Number.isFinite(opts.leaseTimeoutMs) &&
      opts.leaseTimeoutMs > 0
        ? Math.max(1, Math.floor(opts.leaseTimeoutMs))
        : undefined;

    const clearSafetyTimer = (): void => {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
        this.activeLeaseTimers.delete(safetyTimer);
        safetyTimer = undefined;
      }
    };

    const release = (reason?: ConcurrencyReleaseReason): void => {
      if (released) return;
      released = true;
      clearSafetyTimer();
      // Ignore late releases from leases issued prior to a reset().
      if (leaseGen !== this.generation) return;

      this.currentActive = Math.max(0, this.currentActive - 1);
      if (modelId) {
        const nextModelActive = Math.max(0, (this.modelActive.get(modelId) ?? 0) - 1);
        if (nextModelActive === 0) {
          this.modelActive.delete(modelId);
        } else {
          this.modelActive.set(modelId, nextModelActive);
        }
      }

      this.emit({
        type: "release",
        tsMs: Date.now(),
        currentActive: this.currentActive,
        currentQueued: this.waiters.length,
        leaseId,
        ...lineageFields,
        ...(modelId ? { modelId } : {}),
        ...(role ? { role } : {}),
        priority,
        ...(reason ? { reason } : {}),
      });

      this.drainWaiters(true);
    };

    const armSafetyTimer = (nextTimeoutMs?: number): void => {
      if (released || leaseGen !== this.generation) return;
      const ms =
        typeof nextTimeoutMs === "number" && Number.isFinite(nextTimeoutMs) && nextTimeoutMs > 0
          ? Math.max(1, Math.floor(nextTimeoutMs))
          : defaultTimeoutMs;
      clearSafetyTimer();
      if (ms === undefined) return;
      safetyTimer = setTimeout(() => {
        release("timeout");
      }, ms);
      this.activeLeaseTimers.add(safetyTimer);
      if (this.waiters.length > 0) {
        safetyTimer.ref?.();
      } else {
        safetyTimer.unref?.();
      }
    };

    armSafetyTimer(defaultTimeoutMs);

    return {
      leaseId,
      priority,
      ...(modelId ? { modelId } : {}),
      acquiredAtMs,
      waitedMs,
      get released() {
        return released;
      },
      touch(nextTimeoutMs?: number) {
        armSafetyTimer(nextTimeoutMs);
      },
      release,
    };
  }

  private enqueueWaiter(entry: WaiterEntry): void {
    let insertIdx = this.waiters.length;
    for (let i = 0; i < this.waiters.length; i += 1) {
      const existing = this.waiters[i];
      if (
        entry.priority > existing.priority ||
        (entry.priority === existing.priority && entry.seq < existing.seq)
      ) {
        insertIdx = i;
        break;
      }
    }
    this.waiters.splice(insertIdx, 0, entry);
    this.syncLeaseTimerRefs();
    this.emit({
      type: "enqueue",
      tsMs: entry.enqueuedAtMs,
      currentActive: this.currentActive,
      currentQueued: this.waiters.length,
      ...(entry.modelId ? { modelId: entry.modelId } : {}),
      ...(entry.role ? { role: entry.role } : {}),
      priority: entry.priority,
    });
  }

  private drainWaiters(fromRelease: boolean): void {
    while (this.currentActive < this.maxActive && this.waiters.length > 0) {
      let admittedIndex = -1;
      for (let i = 0; i < this.waiters.length; i += 1) {
        const candidate = this.waiters[i];
        if (candidate.signal?.aborted) {
          this.waiters.splice(i, 1);
          if (candidate.signal && candidate.onAbort) {
            candidate.signal.removeEventListener("abort", candidate.onAbort);
          }
          this.emit({
            type: "abort",
            tsMs: Date.now(),
            currentActive: this.currentActive,
            currentQueued: this.waiters.length,
            ...(candidate.modelId ? { modelId: candidate.modelId } : {}),
            ...(candidate.role ? { role: candidate.role } : {}),
            priority: candidate.priority,
            reason: "aborted_in_queue",
          });
          candidate.reject(createAbortError(candidate.signal));
          i -= 1;
          continue;
        }
        if (this.isEligible(candidate.modelId)) {
          admittedIndex = i;
          break;
        }
      }

      if (admittedIndex < 0) {
        break;
      }

      const waiter = this.waiters.splice(admittedIndex, 1)[0];
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      const waitedMs = Math.max(0, Date.now() - waiter.enqueuedAtMs);
      this.totalWaitMs += waitedMs;
      this.waitSamples += 1;
      if (waitedMs > this.maxWaitMs) {
        this.maxWaitMs = waitedMs;
      }
      if (fromRelease) {
        this.slotReclamations += 1;
      }
      waiter.resolve(
        this.createLease(waiter.priority, waitedMs, {
          modelId: waiter.modelId,
          role: waiter.role,
          agentId: waiter.agentId,
          parentAgentId: waiter.parentAgentId,
          rootSessionId: waiter.rootSessionId,
          depth: waiter.depth,
          sessionId: waiter.sessionId,
          leaseTimeoutMs: waiter.leaseTimeoutMs,
          fromRelease,
        }),
      );
    }
    this.syncLeaseTimerRefs();
  }

  acquire(opts?: ConcurrencyAcquireOptions): Promise<ConcurrencyLease> {
    if (opts?.signal?.aborted) {
      return Promise.reject(createAbortError(opts.signal));
    }

    const priority = computeSequencePriority(opts);
    const modelId = normalizeModelId(opts?.modelId);
    const role = opts?.role;

    const eligibleQueuedHigherOrEqual = this.waiters.some(
      (w) => !w.signal?.aborted && this.isEligible(w.modelId) && w.priority >= priority,
    );

    if (this.isEligible(modelId) && !eligibleQueuedHigherOrEqual) {
      return Promise.resolve(
        this.createLease(priority, 0, {
          modelId,
          role,
          agentId: opts?.agentId,
          parentAgentId: opts?.parentAgentId,
          rootSessionId: opts?.rootSessionId,
          depth: opts?.depth,
          sessionId: opts?.sessionId,
          leaseTimeoutMs: opts?.leaseTimeoutMs,
          fromRelease: false,
        }),
      );
    }

    return new Promise<ConcurrencyLease>((resolve, reject) => {
      const entry: WaiterEntry = {
        priority,
        ...(role ? { role } : {}),
        ...(modelId ? { modelId } : {}),
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        ...(opts?.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
        ...(opts?.rootSessionId ? { rootSessionId: opts.rootSessionId } : {}),
        ...(opts?.depth !== undefined ? { depth: opts.depth } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        seq: ++this.seqCounter,
        enqueuedAtMs: Date.now(),
        ...(opts?.leaseTimeoutMs !== undefined ? { leaseTimeoutMs: opts.leaseTimeoutMs } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        resolve,
        reject,
      };

      if (opts?.signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          opts.signal?.removeEventListener("abort", onAbort);
          this.syncLeaseTimerRefs();
          this.emit({
            type: "abort",
            tsMs: Date.now(),
            currentActive: this.currentActive,
            currentQueued: this.waiters.length,
            ...(entry.modelId ? { modelId: entry.modelId } : {}),
            ...(entry.role ? { role: entry.role } : {}),
            priority: entry.priority,
            reason: "aborted_in_queue",
          });
          reject(createAbortError(opts.signal));
        };
        entry.onAbort = onAbort;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.enqueueWaiter(entry);
    });
  }

  /**
   * Resets all runtime counters, per-model active/peak tracking, and safety
   * timers cleanly between experiment runs. Any dangling queued waiters are
   * aborted cleanly. Configured global and per-model caps are preserved.
   */
  reset(): void {
    this.generation += 1;
    for (const timer of this.activeLeaseTimers) {
      clearTimeout(timer);
    }
    this.activeLeaseTimers.clear();

    const dangling = this.waiters.splice(0);
    this.currentActive = 0;
    this.peakActive = 0;
    this.totalAcquires = 0;
    this.slotReclamations = 0;
    this.totalWaitMs = 0;
    this.waitSamples = 0;
    this.maxWaitMs = 0;
    this.seqCounter = 0;
    this.leaseIdCounter = 0;
    this.modelActive.clear();
    this.modelPeak.clear();

    for (const waiter of dangling) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      this.emit({
        type: "abort",
        tsMs: Date.now(),
        currentActive: 0,
        currentQueued: 0,
        ...(waiter.modelId ? { modelId: waiter.modelId } : {}),
        ...(waiter.role ? { role: waiter.role } : {}),
        priority: waiter.priority,
        reason: "budget_reset",
      });
      waiter.reject(createAbortError(undefined, "Concurrency budget reset"));
    }
  }

  snapshot(): ConcurrencyBudgetSnapshot {
    const avgQueueWaitMs =
      this.waitSamples > 0 ? Math.round((this.totalWaitMs / this.waitSamples) * 10) / 10 : 0;
    const perModelActive: Record<string, number> = {};
    for (const [k, v] of this.modelActive.entries()) {
      perModelActive[k] = v;
    }
    const perModelPeak: Record<string, number> = {};
    for (const [k, v] of this.modelPeak.entries()) {
      perModelPeak[k] = v;
    }
    const perModelCaps: Record<string, number> = {};
    for (const [k, v] of this.modelCaps.entries()) {
      perModelCaps[k] = v;
    }
    return {
      maxActiveSequences: this.maxActive,
      currentActive: this.currentActive,
      currentQueued: this.waiters.length,
      peakActive: this.peakActive,
      totalAcquires: this.totalAcquires,
      slotReclamations: this.slotReclamations,
      avgQueueWaitMs,
      maxQueueWaitMs: this.maxWaitMs,
      perModelActive,
      perModelPeak,
      perModelCaps,
    };
  }
}
