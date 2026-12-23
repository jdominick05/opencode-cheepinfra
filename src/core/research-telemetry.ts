import type { ContextAcquisitionTelemetry } from "./context-acquisition.js";
import type { BudgetTransitionEvent, ConcurrencyBudgetSnapshot } from "./concurrency-budget.js";
import {
  VALID_TREATMENT_IDS,
  computeConfigHash,
  type ExperimentConfigSnapshot,
  type ExperimentFallbackEvent,
  type OrchestrationMode,
  type TreatmentId,
  type UnsupportedControlNotice,
} from "./experiment.js";
import type { GeneralizedPrefixCeiling } from "./hierarchy.js";
import type { SwarmVerificationReport, TopologyTreatment } from "./types.js";
import type { WorkspaceIntegrationReport } from "./workspace-isolation.js";

export const RESEARCH_SCHEMA_VERSION = "cheepinfra.research.v1";

export type AgentLifecycleState =
  | "queued"
  | "warming"
  | "blocked_budget"
  | "streaming"
  | "executing_tool"
  | "waiting_children"
  | "done"
  | "error"
  | "cancelled";

export type ResearchEventType =
  | "experiment.start"
  | "run_start"
  | "experiment.end"
  | "agent.spawn"
  | "agent.state"
  | "request.start"
  | "request.ttft"
  | "request.complete"
  | "request.retry"
  | "request.error"
  | "request.cancel"
  | "budget.transition"
  | "tool.start"
  | "tool.end"
  | "control.unsupported"
  | "control.fallback"
  | "escalation.raised"
  | "verification.check"
  | "verification.complete"
  | "workspace.integrate"
  | "context.research_complete"
  | "context.prefill_warm"
  | "context.first_edit";

export const VALID_EVENT_TYPES: readonly ResearchEventType[] = Object.freeze([
  "experiment.start",
  "run_start",
  "experiment.end",
  "agent.spawn",
  "agent.state",
  "request.start",
  "request.ttft",
  "request.complete",
  "request.retry",
  "request.error",
  "request.cancel",
  "budget.transition",
  "tool.start",
  "tool.end",
  "control.unsupported",
  "control.fallback",
  "escalation.raised",
  "verification.check",
  "verification.complete",
  "workspace.integrate",
  "context.research_complete",
  "context.prefill_warm",
  "context.first_edit",
]);

export interface PluginHookAudit {
  providerIdMatched: boolean;
  systemGuidanceInjected: boolean;
  registeredTools: string[];
  delegationToolsStripped: boolean;
  firstTurnPromptTokens: number | null;
  reasoningEffortSent: string | null;
}

export type ParentSuspensionMode =
  | "headless_zero_lease"
  | "native_stream_end_release"
  | "host_suspend_unavailable";

export interface MultiplexCohortTags {
  cohortId: string;
  equalCapacityArm: string;
  customerCount: number;
  agentsPerCustomer: number;
  customerIndex: number;
}

export interface ResearchEvent {
  schemaVersion: typeof RESEARCH_SCHEMA_VERSION;
  experimentId: string;
  seq: number;
  tsMs: number;
  tsIso: string;
  elapsedMs: number;
  type: ResearchEventType;
  data: Record<string, unknown>;
}

export interface TokenTotalsBucket {
  requests: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
}

export interface AgentDurationBreakdown {
  agentId: string;
  parentAgentId?: string;
  rootSessionId?: string;
  depth: number;
  role: string;
  state: AgentLifecycleState;
  activeInferenceMs: number;
  queuedBudgetMs: number;
  blockedMs: number;
  executingToolMs: number;
  waitingChildrenMs: number;
  coordinationOverheadMs: number;
  wallClockDurationMs: number;
  tokens: TokenTotalsBucket;
}

export interface UnavailableMetricEntry {
  metric: string;
  reason: string;
}

export interface ResearchExperimentReceipt {
  schemaVersion: typeof RESEARCH_SCHEMA_VERSION;
  experimentId: string;
  treatmentId: TreatmentId | null;
  orchestrationMode?: OrchestrationMode;
  submittedWorkloadHash: string | null;
  parentSuspensionMode: ParentSuspensionMode;
  concurrencyBudgetScope: "plugin_instance_only";
  cohortId?: string;
  equalCapacityArm?: string;
  customerCount?: number;
  agentsPerCustomer?: number;
  customerIndex?: number;
  startedAt: string;
  endedAt: string;
  softwareVersions: {
    pluginVersion: string;
    nodeVersion: string;
  };
  configSnapshot: ExperimentConfigSnapshot | null;
  configHash: string | null;
  assignedTreatment: TopologyTreatment | null;
  observedTreatment: TopologyTreatment;
  unsupportedControls: UnsupportedControlNotice[];
  fallbackEvents: ExperimentFallbackEvent[];
  measured: {
    totalRequests: number;
    successfulRequests: number;
    failedRequests: number;
    cancelledRequests: number;
    totalRetries: number;
    backendRequestIds: string[];
    pluginHookAudit: PluginHookAudit | null;
    parentChildConcurrentLeaseOverlapMs: number;
    acceleratorWideOccupancy: number | null;
    lastFanoutBudget: number | null;
    prefixEfficiency: {
      logicalCachedTokens: number;
      physicalKvSharedPages: number | null;
    };
    concurrency: {
      requestedPeak: number;
      actualSimultaneousPeak: number;
      serverReportedBatchPeak: number | null;
      serverReportedBatchLast: number | null;
    };
    durationsMs: {
      wallClock: number;
      activeInference: number;
      queuedBudget: number;
      blocked: number;
      executingTool: number;
      waitingChildren: number;
      coordinationOverhead: number;
    };
    tokens: {
      totalPrompt: number;
      totalCachedPrompt: number;
      totalCompletion: number;
      byAgent: Record<string, TokenTotalsBucket>;
      byRole: Record<string, TokenTotalsBucket>;
      byProvider: Record<string, TokenTotalsBucket>;
    };
    agents: Record<string, AgentDurationBreakdown>;
    budget: ConcurrencyBudgetSnapshot | null;
    escalations: number;
    verification: {
      runs: number;
      accepted: number;
      rejected: number;
      passRate: number | null;
      lastReport?: SwarmVerificationReport;
    };
    workspaceIntegration: WorkspaceIntegrationReport | null;
    contextAcquisition?: ContextAcquisitionTelemetry;
    physicalBatchOccupancy: {
      peak: number;
      avg: number;
      last: number;
      samples: number;
      lastBucket: number | null;
    } | null;
  };
  derived: {
    timeWeightedActiveConcurrency: number;
    timeWeightedQueuedDepth: number;
    timeWeightedPhysicalOccupancy: number | null;
    effectivePromptTokPerSec: number | null;
    physicalPrefillTokPerSec: number | null;
    aggDecodeTokPerSec: number | null;
    cacheHitPct: number | null;
    delegatedTokenSharePct: number | null;
    prefixCeiling: GeneralizedPrefixCeiling | null;
    prefixEfficiency: {
      avoidedPrefillTokens: number | null;
      effectivePromptTokPerSec: number | null;
      physicalPrefillTokPerSec: number | null;
    };
    estimatedInputSavingsUsd: number | null;
  };
  unavailable: UnavailableMetricEntry[];
}

const FORBIDDEN_TELEMETRY_KEYS = new Set([
  "prompt",
  "messages",
  "sharedContext",
  "shared_context",
  "systemPrompt",
  "system_prompt",
  "rawToolOutput",
  "raw_tool_output",
  "toolOutput",
  "tool_output",
  "apiKey",
  "api_key",
  "authorization",
  "secret",
]);

function stripForbiddenKeys(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (FORBIDDEN_TELEMETRY_KEYS.has(k)) continue;
    if (v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = stripForbiddenKeys(v as Record<string, unknown>);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? stripForbiddenKeys(item as Record<string, unknown>)
          : item,
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}

function createEmptyTokenBucket(): TokenTotalsBucket {
  return {
    requests: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
  };
}

function addTokens(
  bucket: TokenTotalsBucket,
  promptTokens: number,
  cachedTokens: number,
  completionTokens: number,
  countRequest: boolean,
): void {
  const p = Math.max(0, Math.floor(Number.isFinite(promptTokens) ? promptTokens : 0));
  const rawCached = Math.max(0, Math.floor(Number.isFinite(cachedTokens) ? cachedTokens : 0));
  const cached = p > 0 ? Math.min(p, rawCached) : rawCached;
  const c = Math.max(0, Math.floor(Number.isFinite(completionTokens) ? completionTokens : 0));
  if (countRequest) bucket.requests += 1;
  bucket.promptTokens += p;
  bucket.cachedPromptTokens += cached;
  bucket.completionTokens += c;
}

interface AgentInternalState {
  agentId: string;
  parentAgentId?: string;
  rootSessionId?: string;
  depth: number;
  role: string;
  state: AgentLifecycleState;
  spawnedAtMs: number;
  lastStateAtMs: number;
  finishedAtMs?: number;
  activeInferenceMs: number;
  queuedBudgetMs: number;
  blockedMs: number;
  executingToolMs: number;
  waitingChildrenMs: number;
  coordinationOverheadMs: number;
  tokens: TokenTotalsBucket;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function accumulateStateDuration(agent: AgentInternalState, state: AgentLifecycleState, dtMs: number): void {
  if (dtMs <= 0) return;
  switch (state) {
    case "warming":
    case "streaming":
      agent.activeInferenceMs += dtMs;
      break;
    case "queued":
    case "blocked_budget":
      agent.queuedBudgetMs += dtMs;
      agent.blockedMs += dtMs;
      break;
    case "executing_tool":
      agent.executingToolMs += dtMs;
      break;
    case "waiting_children":
      agent.waitingChildrenMs += dtMs;
      agent.coordinationOverheadMs += dtMs;
      break;
    default:
      break;
  }
}

export class ResearchTelemetryRecorder {
  private experimentId: string;
  private readonly pluginVersion: string;
  private configSnapshot: ExperimentConfigSnapshot | null = null;
  private startedAtMs: number;
  private startedAtIso: string;
  private endedAtMs: number | null = null;
  private endedAtIso: string | null = null;
  private seq = 0;
  private readonly events: ResearchEvent[] = [];

  private lastBudgetTsMs: number;
  private lastBudgetActive = 0;
  private lastBudgetQueued = 0;
  private activeIntegralMs = 0;
  private queuedIntegralMs = 0;

  private readonly activeLeaseLineage = new Map<
    number,
    {
      agentId?: string;
      parentAgentId?: string;
      rootSessionId?: string;
      depth: number;
      sessionId?: string;
    }
  >();
  private lastOverlapCheckMs: number;
  private parentChildConcurrentLeaseOverlapMs = 0;
  private parentSuspensionMode: ParentSuspensionMode = "host_suspend_unavailable";
  private submittedWorkloadHash: string | null = null;
  private multiplexTags: MultiplexCohortTags | null = null;
  private pluginHookAudit: PluginHookAudit | null = null;
  private physicalKvSharedPages: number | null = null;
  private acceleratorWideOccupancySum = 0;
  private acceleratorWideOccupancySamples = 0;
  private lastFanoutBudget: number | null = null;
  private firstTurnPromptTokens: number | null = null;
  private lastReasoningEffortSent: string | null = null;

  private lastOccupancyTsMs: number | null = null;
  private lastOccupancyVal: number | null = null;
  private occupancyIntegralMs = 0;
  private occupancyDurationMs = 0;
  private occupancyPeak: number | null = null;
  private occupancyLast: number | null = null;
  private occupancySum = 0;
  private occupancySamples = 0;
  private lastCompiledBatchBucket: number | null = null;

  private totalRequests = 0;
  private successfulRequests = 0;
  private failedRequests = 0;
  private cancelledRequests = 0;
  private totalRetries = 0;
  private readonly backendRequestIds: string[] = [];
  private readonly seenBackendRequestIds = new Set<string>();
  private requestedConcurrencyPeak = 0;
  private actualSimultaneousPeak = 0;
  private serverReportedBatchPeak: number | null = null;
  private serverReportedBatchLast: number | null = null;
  private maxHierarchyDepthObserved = 0;
  private sawSwarmRun = false;
  private sawHierarchicalDelegation = false;
  private escalations = 0;
  private verificationRuns = 0;
  private verificationAccepted = 0;
  private verificationRejected = 0;
  private lastVerificationReport?: SwarmVerificationReport;
  private workspaceIntegration: WorkspaceIntegrationReport | null = null;
  private contextAcquisition: ContextAcquisitionTelemetry | null = null;
  private prefixCeiling: GeneralizedPrefixCeiling | null = null;
  private estimatedInputSavingsUsd: number | null = null;
  private lastBudgetSnapshot: ConcurrencyBudgetSnapshot | null = null;
  private budgetSnapshotProvider?: () => ConcurrencyBudgetSnapshot;

  private readonly unsupportedControls: UnsupportedControlNotice[] = [];
  private readonly unsupportedKeys = new Set<string>();
  private readonly fallbackEvents: ExperimentFallbackEvent[] = [];
  private readonly agents = new Map<string, AgentInternalState>();
  private readonly tokensByAgent = new Map<string, TokenTotalsBucket>();
  private readonly tokensByRole = new Map<string, TokenTotalsBucket>();
  private readonly tokensByProvider = new Map<string, TokenTotalsBucket>();
  private totalPromptTokens = 0;
  private totalCachedPromptTokens = 0;
  private totalCompletionTokens = 0;

  constructor(opts?: {
    experimentId?: string;
    pluginVersion?: string;
    configSnapshot?: ExperimentConfigSnapshot;
    budgetSnapshotProvider?: () => ConcurrencyBudgetSnapshot;
  }) {
    this.pluginVersion = opts?.pluginVersion ?? "0.6.1";
    this.configSnapshot = opts?.configSnapshot ?? null;
    this.experimentId = opts?.experimentId ?? opts?.configSnapshot?.experimentId ?? "exp_default";
    this.budgetSnapshotProvider = opts?.budgetSnapshotProvider;
    const now = Date.now();
    this.startedAtMs = now;
    this.startedAtIso = new Date(now).toISOString();
    this.lastBudgetTsMs = now;
    this.lastOverlapCheckMs = now;
  }

  setBudgetSnapshotProvider(provider?: () => ConcurrencyBudgetSnapshot): void {
    this.budgetSnapshotProvider = provider;
  }

  setParentSuspensionMode(mode: ParentSuspensionMode): void {
    this.parentSuspensionMode = mode;
  }

  setSubmittedWorkloadHash(hash: string | null): void {
    this.submittedWorkloadHash = hash && hash.trim() ? hash.trim() : null;
  }

  setMultiplexTags(tags: MultiplexCohortTags | null): void {
    this.multiplexTags = tags ? { ...tags } : null;
  }

  recordPluginHookAudit(audit: Partial<PluginHookAudit>): void {
    const prev: PluginHookAudit = this.pluginHookAudit ?? {
      providerIdMatched: false,
      systemGuidanceInjected: false,
      registeredTools: [],
      delegationToolsStripped: false,
      firstTurnPromptTokens: this.firstTurnPromptTokens,
      reasoningEffortSent: this.lastReasoningEffortSent,
    };
    this.pluginHookAudit = {
      providerIdMatched: audit.providerIdMatched ?? prev.providerIdMatched,
      systemGuidanceInjected: audit.systemGuidanceInjected ?? prev.systemGuidanceInjected,
      registeredTools: audit.registeredTools ? [...audit.registeredTools] : [...prev.registeredTools],
      delegationToolsStripped: audit.delegationToolsStripped ?? prev.delegationToolsStripped,
      firstTurnPromptTokens:
        audit.firstTurnPromptTokens !== undefined
          ? audit.firstTurnPromptTokens
          : (prev.firstTurnPromptTokens ?? this.firstTurnPromptTokens),
      reasoningEffortSent:
        audit.reasoningEffortSent !== undefined
          ? audit.reasoningEffortSent
          : (prev.reasoningEffortSent ?? this.lastReasoningEffortSent),
    };
  }

  startExperiment(
    snapshot: ExperimentConfigSnapshot,
    opts?: {
      requestedConcurrency?: number;
      submittedWorkloadHash?: string | null;
      multiplexTags?: MultiplexCohortTags | null;
      parentSuspensionMode?: ParentSuspensionMode;
    },
  ): void {
    const now = Date.now();
    this.configSnapshot = snapshot;
    this.experimentId = snapshot.experimentId;
    this.startedAtMs = now;
    this.startedAtIso = new Date(now).toISOString();
    this.endedAtMs = null;
    this.endedAtIso = null;
    this.lastBudgetTsMs = now;
    this.lastOverlapCheckMs = now;
    if (opts?.submittedWorkloadHash !== undefined) {
      this.setSubmittedWorkloadHash(opts.submittedWorkloadHash);
    }
    if (opts?.multiplexTags !== undefined) {
      this.setMultiplexTags(opts.multiplexTags);
    }
    if (opts?.parentSuspensionMode !== undefined) {
      this.setParentSuspensionMode(opts.parentSuspensionMode);
    }
    if (opts?.requestedConcurrency && opts.requestedConcurrency > this.requestedConcurrencyPeak) {
      this.requestedConcurrencyPeak = Math.floor(opts.requestedConcurrency);
    }
    this.recordEvent("experiment.start", {
      configHash: snapshot.configHash,
      treatmentId: snapshot.treatmentId,
      submittedWorkloadHash: this.submittedWorkloadHash,
      assignedTreatment: snapshot.config.assignedTreatment,
      delegationEnabled: snapshot.config.delegationEnabled,
      fixedGlobalConcurrencyCap: snapshot.config.fixedGlobalConcurrencyCap ?? null,
      adaptiveBatching: snapshot.config.adaptiveBatching,
      reasoningEffort: snapshot.reasoningEffort,
      titleHelperPolicy: snapshot.titleHelperPolicy,
      titleHelperMaxTokens: snapshot.titleHelperMaxTokens,
      cacheControls: { ...snapshot.config.cacheControls },
      toolPermissions: snapshot.config.toolPermissions,
      tenantId: snapshot.config.tenantId ?? null,
    });
    this.recordEvent("run_start", {
      submittedWorkloadHash: this.submittedWorkloadHash,
      treatmentId: snapshot.treatmentId,
      assignedTreatment: snapshot.config.assignedTreatment,
      configHash: snapshot.configHash,
      reasoningEffort: snapshot.reasoningEffort,
      ...(this.multiplexTags ? { ...this.multiplexTags } : {}),
    });
    for (const fb of snapshot.initialFallbacks) {
      this.recordFallback(fb);
    }
  }

  endExperiment(extra?: Record<string, unknown>): void {
    const now = Date.now();
    this.integrateBudgetTo(now);
    this.integrateOccupancyTo(now);
    this.integrateOverlapTo(now);
    this.endedAtMs = now;
    this.endedAtIso = new Date(now).toISOString();
    this.recordEvent("experiment.end", {
      observedTreatment: this.getObservedTreatment(),
      totalRequests: this.totalRequests,
      successfulRequests: this.successfulRequests,
      failedRequests: this.failedRequests,
      cancelledRequests: this.cancelledRequests,
      totalRetries: this.totalRetries,
      ...(extra ?? {}),
    });
  }

  recordEvent(type: ResearchEventType, data: Record<string, unknown>, tsMs: number = Date.now()): ResearchEvent {
    const withCohort = this.multiplexTags ? { ...this.multiplexTags, ...data } : data;
    const sanitized = stripForbiddenKeys(withCohort);
    const evt: ResearchEvent = {
      schemaVersion: RESEARCH_SCHEMA_VERSION,
      experimentId: this.experimentId,
      seq: ++this.seq,
      tsMs,
      tsIso: new Date(tsMs).toISOString(),
      elapsedMs: Math.max(0, tsMs - this.startedAtMs),
      type,
      data: sanitized,
    };
    this.events.push(evt);
    return evt;
  }

  private integrateBudgetTo(tsMs: number): void {
    const clampedTs = Math.max(this.lastBudgetTsMs, tsMs);
    const dt = clampedTs - this.lastBudgetTsMs;
    if (dt > 0) {
      this.activeIntegralMs += this.lastBudgetActive * dt;
      this.queuedIntegralMs += this.lastBudgetQueued * dt;
      this.lastBudgetTsMs = clampedTs;
    }
  }

  private integrateOccupancyTo(tsMs: number): void {
    if (this.lastOccupancyTsMs === null || this.lastOccupancyVal === null) return;
    const clampedTs = Math.max(this.lastOccupancyTsMs, tsMs);
    const dt = clampedTs - this.lastOccupancyTsMs;
    if (dt > 0) {
      this.occupancyIntegralMs += this.lastOccupancyVal * dt;
      this.occupancyDurationMs += dt;
      this.lastOccupancyTsMs = clampedTs;
    }
  }

  private isAncestorOf(potentialAncestorId: string, candidateId: string): boolean {
    if (!potentialAncestorId || !candidateId || potentialAncestorId === candidateId) return false;
    let cur = this.agents.get(candidateId)?.parentAgentId;
    let steps = 0;
    while (cur && steps < 16) {
      if (cur === potentialAncestorId) return true;
      cur = this.agents.get(cur)?.parentAgentId;
      steps += 1;
    }
    return false;
  }

  private hasActiveParentChildOverlap(): boolean {
    if (this.activeLeaseLineage.size < 2) return false;
    const leases = [...this.activeLeaseLineage.values()];
    for (let i = 0; i < leases.length; i += 1) {
      const a = leases[i];
      for (let j = i + 1; j < leases.length; j += 1) {
        const b = leases[j];
        if (a.agentId && b.parentAgentId && a.agentId === b.parentAgentId) return true;
        if (b.agentId && a.parentAgentId && b.agentId === a.parentAgentId) return true;
        if (a.agentId && b.agentId) {
          if (this.isAncestorOf(a.agentId, b.agentId) || this.isAncestorOf(b.agentId, a.agentId)) {
            return true;
          }
        }
        if (
          a.rootSessionId &&
          b.rootSessionId &&
          a.rootSessionId === b.rootSessionId &&
          a.depth !== b.depth
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private integrateOverlapTo(tsMs: number): void {
    if (this.activeLeaseLineage.size === 0) {
      if (tsMs > this.lastOverlapCheckMs) {
        this.lastOverlapCheckMs = tsMs;
      }
      return;
    }
    const clampedTs = Math.max(this.lastOverlapCheckMs, tsMs);
    const dt = clampedTs - this.lastOverlapCheckMs;
    if (dt > 0 && this.hasActiveParentChildOverlap()) {
      this.parentChildConcurrentLeaseOverlapMs += dt;
    }
    this.lastOverlapCheckMs = clampedTs;
  }

  recordBudgetTransition(event: BudgetTransitionEvent): void {
    const tsMs = event.tsMs;
    this.integrateBudgetTo(tsMs);
    this.integrateOverlapTo(tsMs);
    if (event.leaseId !== undefined) {
      if (event.type === "acquire" || event.type === "reclaim") {
        this.activeLeaseLineage.set(event.leaseId, {
          ...(event.agentId ? { agentId: event.agentId } : {}),
          ...(event.parentAgentId ? { parentAgentId: event.parentAgentId } : {}),
          ...(event.rootSessionId ? { rootSessionId: event.rootSessionId } : {}),
          depth:
            typeof event.depth === "number" && Number.isFinite(event.depth)
              ? Math.max(0, Math.floor(event.depth))
              : 0,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        });
      } else if (event.type === "release") {
        this.activeLeaseLineage.delete(event.leaseId);
      }
    }
    this.lastBudgetActive = Math.max(0, event.currentActive);
    this.lastBudgetQueued = Math.max(0, event.currentQueued);
    if (this.lastBudgetActive > this.actualSimultaneousPeak) {
      this.actualSimultaneousPeak = this.lastBudgetActive;
    }
    this.recordEvent(
      "budget.transition",
      {
        transition: event.type,
        currentActive: event.currentActive,
        currentQueued: event.currentQueued,
        ...(event.leaseId !== undefined ? { leaseId: event.leaseId } : {}),
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.parentAgentId ? { parentAgentId: event.parentAgentId } : {}),
        ...(event.rootSessionId ? { rootSessionId: event.rootSessionId } : {}),
        ...(event.depth !== undefined ? { depth: event.depth } : {}),
        ...(event.modelId ? { modelId: event.modelId } : {}),
        ...(event.role ? { role: event.role } : {}),
        ...(event.priority !== undefined ? { priority: event.priority } : {}),
        ...(event.waitedMs !== undefined ? { waitedMs: event.waitedMs } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
      },
      tsMs,
    );
  }

  recordRequestedConcurrency(requested: number): void {
    if (Number.isFinite(requested) && requested > 0) {
      const val = Math.floor(requested);
      if (val > this.requestedConcurrencyPeak) {
        this.requestedConcurrencyPeak = val;
      }
    }
  }

  recordActualSimultaneous(active: number): void {
    if (Number.isFinite(active) && active > 0) {
      const val = Math.floor(active);
      if (val > this.actualSimultaneousPeak) {
        this.actualSimultaneousPeak = val;
      }
    }
  }

  recordSwarmRunObserved(depth: number): void {
    this.sawSwarmRun = true;
    if (Number.isFinite(depth) && depth > this.maxHierarchyDepthObserved) {
      this.maxHierarchyDepthObserved = Math.floor(depth);
    }
    if (depth >= 2) {
      this.sawHierarchicalDelegation = true;
    }
  }

  recordHierarchicalDelegationObserved(): void {
    this.sawHierarchicalDelegation = true;
    if (this.maxHierarchyDepthObserved < 2) {
      this.maxHierarchyDepthObserved = 2;
    }
  }

  recordHierarchyDepth(depth: number): void {
    if (Number.isFinite(depth) && depth > this.maxHierarchyDepthObserved) {
      this.maxHierarchyDepthObserved = Math.floor(depth);
    }
    if (depth >= 2) {
      this.sawHierarchicalDelegation = true;
    }
  }

  spawnAgent(opts: {
    agentId: string;
    parentAgentId?: string;
    rootSessionId?: string;
    depth: number;
    role: string;
    tsMs?: number;
  }): void {
    const tsMs = opts.tsMs ?? Date.now();
    this.recordHierarchyDepth(opts.depth);
    const existing = this.agents.get(opts.agentId);
    if (!existing) {
      this.agents.set(opts.agentId, {
        agentId: opts.agentId,
        ...(opts.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
        ...(opts.rootSessionId ? { rootSessionId: opts.rootSessionId } : {}),
        depth: Math.max(0, Math.floor(opts.depth)),
        role: opts.role,
        state: "queued",
        spawnedAtMs: tsMs,
        lastStateAtMs: tsMs,
        activeInferenceMs: 0,
        queuedBudgetMs: 0,
        blockedMs: 0,
        executingToolMs: 0,
        waitingChildrenMs: 0,
        coordinationOverheadMs: 0,
        tokens: createEmptyTokenBucket(),
      });
    }
    this.recordEvent(
      "agent.spawn",
      {
        agentId: opts.agentId,
        ...(opts.parentAgentId ? { parentAgentId: opts.parentAgentId } : {}),
        ...(opts.rootSessionId ? { rootSessionId: opts.rootSessionId } : {}),
        depth: Math.max(0, Math.floor(opts.depth)),
        role: opts.role,
      },
      tsMs,
    );
  }

  setAgentState(
    agentId: string,
    state: AgentLifecycleState,
    extra?: {
      parentAgentId?: string;
      rootSessionId?: string;
      depth?: number;
      role?: string;
      detail?: string;
      tsMs?: number;
    },
  ): void {
    const tsMs = extra?.tsMs ?? Date.now();
    let agent = this.agents.get(agentId);
    if (!agent) {
      agent = {
        agentId,
        ...(extra?.parentAgentId ? { parentAgentId: extra.parentAgentId } : {}),
        ...(extra?.rootSessionId ? { rootSessionId: extra.rootSessionId } : {}),
        depth: Math.max(0, Math.floor(extra?.depth ?? 0)),
        role: extra?.role ?? "worker",
        state,
        spawnedAtMs: tsMs,
        lastStateAtMs: tsMs,
        activeInferenceMs: 0,
        queuedBudgetMs: 0,
        blockedMs: 0,
        executingToolMs: 0,
        waitingChildrenMs: 0,
        coordinationOverheadMs: 0,
        tokens: createEmptyTokenBucket(),
      };
      this.agents.set(agentId, agent);
    } else {
      const dt = Math.max(0, tsMs - agent.lastStateAtMs);
      accumulateStateDuration(agent, agent.state, dt);
      agent.state = state;
      agent.lastStateAtMs = tsMs;
      if (state === "done" || state === "error" || state === "cancelled") {
        agent.finishedAtMs = tsMs;
      }
    }

    this.recordEvent(
      "agent.state",
      {
        agentId,
        ...(agent.parentAgentId ? { parentAgentId: agent.parentAgentId } : {}),
        ...(agent.rootSessionId ? { rootSessionId: agent.rootSessionId } : {}),
        depth: agent.depth,
        role: agent.role,
        state,
        ...(extra?.detail ? { detail: extra.detail } : {}),
      },
      tsMs,
    );
  }

  recordRequestStart(opts: {
    agentId: string;
    role: string;
    provider?: string;
    model: string;
    attempt: number;
    turn?: number;
    cacheKey?: string;
    swarmId?: string;
    waveId?: string;
    seed?: number;
    reasoningEffort?: string | null;
    tsMs?: number;
  }): void {
    const tsMs = opts.tsMs ?? Date.now();
    this.totalRequests += 1;
    if (opts.reasoningEffort && opts.reasoningEffort.trim()) {
      this.lastReasoningEffortSent = opts.reasoningEffort.trim().toLowerCase();
    }
    this.recordEvent(
      "request.start",
      {
        agentId: opts.agentId,
        role: opts.role,
        provider: opts.provider ?? "cheepinfra",
        model: opts.model,
        attempt: opts.attempt,
        ...(opts.turn !== undefined ? { turn: opts.turn } : {}),
        ...(opts.cacheKey ? { cacheKey: opts.cacheKey } : {}),
        ...(opts.swarmId ? { swarmId: opts.swarmId } : {}),
        ...(opts.waveId ? { waveId: opts.waveId } : {}),
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
      },
      tsMs,
    );
  }

  recordRequestTtft(opts: {
    agentId: string;
    role: string;
    model: string;
    ttftMs: number;
    backendRequestId?: string;
    responseId?: string;
    tsMs?: number;
  }): void {
    this.recordEvent(
      "request.ttft",
      {
        agentId: opts.agentId,
        role: opts.role,
        model: opts.model,
        ttftMs: opts.ttftMs,
        ...(opts.backendRequestId ? { backendRequestId: opts.backendRequestId } : {}),
        ...(opts.responseId ? { responseId: opts.responseId } : {}),
      },
      opts.tsMs ?? Date.now(),
    );
  }

  recordRequestOutcome(opts: {
    agentId: string;
    role: string;
    provider?: string;
    model: string;
    status: "ok" | "error" | "cancelled" | "retry";
    attempt: number;
    httpStatus?: number;
    durationMs: number;
    ttftMs?: number | null;
    backendRequestId?: string;
    responseId?: string;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    serverBatchSize?: number;
    physicalBatchOccupancy?: number;
    compiledBatchBucket?: number;
    physicalKvSharedPages?: number;
    acceleratorWideOccupancy?: number;
    fanoutBudget?: number;
    reasoningEffort?: string | null;
    error?: string;
    tsMs?: number;
  }): void {
    const tsMs = opts.tsMs ?? Date.now();
    const provider = opts.provider ?? "cheepinfra";

    if (opts.backendRequestId && !this.seenBackendRequestIds.has(opts.backendRequestId)) {
      this.seenBackendRequestIds.add(opts.backendRequestId);
      this.backendRequestIds.push(opts.backendRequestId);
    }

    if (opts.status === "ok") this.successfulRequests += 1;
    else if (opts.status === "error") this.failedRequests += 1;
    else if (opts.status === "cancelled") this.cancelledRequests += 1;
    else if (opts.status === "retry") this.totalRetries += 1;

    if (
      typeof opts.serverBatchSize === "number" &&
      Number.isFinite(opts.serverBatchSize) &&
      opts.serverBatchSize >= 1
    ) {
      const b = Math.floor(opts.serverBatchSize);
      this.serverReportedBatchLast = b;
      if (this.serverReportedBatchPeak === null || b > this.serverReportedBatchPeak) {
        this.serverReportedBatchPeak = b;
      }
    }

    if (
      typeof opts.physicalBatchOccupancy === "number" &&
      Number.isFinite(opts.physicalBatchOccupancy) &&
      opts.physicalBatchOccupancy >= 0 &&
      opts.physicalBatchOccupancy <= 1
    ) {
      this.integrateOccupancyTo(tsMs);
      this.lastOccupancyTsMs = tsMs;
      this.lastOccupancyVal = opts.physicalBatchOccupancy;
      this.occupancyLast = opts.physicalBatchOccupancy;
      if (this.occupancyPeak === null || opts.physicalBatchOccupancy > this.occupancyPeak) {
        this.occupancyPeak = opts.physicalBatchOccupancy;
      }
      this.occupancySum += opts.physicalBatchOccupancy;
      this.occupancySamples += 1;
    }

    if (
      typeof opts.compiledBatchBucket === "number" &&
      Number.isFinite(opts.compiledBatchBucket) &&
      opts.compiledBatchBucket >= 1
    ) {
      this.lastCompiledBatchBucket = Math.floor(opts.compiledBatchBucket);
    }

    if (
      typeof opts.physicalKvSharedPages === "number" &&
      Number.isFinite(opts.physicalKvSharedPages) &&
      opts.physicalKvSharedPages >= 0
    ) {
      const pages = Math.floor(opts.physicalKvSharedPages);
      this.physicalKvSharedPages = (this.physicalKvSharedPages ?? 0) + pages;
    }

    if (
      typeof opts.acceleratorWideOccupancy === "number" &&
      Number.isFinite(opts.acceleratorWideOccupancy) &&
      opts.acceleratorWideOccupancy >= 0 &&
      opts.acceleratorWideOccupancy <= 1
    ) {
      this.acceleratorWideOccupancySum += opts.acceleratorWideOccupancy;
      this.acceleratorWideOccupancySamples += 1;
    }

    if (
      typeof opts.fanoutBudget === "number" &&
      Number.isFinite(opts.fanoutBudget) &&
      opts.fanoutBudget >= 1
    ) {
      this.lastFanoutBudget = Math.floor(opts.fanoutBudget);
    }

    if (opts.reasoningEffort && opts.reasoningEffort.trim()) {
      this.lastReasoningEffortSent = opts.reasoningEffort.trim().toLowerCase();
    }

    const p = opts.promptTokens ?? 0;
    const cached = opts.cachedTokens ?? 0;
    const c = opts.completionTokens ?? 0;
    if (this.firstTurnPromptTokens === null && opts.status === "ok" && p > 0) {
      this.firstTurnPromptTokens = Math.floor(p);
    }
    const shouldCountTokenReq = opts.status === "ok" || p > 0 || c > 0;
    if (shouldCountTokenReq) {
      this.totalPromptTokens += Math.max(0, Math.floor(p));
      this.totalCachedPromptTokens +=
        p > 0 ? Math.min(Math.floor(p), Math.max(0, Math.floor(cached))) : Math.max(0, Math.floor(cached));
      this.totalCompletionTokens += Math.max(0, Math.floor(c));

      let agentBucket = this.tokensByAgent.get(opts.agentId);
      if (!agentBucket) {
        agentBucket = createEmptyTokenBucket();
        this.tokensByAgent.set(opts.agentId, agentBucket);
      }
      addTokens(agentBucket, p, cached, c, true);

      let roleBucket = this.tokensByRole.get(opts.role);
      if (!roleBucket) {
        roleBucket = createEmptyTokenBucket();
        this.tokensByRole.set(opts.role, roleBucket);
      }
      addTokens(roleBucket, p, cached, c, true);

      let providerBucket = this.tokensByProvider.get(provider);
      if (!providerBucket) {
        providerBucket = createEmptyTokenBucket();
        this.tokensByProvider.set(provider, providerBucket);
      }
      addTokens(providerBucket, p, cached, c, true);

      const agentState = this.agents.get(opts.agentId);
      if (agentState) {
        addTokens(agentState.tokens, p, cached, c, true);
      }
    }

    const eventType: ResearchEventType =
      opts.status === "ok"
        ? "request.complete"
        : opts.status === "retry"
          ? "request.retry"
          : opts.status === "cancelled"
            ? "request.cancel"
            : "request.error";

    this.recordEvent(
      eventType,
      {
        agentId: opts.agentId,
        role: opts.role,
        provider,
        model: opts.model,
        attempt: opts.attempt,
        durationMs: opts.durationMs,
        ...(opts.httpStatus !== undefined ? { httpStatus: opts.httpStatus } : {}),
        ...(opts.ttftMs !== undefined ? { ttftMs: opts.ttftMs } : {}),
        ...(opts.backendRequestId ? { backendRequestId: opts.backendRequestId } : {}),
        ...(opts.responseId ? { responseId: opts.responseId } : {}),
        promptTokens: Math.max(0, Math.floor(p)),
        cachedTokens: Math.max(0, Math.floor(cached)),
        completionTokens: Math.max(0, Math.floor(c)),
        ...(opts.serverBatchSize !== undefined ? { serverBatchSize: opts.serverBatchSize } : {}),
        ...(opts.physicalBatchOccupancy !== undefined
          ? { physicalBatchOccupancy: opts.physicalBatchOccupancy }
          : {}),
        ...(opts.compiledBatchBucket !== undefined
          ? { compiledBatchBucket: opts.compiledBatchBucket }
          : {}),
        ...(opts.physicalKvSharedPages !== undefined
          ? { physicalKvSharedPages: opts.physicalKvSharedPages }
          : {}),
        ...(opts.acceleratorWideOccupancy !== undefined
          ? { acceleratorWideOccupancy: opts.acceleratorWideOccupancy }
          : {}),
        ...(opts.fanoutBudget !== undefined ? { fanoutBudget: opts.fanoutBudget } : {}),
        ...(opts.reasoningEffort !== undefined ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts.error ? { error: opts.error } : {}),
      },
      tsMs,
    );
  }

  recordToolStart(opts: { agentId: string; toolName: string; turn: number; tsMs?: number }): void {
    const tsMs = opts.tsMs ?? Date.now();
    this.setAgentState(opts.agentId, "executing_tool", { detail: opts.toolName, tsMs });
    this.recordEvent(
      "tool.start",
      {
        agentId: opts.agentId,
        toolName: opts.toolName,
        turn: opts.turn,
      },
      tsMs,
    );
  }

  recordToolEnd(opts: {
    agentId: string;
    toolName: string;
    turn: number;
    durationMs?: number;
    ok?: boolean;
    tsMs?: number;
  }): void {
    const tsMs = opts.tsMs ?? Date.now();
    this.recordEvent(
      "tool.end",
      {
        agentId: opts.agentId,
        toolName: opts.toolName,
        turn: opts.turn,
        ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        ...(opts.ok !== undefined ? { ok: opts.ok } : {}),
      },
      tsMs,
    );
  }

  recordUnsupportedControl(notice: UnsupportedControlNotice): void {
    const dedupeKey = `${notice.control}::${notice.reason}`;
    if (this.unsupportedKeys.has(dedupeKey)) return;
    this.unsupportedKeys.add(dedupeKey);
    this.unsupportedControls.push({ ...notice });
    this.recordEvent("control.unsupported", {
      control: notice.control,
      requested: notice.requested,
      reason: notice.reason,
    });
  }

  recordFallback(event: {
    kind: string;
    detail: string;
    from?: unknown;
    to?: unknown;
    tsIso?: string;
    elapsedMs?: number;
  }): void {
    const now = Date.now();
    const full: ExperimentFallbackEvent = {
      tsIso: event.tsIso ?? new Date(now).toISOString(),
      elapsedMs: event.elapsedMs ?? Math.max(0, now - this.startedAtMs),
      kind: event.kind,
      detail: event.detail,
      ...(event.from !== undefined ? { from: event.from } : {}),
      ...(event.to !== undefined ? { to: event.to } : {}),
    };
    this.fallbackEvents.push(full);
    this.recordEvent(
      "control.fallback",
      {
        kind: full.kind,
        detail: full.detail,
        ...(full.from !== undefined ? { from: full.from } : {}),
        ...(full.to !== undefined ? { to: full.to } : {}),
      },
      now,
    );
  }

  recordEscalation(count: number, detail?: { agentId?: string; blockingDecision?: string }): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.escalations += Math.floor(count);
    this.recordEvent("escalation.raised", {
      count: Math.floor(count),
      ...(detail?.agentId ? { agentId: detail.agentId } : {}),
      ...(detail?.blockingDecision ? { blockingDecision: detail.blockingDecision } : {}),
    });
  }

  recordVerification(report: SwarmVerificationReport): void {
    if (!report || report.status === "skipped") return;
    this.verificationRuns += 1;
    if (report.passed && report.status === "accepted") {
      this.verificationAccepted += 1;
    } else {
      this.verificationRejected += 1;
    }
    this.lastVerificationReport = report;
    for (const check of report.checks) {
      this.recordEvent("verification.check", {
        name: check.name,
        ...(check.command ? { command: check.command } : {}),
        passed: check.passed,
        ...(check.exitCode !== undefined ? { exitCode: check.exitCode } : {}),
        durationMs: check.durationMs,
        summary: check.summary,
      });
    }
    this.recordEvent("verification.complete", {
      status: report.status,
      passed: report.passed,
      checkCount: report.checks.length,
      durationMs: report.durationMs,
    });
  }

  recordWorkspaceIntegration(report: WorkspaceIntegrationReport): void {
    this.workspaceIntegration = report;
    this.recordEvent("workspace.integrate", {
      mode: report.mode,
      integrated: report.integrated,
      mergedFileCount: report.mergedFiles.length,
      mergedFiles: report.mergedFiles,
      conflictCount: report.conflicts.length,
      conflicts: report.conflicts.map((c) => ({
        workerId: c.workerId,
        taskTitle: c.taskTitle,
        files: c.files,
        reason: c.reason,
      })),
      durationMs: report.durationMs,
    });
  }

  recordContextAcquisition(telemetry: ContextAcquisitionTelemetry): void {
    this.contextAcquisition = {
      ...telemetry,
      workerCompletionTimestampsMs: [...telemetry.workerCompletionTimestampsMs],
      tokensByPhase: {
        research: { ...telemetry.tokensByPhase.research },
        prefill_warm: { ...telemetry.tokensByPhase.prefill_warm },
        implementation: { ...telemetry.tokensByPhase.implementation },
      },
    };
  }

  recordPrefixCeiling(ceiling: GeneralizedPrefixCeiling | null): void {
    this.prefixCeiling = ceiling;
  }

  recordEstimatedInputSavingsUsd(savingsUsd: number | null): void {
    this.estimatedInputSavingsUsd = savingsUsd;
  }

  recordBudgetSnapshot(snapshot: ConcurrencyBudgetSnapshot): void {
    this.lastBudgetSnapshot = snapshot;
  }

  getUnsupportedControls(): UnsupportedControlNotice[] {
    return this.unsupportedControls.map((n) => ({ ...n }));
  }

  getFallbackEvents(): ExperimentFallbackEvent[] {
    return this.fallbackEvents.map((e) => ({ ...e }));
  }

  getObservedTreatment(): TopologyTreatment {
    if (this.sawHierarchicalDelegation || this.maxHierarchyDepthObserved >= 2) {
      return "hierarchical_delegation";
    }
    if (this.sawSwarmRun || this.maxHierarchyDepthObserved >= 1) {
      return "flat_swarm";
    }
    return "single_agent";
  }

  getEvents(): ResearchEvent[] {
    return this.events.map((e) => ({ ...e, data: { ...e.data } }));
  }

  toJsonl(): string {
    if (this.events.length === 0) return "";
    return `${this.events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  }

  buildReceipt(opts?: {
    budgetSnapshot?: ConcurrencyBudgetSnapshot;
  }): ResearchExperimentReceipt {
    const endMs = this.endedAtMs ?? Date.now();
    this.integrateBudgetTo(endMs);
    this.integrateOccupancyTo(endMs);
    this.integrateOverlapTo(endMs);
    const wallClockMs = Math.max(1, endMs - this.startedAtMs);

    const budgetSnapshot =
      opts?.budgetSnapshot ??
      this.budgetSnapshotProvider?.() ??
      this.lastBudgetSnapshot ??
      null;

    const agentsRecord: Record<string, AgentDurationBreakdown> = {};
    let totalActiveInferenceMs = 0;
    let totalQueuedBudgetMs = 0;
    let totalBlockedMs = 0;
    let totalExecutingToolMs = 0;
    let totalWaitingChildrenMs = 0;
    let totalCoordinationOverheadMs = 0;

    for (const [id, agent] of this.agents.entries()) {
      const refEnd = agent.finishedAtMs ?? endMs;
      const tailDt = Math.max(0, refEnd - agent.lastStateAtMs);
      const clone: AgentInternalState = { ...agent };
      if (!agent.finishedAtMs) {
        accumulateStateDuration(clone, clone.state, tailDt);
      }
      agentsRecord[id] = {
        agentId: clone.agentId,
        ...(clone.parentAgentId ? { parentAgentId: clone.parentAgentId } : {}),
        ...(clone.rootSessionId ? { rootSessionId: clone.rootSessionId } : {}),
        depth: clone.depth,
        role: clone.role,
        state: clone.state,
        activeInferenceMs: clone.activeInferenceMs,
        queuedBudgetMs: clone.queuedBudgetMs,
        blockedMs: clone.blockedMs,
        executingToolMs: clone.executingToolMs,
        waitingChildrenMs: clone.waitingChildrenMs,
        coordinationOverheadMs: clone.coordinationOverheadMs,
        wallClockDurationMs: Math.max(0, refEnd - clone.spawnedAtMs),
        tokens: { ...clone.tokens },
      };
      totalActiveInferenceMs += clone.activeInferenceMs;
      totalQueuedBudgetMs += clone.queuedBudgetMs;
      totalBlockedMs += clone.blockedMs;
      totalExecutingToolMs += clone.executingToolMs;
      totalWaitingChildrenMs += clone.waitingChildrenMs;
      totalCoordinationOverheadMs += clone.coordinationOverheadMs;
    }

    const byAgent: Record<string, TokenTotalsBucket> = {};
    for (const [k, v] of this.tokensByAgent.entries()) byAgent[k] = { ...v };
    const byRole: Record<string, TokenTotalsBucket> = {};
    for (const [k, v] of this.tokensByRole.entries()) byRole[k] = { ...v };
    const byProvider: Record<string, TokenTotalsBucket> = {};
    for (const [k, v] of this.tokensByProvider.entries()) byProvider[k] = { ...v };

    const timeWeightedActiveConcurrency = round4(this.activeIntegralMs / wallClockMs);
    const timeWeightedQueuedDepth = round4(this.queuedIntegralMs / wallClockMs);
    const timeWeightedPhysicalOccupancy =
      this.occupancySamples > 0 && this.occupancyDurationMs > 0
        ? round4(this.occupancyIntegralMs / this.occupancyDurationMs)
        : this.occupancySamples > 0 && this.occupancyLast !== null
          ? round4(this.occupancySum / this.occupancySamples)
          : null;

    const physicalBatchOccupancy =
      this.occupancySamples > 0 && this.occupancyPeak !== null && this.occupancyLast !== null
        ? {
            peak: round4(this.occupancyPeak),
            avg: round4(this.occupancySum / this.occupancySamples),
            last: round4(this.occupancyLast),
            samples: this.occupancySamples,
            lastBucket: this.lastCompiledBatchBucket,
          }
        : null;

    const frontierBucket = byProvider.frontier;
    const delegatedBucket = byProvider.cheepinfra;
    const frontierTotal =
      (frontierBucket?.promptTokens ?? 0) + (frontierBucket?.completionTokens ?? 0);
    const delegatedTotal =
      (delegatedBucket?.promptTokens ?? 0) + (delegatedBucket?.completionTokens ?? 0);
    const combinedTotal = frontierTotal + delegatedTotal;
    const delegatedTokenSharePct =
      combinedTotal > 0 ? round2((delegatedTotal / combinedTotal) * 100) : null;

    const effectivePromptTokPerSec =
      this.totalPromptTokens > 0
        ? round2(this.totalPromptTokens / (wallClockMs / 1000))
        : null;
    const avoidedPrefillTokens: number | null =
      this.prefixCeiling &&
      this.prefixCeiling.alignedReusableTokens !== null &&
      this.prefixCeiling.workerCount >= 2
        ? this.totalCachedPromptTokens === 0
          ? 0
          : Math.min(
              this.totalCachedPromptTokens,
              (this.prefixCeiling.workerCount - 1) * this.prefixCeiling.alignedReusableTokens,
            )
        : null;
    const physicalPrefillTokPerSec =
      this.totalPromptTokens > 0
        ? round2(
            Math.max(
              0,
              this.totalPromptTokens - (avoidedPrefillTokens ?? this.totalCachedPromptTokens),
            ) /
              (wallClockMs / 1000),
          )
        : null;
    const acceleratorWideOccupancy =
      this.acceleratorWideOccupancySamples > 0
        ? round4(this.acceleratorWideOccupancySum / this.acceleratorWideOccupancySamples)
        : null;
    const resolvedHookAudit: PluginHookAudit | null = this.pluginHookAudit
      ? {
          ...this.pluginHookAudit,
          registeredTools: [...this.pluginHookAudit.registeredTools],
          firstTurnPromptTokens:
            this.pluginHookAudit.firstTurnPromptTokens ?? this.firstTurnPromptTokens,
          reasoningEffortSent:
            this.pluginHookAudit.reasoningEffortSent ?? this.lastReasoningEffortSent,
        }
      : null;
    const aggDecodeTokPerSec =
      this.totalCompletionTokens > 0
        ? round2(this.totalCompletionTokens / (wallClockMs / 1000))
        : null;
    const cacheHitPct =
      this.totalPromptTokens > 0
        ? round2(
            (Math.min(this.totalPromptTokens, this.totalCachedPromptTokens) /
              this.totalPromptTokens) *
              100,
          )
        : null;

    const unavailable: UnavailableMetricEntry[] = [];
    if (physicalBatchOccupancy === null) {
      unavailable.push({
        metric: "measured.physicalBatchOccupancy",
        reason: "backend_did_not_report_occupancy",
      });
    }
    if (timeWeightedPhysicalOccupancy === null) {
      unavailable.push({
        metric: "derived.timeWeightedPhysicalOccupancy",
        reason: "backend_did_not_report_occupancy",
      });
    }
    if (this.serverReportedBatchPeak === null) {
      unavailable.push({
        metric: "measured.concurrency.serverReportedBatchPeak",
        reason: "backend_did_not_report_batch_size",
      });
    }
    if (this.estimatedInputSavingsUsd === null) {
      unavailable.push({
        metric: "derived.estimatedInputSavingsUsd",
        reason: "public_list_pricing_unavailable",
      });
    }
    if (this.prefixCeiling === null || this.prefixCeiling.theoreticalMaxCacheHitPct === null) {
      unavailable.push({
        metric: "derived.prefixCeiling",
        reason: "insufficient_multi_worker_wave_data",
      });
    }
    if (this.physicalKvSharedPages === null) {
      unavailable.push({
        metric: "physicalKvSharedPages",
        reason: "backend_cow_page_telemetry_absent",
      });
    }
    if (acceleratorWideOccupancy === null) {
      unavailable.push({
        metric: "acceleratorWideOccupancy",
        reason: "not_reported_by_backend",
      });
    }

    const verificationPassRate =
      this.verificationRuns > 0
        ? round2((this.verificationAccepted / this.verificationRuns) * 100)
        : null;

    return {
      schemaVersion: RESEARCH_SCHEMA_VERSION,
      experimentId: this.experimentId,
      treatmentId: this.configSnapshot?.treatmentId ?? null,
      ...(this.configSnapshot?.config.orchestrationMode
        ? { orchestrationMode: this.configSnapshot.config.orchestrationMode }
        : {}),
      submittedWorkloadHash: this.submittedWorkloadHash,
      parentSuspensionMode: this.parentSuspensionMode,
      concurrencyBudgetScope: "plugin_instance_only",
      ...(this.multiplexTags ? { ...this.multiplexTags } : {}),
      startedAt: this.startedAtIso,
      endedAt: this.endedAtIso ?? new Date(endMs).toISOString(),
      softwareVersions: {
        pluginVersion: this.pluginVersion,
        nodeVersion: process.version,
      },
      configSnapshot: this.configSnapshot,
      configHash: this.configSnapshot?.configHash ?? null,
      assignedTreatment: this.configSnapshot?.config.assignedTreatment ?? null,
      observedTreatment: this.getObservedTreatment(),
      unsupportedControls: this.getUnsupportedControls(),
      fallbackEvents: this.getFallbackEvents(),
      measured: {
        totalRequests: this.totalRequests,
        successfulRequests: this.successfulRequests,
        failedRequests: this.failedRequests,
        cancelledRequests: this.cancelledRequests,
        totalRetries: this.totalRetries,
        backendRequestIds: [...this.backendRequestIds],
        pluginHookAudit: resolvedHookAudit,
        parentChildConcurrentLeaseOverlapMs: round2(
          Math.max(0, this.parentChildConcurrentLeaseOverlapMs),
        ),
        acceleratorWideOccupancy,
        lastFanoutBudget: this.lastFanoutBudget,
        prefixEfficiency: {
          logicalCachedTokens: this.totalCachedPromptTokens,
          physicalKvSharedPages: this.physicalKvSharedPages,
        },
        concurrency: {
          requestedPeak: this.requestedConcurrencyPeak,
          actualSimultaneousPeak: this.actualSimultaneousPeak,
          serverReportedBatchPeak: this.serverReportedBatchPeak,
          serverReportedBatchLast: this.serverReportedBatchLast,
        },
        durationsMs: {
          wallClock: wallClockMs,
          activeInference: totalActiveInferenceMs,
          queuedBudget: totalQueuedBudgetMs,
          blocked: totalBlockedMs,
          executingTool: totalExecutingToolMs,
          waitingChildren: totalWaitingChildrenMs,
          coordinationOverhead: totalCoordinationOverheadMs,
        },
        tokens: {
          totalPrompt: this.totalPromptTokens,
          totalCachedPrompt: this.totalCachedPromptTokens,
          totalCompletion: this.totalCompletionTokens,
          byAgent,
          byRole,
          byProvider,
        },
        agents: agentsRecord,
        budget: budgetSnapshot,
        escalations: this.escalations,
        verification: {
          runs: this.verificationRuns,
          accepted: this.verificationAccepted,
          rejected: this.verificationRejected,
          passRate: verificationPassRate,
          ...(this.lastVerificationReport ? { lastReport: this.lastVerificationReport } : {}),
        },
        workspaceIntegration: this.workspaceIntegration,
        ...(this.contextAcquisition ? { contextAcquisition: this.contextAcquisition } : {}),
        physicalBatchOccupancy,
      },
      derived: {
        timeWeightedActiveConcurrency,
        timeWeightedQueuedDepth,
        timeWeightedPhysicalOccupancy,
        effectivePromptTokPerSec,
        physicalPrefillTokPerSec,
        aggDecodeTokPerSec,
        cacheHitPct,
        delegatedTokenSharePct,
        prefixCeiling: this.prefixCeiling,
        prefixEfficiency: {
          avoidedPrefillTokens,
          effectivePromptTokPerSec,
          physicalPrefillTokPerSec,
        },
        estimatedInputSavingsUsd: this.estimatedInputSavingsUsd,
      },
      unavailable,
    };
  }

  reset(nextExperimentId?: string): void {
    const now = Date.now();
    if (nextExperimentId) {
      this.experimentId = nextExperimentId;
    }
    this.configSnapshot = null;
    this.startedAtMs = now;
    this.startedAtIso = new Date(now).toISOString();
    this.endedAtMs = null;
    this.endedAtIso = null;
    this.seq = 0;
    this.events.length = 0;

    this.lastBudgetTsMs = now;
    this.lastBudgetActive = 0;
    this.lastBudgetQueued = 0;
    this.activeIntegralMs = 0;
    this.queuedIntegralMs = 0;

    this.activeLeaseLineage.clear();
    this.lastOverlapCheckMs = now;
    this.parentChildConcurrentLeaseOverlapMs = 0;
    this.parentSuspensionMode = "host_suspend_unavailable";
    this.submittedWorkloadHash = null;
    this.multiplexTags = null;
    this.pluginHookAudit = null;
    this.physicalKvSharedPages = null;
    this.acceleratorWideOccupancySum = 0;
    this.acceleratorWideOccupancySamples = 0;
    this.lastFanoutBudget = null;
    this.firstTurnPromptTokens = null;
    this.lastReasoningEffortSent = null;

    this.lastOccupancyTsMs = null;
    this.lastOccupancyVal = null;
    this.occupancyIntegralMs = 0;
    this.occupancyDurationMs = 0;
    this.occupancyPeak = null;
    this.occupancyLast = null;
    this.occupancySum = 0;
    this.occupancySamples = 0;
    this.lastCompiledBatchBucket = null;

    this.totalRequests = 0;
    this.successfulRequests = 0;
    this.failedRequests = 0;
    this.cancelledRequests = 0;
    this.totalRetries = 0;
    this.backendRequestIds.length = 0;
    this.seenBackendRequestIds.clear();
    this.requestedConcurrencyPeak = 0;
    this.actualSimultaneousPeak = 0;
    this.serverReportedBatchPeak = null;
    this.serverReportedBatchLast = null;
    this.maxHierarchyDepthObserved = 0;
    this.sawSwarmRun = false;
    this.sawHierarchicalDelegation = false;
    this.escalations = 0;
    this.verificationRuns = 0;
    this.verificationAccepted = 0;
    this.verificationRejected = 0;
    this.lastVerificationReport = undefined;
    this.workspaceIntegration = null;
    this.contextAcquisition = null;
    this.prefixCeiling = null;
    this.estimatedInputSavingsUsd = null;
    this.lastBudgetSnapshot = null;

    this.unsupportedControls.length = 0;
    this.unsupportedKeys.clear();
    this.fallbackEvents.length = 0;
    this.agents.clear();
    this.tokensByAgent.clear();
    this.tokensByRole.clear();
    this.tokensByProvider.clear();
    this.totalPromptTokens = 0;
    this.totalCachedPromptTokens = 0;
    this.totalCompletionTokens = 0;
  }
}

function findForbiddenKeys(value: unknown, path: string, out: string[]): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findForbiddenKeys(value[i], `${path}[${i}]`, out);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_TELEMETRY_KEYS.has(k)) {
      out.push(`${path}.${k}`);
    } else {
      findForbiddenKeys(v, `${path}.${k}`, out);
    }
  }
}

export function validateResearchEventLine(lineOrObj: string | unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  let obj: unknown = lineOrObj;
  if (typeof lineOrObj === "string") {
    try {
      obj = JSON.parse(lineOrObj);
    } catch {
      return { valid: false, errors: ["Invalid JSON line"] };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { valid: false, errors: ["Event must be a JSON object"] };
  }
  const rec = obj as Record<string, unknown>;
  if (rec.schemaVersion !== RESEARCH_SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal "${RESEARCH_SCHEMA_VERSION}"`);
  }
  if (typeof rec.experimentId !== "string" || !rec.experimentId.trim()) {
    errors.push("experimentId must be a non-empty string");
  }
  if (typeof rec.seq !== "number" || !Number.isInteger(rec.seq) || rec.seq < 1) {
    errors.push("seq must be a positive integer");
  }
  if (typeof rec.tsMs !== "number" || !Number.isFinite(rec.tsMs)) {
    errors.push("tsMs must be a finite number");
  }
  if (typeof rec.tsIso !== "string" || !rec.tsIso.trim()) {
    errors.push("tsIso must be a non-empty ISO string");
  }
  if (typeof rec.type !== "string" || !rec.type.trim()) {
    errors.push("type must be a non-empty string");
  }
  if (!rec.data || typeof rec.data !== "object" || Array.isArray(rec.data)) {
    errors.push("data must be an object");
  }

  const leaked: string[] = [];
  findForbiddenKeys(rec.data, "data", leaked);
  if (leaked.length > 0) {
    errors.push(`Forbidden prompt/content keys detected: ${leaked.join(", ")}`);
  }

  return { valid: errors.length === 0, errors };
}

const VALID_TREATMENTS = new Set<string>(["single_agent", "flat_swarm", "hierarchical_delegation"]);
const VALID_TREATMENT_ID_SET = new Set<string>(VALID_TREATMENT_IDS);
const VALID_SUSPENSION_MODES = new Set<string>([
  "headless_zero_lease",
  "native_stream_end_release",
  "host_suspend_unavailable",
]);

export function validateResearchReceipt(receipt: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { valid: false, errors: ["Receipt must be a JSON object"] };
  }
  const rec = receipt as Record<string, unknown>;
  if (rec.schemaVersion !== RESEARCH_SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal "${RESEARCH_SCHEMA_VERSION}"`);
  }
  if (typeof rec.experimentId !== "string" || !rec.experimentId.trim()) {
    errors.push("experimentId must be a non-empty string");
  }
  if (
    rec.treatmentId !== null &&
    rec.treatmentId !== undefined &&
    (typeof rec.treatmentId !== "string" || !VALID_TREATMENT_ID_SET.has(rec.treatmentId))
  ) {
    errors.push(`treatmentId must be null or one of ${VALID_TREATMENT_IDS.join("|")}`);
  }
  if (
    rec.parentSuspensionMode !== undefined &&
    (typeof rec.parentSuspensionMode !== "string" ||
      !VALID_SUSPENSION_MODES.has(rec.parentSuspensionMode))
  ) {
    errors.push(
      "parentSuspensionMode must be one of headless_zero_lease|native_stream_end_release|host_suspend_unavailable",
    );
  }
  if (
    rec.concurrencyBudgetScope !== undefined &&
    rec.concurrencyBudgetScope !== "plugin_instance_only"
  ) {
    errors.push('concurrencyBudgetScope must equal "plugin_instance_only"');
  }
  if (typeof rec.startedAt !== "string" || typeof rec.endedAt !== "string") {
    errors.push("startedAt and endedAt must be ISO strings");
  }
  if (!rec.softwareVersions || typeof rec.softwareVersions !== "object") {
    errors.push("softwareVersions object is required");
  }
  if (rec.assignedTreatment !== null && (typeof rec.assignedTreatment !== "string" || !VALID_TREATMENTS.has(rec.assignedTreatment))) {
    errors.push("assignedTreatment must be null or one of single_agent|flat_swarm|hierarchical_delegation");
  }
  if (typeof rec.observedTreatment !== "string" || !VALID_TREATMENTS.has(rec.observedTreatment)) {
    errors.push("observedTreatment must be one of single_agent|flat_swarm|hierarchical_delegation");
  }
  if (rec.configSnapshot && typeof rec.configSnapshot === "object" && !Array.isArray(rec.configSnapshot)) {
    const snap = rec.configSnapshot as Record<string, unknown>;
    if (snap.config && typeof snap.config === "object" && !Array.isArray(snap.config)) {
      const expectedHash = computeConfigHash(snap.config as ExperimentConfigSnapshot["config"]);
      if (snap.configHash !== expectedHash) {
        errors.push(`configSnapshot.configHash mismatch (expected ${expectedHash})`);
      }
      if (rec.configHash !== expectedHash) {
        errors.push(`configHash mismatch (expected ${expectedHash})`);
      }
    }
  }
  if (!Array.isArray(rec.unsupportedControls)) {
    errors.push("unsupportedControls must be an array");
  }
  if (!Array.isArray(rec.fallbackEvents)) {
    errors.push("fallbackEvents must be an array");
  }
  let occupancyIsNull: boolean | undefined;
  let serverBatchIsNull: boolean | undefined;
  let physicalKvPagesIsNull: boolean | undefined;
  let acceleratorOccIsNull: boolean | undefined;
  if (!rec.measured || typeof rec.measured !== "object" || Array.isArray(rec.measured)) {
    errors.push("measured section must be an object");
  } else {
    const m = rec.measured as Record<string, unknown>;
    if (typeof m.totalRequests !== "number" || m.totalRequests < 0) {
      errors.push("measured.totalRequests must be a non-negative number");
    }
    if (!Array.isArray(m.backendRequestIds)) {
      errors.push("measured.backendRequestIds must be an array");
    }
    if (!m.concurrency || typeof m.concurrency !== "object") {
      errors.push("measured.concurrency object is required");
    } else {
      const conc = m.concurrency as Record<string, unknown>;
      serverBatchIsNull = conc.serverReportedBatchPeak === null || conc.serverReportedBatchPeak === undefined;
    }
    if (!m.durationsMs || typeof m.durationsMs !== "object") {
      errors.push("measured.durationsMs object is required");
    }
    if (!m.tokens || typeof m.tokens !== "object") {
      errors.push("measured.tokens object is required");
    }
    occupancyIsNull = m.physicalBatchOccupancy === null || m.physicalBatchOccupancy === undefined;
    if (m.prefixEfficiency && typeof m.prefixEfficiency === "object") {
      const pe = m.prefixEfficiency as Record<string, unknown>;
      physicalKvPagesIsNull =
        pe.physicalKvSharedPages === null || pe.physicalKvSharedPages === undefined;
    }
    if ("acceleratorWideOccupancy" in m) {
      acceleratorOccIsNull =
        m.acceleratorWideOccupancy === null || m.acceleratorWideOccupancy === undefined;
    }
  }
  if (!rec.derived || typeof rec.derived !== "object" || Array.isArray(rec.derived)) {
    errors.push("derived section must be an object");
  } else {
    const d = rec.derived as Record<string, unknown>;
    if (typeof d.timeWeightedActiveConcurrency !== "number") {
      errors.push("derived.timeWeightedActiveConcurrency must be a number");
    }
    if (typeof d.timeWeightedQueuedDepth !== "number") {
      errors.push("derived.timeWeightedQueuedDepth must be a number");
    }
  }
  if (!Array.isArray(rec.unavailable)) {
    errors.push("unavailable must be an array");
  } else {
    const unavailMetrics = new Set(
      rec.unavailable
        .map((entry) =>
          entry && typeof entry === "object" ? (entry as Record<string, unknown>).metric : undefined,
        )
        .filter((v): v is string => typeof v === "string"),
    );
    if (occupancyIsNull === true && !unavailMetrics.has("measured.physicalBatchOccupancy")) {
      errors.push("unavailable must include measured.physicalBatchOccupancy when measured.physicalBatchOccupancy is null");
    }
    if (occupancyIsNull === false && unavailMetrics.has("measured.physicalBatchOccupancy")) {
      errors.push("unavailable must not include measured.physicalBatchOccupancy when occupancy was measured");
    }
    if (
      serverBatchIsNull === true &&
      !unavailMetrics.has("measured.concurrency.serverReportedBatchPeak")
    ) {
      errors.push("unavailable must include measured.concurrency.serverReportedBatchPeak when serverReportedBatchPeak is null");
    }
    if (
      serverBatchIsNull === false &&
      unavailMetrics.has("measured.concurrency.serverReportedBatchPeak")
    ) {
      errors.push("unavailable must not include measured.concurrency.serverReportedBatchPeak when batch size was measured");
    }
    if (physicalKvPagesIsNull === true && !unavailMetrics.has("physicalKvSharedPages")) {
      errors.push("unavailable must include physicalKvSharedPages when physicalKvSharedPages is null");
    }
    if (physicalKvPagesIsNull === false && unavailMetrics.has("physicalKvSharedPages")) {
      errors.push("unavailable must not include physicalKvSharedPages when backend reported COW page telemetry");
    }
    if (acceleratorOccIsNull === true && !unavailMetrics.has("acceleratorWideOccupancy")) {
      errors.push("unavailable must include acceleratorWideOccupancy when acceleratorWideOccupancy is null");
    }
    if (acceleratorOccIsNull === false && unavailMetrics.has("acceleratorWideOccupancy")) {
      errors.push("unavailable must not include acceleratorWideOccupancy when backend reported accelerator-wide occupancy");
    }
  }

  const leaked: string[] = [];
  findForbiddenKeys(rec.measured, "measured", leaked);
  findForbiddenKeys(rec.derived, "derived", leaked);
  if (leaked.length > 0) {
    errors.push(`Forbidden prompt/content keys detected: ${leaked.join(", ")}`);
  }

  return { valid: errors.length === 0, errors };
}
