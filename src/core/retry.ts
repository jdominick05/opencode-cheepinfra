import type { NormalizedModel } from "./types.js";

export function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  maxDelayMs: number,
  nowMs: number = Date.now(),
): number | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;

  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
    return Math.min(maxDelayMs, Math.max(0, Math.ceil(numericSeconds * 1000)));
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.min(maxDelayMs, Math.max(0, parsedDateMs - nowMs));
  }

  return undefined;
}

export function computeJitteredBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt)));
  const jitterFactor = 0.5 + Math.random() * 0.5;
  return Math.max(1, Math.round(exp * jitterFactor));
}

export function stepDownWaveSize(
  currentWaveSize: number,
  modelMeta?: NormalizedModel,
  opts?: { avoidDeadZoneBuckets?: readonly number[] },
): number {
  if (currentWaveSize <= 1) return 1;
  const buckets = modelMeta?.swarm.optimalBatchSizes ?? [];
  const deadZoneActive = buckets.some((b) => b >= 4) || currentWaveSize >= 4;
  const deadZoneList = deadZoneActive ? (opts?.avoidDeadZoneBuckets ?? [2]) : [];
  const deadZones = new Set(
    deadZoneList.filter((b) => Number.isFinite(b) && b >= 2).map((b) => Math.floor(b)),
  );
  const lowerBuckets = buckets.filter(
    (b) => b >= 1 && b < currentWaveSize && !deadZones.has(b),
  );
  if (lowerBuckets.length > 0) {
    return lowerBuckets[lowerBuckets.length - 1];
  }
  const halved = Math.max(1, Math.floor(currentWaveSize / 2));
  if (deadZones.has(halved)) {
    return 1;
  }
  return halved;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function linkAbortSignals(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage: string = "Request timed out",
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(timeoutMessage, "TimeoutError"));
  }, timeoutMs);
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") {
    return true;
  }
  return false;
}
