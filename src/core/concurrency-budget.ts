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

export interface ConcurrencyAcquireOptions {
  priority?: number;
  role?: SwarmRole;
  swarmSize?: number;
  swarmRemaining?: number;
  sessionId?: string;
  swarmId?: string;
  signal?: AbortSignal;
  leaseTimeoutMs?: number;
}

export interface ConcurrencyLease {
  readonly priority: number;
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
}

interface WaiterEntry {
  priority: number;
  seq: number;
  enqueuedAtMs: number;
  leaseTimeoutMs?: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (lease: ConcurrencyLease) => void;
  reject: (err: unknown) => void;
}

function createAbortError(signal?: AbortSignal): DOMException {
  const reason = signal?.reason;
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim()
        ? reason.trim()
        : "Aborted while waiting for concurrency slot";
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

/**
 * Priority-ordered async semaphore enforcing a global active sequence cap (`B`)
 * across single-shot swarms, multi-turn waves, and native session streams.
 *
 * Releases are idempotent and support optional unref'd safety lease timeouts
 * so leaked or crashed streams can never permanently deadlock the budget.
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
  private readonly waiters: WaiterEntry[] = [];
  private readonly activeLeaseTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(maxActiveSequences: number = 8) {
    this.maxActive = Math.max(1, Math.floor(Number.isFinite(maxActiveSequences) ? maxActiveSequences : 8));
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

  private createLease(priority: number, waitedMs: number, leaseTimeoutMs?: number): ConcurrencyLease {
    const acquiredAtMs = Date.now();
    this.currentActive += 1;
    this.totalAcquires += 1;
    if (this.currentActive > this.peakActive) {
      this.peakActive = this.currentActive;
    }

    let released = false;
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    const defaultTimeoutMs =
      typeof leaseTimeoutMs === "number" && Number.isFinite(leaseTimeoutMs) && leaseTimeoutMs > 0
        ? Math.max(1, Math.floor(leaseTimeoutMs))
        : undefined;

    const clearSafetyTimer = (): void => {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer);
        this.activeLeaseTimers.delete(safetyTimer);
        safetyTimer = undefined;
      }
    };

    const release = (_reason?: ConcurrencyReleaseReason): void => {
      if (released) return;
      released = true;
      clearSafetyTimer();
      this.currentActive = Math.max(0, this.currentActive - 1);
      this.drainWaiters(true);
    };

    const armSafetyTimer = (nextTimeoutMs?: number): void => {
      if (released) return;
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
      priority,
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
  }

  private drainWaiters(fromRelease: boolean): void {
    while (this.currentActive < this.maxActive && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(createAbortError(waiter.signal));
        continue;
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
      waiter.resolve(this.createLease(waiter.priority, waitedMs, waiter.leaseTimeoutMs));
    }
    this.syncLeaseTimerRefs();
  }

  acquire(opts?: ConcurrencyAcquireOptions): Promise<ConcurrencyLease> {
    if (opts?.signal?.aborted) {
      return Promise.reject(createAbortError(opts.signal));
    }

    const priority = computeSequencePriority(opts);
    if (this.currentActive < this.maxActive && this.waiters.length === 0) {
      return Promise.resolve(this.createLease(priority, 0, opts?.leaseTimeoutMs));
    }

    return new Promise<ConcurrencyLease>((resolve, reject) => {
      const entry: WaiterEntry = {
        priority,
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
          reject(createAbortError(opts.signal));
        };
        entry.onAbort = onAbort;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.enqueueWaiter(entry);
    });
  }

  snapshot(): ConcurrencyBudgetSnapshot {
    const avgQueueWaitMs =
      this.waitSamples > 0 ? Math.round((this.totalWaitMs / this.waitSamples) * 10) / 10 : 0;
    return {
      maxActiveSequences: this.maxActive,
      currentActive: this.currentActive,
      currentQueued: this.waiters.length,
      peakActive: this.peakActive,
      totalAcquires: this.totalAcquires,
      slotReclamations: this.slotReclamations,
      avgQueueWaitMs,
      maxQueueWaitMs: this.maxWaitMs,
    };
  }
}
