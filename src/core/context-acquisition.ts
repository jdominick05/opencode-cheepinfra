import {
  computeCanonicalMessagesPrefixFingerprint,
  computeHierarchicalCacheKey,
  createRunId,
  deduplicateTasks,
} from "./cache-key.js";
import type { CheepInfraClient } from "./client.js";
import {
  formatTenantScopedProjectId,
  type ExperimentRunState,
  type OrchestrationMode,
} from "./experiment.js";
import { clampPinTtlS, createSwarmId, type PrefixFingerprint } from "./protocol.js";
import type { ResearchTelemetryRecorder, TokenTotalsBucket } from "./research-telemetry.js";
import { canonicalizeToolDefinitions } from "./stabilizer.js";
import type {
  ChatMessage,
  ChatToolDefinition,
  SwarmTaskInput,
  SwarmTaskResult,
  SwarmToolExecutor,
  SwarmWaveWorkerResult,
} from "./types.js";
import {
  WRITE_TOOL_NAMES,
  buildDefaultReadOnlyPolicy,
  buildResearchGatherPlan,
  type AnyWorkerRoleId,
  type WorkerOwnershipPolicy,
} from "./worker-roles.js";

export interface EvidenceBrief {
  readonly workerId: string;
  readonly roleId: AnyWorkerRoleId;
  readonly title: string;
  readonly status: "ok" | "max_turns" | "error" | "cancelled";
  readonly completedAtMs: number;
  readonly text: string;
  readonly byteLength: number;
}

export interface ContextAcquisitionTelemetry {
  orchestrationMode: Extract<OrchestrationMode, "research_gather" | "research_gather_prefill">;
  researchWorkerCount: number;
  researchPhaseMs: number;
  workerCompletionTimestampsMs: number[];
  evidenceBytesTotal: number;
  prefillWarmCount: number;
  prefillWarmSucceeded: number;
  prefillWarmCoalesced: number;
  prefillWarmTotalMs: number;
  prefillWarmOverlapMs: number;
  prefillWarmPromptTokensTotal: number;
  prefillWarmAlignedTokensLast: number | null;
  timeToFirstEditMs: number | null;
  implPhaseMs: number;
  implFirstTurnTtftMs: number | null;
  implFirstTurnPromptTokens: number;
  implFirstTurnCachedTokens: number;
  implFirstTurnCacheHitPct: number | null;
  tokensByPhase: {
    research: TokenTotalsBucket;
    prefill_warm: TokenTotalsBucket;
    implementation: TokenTotalsBucket;
  };
}

export interface ContextAcquisitionRunOptions {
  client: CheepInfraClient;
  model: string;
  mode: Extract<OrchestrationMode, "research_gather" | "research_gather_prefill">;
  taskId: string;
  taskTitle: string;
  taskPrompt: string;
  mainSystemPrompt?: string;
  mainImplTriggerPrompt?: string;
  sharedContext?: string;
  srcFiles?: string[];
  researchWorkerCount?: number;
  researchTasks?: SwarmTaskInput[];
  researchPolicies?: ReadonlyMap<string, WorkerOwnershipPolicy>;
  researchTools?: ChatToolDefinition[];
  executeResearchTool?: SwarmToolExecutor;
  researchMaxTurns?: number;
  researchWorkerWorkspaces?: Map<string, string>;
  requireDirtyCheck?: boolean;
  mainTools?: ChatToolDefinition[];
  executeMainTool?: SwarmToolExecutor;
  mainMaxTurns?: number;
  mainWorkerWorkspaces?: Map<string, string>;
  toolTimeoutMs?: number;
  maxBriefChars?: number;
  gatherDeadlineMs?: number;
  prefillMinNewTokens?: number;
  pinTtlS?: number;
  effort?: string;
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  sessionId?: string;
  rootSessionId?: string;
  runState?: ExperimentRunState;
  researchTelemetry?: ResearchTelemetryRecorder;
  checkDirtyFiles?: (workerId: string, worktreePath?: string) => Promise<string[]>;
  signal?: AbortSignal;
}

export interface ContextAcquisitionRunResult {
  researchResults: Array<SwarmTaskResult | SwarmWaveWorkerResult>;
  mainResult: SwarmTaskResult | SwarmWaveWorkerResult;
  assembledMessages: ChatMessage[];
  evidenceBriefs: EvidenceBrief[];
  canonicalMainTools: ChatToolDefinition[];
  mainCacheKey: string;
  lastWarmAffinityToken?: string;
  telemetry: ContextAcquisitionTelemetry;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function createEmptyTokenBucket(): TokenTotalsBucket {
  return {
    requests: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
  };
}

function sumTokensFromResults(
  results: Array<SwarmTaskResult | SwarmWaveWorkerResult>,
): TokenTotalsBucket {
  const bucket = createEmptyTokenBucket();
  for (const r of results) {
    bucket.requests += "turns" in r ? Math.max(1, r.turns) : 1;
    bucket.promptTokens += Math.max(0, r.promptTokens);
    bucket.cachedPromptTokens += Math.max(0, r.cachedTokens);
    bucket.completionTokens += Math.max(0, r.completionTokens);
  }
  return bucket;
}

function mergeIntervalOverlapMs(
  intervals: Array<{ start: number; end: number }>,
  windowStart: number,
  windowEnd: number,
): number {
  if (windowEnd <= windowStart || intervals.length === 0) return 0;
  const clipped = intervals
    .map((iv) => ({
      start: Math.max(windowStart, iv.start),
      end: Math.min(windowEnd, iv.end),
    }))
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  if (clipped.length === 0) return 0;
  let total = 0;
  let curStart = clipped[0].start;
  let curEnd = clipped[0].end;
  for (let i = 1; i < clipped.length; i += 1) {
    const next = clipped[i];
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  total += curEnd - curStart;
  return Math.max(0, Math.round(total));
}

function toolResultLooksSuccessful(result: string | Record<string, unknown>): boolean {
  if (typeof result === "object" && result !== null) {
    return !("error" in result && Boolean(result.error));
  }
  const trimmed = result.trim();
  if (!trimmed) return true;
  if (/^error\b/i.test(trimmed)) return false;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && "error" in parsed && Boolean(parsed.error)) {
        return false;
      }
    } catch {
      // Non-JSON string output treated as success.
    }
  }
  return true;
}

/**
 * Formats a completed research worker's output into a deterministic,
 * length-bounded evidence brief safe for append-only canonical context assembly.
 */
export function formatEvidenceBrief(
  workerResult: SwarmTaskResult | SwarmWaveWorkerResult,
  opts?: { roleId?: AnyWorkerRoleId; maxBriefChars?: number },
): string {
  const maxChars = Math.max(128, Math.floor(opts?.maxBriefChars ?? 4_000));
  const roleLabel = opts?.roleId ?? "research";
  const header = `[evidence | role=${roleLabel} | worker=${workerResult.id} | status=${workerResult.status}]\n`;
  const rawBody =
    workerResult.content?.trim() ||
    (workerResult.error ? `Error: ${workerResult.error}` : "(no findings returned)");
  const budget = Math.max(0, maxChars - header.length);
  if (rawBody.length <= budget) {
    return `${header}${rawBody}`;
  }
  const suffix = "\n...[truncated]";
  if (budget <= suffix.length) {
    return header.slice(0, maxChars);
  }
  return `${header}${rawBody.slice(0, budget - suffix.length)}${suffix}`;
}

/**
 * Strictly append-only canonical message list assembler.
 * Earlier prefix messages are NEVER mutated or reordered once appended so
 * incremental `/v1/prefix/warm` calls stay byte-for-byte prefix-aligned with
 * the final single main implementation request.
 */
export class CanonicalContextAssembler {
  private readonly messages: ChatMessage[] = [];
  private readonly briefs: EvidenceBrief[] = [];
  private evidenceBytes = 0;

  constructor(opts: { systemPrompt?: string; taskPrompt: string }) {
    const sys = opts.systemPrompt?.trim();
    if (sys) {
      this.messages.push({ role: "system", content: sys });
    }
    this.messages.push({ role: "user", content: opts.taskPrompt });
  }

  appendEvidence(opts: {
    workerId: string;
    roleId: AnyWorkerRoleId;
    title: string;
    status: "ok" | "max_turns" | "error" | "cancelled";
    completedAtMs: number;
    text: string;
  }): EvidenceBrief {
    const byteLength = Buffer.byteLength(opts.text, "utf8");
    const brief: EvidenceBrief = {
      workerId: opts.workerId,
      roleId: opts.roleId,
      title: opts.title,
      status: opts.status,
      completedAtMs: opts.completedAtMs,
      text: opts.text,
      byteLength,
    };
    this.briefs.push(brief);
    this.evidenceBytes += byteLength;
    this.messages.push({ role: "user", content: opts.text });
    return brief;
  }

  snapshotMessages(): ChatMessage[] {
    return this.messages.map((m) => ({ ...m }));
  }

  getMessageCharCount(): number {
    let total = 0;
    for (const m of this.messages) {
      if (typeof m.content === "string") total += m.content.length;
    }
    return total;
  }

  getEvidenceBriefs(): EvidenceBrief[] {
    return [...this.briefs];
  }

  getEvidenceBytesTotal(): number {
    return this.evidenceBytes;
  }

  buildCanonicalPrefixText(): string {
    return this.messages
      .map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`)
      .join("\n\0\n");
  }
}

export interface IncrementalPrefillStats {
  prefillWarmCount: number;
  prefillWarmSucceeded: number;
  prefillWarmCoalesced: number;
  prefillWarmTotalMs: number;
  prefillWarmPromptTokensTotal: number;
  prefillWarmAlignedTokensLast: number | null;
  lastCompletedWarmAffinityToken?: string;
  lastCompletedWarmMessages?: ChatMessage[];
  lastWarmedPrefixFingerprint?: PrefixFingerprint;
  intervals: Array<{ start: number; end: number }>;
}

/**
 * Serialized, latest-wins incremental `/v1/prefix/warm` dispatcher.
 * Overlapping completions coalesce into a single follow-up warm covering the
 * latest append-only message snapshot, and warms with fewer than
 * `minNewTokens` newly appended tokens are skipped.
 */
export class IncrementalPrefillQueue {
  private readonly client: CheepInfraClient;
  private readonly model: string;
  private readonly cacheKey: string;
  private readonly tools: ChatToolDefinition[];
  private readonly swarmId: string;
  private readonly sessionId: string;
  private readonly pinTtlS: number;
  private readonly minNewTokens: number;
  private readonly signal?: AbortSignal;
  private readonly assembler: CanonicalContextAssembler;
  private readonly researchTelemetry?: ResearchTelemetryRecorder;

  private activePromise: Promise<void> | null = null;
  private dirty = false;
  private pendingCoalesceCount = 0;
  private lastWarmedChars = 0;
  private warmCount = 0;
  private warmSucceeded = 0;
  private warmCoalesced = 0;
  private warmTotalMs = 0;
  private warmPromptTokensTotal = 0;
  private warmAlignedTokensLast: number | null = null;
  private lastAffinityToken?: string;
  private lastWarmMessages?: ChatMessage[];
  private lastWarmedPrefixFingerprint?: PrefixFingerprint;
  private readonly intervals: Array<{ start: number; end: number }> = [];

  constructor(opts: {
    client: CheepInfraClient;
    model: string;
    cacheKey: string;
    tools: ChatToolDefinition[];
    swarmId: string;
    sessionId: string;
    pinTtlS: number;
    minNewTokens: number;
    assembler: CanonicalContextAssembler;
    researchTelemetry?: ResearchTelemetryRecorder;
    signal?: AbortSignal;
  }) {
    this.client = opts.client;
    this.model = opts.model;
    this.cacheKey = opts.cacheKey;
    this.tools = opts.tools;
    this.swarmId = opts.swarmId;
    this.sessionId = opts.sessionId;
    this.pinTtlS = opts.pinTtlS;
    this.minNewTokens = Math.max(0, Math.floor(opts.minNewTokens));
    this.assembler = opts.assembler;
    this.researchTelemetry = opts.researchTelemetry;
    this.signal = opts.signal;
    this.lastWarmedChars = 0;
  }

  private hasEnoughNewTokens(): boolean {
    const curChars = this.assembler.getMessageCharCount();
    const deltaChars = Math.max(0, curChars - this.lastWarmedChars);
    return estimateTokens("x".repeat(deltaChars)) >= this.minNewTokens;
  }

  notifyAppend(): void {
    if (this.signal?.aborted) return;
    if (this.client.isPrefixWarmUnsupported()) return;

    if (this.activePromise) {
      if (this.dirty) {
        this.warmCoalesced += 1;
      } else {
        this.dirty = true;
      }
      this.pendingCoalesceCount += 1;
      return;
    }

    if (!this.hasEnoughNewTokens()) {
      return;
    }

    this.launchNext();
  }

  private launchNext(): void {
    if (this.signal?.aborted || this.client.isPrefixWarmUnsupported()) {
      this.dirty = false;
      return;
    }

    const payloadMessages = this.assembler.snapshotMessages();
    const charsSnapshot = this.assembler.getMessageCharCount();
    const prefixText = this.assembler.buildCanonicalPrefixText();
    const fp = computeCanonicalMessagesPrefixFingerprint(payloadMessages, this.tools);

    this.dirty = false;
    this.pendingCoalesceCount = 0;
    this.warmCount += 1;
    const warmSeq = this.warmCount;
    const startMs = Date.now();

    this.activePromise = (async () => {
      try {
        const res = await this.client.warmPrefix({
          model: this.model,
          cacheKey: this.cacheKey,
          prefixHash: fp.prefixHash,
          prefixBytes: fp.prefixBytes,
          prefix: prefixText,
          messages: payloadMessages,
          ...(this.tools.length > 0 ? { tools: this.tools } : {}),
          swarmId: this.swarmId,
          sessionId: this.sessionId,
          pinTtlS: this.pinTtlS,
          signal: this.signal,
        });
        const endMs = Date.now();
        const durationMs = Math.max(0, endMs - startMs);
        this.intervals.push({ start: startMs, end: endMs });
        this.warmTotalMs += durationMs;

        if (res.ok) {
          this.warmSucceeded += 1;
          this.lastWarmedChars = charsSnapshot;
          this.lastWarmMessages = payloadMessages;
          this.lastWarmedPrefixFingerprint = fp;
          if (res.affinityToken) {
            this.lastAffinityToken = res.affinityToken;
          }
          if (typeof res.promptTokens === "number" && Number.isFinite(res.promptTokens)) {
            this.warmPromptTokensTotal += Math.max(0, Math.floor(res.promptTokens));
          }
          const aligned = res.prefixAlignedTokens ?? res.pageAlignedTokens;
          if (typeof aligned === "number" && Number.isFinite(aligned)) {
            this.warmAlignedTokensLast = Math.floor(aligned);
          }
        } else {
          this.researchTelemetry?.recordFallback({
            kind: "prefill_warm_degraded",
            detail: `Incremental prefix warm #${warmSeq} returned ok=false (status=${res.status ?? "unknown"}); continuing without blocking.`,
            from: res.status ?? "error",
            to: "unwarmed",
          });
        }

        this.researchTelemetry?.recordEvent("context.prefill_warm", {
          warmSeq,
          ok: res.ok,
          httpStatus: res.status ?? null,
          durationMs,
          messageCount: payloadMessages.length,
          prefixBytes: fp.prefixBytes,
          promptTokens: res.promptTokens ?? 0,
          alignedTokens: res.prefixAlignedTokens ?? res.pageAlignedTokens ?? null,
          pinTtlS: res.pinTtlS ?? this.pinTtlS,
          coalescedTotal: this.warmCoalesced,
        });
      } catch {
        const endMs = Date.now();
        this.intervals.push({ start: startMs, end: endMs });
        this.warmTotalMs += Math.max(0, endMs - startMs);
      }
    })().finally(() => {
      this.activePromise = null;
      if (this.dirty && !this.signal?.aborted && !this.client.isPrefixWarmUnsupported()) {
        if (this.hasEnoughNewTokens()) {
          this.launchNext();
        } else {
          // Coalesced completion added fewer than minNewTokens; clear flag cleanly.
          this.dirty = false;
        }
      }
    });
  }

  async drain(): Promise<void> {
    if (this.dirty && !this.activePromise && this.hasEnoughNewTokens()) {
      this.launchNext();
    }
    while (this.activePromise) {
      await this.activePromise;
    }
  }

  getStats(): IncrementalPrefillStats {
    return {
      prefillWarmCount: this.warmCount,
      prefillWarmSucceeded: this.warmSucceeded,
      prefillWarmCoalesced: this.warmCoalesced,
      prefillWarmTotalMs: this.warmTotalMs,
      prefillWarmPromptTokensTotal: this.warmPromptTokensTotal,
      prefillWarmAlignedTokensLast: this.warmAlignedTokensLast,
      ...(this.lastAffinityToken ? { lastCompletedWarmAffinityToken: this.lastAffinityToken } : {}),
      ...(this.lastWarmMessages ? { lastCompletedWarmMessages: this.lastWarmMessages } : {}),
      ...(this.lastWarmedPrefixFingerprint
        ? { lastWarmedPrefixFingerprint: this.lastWarmedPrefixFingerprint }
        : {}),
      intervals: [...this.intervals],
    };
  }
}

/**
 * Runs the two-stage context-acquisition pipeline:
 * - Stage A: parallel read-only context acquisition (`N = 4` default, `2..8`)
 *   with strict fail-closed read-only ownership policies.
 * - Stage B: deterministic append-only context assembly + optional serialized
 *   latest-wins `/v1/prefix/warm` (`research_gather_prefill` only), followed by
 *   a single solo main implementation & verification agent (`B = 1`).
 */
export async function runContextAcquisitionPipeline(
  opts: ContextAcquisitionRunOptions,
): Promise<ContextAcquisitionRunResult> {
  const pipelineStartMs = Date.now();
  const expCfg = opts.client.getExperimentSnapshot()?.config ?? opts.client.config.experiment;
  const maxBriefChars = Math.max(
    128,
    Math.floor(opts.maxBriefChars ?? expCfg?.maxBriefChars ?? 4_000),
  );
  const prefillMinNewTokens = Math.max(
    0,
    Math.floor(opts.prefillMinNewTokens ?? expCfg?.prefillMinNewTokens ?? 128),
  );
  const gatherDeadlineMs = opts.gatherDeadlineMs ?? expCfg?.gatherDeadlineMs;
  const rawWorkerCount = opts.researchWorkerCount ?? expCfg?.researchGatherWorkers ?? 4;
  const workerCount = Math.max(2, Math.min(8, Math.floor(rawWorkerCount)));

  const sessionId = opts.sessionId ?? `ctx_${createRunId()}`;
  const rootSessionId = opts.rootSessionId ?? sessionId;
  const mainSwarmId = createSwarmId();
  const researchSwarmId = `${mainSwarmId}_gather`;
  const scopedProjectId = formatTenantScopedProjectId(
    opts.client.config.providerId,
    expCfg?.tenantId,
    expCfg?.experimentId,
  );
  const mainCacheKey = computeHierarchicalCacheKey({
    projectId: scopedProjectId,
    rootSessionId,
    sessionId,
    canonicalPrefix: opts.mainSystemPrompt ?? opts.sharedContext ?? opts.taskPrompt,
    isSwarmCohort: false,
  }).cacheKey;

  const modelMeta = opts.client.getCachedModel(opts.model);
  const cacheSharing = expCfg?.cacheControls?.cacheSharing !== false;
  const cachePinning = expCfg?.cacheControls?.cachePinning !== false;
  const pinTtlS = cachePinning
    ? clampPinTtlS(
        opts.pinTtlS ?? 60,
        Math.min(120, modelMeta?.prefixCache?.maxPinTtlS ?? 120),
      )
    : 0;

  const canonicalMainTools = (
    Array.isArray(opts.mainTools) && opts.mainTools.length > 0
      ? canonicalizeToolDefinitions(opts.mainTools)
      : []
  ) as ChatToolDefinition[];

  const plan =
    opts.researchTasks && opts.researchTasks.length > 0
      ? (() => {
          const deduped = deduplicateTasks(opts.researchTasks);
          const policies = new Map<string, WorkerOwnershipPolicy>();
          for (const t of deduped) {
            const explicit = opts.researchPolicies?.get(t.id);
            policies.set(
              t.id,
              explicit ?? buildDefaultReadOnlyPolicy(t.id, t.roleType ?? "research_read_only"),
            );
          }
          return {
            tasks: deduped,
            policies,
            workerCount: deduped.length,
          };
        })()
      : buildResearchGatherPlan({
          taskId: opts.taskId,
          taskTitle: opts.taskTitle,
          taskPrompt: opts.taskPrompt,
          sharedContext: opts.sharedContext,
          srcFiles: opts.srcFiles,
          workerCount,
          maxBriefChars,
        });

  const roleByWorkerId = new Map<string, AnyWorkerRoleId>();
  for (const t of plan.tasks) {
    const pol = plan.policies.get(t.id ?? "");
    if (pol) {
      roleByWorkerId.set(pol.workerId, pol.roleId);
    } else if (t.id && t.roleType) {
      roleByWorkerId.set(t.id, t.roleType);
    }
  }

  const assembler = new CanonicalContextAssembler({
    systemPrompt: opts.mainSystemPrompt,
    taskPrompt: opts.taskPrompt,
  });

  const isPrefillMode = opts.mode === "research_gather_prefill";
  if (isPrefillMode && !cacheSharing) {
    opts.researchTelemetry?.recordFallback({
      kind: "prefill_warm_skipped_cache_sharing_disabled",
      detail: "Skipping incremental /v1/prefix/warm calls because cacheControls.cacheSharing=false.",
    });
  }
  const prefillQueue =
    isPrefillMode && cacheSharing
      ? new IncrementalPrefillQueue({
          client: opts.client,
          model: opts.model,
          cacheKey: mainCacheKey,
          tools: canonicalMainTools,
          swarmId: mainSwarmId,
          sessionId,
          pinTtlS,
          minNewTokens: prefillMinNewTokens,
          assembler,
          researchTelemetry: opts.researchTelemetry,
          signal: opts.signal,
        })
      : undefined;

  const seenCompleted = new Set<string>();
  const workerCompletionTimestampsMs: number[] = [];
  const partialResultsById = new Map<string, SwarmTaskResult | SwarmWaveWorkerResult>();

  const handleWorkerComplete = (res: SwarmTaskResult | SwarmWaveWorkerResult) => {
    if (gatherDeadlineHit && res.status === "cancelled") return;
    if (seenCompleted.has(res.id)) return;
    seenCompleted.add(res.id);
    partialResultsById.set(res.id, res);
    const nowMs = Date.now();
    workerCompletionTimestampsMs.push(Math.max(0, nowMs - pipelineStartMs));

    const roleId = roleByWorkerId.get(res.id) ?? "research";
    const briefText = formatEvidenceBrief(res, { roleId, maxBriefChars });
    assembler.appendEvidence({
      workerId: res.id,
      roleId,
      title: res.title,
      status: res.status,
      completedAtMs: nowMs,
      text: briefText,
    });
    prefillQueue?.notifyAppend();
  };

  // Stage A — Parallel Read-Only Context Acquisition
  const researchStartMs = Date.now();
  const stageAController = new AbortController();
  const onParentAbort = () => stageAController.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) {
      stageAController.abort(opts.signal.reason);
    } else {
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  let gatherDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let gatherDeadlineHit = false;
  if (typeof gatherDeadlineMs === "number" && gatherDeadlineMs > 0) {
    gatherDeadlineTimer = setTimeout(() => {
      if (!stageAController.signal.aborted) {
        gatherDeadlineHit = true;
        opts.researchTelemetry?.recordFallback({
          kind: "gather_deadline_partial",
          detail: `Stage A gather deadline (${gatherDeadlineMs}ms) reached; proceeding with ${seenCompleted.size}/${plan.tasks.length} completed worker brief(s).`,
        });
        stageAController.abort(new DOMException("gather_deadline_partial", "AbortError"));
      }
    }, Math.max(1, gatherDeadlineMs));
    gatherDeadlineTimer.unref?.();
  }

  let researchResults: Array<SwarmTaskResult | SwarmWaveWorkerResult> = [];
  const effectiveResearchSharedContext = opts.sharedContext ?? opts.taskPrompt;
  const savedCap = opts.client.getConcurrencyBudget().snapshot().maxActiveSequences;
  try {
    if (savedCap < plan.tasks.length) {
      opts.client.getConcurrencyBudget().setMaxActiveSequences(plan.tasks.length);
    }
    if (opts.researchTools && opts.researchTools.length > 0 && opts.executeResearchTool) {
      const waveRes = await opts.client.runSwarmWaves({
        model: opts.model,
        tasks: [...plan.tasks],
        tools: opts.researchTools,
        executeTool: opts.executeResearchTool,
        sharedContext: effectiveResearchSharedContext,
        maxTurns: opts.researchMaxTurns ?? 4,
        toolTimeoutMs: opts.toolTimeoutMs,
        effort: opts.effort,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        seed: opts.seed,
        sessionId: `${sessionId}_gather`,
        swarmId: researchSwarmId,
        parentAgentId: rootSessionId,
        rootSessionId,
        role: "worker",
        hierarchyDepth: 1,
        workerPolicies: plan.policies,
        workerWorkspaces: opts.researchWorkerWorkspaces,
        requireDirtyCheck:
          opts.requireDirtyCheck ??
          Boolean(opts.researchWorkerWorkspaces && opts.researchWorkerWorkspaces.size > 0),
        singleImplementerOnly: true,
        checkDirtyFiles: opts.checkDirtyFiles,
        runState: opts.runState,
        signal: stageAController.signal,
        onWorkerComplete: handleWorkerComplete,
      });
      researchResults = waveRes.results;
    } else {
      const runRes = await opts.client.runParallelSwarm({
        model: opts.model,
        tasks: [...plan.tasks],
        sharedContext: effectiveResearchSharedContext,
        effort: opts.effort,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        seed: opts.seed,
        sessionId: `${sessionId}_gather`,
        swarmId: researchSwarmId,
        parentAgentId: rootSessionId,
        rootSessionId,
        role: "worker",
        hierarchyDepth: 1,
        runState: opts.runState,
        signal: stageAController.signal,
        onWorkerComplete: handleWorkerComplete,
      });
      researchResults = runRes.results;
    }
  } finally {
    if (gatherDeadlineTimer !== undefined) {
      clearTimeout(gatherDeadlineTimer);
    }
    opts.signal?.removeEventListener("abort", onParentAbort);
    opts.client.getConcurrencyBudget().setMaxActiveSequences(savedCap);
  }

  for (const r of researchResults) {
    if (r.status !== "cancelled" || !gatherDeadlineHit) {
      handleWorkerComplete(r);
    }
  }
  const researchEndMs = Date.now();
  const researchPhaseMs = Math.max(0, researchEndMs - researchStartMs);

  opts.researchTelemetry?.recordEvent("context.research_complete", {
    orchestrationMode: opts.mode,
    researchWorkerCount: plan.tasks.length,
    completedCount: seenCompleted.size,
    gatherDeadlineHit,
    researchPhaseMs,
    evidenceBytesTotal: assembler.getEvidenceBytesTotal(),
  });

  // Drain any in-flight incremental warm before launching main implementation.
  if (prefillQueue) {
    await prefillQueue.drain();
  }
  const prefillStats: IncrementalPrefillStats = prefillQueue
    ? prefillQueue.getStats()
    : {
        prefillWarmCount: 0,
        prefillWarmSucceeded: 0,
        prefillWarmCoalesced: 0,
        prefillWarmTotalMs: 0,
        prefillWarmPromptTokensTotal: 0,
        prefillWarmAlignedTokensLast: null,
        intervals: [],
      };
  const prefillWarmOverlapMs = mergeIntervalOverlapMs(
    prefillStats.intervals,
    researchStartMs,
    researchEndMs,
  );

  // Stage B — Single Main Implementation & Verification Agent (B = 1)
  const assembledMessages = assembler.snapshotMessages();
  const implTrigger =
    opts.mainImplTriggerPrompt?.trim() ||
    `Using the collected evidence briefs above, implement the solution solo (B=1) for "${opts.taskTitle}", run relevant checks, and summarize your verified changes.`;
  const mainInitialMessages: ChatMessage[] = [
    ...assembledMessages,
    { role: "user", content: implTrigger },
  ];
  const mainPrefixFingerprint =
    prefillStats.lastWarmedPrefixFingerprint ??
    computeCanonicalMessagesPrefixFingerprint(mainInitialMessages, canonicalMainTools);

  const mainWorkerId = `${opts.taskId}_main_impl`;
  let timeToFirstEditMs: number | null = null;
  let implFirstTurnTtftMs: number | null = null;
  let implFirstTurnPromptTokens = 0;
  let implFirstTurnCachedTokens = 0;
  let capturedFirstTurnMetrics = false;

  const baseExecMain = opts.executeMainTool;
  const wrappedMainTool: SwarmToolExecutor | undefined = baseExecMain
    ? async (ctx) => {
        const result = await baseExecMain(ctx);
        const toolName = ctx.toolCall.function.name.trim().toLowerCase();
        if (
          timeToFirstEditMs === null &&
          WRITE_TOOL_NAMES.has(toolName) &&
          toolResultLooksSuccessful(result)
        ) {
          timeToFirstEditMs = Math.max(0, Date.now() - pipelineStartMs);
          opts.researchTelemetry?.recordEvent("context.first_edit", {
            orchestrationMode: opts.mode,
            workerId: ctx.workerId,
            toolName,
            timeToFirstEditMs,
          });
        }
        return result;
      }
    : undefined;

  const implStartMs = Date.now();
  let mainResult: SwarmTaskResult | SwarmWaveWorkerResult;
  const mainTask: SwarmTaskInput = {
    id: mainWorkerId,
    title: `[Main Implementer] ${opts.taskTitle}`,
    prompt: implTrigger,
    initialMessages: mainInitialMessages,
  };

  const savedCapBeforeImpl = opts.client.getConcurrencyBudget().snapshot().maxActiveSequences;
  const turn1StartRef = { ms: Date.now() };
  try {
    opts.client.getConcurrencyBudget().setMaxActiveSequences(1);
    if (canonicalMainTools.length > 0 && wrappedMainTool) {
      const implWaveRes = await opts.client.runSwarmWaves({
        model: opts.model,
        tasks: [mainTask],
        tools: canonicalMainTools,
        executeTool: wrappedMainTool,
        workerWorkspaces: opts.mainWorkerWorkspaces,
        maxTurns: opts.mainMaxTurns ?? 12,
        toolTimeoutMs: opts.toolTimeoutMs,
        effort: opts.effort,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        seed: opts.seed,
        sessionId,
        swarmId: mainSwarmId,
        cacheKey: mainCacheKey,
        affinityToken: prefillStats.lastCompletedWarmAffinityToken,
        prefixFingerprint: mainPrefixFingerprint,
        stabilizePrompt: false,
        pinTtlS,
        parentAgentId: rootSessionId,
        rootSessionId,
        role: "solo",
        hierarchyDepth: 0,
        runState: opts.runState,
        signal: opts.signal,
      });
      mainResult = implWaveRes.results[0];
    } else {
      const implSingleRes = await opts.client.runParallelSwarm({
        model: opts.model,
        tasks: [mainTask],
        effort: opts.effort,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        seed: opts.seed,
        sessionId,
        swarmId: mainSwarmId,
        cacheKey: mainCacheKey,
        affinityToken: prefillStats.lastCompletedWarmAffinityToken,
        prefixFingerprint: mainPrefixFingerprint,
        stabilizePrompt: false,
        pinTtlS,
        parentAgentId: rootSessionId,
        rootSessionId,
        role: "solo",
        hierarchyDepth: 0,
        runState: opts.runState,
        signal: opts.signal,
      });
      mainResult = implSingleRes.results[0];
    }
  } finally {
    opts.client.getConcurrencyBudget().setMaxActiveSequences(savedCapBeforeImpl);
  }
  const implPhaseMs = Math.max(0, Date.now() - implStartMs);

  // Extract turn-1 metrics cleanly from researchTelemetry events for mainWorkerId when available,
  // falling back to mainResult summary metrics (accurate for single-turn impl runs).
  if (opts.researchTelemetry) {
    const events = opts.researchTelemetry.getEvents();
    const firstComplete = events.find(
      (e) =>
        e.type === "request.complete" &&
        e.data.agentId === mainWorkerId &&
        typeof e.data.promptTokens === "number",
    );
    if (firstComplete) {
      capturedFirstTurnMetrics = true;
      implFirstTurnTtftMs =
        typeof firstComplete.data.ttftMs === "number" ? firstComplete.data.ttftMs : mainResult.ttftMs;
      implFirstTurnPromptTokens = Math.max(0, Math.floor(firstComplete.data.promptTokens as number));
      implFirstTurnCachedTokens = Math.max(
        0,
        Math.floor(
          typeof firstComplete.data.cachedTokens === "number"
            ? firstComplete.data.cachedTokens
            : 0,
        ),
      );
    }
  }
  if (!capturedFirstTurnMetrics) {
    implFirstTurnTtftMs = mainResult.ttftMs ?? (turn1StartRef.ms ? null : null);
    implFirstTurnPromptTokens = Math.max(0, mainResult.promptTokens);
    implFirstTurnCachedTokens = Math.max(0, mainResult.cachedTokens);
  }

  const implFirstTurnCacheHitPct =
    implFirstTurnPromptTokens > 0
      ? Math.round(
          (Math.min(implFirstTurnPromptTokens, implFirstTurnCachedTokens) /
            implFirstTurnPromptTokens) *
            10_000,
        ) / 100
      : null;

  const researchTokens = sumTokensFromResults(researchResults);
  const prefillWarmTokens: TokenTotalsBucket = {
    requests: prefillStats.prefillWarmCount,
    promptTokens: prefillStats.prefillWarmPromptTokensTotal,
    cachedPromptTokens: 0,
    completionTokens: 0,
  };
  const implTokens = sumTokensFromResults([mainResult]);

  const telemetry: ContextAcquisitionTelemetry = {
    orchestrationMode: opts.mode,
    researchWorkerCount: plan.tasks.length,
    researchPhaseMs,
    workerCompletionTimestampsMs,
    evidenceBytesTotal: assembler.getEvidenceBytesTotal(),
    prefillWarmCount: prefillStats.prefillWarmCount,
    prefillWarmSucceeded: prefillStats.prefillWarmSucceeded,
    prefillWarmCoalesced: prefillStats.prefillWarmCoalesced,
    prefillWarmTotalMs: prefillStats.prefillWarmTotalMs,
    prefillWarmOverlapMs,
    prefillWarmPromptTokensTotal: prefillStats.prefillWarmPromptTokensTotal,
    prefillWarmAlignedTokensLast: prefillStats.prefillWarmAlignedTokensLast,
    timeToFirstEditMs,
    implPhaseMs,
    implFirstTurnTtftMs,
    implFirstTurnPromptTokens,
    implFirstTurnCachedTokens,
    implFirstTurnCacheHitPct,
    tokensByPhase: {
      research: researchTokens,
      prefill_warm: prefillWarmTokens,
      implementation: implTokens,
    },
  };

  opts.researchTelemetry?.recordContextAcquisition(telemetry);

  return {
    researchResults,
    mainResult,
    assembledMessages,
    evidenceBriefs: assembler.getEvidenceBriefs(),
    canonicalMainTools,
    mainCacheKey,
    ...(prefillStats.lastCompletedWarmAffinityToken
      ? { lastWarmAffinityToken: prefillStats.lastCompletedWarmAffinityToken }
      : {}),
    telemetry,
  };
}
