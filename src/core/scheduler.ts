import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AutoBatchObservation, AutoBatchRecommendation } from "./auto-batch.js";
import {
  computeBranchKey,
  computeCanonicalMessagesPrefixFingerprint,
  computeHierarchicalCacheKey,
  computeIsolatedCacheKey,
  createRunId,
  deduplicateTasks,
} from "./cache-key.js";
import type {
  ConcurrencyLease,
  ConcurrencyReleaseReason,
  GlobalConcurrencyBudget,
} from "./concurrency-budget.js";
import {
  formatTenantScopedProjectId,
  isValidReasoningEffort,
  type ExperimentConfigSnapshot,
  type ExperimentFallbackEvent,
  type UnsupportedControlNotice,
} from "./experiment.js";
import { computePrefixAmortization, extractSwarmEscalations } from "./hierarchy.js";
import type { ResearchTelemetryRecorder } from "./research-telemetry.js";
import {
  LIVE_PROGRESS_TICK_MS,
  buildLiveSwarmSnapshot,
  createLiveAutoBatchTracker,
  createLiveWorkerTrackers,
  resetLiveWorkerForRetry,
  transitionLiveWorker,
} from "./live-snapshot.js";
import {
  buildSwarmRequestHeaders,
  clampPinTtlS,
  computePrefixFingerprint,
  createSwarmId,
  mergeSwarmStreamMeta,
  parseCheepInfraStreamMeta,
  parseSwarmResponseHeaders,
} from "./protocol.js";
import {
  asRecord,
  computeJitteredBackoffMs,
  isAbortError,
  linkAbortSignals,
  parseRetryAfterMs,
  sleep,
  stepDownWaveSize,
} from "./retry.js";
import {
  SseStreamInspector,
  ToolCallAccumulator,
  extractMessageToolCalls,
  extractUsage,
  hasFirstTokenPayload,
} from "./sse.js";
import { canonicalizeToolDefinitions } from "./stabilizer.js";
import { TelemetryTracker, computeUsageCostBreakdown } from "./telemetry.js";
import type {
  CacheStatus,
  ChatMessage,
  ChatToolDefinition,
  CheepInfraPluginConfig,
  CheepInfraStreamMeta,
  ModelLoadStatus,
  NormalizedModel,
  PrefixBarrierMode,
  SwarmToolExecutor,
  SwarmWaveRunOptions,
  SwarmWaveRunResult,
  SwarmWaveTurnSummary,
  SwarmWaveWorkerResult,
} from "./types.js";
import {
  checkWorkerToolPermission,
  normalizeScopedRelPath,
  validateWorkerOwnershipPolicies,
  type WorkerOwnershipPolicy,
} from "./worker-roles.js";
import type { ChatToolCall } from "./sse.js";

const execFileAsync = promisify(execFile);

const RETRYABLE_HTTP_STATUSES = new Set<number>([429, 502, 503, 504]);
const DEFAULT_MAX_TURNS = 6;
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

function extractToolTargetPath(args: unknown, worktreePath?: string): string | undefined {
  const rec = asRecord(args);
  const raw =
    rec.path ?? rec.filePath ?? rec.file_path ?? rec.file ?? rec.target;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (worktreePath && path.isAbsolute(trimmed)) {
    return normalizeScopedRelPath(path.relative(worktreePath, trimmed));
  }
  return normalizeScopedRelPath(trimmed);
}

async function listGitDirtyFilesStrict(
  worktreePath: string,
): Promise<{ ok: true; files: string[] } | { ok: false; error: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain", "-uall"], {
      cwd: worktreePath,
      maxBuffer: 1024 * 1024,
    });
    const out: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      let filePart = line.slice(3).trim();
      const renameIdx = filePart.indexOf(" -> ");
      if (renameIdx >= 0) {
        filePart = filePart.slice(renameIdx + 4).trim();
      }
      if (filePart.startsWith('"') && filePart.endsWith('"')) {
        filePart = filePart.slice(1, -1);
      }
      const norm = normalizeScopedRelPath(filePart);
      if (norm) out.push(norm);
    }
    return { ok: true, files: [...new Set(out)] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function isSafeRelativeWorktreePath(
  worktreePath: string,
  rawRelPath: string,
): { safe: true; relPath: string; absPath: string } | { safe: false; reason: string } {
  const relPath = normalizeScopedRelPath(rawRelPath);
  if (!relPath) {
    return { safe: false, reason: "empty path" };
  }
  if (relPath.startsWith("-")) {
    return { safe: false, reason: `flag-like path rejected: "${relPath}"` };
  }
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    return { safe: false, reason: `absolute path rejected: "${relPath}"` };
  }
  if (relPath.split("/").some((seg) => seg === "..")) {
    return { safe: false, reason: `parent traversal rejected: "${relPath}"` };
  }
  const rootResolved = path.resolve(worktreePath);
  const absPath = path.resolve(rootResolved, relPath);
  const relCheck = path.relative(rootResolved, absPath);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { safe: false, reason: `path escapes worktree root: "${relPath}"` };
  }
  return { safe: true, relPath, absPath };
}

/**
 * Reverts ONLY the explicitly unauthorized files inside `worktreePath`.
 * Tracked files are restored with `git checkout HEAD -- <relPath>`; untracked
 * files are removed with `rm(..., { recursive: true, force: true })`.
 * Any validation or revert errors are collected and returned (never swallowed).
 */
export async function revertUnauthorizedFiles(
  worktreePath: string,
  unauthorizedFiles: readonly string[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const rawFile of unauthorizedFiles) {
    const check = isSafeRelativeWorktreePath(worktreePath, rawFile);
    if (!check.safe) {
      errors.push(`unsafe path "${rawFile}": ${check.reason}`);
      continue;
    }
    let isTracked = false;
    try {
      await execFileAsync("git", ["ls-files", "--error-unmatch", "--", check.relPath], {
        cwd: worktreePath,
      });
      isTracked = true;
    } catch {
      isTracked = false;
    }

    if (isTracked) {
      try {
        await execFileAsync("git", ["checkout", "HEAD", "--", check.relPath], {
          cwd: worktreePath,
        });
      } catch (err) {
        errors.push(
          `failed to restore tracked "${check.relPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      try {
        await rm(check.absPath, { recursive: true, force: true });
      } catch (err) {
        errors.push(
          `failed to remove untracked "${check.relPath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return errors;
}

export function computeWaveBarrierMetrics(durationsMs: number[]): {
  barrierMs?: number;
  stragglerRatio?: number;
} {
  const valid = durationsMs
    .filter((d) => Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b);
  if (valid.length < 2) {
    return {};
  }
  const barrierMs = valid[valid.length - 1];
  const mid = Math.floor(valid.length / 2);
  const medianMs =
    valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
  const stragglerRatio =
    medianMs > 0 ? Math.round((barrierMs / medianMs) * 100) / 100 : undefined;
  return {
    barrierMs,
    ...(stragglerRatio !== undefined ? { stragglerRatio } : {}),
  };
}

export interface PendingToolCall {
  workerIndex: number;
  workerId: string;
  taskTitle: string;
  turn: number;
  toolCall: ChatToolCall;
}

export interface ToolBarrierResult {
  resultsByWorker: Map<number, ChatMessage[]>;
  totalToolCalls: number;
  toolBarrierMs: number;
  aborted: boolean;
}

function appendUnansweredToolStubs(messages: ChatMessage[], reason: string): void {
  if (messages.length === 0) return;
  const last = messages[messages.length - 1];
  if (last.role !== "assistant" || !last.tool_calls || last.tool_calls.length === 0) {
    return;
  }
  const content = JSON.stringify({ error: reason });
  for (const tc of last.tool_calls) {
    messages.push({
      role: "tool",
      tool_call_id: tc.id,
      name: tc.function.name,
      content,
    });
  }
}

/**
 * Executes all emitted tool calls across continuing workers concurrently during
 * a local tool barrier. Enforces per-call timeouts linked to the parent abort
 * signal and formats non-abort errors as JSON `{ error }` tool messages so
 * workers can self-correct on the next turn.
 */
export async function executeToolBarrier(
  pendingCalls: PendingToolCall[],
  executeTool: SwarmToolExecutor,
  opts: {
    toolTimeoutMs: number;
    signal?: AbortSignal;
    workerPolicies?: ReadonlyMap<string, WorkerOwnershipPolicy>;
    getWorktreePath?: (workerId: string) => string | undefined;
    onToolStart?: (entry: PendingToolCall) => void;
    onToolEnd?: (entry: PendingToolCall) => void;
  },
): Promise<ToolBarrierResult> {
  if (pendingCalls.length === 0) {
    return {
      resultsByWorker: new Map(),
      totalToolCalls: 0,
      toolBarrierMs: 0,
      aborted: Boolean(opts.signal?.aborted),
    };
  }

  const barrierStartMs = Date.now();
  const timeoutMs = Math.max(10, Math.floor(opts.toolTimeoutMs));
  let anyAborted = Boolean(opts.signal?.aborted);

  const settled = await Promise.all(
    pendingCalls.map(async (entry, orderIdx) => {
      const { workerIndex, workerId, taskTitle, turn, toolCall } = entry;
      if (opts.signal?.aborted) {
        anyAborted = true;
        return {
          orderIdx,
          workerIndex,
          message: {
            role: "tool" as const,
            tool_call_id: toolCall.id,
            name: toolCall.function.name,
            content: JSON.stringify({ error: "Aborted" }),
          },
        };
      }

      let args: unknown = {};
      let parseError: string | undefined;
      const rawArgs = toolCall.function.arguments ?? "";
      if (rawArgs.trim().length > 0) {
        try {
          args = JSON.parse(rawArgs);
        } catch (err) {
          args = undefined;
          parseError = err instanceof Error ? err.message : String(err);
        }
      }

      const timeoutMsg = `Tool execution timed out after ${timeoutMs}ms`;
      const { signal, cleanup, didTimeout } = linkAbortSignals(
        opts.signal,
        timeoutMs,
        timeoutMsg,
      );

      let content: string;
      opts.onToolStart?.(entry);
      try {
        const worktreePath = opts.getWorktreePath?.(workerId);
        if (opts.workerPolicies) {
          const policy = opts.workerPolicies.get(workerId);
          const targetPath = extractToolTargetPath(args, worktreePath);
          const decision = checkWorkerToolPermission(policy, toolCall.function.name, targetPath);
          if (!decision.allowed) {
            return {
              orderIdx,
              workerIndex,
              message: {
                role: "tool" as const,
                tool_call_id: toolCall.id,
                name: toolCall.function.name,
                content: JSON.stringify({ error: decision.reason, code: decision.code }),
              },
            };
          }
        }
        const result = await new Promise<string | Record<string, unknown>>((resolve, reject) => {
          const onAbort = () => {
            reject(
              didTimeout()
                ? new DOMException(timeoutMsg, "TimeoutError")
                : new DOMException("Aborted", "AbortError"),
            );
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          Promise.resolve()
            .then(() =>
              executeTool({
                workerId,
                taskTitle,
                turn,
                toolCall,
                args,
                ...(parseError !== undefined ? { parseError } : {}),
                ...(worktreePath ? { worktreePath } : {}),
                signal,
              }),
            )
            .then(
              (val) => {
                signal.removeEventListener("abort", onAbort);
                resolve(val);
              },
              (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
        });
        content = typeof result === "string" ? result : JSON.stringify(result);
      } catch (err) {
        if (opts.signal?.aborted) {
          anyAborted = true;
          content = JSON.stringify({ error: "Aborted" });
        } else if (didTimeout()) {
          content = JSON.stringify({ error: timeoutMsg });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          content = JSON.stringify({ error: message });
        }
      } finally {
        cleanup();
        opts.onToolEnd?.(entry);
      }

      return {
        orderIdx,
        workerIndex,
        message: {
          role: "tool" as const,
          tool_call_id: toolCall.id,
          name: toolCall.function.name,
          content,
        },
      };
    }),
  );

  settled.sort((a, b) => a.orderIdx - b.orderIdx);
  const resultsByWorker = new Map<number, ChatMessage[]>();
  for (const item of settled) {
    let list = resultsByWorker.get(item.workerIndex);
    if (!list) {
      list = [];
      resultsByWorker.set(item.workerIndex, list);
    }
    list.push(item.message);
  }

  return {
    resultsByWorker,
    totalToolCalls: pendingCalls.length,
    toolBarrierMs: Math.max(1, Date.now() - barrierStartMs),
    aborted: anyAborted || Boolean(opts.signal?.aborted),
  };
}

export interface SwarmWaveSchedulerRequestMeta {
  ttftMs: number | null;
  reportedBatchSize?: number;
  recommendedBatchSize?: number;
  cacheStatus?: CacheStatus;
  coalescedWaitMs?: number;
  pinGrantedS?: number;
  stragglerBoosted?: boolean;
  prefixAlignedTokens?: number;
  prefixUnalignedTokens?: number;
  queueDepth?: number;
  physicalBatchOccupancy?: number;
  compiledBatchBucket?: number;
  physicalKvSharedPages?: number;
  acceleratorWideOccupancy?: number;
  fanoutBudget?: number;
  backendRequestId?: string;
  responseId?: string;
}

export interface SwarmWaveSchedulerDeps {
  config: CheepInfraPluginConfig;
  telemetry: TelemetryTracker;
  researchTelemetry?: ResearchTelemetryRecorder;
  experimentSnapshot?: ExperimentConfigSnapshot;
  recordFallback?: (event: Omit<ExperimentFallbackEvent, "tsIso" | "elapsedMs">) => void;
  recordUnsupportedControl?: (notice: UnsupportedControlNotice) => void;
  concurrencyBudget?: GlobalConcurrencyBudget;
  fetchImpl: typeof fetch;
  getCachedModel: (modelId: string) => NormalizedModel | undefined;
  getRecommendedBatch: (modelId: string) => number | undefined;
  observeRecommendedBatch: (modelId: string, batchSize: number) => void;
  getAffinityToken: (scopeKey: string) => string | undefined;
  observeAffinityToken: (scopeKey: string, token: string) => void;
  authHeaders: (extra?: Record<string, string>) => Record<string, string>;
  ensureModelLoaded: (
    modelId: string,
    opts?: {
      effort?: string;
      onProgress?: (status: ModelLoadStatus) => void;
      signal?: AbortSignal;
    },
  ) => Promise<ModelLoadStatus>;
  warmPrefix: (opts: {
    model: string;
    cacheKey: string;
    prefixHash: string;
    prefixBytes: number;
    prefix: string;
    messages?: ChatMessage[];
    tools?: ChatToolDefinition[];
    swarmId?: string;
    sessionId?: string;
    pinTtlS?: number;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; affinityToken?: string }>;
  isPrefixWarmUnsupported: () => boolean;
  completeSwarm: (
    swarmId: string,
    opts?: {
      reason?: "completed" | "cancelled" | "idle" | "cleanup" | "error";
      cacheKeys?: string[];
      prefixHashes?: string[];
      model?: string;
      sessionId?: string;
    },
  ) => Promise<boolean>;
  isExperimentalAutoBatchTpsEnabled?: () => boolean;
  getAutoBatchRecommendation?: (modelId: string) => AutoBatchRecommendation;
  recordAutoBatchObservation?: (obs: AutoBatchObservation) => void;
  packWaveSize?: (remainingTasks: number, targetBatchSize: number, optimalBuckets: number[]) => number;
}

interface WorkerState {
  originalIndex: number;
  id: string;
  title: string;
  branchKey: string;
  messages: ChatMessage[];
  settled: boolean;
  status: "ok" | "max_turns" | "error" | "cancelled";
  content: string;
  reasoning: string;
  error?: string;
  ttftMs: number | null;
  durationMs: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  turns: number;
  toolCallsExecuted: number;
  retries: number;
  lastToolCalls?: ChatToolCall[];
  reportedBatchSize?: number;
  recommendedBatchSize?: number;
  cacheStatus?: CacheStatus;
  coalescedWaitMs?: number;
  pinGrantedS?: number;
  affinityToken?: string;
  stragglerBoosted?: boolean;
  prefixAlignedTokens?: number;
  prefixUnalignedTokens?: number;
  queueDepth?: number;
  physicalBatchOccupancy?: number;
  compiledBatchBucket?: number;
  physicalKvSharedPages?: number;
  acceleratorWideOccupancy?: number;
  fanoutBudget?: number;
}

interface PendingTurnWorker {
  worker: WorkerState;
  attempts: number;
}

type TurnWorkerOutcome =
  | {
      kind: "done";
      worker: WorkerState;
      ok: boolean;
      cancelled: boolean;
      error?: string;
      content: string;
      reasoning: string;
      toolCalls: ChatToolCall[];
      ttftMs: number | null;
      durationMs: number;
      promptTokens: number;
      cachedTokens: number;
      completionTokens: number;
      attempts: number;
      reportedBatchSize?: number;
      recommendedBatch?: number;
      cacheStatus?: CacheStatus;
      coalescedWaitMs?: number;
      pinGrantedS?: number;
      affinityToken?: string;
      stragglerBoosted?: boolean;
      prefixAlignedTokens?: number;
      prefixUnalignedTokens?: number;
      queueDepth?: number;
      physicalBatchOccupancy?: number;
      compiledBatchBucket?: number;
      physicalKvSharedPages?: number;
      acceleratorWideOccupancy?: number;
      fanoutBudget?: number;
      backendRequestId?: string;
      responseId?: string;
    }
  | {
      kind: "retry";
      entry: PendingTurnWorker;
      status: number;
      retryAfterMs?: number;
      recommendedBatch?: number;
      isSeedStripRetry?: boolean;
    };

/**
 * Orchestrates multi-turn, tool-capable swarm waves (`w_1..w_K`) sharing a
 * canonicalized prefix/tool header, hierarchical `prompt_cache_key`, 3-tier
 * anti-thundering-herd warmup, adaptive wave splitting/retries, concurrent
 * local tool barriers, and adaptive cross-turn KV pin TTLs.
 */
export async function runMultiTurnSwarmWaves(
  deps: SwarmWaveSchedulerDeps,
  opts: SwarmWaveRunOptions,
): Promise<SwarmWaveRunResult> {
  const runStartMs = Date.now();
  const runId = createRunId();

  const modelMeta = deps.getCachedModel(opts.model);
  const expCfg = deps.experimentSnapshot?.config ?? deps.config.experiment;
  const cacheSharing = expCfg?.cacheControls?.cacheSharing !== false;
  const cachePinning = expCfg?.cacheControls?.cachePinning !== false;
  const barrierOverride = expCfg?.cacheControls?.prefixBarrier ?? "auto";
  const adaptiveBatching = expCfg?.adaptiveBatching !== false;
  const configuredSeed =
    typeof opts.seed === "number" && Number.isFinite(opts.seed)
      ? Math.floor(opts.seed)
      : typeof expCfg?.seed === "number" && Number.isFinite(expCfg.seed)
        ? Math.floor(expCfg.seed)
        : undefined;
  const effectiveMaxTokens = opts.maxTokens ?? expCfg?.maxOutputTokens;
  const effectiveTemperature = opts.temperature ?? expCfg?.temperature;
  const scopedProjectId = formatTenantScopedProjectId(
    deps.config.providerId,
    expCfg?.tenantId,
    expCfg?.experimentId,
  );
  const emitFallback = (event: { kind: string; detail: string; from?: unknown; to?: unknown }) => {
    deps.recordFallback?.(event);
    if (!deps.recordFallback) {
      deps.researchTelemetry?.recordFallback(event);
    }
  };
  const emitUnsupported = (notice: UnsupportedControlNotice) => {
    deps.recordUnsupportedControl?.(notice);
    if (!deps.recordUnsupportedControl) {
      deps.researchTelemetry?.recordUnsupportedControl(notice);
    }
  };

  // Preserve 100% of submitted valid tasks — never truncate by concurrency or batch capacity!
  const tasks = deduplicateTasks(opts.tasks);
  if (tasks.length === 0) {
    throw new Error("cheepinfra swarm waves require at least one task with a non-empty prompt.");
  }

  // Fail-closed ownership & single-implementer validation before launching any workers.
  if (opts.workerPolicies) {
    validateWorkerOwnershipPolicies(opts.workerPolicies, {
      singleImplementerOnly:
        opts.singleImplementerOnly ??
        expCfg?.singleImplementerOnly ??
        deps.config.singleImplementerOnly,
      allowMultiImplementer: opts.allowMultiImplementer ?? expCfg?.allowMultiImplementer,
    });
  }

  const maxTurns =
    typeof opts.maxTurns === "number" && Number.isFinite(opts.maxTurns)
      ? Math.max(1, Math.floor(opts.maxTurns))
      : DEFAULT_MAX_TURNS;
  const toolTimeoutMs =
    typeof opts.toolTimeoutMs === "number" && Number.isFinite(opts.toolTimeoutMs)
      ? Math.max(10, Math.floor(opts.toolTimeoutMs))
      : DEFAULT_TOOL_TIMEOUT_MS;

  const batchSize = tasks.length;
  deps.researchTelemetry?.recordRequestedConcurrency(batchSize);
  const resolvedDepth =
    opts.hierarchyDepth !== undefined
      ? opts.hierarchyDepth
      : opts.role === "solo"
        ? 0
        : 1;
  if (opts.role === "solo" && resolvedDepth === 0 && batchSize === 1) {
    // Keep observedTreatment === "single_agent" strictly for single-task depth-0 solo runs.
  } else if (opts.role === "verifier") {
    if (resolvedDepth >= 2) {
      deps.researchTelemetry?.recordHierarchicalDelegationObserved();
    }
  } else {
    deps.researchTelemetry?.recordSwarmRunObserved(resolvedDepth);
  }
  const effort = (
    expCfg?.reasoningEffort ??
    opts.effort ??
    deps.config.defaultEffort ??
    modelMeta?.defaultEffort
  )?.toLowerCase();
  if (expCfg?.strictReasoningEffort === true && !isValidReasoningEffort(effort)) {
    throw new Error(
      `strictReasoningEffort=true requires a valid pinned reasoning_effort (low|medium|high|xhigh) on every /chat/completions dispatch (resolved: ${effort ?? "undefined"}).`,
    );
  }
  const effectiveLcpTokens = opts.lcpTokens ?? expCfg?.lcpTokens;
  const effectivePageSizeTokens = opts.pageSizeTokens ?? expCfg?.pageSizeTokens;
  const effectiveSlidingWindowTokens = opts.slidingWindowTokens ?? expCfg?.slidingWindowTokens;
  const sessionId = opts.sessionId ?? runId;
  const swarmId = opts.swarmId ?? createSwarmId();

  const canonicalTools = (
    Array.isArray(opts.tools) && opts.tools.length > 0
      ? opts.stabilizePrompt === false
        ? [...opts.tools]
        : canonicalizeToolDefinitions(opts.tools)
      : []
  ) as ChatToolDefinition[];

  const sharedPrefix = opts.sharedContext?.trim() || "";
  const prefixParts: string[] = [];
  if (sharedPrefix) {
    prefixParts.push(`system:${sharedPrefix}`);
  }
  if (canonicalTools.length > 0) {
    prefixParts.push(`tools:${JSON.stringify(canonicalTools)}`);
  }
  const prefixText = prefixParts.join("\n\0\n");
  const prefixFingerprint = cacheSharing
    ? opts.prefixFingerprint ??
      (prefixText
        ? computePrefixFingerprint(prefixText)
        : tasks[0]?.initialMessages && tasks[0].initialMessages.length > 0
          ? computeCanonicalMessagesPrefixFingerprint(tasks[0].initialMessages, canonicalTools)
          : undefined)
    : undefined;
  const prefixBoundaryMsg = cacheSharing && sharedPrefix ? 0 : undefined;

  const cacheKey = cacheSharing
    ? opts.cacheKey ??
      computeHierarchicalCacheKey({
        projectId: scopedProjectId,
        rootSessionId: sessionId,
        sessionId,
        canonicalPrefix: prefixText || undefined,
        isSwarmCohort: true,
      }).cacheKey
    : computeIsolatedCacheKey({
        experimentId: expCfg?.experimentId,
        runId,
        workerId: "cohort_disabled",
      });

  const swarmScopeKey = `${opts.model}\0${swarmId}`;
  const sessionScopeKey = `${opts.model}\0${sessionId}`;
  let activeAffinityToken = cacheSharing
    ? opts.affinityToken ??
      deps.getAffinityToken(swarmScopeKey) ??
      deps.getAffinityToken(sessionScopeKey)
    : undefined;
  const recordAffinity = (token: string | undefined) => {
    if (!token || !cacheSharing) return;
    activeAffinityToken = token;
    deps.observeAffinityToken(swarmScopeKey, token);
    if (opts.sessionId) {
      deps.observeAffinityToken(sessionScopeKey, token);
    }
  };
  if (opts.affinityToken && cacheSharing) {
    recordAffinity(opts.affinityToken);
  }

  const basePinTtlS = cachePinning ? opts.pinTtlS ?? deps.config.defaultSwarmPinTtlS : 0;
  let currentPinTtlS = cachePinning
    ? clampPinTtlS(basePinTtlS, modelMeta?.prefixCache?.maxPinTtlS)
    : 0;

  if (deps.config.autoLoad) {
    opts.onProgress?.({
      phase: "loading",
      turn: 0,
      waveId: "w_0",
      completed: 0,
      total: batchSize,
      activeWorkers: batchSize,
      batchSize: 1,
      message: `Checking model ${opts.model}…`,
    });
    await deps.ensureModelLoaded(opts.model, {
      effort,
      signal: opts.signal,
      onProgress: (st) => {
        opts.onProgress?.({
          phase: "loading",
          turn: 0,
          waveId: "w_0",
          completed: 0,
          total: batchSize,
          activeWorkers: batchSize,
          batchSize: 1,
          message:
            st.status === "loading"
              ? `Loading ${opts.model} (${st.progressPct}%)`
              : `Model ${opts.model} ${st.status}`,
        });
      },
    });
  }

  const masterController = new AbortController();
  const runState = opts.runState;
  const onParentAbort = () => masterController.abort(opts.signal?.reason);
  const onRunStateAbort = () => masterController.abort(runState?.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) {
      masterController.abort(opts.signal.reason);
    } else {
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  if (runState?.signal) {
    if (runState.signal.aborted) {
      masterController.abort(runState.signal.reason);
    } else {
      runState.signal.addEventListener("abort", onRunStateAbort, { once: true });
    }
  }
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const remainingDeadlineMs =
    runState?.deadlineAtMs !== undefined
      ? runState.deadlineAtMs - Date.now()
      : expCfg?.deadlineMs && expCfg.deadlineMs > 0
        ? expCfg.deadlineMs
        : undefined;
  if (remainingDeadlineMs !== undefined) {
    if (remainingDeadlineMs <= 0) {
      if (!masterController.signal.aborted) {
        emitFallback({
          kind: "experiment_deadline_exceeded",
          detail: "Experiment deadline already elapsed before dispatch.",
        });
        masterController.abort(new DOMException("experiment_deadline_exceeded", "TimeoutError"));
      }
    } else {
      deadlineTimer = setTimeout(() => {
        if (!masterController.signal.aborted) {
          emitFallback({
            kind: "experiment_deadline_exceeded",
            detail: `Experiment deadline of ${remainingDeadlineMs}ms elapsed.`,
          });
          masterController.abort(new DOMException("experiment_deadline_exceeded", "TimeoutError"));
        }
      }, Math.max(1, remainingDeadlineMs));
      deadlineTimer.unref?.();
    }
  }
  let localSeedRejected = false;
  let localSeedUnconfirmed = false;
  let localPromptTokens = 0;
  let localCompletionTokens = 0;
  let tokenBudgetExceeded = Boolean(runState?.budgetExceededReason);
  if (tokenBudgetExceeded && !masterController.signal.aborted) {
    masterController.abort(new DOMException(runState!.budgetExceededReason!, "AbortError"));
  }
  const maxPromptBudget = expCfg?.maxPromptTokensBudget;
  const maxTotalBudget = expCfg?.maxTotalTokensBudget;
  const isSeedRejected = () => (runState ? runState.seedRejectedByServer : localSeedRejected);
  const markSeedRejected = () => {
    const first = !isSeedRejected();
    if (runState) runState.seedRejectedByServer = true;
    localSeedRejected = true;
    return first;
  };
  const isSeedUnconfirmed = () =>
    runState ? runState.seedUnconfirmedNoticed : localSeedUnconfirmed;
  const markSeedUnconfirmed = () => {
    if (runState) runState.seedUnconfirmedNoticed = true;
    localSeedUnconfirmed = true;
  };
  const addBudgetUsage = (p: number, c: number) => {
    localPromptTokens += p;
    localCompletionTokens += c;
    if (runState) {
      runState.promptTokensUsed += p;
      runState.totalTokensUsed += p + c;
    }
  };
  const checkTokenBudget = () => {
    if (tokenBudgetExceeded) return;
    const usedPrompt = runState ? runState.promptTokensUsed : localPromptTokens;
    const usedTotal = runState
      ? runState.totalTokensUsed
      : localPromptTokens + localCompletionTokens;
    if (maxPromptBudget !== undefined && usedPrompt > maxPromptBudget) {
      tokenBudgetExceeded = true;
      if (runState) runState.budgetExceededReason = "token_budget_exceeded";
      emitFallback({
        kind: "token_budget_exceeded",
        detail: `Prompt tokens (${usedPrompt}) exceeded maxPromptTokensBudget (${maxPromptBudget}).`,
      });
      masterController.abort(new DOMException("token_budget_exceeded", "AbortError"));
    } else if (maxTotalBudget !== undefined && usedTotal > maxTotalBudget) {
      tokenBudgetExceeded = true;
      if (runState) runState.budgetExceededReason = "token_budget_exceeded";
      emitFallback({
        kind: "token_budget_exceeded",
        detail: `Total tokens (${usedTotal}) exceeded maxTotalTokensBudget (${maxTotalBudget}).`,
      });
      masterController.abort(new DOMException("token_budget_exceeded", "AbortError"));
    }
  };

  const workers: WorkerState[] = tasks.map((task, idx) => {
    const initialMessages: ChatMessage[] =
      task.initialMessages && task.initialMessages.length > 0
        ? task.initialMessages.map((m) => ({ ...m }))
        : (() => {
            const msgs: ChatMessage[] = [];
            if (sharedPrefix) {
              msgs.push({ role: "system", content: sharedPrefix });
            }
            msgs.push({ role: "user", content: task.prompt });
            return msgs;
          })();
    return {
      originalIndex: idx,
      id: task.id,
      title: task.title,
      branchKey: computeBranchKey(task.id),
      messages: initialMessages,
      settled: false,
      status: "ok",
      content: "",
      reasoning: "",
      ttftMs: null,
      durationMs: 0,
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      turns: 0,
      toolCallsExecuted: 0,
      retries: 0,
    };
  });

  const trackers = createLiveWorkerTrackers(tasks);
  let currentPhase: "loading" | "warming" | "wave" | "tools" | "done" = "wave";
  let currentTurn = 0;
  let currentWaveId = "w_1";
  let currentActiveWorkers = batchSize;
  let currentBatchDisplay = batchSize;

  const emittedWorkerCompletions = new Set<string>();
  const buildWorkerResult = (w: WorkerState): SwarmWaveWorkerResult => {
    const tokPerSec =
      w.completionTokens > 0 && w.durationMs > 0
        ? Math.round((w.completionTokens / (w.durationMs / 1000)) * 10) / 10
        : null;
    return {
      id: w.id,
      title: w.title,
      status: w.settled ? w.status : "cancelled",
      content: w.content,
      reasoning: w.reasoning,
      ...(w.error !== undefined ? { error: w.error } : {}),
      ttftMs: w.ttftMs,
      durationMs: w.durationMs,
      promptTokens: w.promptTokens,
      cachedTokens: w.cachedTokens,
      completionTokens: w.completionTokens,
      tokPerSec,
      turns: w.turns,
      toolCallsExecuted: w.toolCallsExecuted,
      messages: w.messages,
      ...(w.lastToolCalls !== undefined ? { lastToolCalls: w.lastToolCalls } : {}),
      ...(w.reportedBatchSize !== undefined ? { reportedBatchSize: w.reportedBatchSize } : {}),
      ...(w.recommendedBatchSize !== undefined
        ? { recommendedBatchSize: w.recommendedBatchSize }
        : {}),
      ...(w.cacheStatus !== undefined ? { cacheStatus: w.cacheStatus } : {}),
      ...(w.coalescedWaitMs !== undefined ? { coalescedWaitMs: w.coalescedWaitMs } : {}),
      ...(w.pinGrantedS !== undefined ? { pinGrantedS: w.pinGrantedS } : {}),
      ...(w.affinityToken !== undefined ? { affinityToken: w.affinityToken } : {}),
      ...(w.stragglerBoosted !== undefined ? { stragglerBoosted: w.stragglerBoosted } : {}),
      ...(w.prefixAlignedTokens !== undefined
        ? { prefixAlignedTokens: w.prefixAlignedTokens }
        : {}),
      ...(w.prefixUnalignedTokens !== undefined
        ? { prefixUnalignedTokens: w.prefixUnalignedTokens }
        : {}),
      ...(w.queueDepth !== undefined ? { queueDepth: w.queueDepth } : {}),
      ...(w.physicalBatchOccupancy !== undefined
        ? { physicalBatchOccupancy: w.physicalBatchOccupancy }
        : {}),
      ...(w.compiledBatchBucket !== undefined
        ? { compiledBatchBucket: w.compiledBatchBucket }
        : {}),
      ...(w.physicalKvSharedPages !== undefined
        ? { physicalKvSharedPages: w.physicalKvSharedPages }
        : {}),
      ...(w.acceleratorWideOccupancy !== undefined
        ? { acceleratorWideOccupancy: w.acceleratorWideOccupancy }
        : {}),
      ...(w.fanoutBudget !== undefined ? { fanoutBudget: w.fanoutBudget } : {}),
      ...((w as { backendRequestId?: string }).backendRequestId !== undefined
        ? { backendRequestId: (w as { backendRequestId?: string }).backendRequestId }
        : {}),
      ...((w as { responseId?: string }).responseId !== undefined
        ? { responseId: (w as { responseId?: string }).responseId }
        : {}),
      ...(w.retries > 0 ? { retries: w.retries } : {}),
    };
  };
  const notifyWorkerSettled = (w: WorkerState) => {
    if (!opts.onWorkerComplete || emittedWorkerCompletions.has(w.id)) return;
    emittedWorkerCompletions.add(w.id);
    opts.onWorkerComplete(buildWorkerResult(w));
  };

  const cancelUnsettled = () => {
    for (const w of workers) {
      if (!w.settled) {
        w.settled = true;
        w.status = "cancelled";
        w.error = w.error ?? "Aborted";
        const tr = trackers[w.originalIndex];
        if (tr && transitionLiveWorker(tr, "cancelled")) {
          tr.error = w.error;
          tr.activeTool = undefined;
          tr.finishedAtMs = Date.now();
        }
        appendUnansweredToolStubs(w.messages, "Aborted before tool execution");
        notifyWorkerSettled(w);
      }
    }
  };

  let barrierMode: PrefixBarrierMode = "none";
  let globalWaveCount = 0;
  let turnsExecuted = 0;
  let totalToolCallsExecuted = 0;
  let peakWaveSize = 0;
  let lastWaveSize = 0;
  let activeInflight = 0;
  let peakSimultaneousAgents = 0;
  let firstWavePromptTokens = 0;
  let firstWaveCachedTokens = 0;
  let firstWaveWorkerCount = 0;
  const firstWaveWorkerPrompts: number[] = [];
  const firstWaveWorkerCached: number[] = [];
  const firstWaveAlignedTokens: number[] = [];
  const turnSummaries: SwarmWaveTurnSummary[] = [];
  const requestMeta: SwarmWaveSchedulerRequestMeta[] = [];

  const autoBatchEnabled = adaptiveBatching && (deps.isExperimentalAutoBatchTpsEnabled?.() ?? false);
  const autoBatchRec =
    autoBatchEnabled && deps.getAutoBatchRecommendation
      ? deps.getAutoBatchRecommendation(opts.model)
      : undefined;
  const liveTracker = createLiveAutoBatchTracker(autoBatchRec);
  const fixedWaveCap =
    !adaptiveBatching && expCfg?.fixedGlobalConcurrencyCap
      ? Math.max(1, expCfg.fixedGlobalConcurrencyCap)
      : !adaptiveBatching
        ? Math.max(1, deps.config.globalMaxActiveSequences)
        : undefined;
  const hintedBatch = adaptiveBatching
    ? autoBatchRec?.targetBatchSize ??
      deps.getRecommendedBatch(opts.model) ??
      modelMeta?.swarm.recommendedBatchSize
    : fixedWaveCap;
  let currentWaveSize =
    hintedBatch !== undefined ? Math.max(1, Math.min(batchSize, hintedBatch)) : batchSize;
  const waveCapCeiling = Math.max(
    batchSize,
    deps.config.maxSwarmAgentsCap,
    modelMeta?.swarm.maxParallelAgents ?? 1,
  );

  const getSettledCount = () => workers.reduce((acc, w) => acc + (w.settled ? 1 : 0), 0);

  const emitWaveProgress = (
    phase: "loading" | "warming" | "wave" | "tools" | "done",
    turn: number,
    waveId: string,
    activeWorkerCount: number,
    displayBatchSize: number,
    message: string,
  ) => {
    if (!opts.onProgress) return;
    currentPhase = phase;
    currentTurn = turn;
    currentWaveId = waveId;
    currentActiveWorkers = activeWorkerCount;
    currentBatchDisplay = displayBatchSize;
    const snapshot = buildLiveSwarmSnapshot({
      runId,
      swarmId,
      sessionId: opts.sessionId,
      rootSessionId: opts.rootSessionId,
      model: opts.model,
      mode: "waves",
      executionPath: "runSwarmWaves",
      phase,
      turn,
      maxTurns,
      waveId,
      completed: getSettledCount(),
      total: batchSize,
      activeWorkers: activeWorkerCount,
      requestedConcurrency: batchSize,
      simultaneousWorkers: activeInflight,
      runStartMs,
      pricing: modelMeta?.pricing,
      ...(liveTracker.target !== undefined
        ? {
            autoBatchTarget: liveTracker.target,
            autoBatchReason: liveTracker.reason,
            autoBatchObjective: liveTracker.objective,
            ...(liveTracker.tasksPerHour !== undefined
              ? { autoBatchTasksPerHour: liveTracker.tasksPerHour }
              : {}),
          }
        : {}),
      trackers,
    });
    opts.onProgress({
      phase,
      turn,
      waveId,
      completed: getSettledCount(),
      total: batchSize,
      activeWorkers: activeWorkerCount,
      batchSize: displayBatchSize,
      message,
      liveAggTokPerSec: snapshot.liveAggTokPerSec,
      isEstimatedTokPerSec: snapshot.isEstimatedTokPerSec,
      cacheHitPct: snapshot.cacheHitPct,
      snapshot,
    });
  };

  const tickTimer = opts.onProgress
    ? setInterval(() => {
        if (getSettledCount() >= batchSize) return;
        const anyActive = trackers.some(
          (t) => t.state === "streaming" || t.state === "warming" || t.state === "tool",
        );
        if (!anyActive && activeInflight === 0) return;
        emitWaveProgress(
          currentPhase,
          currentTurn,
          currentWaveId,
          currentActiveWorkers,
          currentBatchDisplay,
          `Turn ${currentTurn || 1} (${currentWaveId}): swarming (${getSettledCount()}/${batchSize})…`,
        );
      }, LIVE_PROGRESS_TICK_MS)
    : undefined;
  tickTimer?.unref?.();

  try {
    // 3-tier anti-thundering-herd warmup on Turn 1
    // Precedence: Path A (coalesce) -> Path B (/v1/prefix/warm) -> Path C (leader-stagger)
    if (
      cacheSharing &&
      barrierOverride !== "none" &&
      prefixText &&
      prefixFingerprint &&
      batchSize >= 2 &&
      !masterController.signal.aborted
    ) {
      const supportsSingleFlight =
        deps.config.sendExtensionHeaders &&
        modelMeta?.prefixCache?.supportsSingleFlight === true &&
        barrierOverride !== "warm";
      const supportsWarm =
        deps.config.sendExtensionHeaders &&
        modelMeta?.prefixCache?.supportsPrefixWarm === true &&
        !deps.isPrefixWarmUnsupported() &&
        barrierOverride !== "coalesce";

      if (supportsSingleFlight) {
        barrierMode = "coalesce";
      } else if (supportsWarm && prefixFingerprint.prefixBytes >= deps.config.warmThresholdBytes) {
        opts.onProgress?.({
          phase: "warming",
          turn: 1,
          waveId: "w_1",
          completed: 0,
          total: batchSize,
          activeWorkers: batchSize,
          batchSize,
          message: `Warming shared prefix (${prefixFingerprint.prefixBytes} bytes)…`,
        });
        const warmRes = await deps.warmPrefix({
          model: opts.model,
          cacheKey,
          prefixHash: prefixFingerprint.prefixHash,
          prefixBytes: prefixFingerprint.prefixBytes,
          prefix: sharedPrefix,
          ...(canonicalTools.length > 0 ? { tools: canonicalTools } : {}),
          swarmId,
          sessionId,
          pinTtlS: currentPinTtlS,
          signal: masterController.signal,
        });
        if (masterController.signal.aborted) {
          cancelUnsettled();
        } else if (warmRes.ok) {
          barrierMode = "warm";
          recordAffinity(warmRes.affinityToken);
        } else {
          barrierMode = "none";
          emitFallback({
            kind: "prefix_warm_fallback",
            detail: "Prefix warmup request failed or was unsupported; falling back to barrierMode=none.",
            from: "warm",
            to: "none",
          });
        }
      } else {
        barrierMode = "none";
      }
    } else if (!cacheSharing || barrierOverride === "none") {
      barrierMode = "none";
    }

    for (const w of workers) {
      deps.researchTelemetry?.spawnAgent({
        agentId: w.id,
        parentAgentId: sessionId,
        rootSessionId: opts.sessionId ?? sessionId,
        depth: resolvedDepth,
        role: opts.role ?? "worker",
      });
    }

    let prefixKnownWarm = barrierMode === "warm" || barrierMode === "coalesce";
    const workerSequential =
      expCfg?.serializationOrder !== "turn_interleaved" &&
      !adaptiveBatching &&
      fixedWaveCap === 1 &&
      batchSize >= 2;
    const workerBatches: WorkerState[][] = workerSequential
      ? workers.map((w) => [w])
      : [workers];

    for (const batchWorkers of workerBatches) {
      if (masterController.signal.aborted) {
        cancelUnsettled();
        break;
      }
      for (let turn = 1; turn <= maxTurns; turn += 1) {
        const activeWorkers = batchWorkers.filter((w) => !w.settled);
        if (activeWorkers.length === 0) break;
        if (masterController.signal.aborted) {
          cancelUnsettled();
          break;
        }

        turnsExecuted = workerSequential ? turnsExecuted + 1 : turn;
        const activeCount = activeWorkers.length;
        const swarmRemainingCount = workers.filter((w) => !w.settled).length;
      const turnFirstWaveId = `w_${globalWaveCount + 1}`;
      const queue: PendingTurnWorker[] = activeWorkers.map((worker) => ({
        worker,
        attempts: 0,
      }));
      const turnDurationsMs: number[] = [];
      const turnToolCalls: PendingToolCall[] = [];
      let turnPeakSimultaneous = 0;

      while (queue.length > 0) {
        if (masterController.signal.aborted) {
          cancelUnsettled();
          break;
        }

        globalWaveCount += 1;
        const waveStartMs = Date.now();
        const waveId = `w_${globalWaveCount}`;
        const waveLimit =
          autoBatchRec && deps.packWaveSize
            ? deps.packWaveSize(queue.length, currentWaveSize, autoBatchRec.optimalBuckets)
            : Math.max(1, Math.min(queue.length, currentWaveSize));
        const wave = queue.splice(0, waveLimit);
        if (globalWaveCount === 1) {
          firstWaveWorkerCount = wave.length;
        }
        lastWaveSize = wave.length;
        if (wave.length > peakWaveSize) peakWaveSize = wave.length;

        const useLeaderStagger =
          cacheSharing &&
          !prefixKnownWarm &&
          wave.length >= 2 &&
          Boolean(prefixText) &&
          Boolean(prefixFingerprint);

        let leaderReady: Promise<void> | undefined;
        let signalLeaderReady: (() => void) | undefined;
        let staggerCleanup: (() => void) | undefined;

        if (useLeaderStagger) {
          let resolved = false;
          let resolveFn!: () => void;
          leaderReady = new Promise<void>((resolve) => {
            resolveFn = resolve;
          });
          const onStaggerAbort = () => {
            signalLeaderReady?.();
          };
          const staggerTimer = setTimeout(() => {
            signalLeaderReady?.();
          }, deps.config.leaderStaggerCapMs);
          staggerCleanup = () => {
            clearTimeout(staggerTimer);
            masterController.signal.removeEventListener("abort", onStaggerAbort);
          };
          signalLeaderReady = () => {
            if (resolved) return;
            resolved = true;
            staggerCleanup?.();
            resolveFn();
          };
          if (masterController.signal.aborted) {
            signalLeaderReady();
          } else {
            masterController.signal.addEventListener("abort", onStaggerAbort, { once: true });
          }
        }

        emitWaveProgress(
          "wave",
          turn,
          waveId,
          activeCount,
          wave.length,
          `Turn ${turn} (${waveId}): dispatching ${wave.length} worker(s) (active ${activeCount})…`,
        );

        let outcomes: TurnWorkerOutcome[];
        try {
          outcomes = await Promise.all(
            wave.map(async (entry, waveIdx): Promise<TurnWorkerOutcome> => {
              const { worker, attempts } = entry;
              const tracker = trackers[worker.originalIndex];
              const isLeader = useLeaderStagger && waveIdx === 0;
              if (useLeaderStagger && waveIdx > 0 && leaderReady) {
                await leaderReady;
                if (masterController.signal.aborted) {
                  return {
                    kind: "done",
                    worker,
                    ok: false,
                    cancelled: true,
                    error: "Aborted",
                    content: "",
                    reasoning: "",
                    toolCalls: [],
                    ttftMs: null,
                    durationMs: 0,
                    promptTokens: 0,
                    cachedTokens: 0,
                    completionTokens: 0,
                    attempts,
                  };
                }
              }

              const workerStart = Date.now();
              const indexStr = `${worker.originalIndex + 1}/${batchSize}`;
              const workerCacheKey = cacheSharing
                ? cacheKey
                : computeIsolatedCacheKey({
                    experimentId: expCfg?.experimentId,
                    runId,
                    workerId: worker.id,
                    turn,
                    attempt: attempts,
                  });
              const useSeed = configuredSeed !== undefined && !isSeedRejected();
              const payload: Record<string, unknown> = {
                model: opts.model,
                messages: worker.messages,
                stream: true,
                stream_options: { include_usage: true },
                prompt_cache_key: workerCacheKey,
              };
              if (canonicalTools.length > 0) {
                payload.tools = canonicalTools;
              }
              if (effort) payload.reasoning_effort = effort;
              if (typeof effectiveMaxTokens === "number") payload.max_tokens = effectiveMaxTokens;
              if (typeof effectiveTemperature === "number") payload.temperature = effectiveTemperature;
              if (useSeed) payload.seed = configuredSeed;

              const { signal: reqSignal, cleanup } = linkAbortSignals(
                masterController.signal,
                deps.config.requestTimeoutMs,
                "Request timed out",
              );

              let content = "";
              let reasoning = "";
              let toolCalls: ChatToolCall[] = [];
              let ttftMs: number | null = null;
              let ttftRecorded = false;
              let promptTokens = 0;
              let cachedTokens = 0;
              let completionTokens = 0;
              let reportedBatchSize: number | undefined;
              let recommendedBatch: number | undefined;
              let cacheStatus: CacheStatus | undefined;
              let coalescedWaitMs: number | undefined;
              let pinGrantedS: number | undefined;
              let responseAffinityToken: string | undefined;
              let stragglerBoosted: boolean | undefined;
              let prefixAlignedTokens: number | undefined;
              let prefixUnalignedTokens: number | undefined;
              let queueDepth: number | undefined;
              let physicalBatchOccupancy: number | undefined;
              let compiledBatchBucket: number | undefined;
              let physicalKvSharedPages: number | undefined;
              let acceleratorWideOccupancy: number | undefined;
              let fanoutBudget: number | undefined;
              let backendRequestId: string | undefined;
              let responseId: string | undefined;
              let responseSystemFingerprint: string | undefined;
              let seedAppliedHeader: boolean | undefined;
              let streamMeta: CheepInfraStreamMeta | undefined;
              let countedInflight = false;
              let lease: ConcurrencyLease | undefined;
              let leaseReleaseReason: ConcurrencyReleaseReason = "completed";

              try {
                const extHeaders = buildSwarmRequestHeaders({
                  sendExtensionHeaders: deps.config.sendExtensionHeaders,
                  protocolVersion: modelMeta?.protocolVersion,
                  phase: "subagent",
                  runId,
                  batchHint: wave.length,
                  agentIndex: indexStr,
                  sessionId,
                  cacheKey: workerCacheKey,
                  ...(cacheSharing ? { swarmId } : {}),
                  branchKey: worker.branchKey,
                  waveId,
                  swarmSize: swarmRemainingCount,
                  swarmRemaining: swarmRemainingCount,
                  role: opts.role ?? "worker",
                  ...(cacheSharing && prefixFingerprint
                    ? {
                        prefixHash: prefixFingerprint.prefixHash,
                        prefixBytes: prefixFingerprint.prefixBytes,
                        ...(prefixBoundaryMsg !== undefined ? { prefixBoundaryMsg } : {}),
                      }
                    : {}),
                  prefixBarrier: cacheSharing ? barrierMode : "none",
                  ...(cacheSharing && activeAffinityToken
                    ? { affinityToken: activeAffinityToken }
                    : {}),
                  pinTtlS: currentPinTtlS,
                });

                if (deps.concurrencyBudget) {
                  deps.researchTelemetry?.setAgentState(worker.id, "blocked_budget", {
                    detail: opts.model,
                  });
                  lease = await deps.concurrencyBudget.acquire({
                    role: opts.role ?? "worker",
                    modelId: opts.model,
                    swarmSize: batchSize,
                    swarmRemaining: swarmRemainingCount,
                    sessionId,
                    swarmId,
                    agentId: worker.id,
                    parentAgentId: opts.parentAgentId ?? sessionId,
                    rootSessionId: opts.rootSessionId ?? opts.sessionId ?? sessionId,
                    depth: resolvedDepth,
                    signal: masterController.signal,
                    leaseTimeoutMs: Math.max(deps.config.requestTimeoutMs, 60_000),
                  });
                }

                activeInflight += 1;
                countedInflight = true;
                if (activeInflight > peakSimultaneousAgents) {
                  peakSimultaneousAgents = activeInflight;
                }
                if (activeInflight > turnPeakSimultaneous) {
                  turnPeakSimultaneous = activeInflight;
                }
                deps.researchTelemetry?.recordActualSimultaneous(activeInflight);
                deps.researchTelemetry?.setAgentState(worker.id, "warming");
                deps.researchTelemetry?.recordRequestStart({
                  agentId: worker.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  attempt: attempts,
                  turn,
                  cacheKey: workerCacheKey,
                  swarmId,
                  waveId,
                  ...(useSeed ? { seed: configuredSeed } : {}),
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                });
                if (transitionLiveWorker(tracker, "warming")) {
                  tracker.activeTool = undefined;
                  tracker.turn = turn;
                  tracker.startedAtMs = workerStart;
                  tracker.streamingStartedAtMs = undefined;
                  tracker.streamedChars = 0;
                  tracker.currentTurnExactTokens = undefined;
                  tracker.turnMaxEffectiveTokens = undefined;
                }
                emitWaveProgress(
                  "wave",
                  turn,
                  waveId,
                  activeCount,
                  wave.length,
                  `Turn ${turn} (${waveId}): warming ${worker.title}…`,
                );

                const resp = await deps.fetchImpl(`${deps.config.baseUrl}/chat/completions`, {
                  method: "POST",
                  headers: deps.authHeaders({
                    "Content-Type": "application/json",
                    Accept: "text/event-stream",
                    ...extHeaders,
                  }),
                  body: JSON.stringify(payload),
                  signal: reqSignal,
                });

                const parsedHeaders = parseSwarmResponseHeaders(resp.headers);
                reportedBatchSize = parsedHeaders.batchSize;
                recommendedBatch = parsedHeaders.recommendedBatchSize;
                backendRequestId = parsedHeaders.requestId;
                seedAppliedHeader = parsedHeaders.seedApplied;
                if (recommendedBatch !== undefined) {
                  deps.observeRecommendedBatch(opts.model, recommendedBatch);
                }
                if (parsedHeaders.ttftMs !== undefined) ttftMs = parsedHeaders.ttftMs;
                cacheStatus = parsedHeaders.cacheStatus;
                coalescedWaitMs = parsedHeaders.coalescedWaitMs;
                pinGrantedS = parsedHeaders.pinGrantedS;
                responseAffinityToken = parsedHeaders.affinityToken;
                stragglerBoosted = parsedHeaders.stragglerBoosted;
                prefixAlignedTokens = parsedHeaders.prefixAlignedTokens;
                prefixUnalignedTokens = parsedHeaders.prefixUnalignedTokens;
                queueDepth = parsedHeaders.queueDepth;
                physicalBatchOccupancy = parsedHeaders.physicalBatchOccupancy;
                compiledBatchBucket = parsedHeaders.compiledBatchBucket;
                if (responseAffinityToken) {
                  recordAffinity(responseAffinityToken);
                }

                if (!resp.ok) {
                  if (resp.status === 400 && useSeed) {
                    const errBody = await resp.text().catch(() => "");
                    if (/seed/i.test(errBody)) {
                      const firstRejection = markSeedRejected();
                      leaseReleaseReason = "retry";
                      if (firstRejection) {
                        emitUnsupported({
                          control: "seed",
                          requested: configuredSeed,
                          reason: "backend_rejected_seed_parameter",
                        });
                        emitFallback({
                          kind: "seed_stripped_retry",
                          detail: "Backend rejected seed parameter with HTTP 400; retrying without seed.",
                          from: configuredSeed,
                          to: null,
                        });
                      }
                      deps.researchTelemetry?.recordRequestOutcome({
                        agentId: worker.id,
                        role: opts.role ?? "worker",
                        provider: "cheepinfra",
                        model: opts.model,
                        status: "retry",
                        attempt: attempts,
                        httpStatus: resp.status,
                        durationMs: Math.max(1, Date.now() - workerStart),
                        backendRequestId,
                        error: "seed_rejected_400",
                      });
                      return {
                        kind: "retry",
                        entry,
                        status: resp.status,
                        isSeedStripRetry: true,
                        ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                      };
                    }
                    throw new Error(`HTTP ${resp.status}${errBody ? `: ${errBody.slice(0, 200)}` : ""}`);
                  }
                  if (
                    RETRYABLE_HTTP_STATUSES.has(resp.status) &&
                    attempts < deps.config.maxRetries &&
                    !masterController.signal.aborted
                  ) {
                    leaseReleaseReason = "retry";
                    await resp.body?.cancel().catch(() => undefined);
                    const retryAfterMs = parseRetryAfterMs(
                      resp.headers.get("retry-after"),
                      deps.config.retryMaxDelayMs,
                    );
                    deps.researchTelemetry?.recordRequestOutcome({
                      agentId: worker.id,
                      role: opts.role ?? "worker",
                      provider: "cheepinfra",
                      model: opts.model,
                      status: "retry",
                      attempt: attempts,
                      httpStatus: resp.status,
                      durationMs: Math.max(1, Date.now() - workerStart),
                      backendRequestId,
                      error: `HTTP ${resp.status}`,
                    });
                    return {
                      kind: "retry",
                      entry,
                      status: resp.status,
                      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                      ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                    };
                  }
                  await resp.body?.cancel().catch(() => undefined);
                  throw new Error(
                    attempts > 0
                      ? `HTTP ${resp.status} after ${attempts} ${attempts === 1 ? "retry" : "retries"}`
                      : `HTTP ${resp.status}`,
                  );
                }

                const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
                if (contentType.includes("text/event-stream") && resp.body) {
                  const reader = resp.body.getReader();
                  const inspector = new SseStreamInspector();
                  const toolAcc = new ToolCallAccumulator();
                  let sawDone = false;

                  const onEvent = (evt: {
                    id?: string;
                    systemFingerprint?: string;
                    firstToken: boolean;
                    contentDelta: string;
                    reasoningDelta: string;
                    toolCallDeltas?: Array<{
                      index: number;
                      id?: string;
                      type?: string;
                      function?: { name?: string; arguments?: string };
                    }>;
                    usage?: {
                      promptTokens?: number;
                      cachedTokens?: number;
                      completionTokens?: number;
                    };
                    cheepinfra?: CheepInfraStreamMeta;
                    done: boolean;
                  }) => {
                    if (evt.done) {
                      sawDone = true;
                      return;
                    }
                    if (evt.id && !responseId) {
                      responseId = evt.id;
                    }
                    if (evt.systemFingerprint && !responseSystemFingerprint) {
                      responseSystemFingerprint = evt.systemFingerprint;
                    }
                    if (evt.firstToken) {
                      prefixKnownWarm = true;
                      const firstTokenNow = Date.now();
                      if (!ttftRecorded) {
                        ttftRecorded = true;
                        if (ttftMs === null) {
                          ttftMs = Math.max(0, firstTokenNow - workerStart);
                        }
                        tracker.ttftMs = ttftMs;
                        deps.researchTelemetry?.recordRequestTtft({
                          agentId: worker.id,
                          role: opts.role ?? "worker",
                          model: opts.model,
                          ttftMs,
                          backendRequestId: backendRequestId ?? responseId,
                          responseId,
                        });
                      }
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = firstTokenNow;
                      }
                      if (tracker.state !== "streaming" && transitionLiveWorker(tracker, "streaming")) {
                        deps.researchTelemetry?.setAgentState(worker.id, "streaming");
                        emitWaveProgress(
                          "wave",
                          turn,
                          waveId,
                          activeCount,
                          wave.length,
                          `Turn ${turn} (${waveId}): streaming ${worker.title}…`,
                        );
                      }
                      if (isLeader) {
                        signalLeaderReady?.();
                      }
                    }
                    if (evt.reasoningDelta) {
                      reasoning += evt.reasoningDelta;
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = Date.now();
                      }
                      tracker.streamedChars += evt.reasoningDelta.length;
                    }
                    if (evt.contentDelta) {
                      content += evt.contentDelta;
                      if (tracker.streamingStartedAtMs === undefined) {
                        tracker.streamingStartedAtMs = Date.now();
                      }
                      tracker.streamedChars += evt.contentDelta.length;
                    }
                    if (evt.toolCallDeltas && evt.toolCallDeltas.length > 0) {
                      toolAcc.addDeltas(evt.toolCallDeltas);
                      for (const tcDelta of evt.toolCallDeltas) {
                        if (tcDelta.function?.name) {
                          if (tracker.streamingStartedAtMs === undefined) {
                            tracker.streamingStartedAtMs = Date.now();
                          }
                          tracker.streamedChars += tcDelta.function.name.length;
                        }
                        if (tcDelta.function?.arguments) {
                          if (tracker.streamingStartedAtMs === undefined) {
                            tracker.streamingStartedAtMs = Date.now();
                          }
                          tracker.streamedChars += tcDelta.function.arguments.length;
                        }
                      }
                    }
                    if (evt.usage) {
                      if (evt.usage.promptTokens !== undefined) {
                        promptTokens = evt.usage.promptTokens;
                        tracker.promptTokens = worker.promptTokens + promptTokens;
                      }
                      if (evt.usage.completionTokens !== undefined) {
                        completionTokens = evt.usage.completionTokens;
                        tracker.currentTurnExactTokens = completionTokens;
                      }
                      if (evt.usage.cachedTokens !== undefined) {
                        cachedTokens = evt.usage.cachedTokens;
                        tracker.cachedTokens = worker.cachedTokens + cachedTokens;
                      }
                    }
                    if (evt.cheepinfra) {
                      streamMeta = { ...streamMeta, ...evt.cheepinfra };
                    }
                  };

                  while (!sawDone) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (inspector.feed(value, onEvent)) {
                      sawDone = true;
                    }
                  }
                  inspector.finish(onEvent);
                  toolCalls = toolAcc.finalize();
                } else {
                  const jsonBody = asRecord(await resp.json());
                  if (typeof jsonBody.id === "string" && jsonBody.id.trim() && !responseId) {
                    responseId = jsonBody.id.trim();
                  }
                  if (
                    typeof jsonBody.system_fingerprint === "string" &&
                    jsonBody.system_fingerprint.trim() &&
                    !responseSystemFingerprint
                  ) {
                    responseSystemFingerprint = jsonBody.system_fingerprint.trim();
                  }
                  prefixKnownWarm = true;
                  if (isLeader) {
                    signalLeaderReady?.();
                  }
                  const choices = Array.isArray(jsonBody.choices) ? jsonBody.choices : [];
                  if (choices.length > 0) {
                    const msg = asRecord(asRecord(choices[0]).message);
                    if (hasFirstTokenPayload(msg) && ttftMs === null) {
                      ttftMs = Math.max(0, Date.now() - workerStart);
                    }
                    if (typeof msg.reasoning_content === "string") {
                      reasoning = msg.reasoning_content;
                    } else if (typeof msg.reasoning === "string") {
                      reasoning = msg.reasoning;
                    } else if (typeof msg.reasoning_text === "string") {
                      reasoning = msg.reasoning_text;
                    }
                    if (typeof msg.content === "string") {
                      content = msg.content;
                    }
                    toolCalls = extractMessageToolCalls(msg);
                  }
                  const parsedUsage = extractUsage(jsonBody.usage);
                  if (parsedUsage) {
                    if (parsedUsage.promptTokens !== undefined) promptTokens = parsedUsage.promptTokens;
                    if (parsedUsage.completionTokens !== undefined) {
                      completionTokens = parsedUsage.completionTokens;
                    }
                    if (parsedUsage.cachedTokens !== undefined) cachedTokens = parsedUsage.cachedTokens;
                  }
                  const parsedMeta = parseCheepInfraStreamMeta(jsonBody.cheepinfra);
                  if (parsedMeta) {
                    streamMeta = { ...streamMeta, ...parsedMeta };
                  }
                }

                const mergedMeta = mergeSwarmStreamMeta(parsedHeaders, streamMeta);
                reportedBatchSize = mergedMeta.batchSize;
                cacheStatus = mergedMeta.cacheStatus;
                coalescedWaitMs = mergedMeta.coalescedWaitMs;
                stragglerBoosted = mergedMeta.stragglerBoosted;
                prefixAlignedTokens = mergedMeta.prefixAlignedTokens;
                prefixUnalignedTokens = mergedMeta.prefixUnalignedTokens;
                queueDepth = mergedMeta.queueDepth;
                physicalBatchOccupancy = mergedMeta.physicalBatchOccupancy;
                compiledBatchBucket = mergedMeta.compiledBatchBucket;
                physicalKvSharedPages = mergedMeta.physicalKvSharedPages;
                acceleratorWideOccupancy = mergedMeta.acceleratorWideOccupancy;
                fanoutBudget = mergedMeta.fanoutBudget;
                const finalBackendRequestId = backendRequestId ?? responseId;

                if (useSeed && !responseSystemFingerprint && seedAppliedHeader !== true && !isSeedUnconfirmed()) {
                  markSeedUnconfirmed();
                  emitUnsupported({
                    control: "seed",
                    requested: configuredSeed,
                    reason: "backend_did_not_confirm_seed_determinism",
                  });
                }

                const durationMs = Math.max(1, Date.now() - workerStart);
                prefixKnownWarm = true;

                if (opts.onWorkerComplete && toolCalls.length === 0) {
                  // Fire real-time completion callback immediately on terminal turn
                  // so downstream incremental prefill overlaps slower sibling workers.
                  const totalComp = worker.completionTokens + completionTokens;
                  const totalDur = worker.durationMs + durationMs;
                  const snapshotTokPerSec =
                    totalComp > 0 && totalDur > 0
                      ? Math.round((totalComp / (totalDur / 1000)) * 10) / 10
                      : null;
                  emittedWorkerCompletions.add(worker.id);
                  opts.onWorkerComplete({
                    ...buildWorkerResult(worker),
                    status: "ok",
                    content,
                    reasoning,
                    ttftMs: worker.ttftMs ?? ttftMs,
                    durationMs: totalDur,
                    promptTokens: worker.promptTokens + promptTokens,
                    cachedTokens: worker.cachedTokens + cachedTokens,
                    completionTokens: totalComp,
                    tokPerSec: snapshotTokPerSec,
                    turns: worker.turns + 1,
                    messages: [
                      ...worker.messages,
                      {
                        role: "assistant",
                        content,
                        ...(reasoning ? { reasoning_content: reasoning } : {}),
                      },
                    ],
                  });
                }

                deps.researchTelemetry?.recordRequestOutcome({
                  agentId: worker.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  status: "ok",
                  attempt: attempts,
                  httpStatus: resp.status,
                  durationMs,
                  ttftMs,
                  backendRequestId: finalBackendRequestId,
                  responseId,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  serverBatchSize: reportedBatchSize,
                  physicalBatchOccupancy,
                  compiledBatchBucket,
                  physicalKvSharedPages,
                  acceleratorWideOccupancy,
                  fanoutBudget,
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                });

                return {
                  kind: "done",
                  worker,
                  ok: true,
                  cancelled: false,
                  content,
                  reasoning,
                  toolCalls,
                  ttftMs,
                  durationMs,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  attempts,
                  ...(reportedBatchSize !== undefined ? { reportedBatchSize } : {}),
                  ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                  ...(cacheStatus !== undefined ? { cacheStatus } : {}),
                  ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
                  ...(pinGrantedS !== undefined ? { pinGrantedS } : {}),
                  ...(responseAffinityToken !== undefined ? { affinityToken: responseAffinityToken } : {}),
                  ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
                  ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
                  ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
                  ...(queueDepth !== undefined ? { queueDepth } : {}),
                  ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
                  ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
                  ...(physicalKvSharedPages !== undefined ? { physicalKvSharedPages } : {}),
                  ...(acceleratorWideOccupancy !== undefined
                    ? { acceleratorWideOccupancy }
                    : {}),
                  ...(fanoutBudget !== undefined ? { fanoutBudget } : {}),
                  ...(finalBackendRequestId ? { backendRequestId: finalBackendRequestId } : {}),
                  ...(responseId ? { responseId } : {}),
                };
              } catch (err) {
                const durationMs = Math.max(1, Date.now() - workerStart);
                const cancelled = isAbortError(err, masterController.signal) || isAbortError(err, opts.signal);
                leaseReleaseReason = cancelled ? "abort" : "error";
                const finalBackendRequestId = backendRequestId ?? responseId;
                deps.researchTelemetry?.recordRequestOutcome({
                  agentId: worker.id,
                  role: opts.role ?? "worker",
                  provider: "cheepinfra",
                  model: opts.model,
                  status: cancelled ? "cancelled" : "error",
                  attempt: attempts,
                  durationMs,
                  ttftMs,
                  backendRequestId: finalBackendRequestId,
                  responseId,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  serverBatchSize: reportedBatchSize,
                  physicalBatchOccupancy,
                  compiledBatchBucket,
                  physicalKvSharedPages,
                  acceleratorWideOccupancy,
                  fanoutBudget,
                  ...(effort ? { reasoningEffort: effort } : { reasoningEffort: null }),
                  error: err instanceof Error ? err.message : String(err),
                });
                return {
                  kind: "done",
                  worker,
                  ok: false,
                  cancelled,
                  error: err instanceof Error ? err.message : String(err),
                  content,
                  reasoning,
                  toolCalls: [],
                  ttftMs,
                  durationMs,
                  promptTokens,
                  cachedTokens,
                  completionTokens,
                  attempts,
                  ...(reportedBatchSize !== undefined ? { reportedBatchSize } : {}),
                  ...(recommendedBatch !== undefined ? { recommendedBatch } : {}),
                  ...(cacheStatus !== undefined ? { cacheStatus } : {}),
                  ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
                  ...(pinGrantedS !== undefined ? { pinGrantedS } : {}),
                  ...(responseAffinityToken !== undefined ? { affinityToken: responseAffinityToken } : {}),
                  ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
                  ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
                  ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
                  ...(queueDepth !== undefined ? { queueDepth } : {}),
                  ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
                  ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
                  ...(finalBackendRequestId ? { backendRequestId: finalBackendRequestId } : {}),
                  ...(responseId ? { responseId } : {}),
                };
              } finally {
                if (countedInflight) {
                  activeInflight = Math.max(0, activeInflight - 1);
                  countedInflight = false;
                }
                if (lease) {
                  lease.release(leaseReleaseReason);
                  lease = undefined;
                }
                if (isLeader) {
                  signalLeaderReady?.();
                }
                cleanup();
              }
            }),
          );
        } finally {
          staggerCleanup?.();
        }

        const toRetry: Array<Extract<TurnWorkerOutcome, { kind: "retry" }>> = [];
        let observedRecBatch: number | undefined;

        for (const outcome of outcomes) {
          if (outcome.recommendedBatch !== undefined) {
            observedRecBatch =
              observedRecBatch === undefined
                ? outcome.recommendedBatch
                : Math.min(observedRecBatch, outcome.recommendedBatch);
          }

          if (outcome.kind === "retry") {
            toRetry.push(outcome);
            continue;
          }

          const w = outcome.worker;
          addBudgetUsage(outcome.promptTokens, outcome.completionTokens);
          checkTokenBudget();
          if (globalWaveCount === 1) {
            firstWavePromptTokens += outcome.promptTokens;
            firstWaveCachedTokens += outcome.cachedTokens;
            firstWaveWorkerPrompts.push(outcome.promptTokens);
            firstWaveWorkerCached.push(outcome.cachedTokens);
            if (outcome.prefixAlignedTokens !== undefined && outcome.prefixAlignedTokens > 0) {
              firstWaveAlignedTokens.push(outcome.prefixAlignedTokens);
            }
          }
          w.turns += 1;
          w.retries += outcome.attempts;
          w.durationMs += outcome.durationMs;
          w.promptTokens += outcome.promptTokens;
          w.cachedTokens += outcome.cachedTokens;
          w.completionTokens += outcome.completionTokens;
          const tr = trackers[w.originalIndex];
          if (tr) {
            tr.priorExactTokens = w.completionTokens;
            tr.currentTurnExactTokens = undefined;
            tr.turnMaxEffectiveTokens = undefined;
            tr.streamedChars = 0;
            tr.streamingStartedAtMs = undefined;
            tr.startedAtMs = undefined;
            tr.promptTokens = w.promptTokens;
            tr.cachedTokens = w.cachedTokens;
            tr.durationMs = w.durationMs;
            if (tr.ttftMs === undefined || tr.ttftMs === null) {
              tr.ttftMs = outcome.ttftMs;
            }
          }
          if (w.ttftMs === null && outcome.ttftMs !== null) {
            w.ttftMs = outcome.ttftMs;
          }
          if (outcome.reportedBatchSize !== undefined) w.reportedBatchSize = outcome.reportedBatchSize;
          if (outcome.recommendedBatch !== undefined) {
            w.recommendedBatchSize = outcome.recommendedBatch;
          }
          if (outcome.cacheStatus !== undefined) w.cacheStatus = outcome.cacheStatus;
          if (outcome.coalescedWaitMs !== undefined) w.coalescedWaitMs = outcome.coalescedWaitMs;
          if (outcome.pinGrantedS !== undefined) w.pinGrantedS = outcome.pinGrantedS;
          if (outcome.affinityToken !== undefined) w.affinityToken = outcome.affinityToken;
          if (outcome.stragglerBoosted === true) {
            w.stragglerBoosted = true;
          } else if (outcome.stragglerBoosted === false && w.stragglerBoosted === undefined) {
            w.stragglerBoosted = false;
          }
          if (outcome.prefixAlignedTokens !== undefined) {
            w.prefixAlignedTokens = outcome.prefixAlignedTokens;
          }
          if (outcome.prefixUnalignedTokens !== undefined) {
            w.prefixUnalignedTokens = outcome.prefixUnalignedTokens;
          }
          if (outcome.queueDepth !== undefined) w.queueDepth = outcome.queueDepth;
          if (outcome.physicalBatchOccupancy !== undefined) {
            w.physicalBatchOccupancy = outcome.physicalBatchOccupancy;
          }
          if (outcome.compiledBatchBucket !== undefined) {
            w.compiledBatchBucket = outcome.compiledBatchBucket;
          }
          if (outcome.physicalKvSharedPages !== undefined) {
            w.physicalKvSharedPages = outcome.physicalKvSharedPages;
          }
          if (outcome.acceleratorWideOccupancy !== undefined) {
            w.acceleratorWideOccupancy = outcome.acceleratorWideOccupancy;
          }
          if (outcome.fanoutBudget !== undefined) {
            w.fanoutBudget = outcome.fanoutBudget;
          }
          if (outcome.backendRequestId !== undefined) {
            (w as { backendRequestId?: string }).backendRequestId = outcome.backendRequestId;
          }
          if (outcome.responseId !== undefined) {
            (w as { responseId?: string }).responseId = outcome.responseId;
          }

          requestMeta.push({
            ttftMs: outcome.ttftMs,
            ...(outcome.reportedBatchSize !== undefined
              ? { reportedBatchSize: outcome.reportedBatchSize }
              : {}),
            ...(outcome.recommendedBatch !== undefined
              ? { recommendedBatchSize: outcome.recommendedBatch }
              : {}),
            ...(outcome.cacheStatus !== undefined ? { cacheStatus: outcome.cacheStatus } : {}),
            ...(outcome.coalescedWaitMs !== undefined
              ? { coalescedWaitMs: outcome.coalescedWaitMs }
              : {}),
            ...(outcome.pinGrantedS !== undefined ? { pinGrantedS: outcome.pinGrantedS } : {}),
            ...(outcome.stragglerBoosted !== undefined
              ? { stragglerBoosted: outcome.stragglerBoosted }
              : {}),
            ...(outcome.prefixAlignedTokens !== undefined
              ? { prefixAlignedTokens: outcome.prefixAlignedTokens }
              : {}),
            ...(outcome.prefixUnalignedTokens !== undefined
              ? { prefixUnalignedTokens: outcome.prefixUnalignedTokens }
              : {}),
            ...(outcome.queueDepth !== undefined ? { queueDepth: outcome.queueDepth } : {}),
            ...(outcome.physicalBatchOccupancy !== undefined
              ? { physicalBatchOccupancy: outcome.physicalBatchOccupancy }
              : {}),
            ...(outcome.compiledBatchBucket !== undefined
              ? { compiledBatchBucket: outcome.compiledBatchBucket }
              : {}),
            ...(outcome.fanoutBudget !== undefined ? { fanoutBudget: outcome.fanoutBudget } : {}),
            ...(outcome.backendRequestId !== undefined
              ? { backendRequestId: outcome.backendRequestId }
              : {}),
            ...(outcome.responseId !== undefined ? { responseId: outcome.responseId } : {}),
          });

          if (!outcome.ok) {
            w.content = outcome.content;
            w.reasoning = outcome.reasoning;
            w.error = outcome.error;
            w.status = outcome.cancelled ? "cancelled" : "error";
            w.settled = true;
            deps.researchTelemetry?.setAgentState(w.id, outcome.cancelled ? "cancelled" : "error", {
              detail: outcome.error,
            });
            if (tr && transitionLiveWorker(tr, outcome.cancelled ? "cancelled" : "error")) {
              tr.error = outcome.error;
              tr.activeTool = undefined;
              tr.finishedAtMs = Date.now();
            }
            notifyWorkerSettled(w);
            continue;
          }

          turnDurationsMs.push(outcome.durationMs);
          w.content = outcome.content;
          w.reasoning = outcome.reasoning;

          if (outcome.toolCalls.length > 0) {
            w.lastToolCalls = outcome.toolCalls;
            const assistantMsg: ChatMessage = {
              role: "assistant",
              content: outcome.content.length > 0 ? outcome.content : null,
              tool_calls: outcome.toolCalls,
              ...(outcome.reasoning ? { reasoning_content: outcome.reasoning } : {}),
            };
            w.messages.push(assistantMsg);

            if (turn === maxTurns) {
              w.status = "max_turns";
              w.settled = true;
              if (tr && transitionLiveWorker(tr, "done")) {
                tr.activeTool = undefined;
                tr.finishedAtMs = Date.now();
              }
              appendUnansweredToolStubs(w.messages, `Reached maxTurns (${maxTurns})`);
              notifyWorkerSettled(w);
            } else {
              if (tr) {
                transitionLiveWorker(tr, "queued");
              }
              for (const tc of outcome.toolCalls) {
                turnToolCalls.push({
                  workerIndex: w.originalIndex,
                  workerId: w.id,
                  taskTitle: w.title,
                  turn,
                  toolCall: tc,
                });
              }
            }
          } else {
            w.lastToolCalls = undefined;
            w.messages.push({
              role: "assistant",
              content: outcome.content,
              ...(outcome.reasoning ? { reasoning_content: outcome.reasoning } : {}),
            });
            w.status = "ok";
            w.settled = true;
            deps.researchTelemetry?.setAgentState(w.id, "done");
            if (tr && transitionLiveWorker(tr, "done")) {
              tr.activeTool = undefined;
              tr.finishedAtMs = Date.now();
            }
            notifyWorkerSettled(w);
          }
        }

        if (observedRecBatch !== undefined) {
          const prevWaveSize = currentWaveSize;
          if (!adaptiveBatching) {
            if (observedRecBatch < prevWaveSize) {
              emitFallback({
                kind: "recommended_batch_ignored_fixed_cap",
                detail: `Server recommended batch ${observedRecBatch} < fixed wave cap ${prevWaveSize}; keeping fixed wave cap because adaptiveBatching=false.`,
                from: prevWaveSize,
                to: observedRecBatch,
              });
            }
          } else {
            currentWaveSize = Math.max(1, Math.min(waveCapCeiling, observedRecBatch));
            if (autoBatchEnabled && currentWaveSize < prevWaveSize) {
              liveTracker.setAutoBatch(currentWaveSize, "backpressure_stepdown");
            }
          }
        }

        const sawSaturationInWave = toRetry.some((r) => r.status === 429 || r.status === 503);
        if (autoBatchEnabled && deps.recordAutoBatchObservation) {
          const waveDurationMs = Math.max(1, Date.now() - waveStartMs);
          let waveCompletionTokens = 0;
          let waveCompletedTasks = 0;
          let waveMaxQueueDepth: number | undefined;
          let waveOccSum = 0;
          let waveOccCount = 0;
          for (const outcome of outcomes) {
            if (outcome.kind === "done") {
              waveCompletionTokens += outcome.completionTokens;
              if (outcome.ok) waveCompletedTasks += 1;
              if (outcome.queueDepth !== undefined) {
                waveMaxQueueDepth =
                  waveMaxQueueDepth === undefined
                    ? outcome.queueDepth
                    : Math.max(waveMaxQueueDepth, outcome.queueDepth);
              }
              if (outcome.physicalBatchOccupancy !== undefined) {
                waveOccSum += outcome.physicalBatchOccupancy;
                waveOccCount += 1;
              }
            }
          }
          const waveAggTokPerSec =
            waveCompletionTokens > 0
              ? waveCompletionTokens / (waveDurationMs / 1000)
              : null;
          deps.recordAutoBatchObservation({
            modelId: opts.model,
            batchSize: wave.length,
            completedTasks: waveCompletedTasks,
            durationMs: waveDurationMs,
            aggTokPerSec: waveAggTokPerSec,
            hadSaturation: sawSaturationInWave,
            ...(waveMaxQueueDepth !== undefined ? { queueDepth: waveMaxQueueDepth } : {}),
            ...(waveOccCount > 0 ? { physicalBatchOccupancy: waveOccSum / waveOccCount } : {}),
            ...(observedRecBatch !== undefined ? { liveRecommendedBatch: observedRecBatch } : {}),
          });
        }

        if (toRetry.length > 0) {
          const sawSaturation = sawSaturationInWave;
          if (sawSaturation && (observedRecBatch === undefined || observedRecBatch >= wave.length)) {
            const steppedDown = stepDownWaveSize(wave.length, modelMeta);
            if (steppedDown < currentWaveSize) {
              if (!adaptiveBatching) {
                emitFallback({
                  kind: "saturation_stepdown",
                  detail: `Saturation (429/503) forced stepdown from ${currentWaveSize} to ${steppedDown} despite adaptiveBatching=false.`,
                  from: currentWaveSize,
                  to: steppedDown,
                });
              }
              currentWaveSize = steppedDown;
              deps.observeRecommendedBatch(opts.model, currentWaveSize);
              if (autoBatchEnabled) {
                liveTracker.setAutoBatch(currentWaveSize, "backpressure_stepdown");
              }
            }
          }

          let delayMs = 0;
          for (const item of toRetry) {
            const candidateDelay = computeJitteredBackoffMs(
              item.entry.attempts,
              deps.config.retryBaseDelayMs,
              deps.config.retryMaxDelayMs,
              item.retryAfterMs,
            );
            if (candidateDelay > delayMs) delayMs = candidateDelay;
          }

          const requeued = toRetry.map((item) => {
            const w = item.entry.worker;
            resetLiveWorkerForRetry(trackers[w.originalIndex], {
              durationMs: w.durationMs,
              promptTokens: w.promptTokens,
              cachedTokens: w.cachedTokens,
              priorExactTokens: w.completionTokens,
            });
            return {
              ...item.entry,
              attempts: item.isSeedStripRetry ? item.entry.attempts : item.entry.attempts + 1,
            };
          });
          queue.unshift(...requeued);

          emitWaveProgress(
            "wave",
            turn,
            waveId,
            activeCount,
            Math.min(queue.length, currentWaveSize),
            `Backpressure detected: retrying ${requeued.length} worker(s) at B=${Math.min(queue.length, currentWaveSize)} after ${delayMs}ms…`,
          );

          try {
            await sleep(delayMs, masterController.signal);
          } catch (sleepErr) {
            if (isAbortError(sleepErr, opts.signal)) {
              cancelUnsettled();
              break;
            }
            throw sleepErr;
          }
        }
      }

      const turnBarrier = computeWaveBarrierMetrics(turnDurationsMs);
      let toolBarrierMs = 0;

      if (turnToolCalls.length > 0 && !masterController.signal.aborted) {
        emitWaveProgress(
          "tools",
          turn,
          turnFirstWaveId,
          activeWorkers.filter((w) => !w.settled).length,
          turnToolCalls.length,
          `Turn ${turn}: executing ${turnToolCalls.length} tool call(s) concurrently…`,
        );

        const activeToolCounts = new Map<number, number>();
        const barrierRes = await executeToolBarrier(turnToolCalls, opts.executeTool, {
          toolTimeoutMs,
          signal: masterController.signal,
          workerPolicies: opts.workerPolicies,
          getWorktreePath: (workerId) =>
            opts.workerWorkspaces?.get(workerId) ?? opts.getWorkerWorktreePath?.(workerId),
          onToolStart: (entry) => {
            deps.researchTelemetry?.recordToolStart({
              agentId: entry.workerId,
              toolName: entry.toolCall.function.name,
              turn: entry.turn,
            });
            const tr = trackers[entry.workerIndex];
            if (!tr) return;
            activeToolCounts.set(entry.workerIndex, (activeToolCounts.get(entry.workerIndex) ?? 0) + 1);
            if (transitionLiveWorker(tr, "tool")) {
              tr.activeTool = entry.toolCall.function.name;
            }
            emitWaveProgress(
              "tools",
              turn,
              turnFirstWaveId,
              activeWorkers.filter((w) => !w.settled).length,
              turnToolCalls.length,
              `Turn ${turn}: ${entry.taskTitle} running ${entry.toolCall.function.name}…`,
            );
          },
          onToolEnd: (entry) => {
            deps.researchTelemetry?.recordToolEnd({
              agentId: entry.workerId,
              toolName: entry.toolCall.function.name,
              turn: entry.turn,
            });
            const tr = trackers[entry.workerIndex];
            if (!tr) return;
            const remaining = Math.max(0, (activeToolCounts.get(entry.workerIndex) ?? 1) - 1);
            activeToolCounts.set(entry.workerIndex, remaining);
            if (remaining === 0) {
              tr.activeTool = undefined;
              if (!workers[entry.workerIndex]?.settled) {
                transitionLiveWorker(tr, "queued");
                deps.researchTelemetry?.setAgentState(entry.workerId, "queued");
              }
            }
          },
        });
        toolBarrierMs = barrierRes.toolBarrierMs;
        totalToolCallsExecuted += barrierRes.totalToolCalls;

        for (const [workerIdx, toolMessages] of barrierRes.resultsByWorker.entries()) {
          const w = workers[workerIdx];
          if (!w || w.settled) continue;
          w.messages.push(...toolMessages);
          w.toolCallsExecuted += toolMessages.length;
        }

        const adaptiveRaw =
          toolBarrierMs > 0
            ? Math.max(basePinTtlS, Math.ceil((toolBarrierMs / 1000) * 2))
            : basePinTtlS;
        currentPinTtlS = cachePinning
          ? clampPinTtlS(adaptiveRaw, modelMeta?.prefixCache?.maxPinTtlS)
          : 0;

        if (opts.workerPolicies) {
          const workerIndicesWithTools = [
            ...new Set(turnToolCalls.map((tc) => tc.workerIndex)),
          ];
          const dirtyCheckRequired =
            opts.requireDirtyCheck === true ||
            Boolean(opts.workerWorkspaces && opts.workerWorkspaces.size > 0) ||
            Boolean(opts.getWorkerWorktreePath);
          for (const workerIdx of workerIndicesWithTools) {
            const w = workers[workerIdx];
            if (!w || w.settled) continue;
            const policy = opts.workerPolicies.get(w.id);
            if (!policy) continue;
            const wtPath =
              opts.workerWorkspaces?.get(w.id) ?? opts.getWorkerWorktreePath?.(w.id);

            let dirtyFiles: string[] = [];
            let checkError: string | undefined;
            if (opts.checkDirtyFiles) {
              try {
                dirtyFiles = await opts.checkDirtyFiles(w.id, wtPath);
              } catch (err) {
                checkError = `dirty-file check threw for worker "${w.id}": ${err instanceof Error ? err.message : String(err)}`;
              }
            } else if (wtPath) {
              const res = await listGitDirtyFilesStrict(wtPath);
              if (res.ok) {
                dirtyFiles = res.files;
              } else if (dirtyCheckRequired) {
                checkError = `git status failed for worker "${w.id}": ${res.error}`;
              }
            } else if (dirtyCheckRequired) {
              checkError = `missing isolated workspace path for required dirty-file check on worker "${w.id}"`;
            }

            if (checkError) {
              const reason = `ownership_violation: ${checkError}`;
              emitFallback({ kind: "ownership_violation", detail: reason });
              w.settled = true;
              w.status = "error";
              w.error = reason;
              deps.researchTelemetry?.setAgentState(w.id, "error", { detail: reason });
              const tr = trackers[w.originalIndex];
              if (tr) {
                tr.state = "error";
                tr.error = reason;
                tr.activeTool = undefined;
                tr.finishedAtMs = Date.now();
              }
              notifyWorkerSettled(w);
              continue;
            }

            if (dirtyFiles.length === 0) continue;
            const unauthorized = !policy.canWrite
              ? dirtyFiles
              : dirtyFiles.filter(
                  (f) => !policy.allowedWriteFiles.includes(normalizeScopedRelPath(f)),
                );
            if (unauthorized.length > 0) {
              let revertErrors: string[] = [];
              if (wtPath && !opts.checkDirtyFiles) {
                revertErrors = await revertUnauthorizedFiles(wtPath, unauthorized);
              }
              const revertSuffix =
                revertErrors.length > 0 ? ` (revert errors: ${revertErrors.join("; ")})` : "";
              const reason = `ownership_violation: worker "${w.id}" (role "${policy.roleId}", ${policy.permissionMode}) mutated unauthorized file(s): [${unauthorized.join(", ")}]${revertSuffix}`;
              emitFallback({
                kind: "ownership_violation",
                detail: reason,
              });
              w.settled = true;
              w.status = "error";
              w.error = reason;
              deps.researchTelemetry?.setAgentState(w.id, "error", { detail: reason });
              const tr = trackers[w.originalIndex];
              if (tr) {
                tr.state = "error";
                tr.error = reason;
                tr.activeTool = undefined;
                tr.finishedAtMs = Date.now();
              }
              notifyWorkerSettled(w);
            }
          }
        }

        if (barrierRes.aborted) {
          cancelUnsettled();
        }
      } else if (turnToolCalls.length > 0 && masterController.signal.aborted) {
        cancelUnsettled();
      }

      turnSummaries.push({
        turn,
        waveId: turnFirstWaveId,
        activeWorkers: activeCount,
        ...(turnPeakSimultaneous > 0 ? { peakSimultaneousAgents: turnPeakSimultaneous } : {}),
        toolCallsExecuted: turnToolCalls.length,
        toolBarrierMs,
        ...(turnBarrier.barrierMs !== undefined ? { barrierMs: turnBarrier.barrierMs } : {}),
        ...(turnBarrier.stragglerRatio !== undefined
          ? { stragglerRatio: turnBarrier.stragglerRatio }
          : {}),
      });
      }
    }

    const results: SwarmWaveWorkerResult[] = workers.map((w) => buildWorkerResult(w));

    const totalDurationMs = Math.max(1, Date.now() - runStartMs);
    const totalPromptTokens = results.reduce((acc, r) => acc + r.promptTokens, 0);
    const totalCachedTokens = results.reduce((acc, r) => acc + r.cachedTokens, 0);
    const totalCompletionTokens = results.reduce((acc, r) => acc + r.completionTokens, 0);
    const aggTokPerSec =
      totalCompletionTokens > 0
        ? Math.round((totalCompletionTokens / (totalDurationMs / 1000)) * 10) / 10
        : null;

    const barrierValues = turnSummaries
      .map((s) => s.barrierMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
    const stragglerValues = turnSummaries
      .map((s) => s.stragglerRatio)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    const barrierMs = barrierValues.length > 0 ? Math.max(...barrierValues) : undefined;
    const stragglerRatio =
      stragglerValues.length > 0
        ? Math.round((stragglerValues.reduce((a, b) => a + b, 0) / stragglerValues.length) * 100) /
          100
        : undefined;

    const estimatedInputSavingsUsd =
      modelMeta?.pricing && totalPromptTokens > 0
        ? computeUsageCostBreakdown(
            {
              promptTokens: totalPromptTokens,
              cachedTokens: totalCachedTokens,
              completionTokens: totalCompletionTokens,
            },
            modelMeta.pricing,
          ).inputSavingsUsd
        : undefined;

    const serverBatchValues = requestMeta
      .map((r) => r.reportedBatchSize)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1);
    const peakServerBatchSize =
      serverBatchValues.length > 0 ? Math.max(...serverBatchValues) : undefined;
    const occupancyValues = requestMeta
      .map((r) => r.physicalBatchOccupancy)
      .filter(
        (v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1,
      );
    const peakPhysicalBatchOccupancy =
      occupancyValues.length > 0 ? Math.max(...occupancyValues) : undefined;
    const avgPhysicalBatchOccupancy =
      occupancyValues.length > 0
        ? Math.round(
            (occupancyValues.reduce((a, b) => a + b, 0) / occupancyValues.length) * 10000,
          ) / 10000
        : undefined;

    const escalations = extractSwarmEscalations(results);
    if (escalations.length > 0) {
      deps.researchTelemetry?.recordEscalation(escalations.length);
    }
    const amortization = computePrefixAmortization({
      totalPromptTokens,
      durationMs: totalDurationMs,
      firstWavePromptTokens,
      firstWaveCachedTokens,
      firstWaveWorkerCount,
      ...(firstWaveWorkerPrompts.length >= 2
        ? {
            workerPromptTokens: firstWaveWorkerPrompts,
            workerCachedTokens: firstWaveWorkerCached,
            ...(effectiveLcpTokens !== undefined ? { lcpTokens: effectiveLcpTokens } : {}),
            ...(effectivePageSizeTokens !== undefined
              ? { pageSizeTokens: effectivePageSizeTokens }
              : {}),
            ...(effectiveSlidingWindowTokens !== undefined
              ? { slidingWindowTokens: effectiveSlidingWindowTokens }
              : {}),
            ...(firstWaveAlignedTokens.length > 0
              ? { measuredAlignedTokens: firstWaveAlignedTokens }
              : {}),
          }
        : {}),
    });
    if (amortization.generalizedPrefixCeiling) {
      deps.researchTelemetry?.recordPrefixCeiling(amortization.generalizedPrefixCeiling);
    }
    if (estimatedInputSavingsUsd !== undefined) {
      deps.researchTelemetry?.recordEstimatedInputSavingsUsd(estimatedInputSavingsUsd);
    }

    const runResult: SwarmWaveRunResult = {
      runId,
      executionPath: "runSwarmWaves",
      swarmId,
      model: opts.model,
      ...(effort ? { effort } : {}),
      batchSize,
      requestedConcurrency: batchSize,
      peakSimultaneousAgents,
      ...(peakServerBatchSize !== undefined ? { peakServerBatchSize } : {}),
      ...(peakPhysicalBatchOccupancy !== undefined ? { peakPhysicalBatchOccupancy } : {}),
      ...(avgPhysicalBatchOccupancy !== undefined ? { avgPhysicalBatchOccupancy } : {}),
      cacheKey,
      barrierMode,
      ...(activeAffinityToken ? { affinityToken: activeAffinityToken } : {}),
      wavesExecuted: Math.max(1, globalWaveCount),
      turnsExecuted: Math.max(1, turnsExecuted),
      totalToolCallsExecuted,
      durationMs: totalDurationMs,
      totalPromptTokens,
      totalCachedTokens,
      totalCompletionTokens,
      aggTokPerSec,
      ...(barrierMs !== undefined ? { barrierMs } : {}),
      ...(stragglerRatio !== undefined ? { stragglerRatio } : {}),
      ...(estimatedInputSavingsUsd !== undefined ? { estimatedInputSavingsUsd } : {}),
      ...(liveTracker.target !== undefined
        ? {
            autoBatchTarget: liveTracker.target,
            autoBatchReason: liveTracker.reason,
            autoBatchObjective: liveTracker.objective,
          }
        : {}),
      escalations,
      escalationNeeded: escalations.length > 0,
      effectivePromptTokPerSec: amortization.effectivePromptTokPerSec,
      firstWaveCacheHitPct: amortization.firstWaveCacheHitPct,
      firstWaveTheoreticalMaxCachePct: amortization.firstWaveTheoreticalMaxCachePct,
      firstWaveCacheEfficiencyPct: amortization.firstWaveCacheEfficiencyPct,
      ...(amortization.generalizedPrefixCeiling
        ? { generalizedPrefixCeiling: amortization.generalizedPrefixCeiling }
        : {}),
      turnSummaries,
      results,
    };

    deps.telemetry.recordSwarmWaveRun(runResult, modelMeta?.pricing, {
      peakWaveSize: peakWaveSize || batchSize,
      lastWaveSize: lastWaveSize || batchSize,
      requestMeta,
    });

    if (tickTimer !== undefined) {
      clearInterval(tickTimer);
    }
    emitWaveProgress(
      "done",
      turnsExecuted,
      `w_${Math.max(1, globalWaveCount)}`,
      0,
      peakWaveSize || batchSize,
      `Finished ${batchSize} worker(s) across ${runResult.turnsExecuted} turn(s) (${totalToolCallsExecuted} tool calls)`,
    );

    return runResult;
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
    if (tickTimer !== undefined) {
      clearInterval(tickTimer);
    }
    opts.signal?.removeEventListener("abort", onParentAbort);
    runState?.signal?.removeEventListener("abort", onRunStateAbort);
    if (deps.config.sendExtensionHeaders && opts.ephemeral !== false) {
      void deps.completeSwarm(swarmId, {
        reason: masterController.signal.aborted ? "cancelled" : "completed",
        cacheKeys: [cacheKey],
        ...(prefixFingerprint ? { prefixHashes: [prefixFingerprint.prefixHash] } : {}),
        model: opts.model,
        sessionId,
      });
    }
  }
}
