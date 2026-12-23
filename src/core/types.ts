import type { ChatToolCall } from "./sse.js";
import type { AutoBatchObjective, AutoBatchReason } from "./auto-batch.js";
import type { ConcurrencyBudgetSnapshot } from "./concurrency-budget.js";
import type { ExperimentRunState, ResearchExperimentConfig } from "./experiment.js";
import type { GeneralizedPrefixCeiling } from "./hierarchy.js";

import type { AnyWorkerRoleId, WorkerOwnershipPolicy } from "./worker-roles.js";

export type TopologyTreatment = "single_agent" | "flat_swarm" | "hierarchical_delegation";

export interface SwarmEscalation {
  needed: true;
  reason: string;
  blockingDecision: string;
  options: string[];
  affectedFiles?: string[];
  workerId?: string;
  taskTitle?: string;
}

export interface VerificationCheckResult {
  name: string;
  command?: string;
  passed: boolean;
  exitCode?: number;
  durationMs: number;
  summary: string;
}

export interface SwarmVerificationReport {
  status: "accepted" | "rejected" | "skipped";
  passed: boolean;
  checks: VerificationCheckResult[];
  verifierSummary?: string;
  durationMs: number;
}

export interface PrefixAmortizationMetrics {
  effectivePromptTokPerSec: number | null;
  firstWaveCacheHitPct: number | null;
  firstWaveTheoreticalMaxCachePct: number | null;
  firstWaveCacheEfficiencyPct: number | null;
  generalizedPrefixCeiling?: GeneralizedPrefixCeiling;
}

export type LiveSwarmWorkerState =
  | "queued"
  | "warming"
  | "streaming"
  | "tool"
  | "done"
  | "error"
  | "cancelled";

export interface LiveSwarmWorkerSnapshot {
  id: string;
  title: string;
  state: LiveSwarmWorkerState;
  activeTool?: string;
  elapsedMs: number;
  estimatedTokens: number;
  exactTokens?: number;
  tokPerSec: number | null;
  isEstimatedTokPerSec: boolean;
  turn?: number;
  ttftMs?: number | null;
  error?: string;
}

export interface LiveSwarmSnapshot {
  runId: string;
  swarmId: string;
  sessionId?: string;
  rootSessionId?: string;
  model: string;
  mode: "single_shot" | "waves";
  executionPath: "runParallelSwarm" | "runSwarmWaves";
  phase: "loading" | "warming" | "swarm" | "wave" | "tools" | "done";
  turn?: number;
  maxTurns?: number;
  waveId?: string;
  completed: number;
  total: number;
  activeWorkers: number;
  requestedConcurrency: number;
  simultaneousWorkers: number;
  elapsedMs: number;
  liveAggTokPerSec: number | null;
  isEstimatedTokPerSec: boolean;
  cacheHitPct: number;
  estimatedInputSavingsUsd?: number;
  autoBatchTarget?: number;
  autoBatchReason?: AutoBatchReason;
  autoBatchObjective?: AutoBatchObjective;
  autoBatchTasksPerHour?: number;
  workers: LiveSwarmWorkerSnapshot[];
  updatedAt: string;
}

export type ModelLoadState = "ready" | "unloaded" | "loading" | "error";
export type SwarmRole = "coordinator" | "worker" | "verifier" | "solo";
export type PrefixBarrierMode = "coalesce" | "warm" | "none";
export type CacheStatus = "hit" | "partial" | "miss" | "coalesced";

export interface CheepInfraStreamMeta {
  stragglerBoosted?: boolean;
  coalescedWaitMs?: number;
  cacheStatus?: CacheStatus;
  prefixAlignedTokens?: number;
  prefixUnalignedTokens?: number;
  queueDepth?: number;
  batchSize?: number;
  physicalBatchOccupancy?: number;
  compiledBatchBucket?: number;
  physicalKvSharedPages?: number;
  acceleratorWideOccupancy?: number;
  fanoutBudget?: number;
}

export interface ModelPrefixCacheInfo {
  pageSizeTokens?: number;
  minPrefixTokens?: number;
  maxPinTtlS?: number;
  supportsSingleFlight: boolean;
  coalesceWindowMs?: number;
  supportsPrefixWarm: boolean;
  supportsBoundaryMarker: boolean;
}

export interface ModelModalityDetail {
  encoding?: string[];
}

export interface ModelPricing {
  /** Public input list price in USD per 1M tokens. */
  inputPer1M: number;
  /** Public output list price in USD per 1M tokens. */
  outputPer1M: number;
  /** Public cached input list price in USD per 1M tokens. */
  cacheReadPer1M?: number;
  /** Public cache write list price in USD per 1M tokens. */
  cacheWritePer1M?: number;
}

export interface ModelSwarmInfo {
  enabled: boolean;
  maxParallelAgents: number;
  optimalBatchSizes: number[];
  recommendedBatchSize?: number;
  supportsReasoningContent: boolean;
  supportsStragglerBoost?: boolean;
  supportsSwarmRelease?: boolean;
}

export interface NormalizedModel {
  id: string;
  displayName: string;
  status: ModelLoadState;
  protocolVersion?: string;
  effortLevels: string[];
  defaultEffort: string;
  contextWindow: number;
  maxOutputTokens: number;
  inputModalities: string[];
  outputModalities: string[];
  inputModalitiesDetails?: Record<string, ModelModalityDetail>;
  pricing?: ModelPricing;
  supportsToolCalls: boolean;
  supportsParallelToolCalls: boolean;
  supportsPrefixCache: boolean;
  prefixCache?: ModelPrefixCacheInfo;
  swarm: ModelSwarmInfo;
}

export interface ModelLoadStatus {
  model: string;
  effort?: string;
  status: ModelLoadState;
  progressPct: number;
  etaS?: number;
  message?: string;
}

export interface CheepInfraPluginConfig {
  providerId: string;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv: string;
  autoLoad: boolean;
  loadTimeoutMs: number;
  loadPollMs: number;
  injectSystemGuidance: boolean;
  injectDelegationGuidance: boolean;
  defaultSubagentModel?: string;
  experimentalAutoBatchTps: boolean;
  experimentalAutoBatchObjective: AutoBatchObjective;
  maxSwarmAgentsCap: number;
  defaultEffort?: string;
  requestTimeoutMs: number;
  modelCacheTtlMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  sendExtensionHeaders: boolean;
  stabilizePrompt: boolean;
  warmThresholdBytes: number;
  warmTimeoutMs: number;
  leaderStaggerCapMs: number;
  defaultToolLoopPinTtlS: number;
  defaultSwarmPinTtlS: number;
  releaseTimeoutMs: number;
  globalMaxActiveSequences: number;
  perModelMaxActiveSequences?: Record<string, number>;
  enforceDiscoveredModelCaps?: boolean;
  experiment?: ResearchExperimentConfig;
  maxHierarchyDepth: number;
  maxHierarchyTasks: number;
  requireVerification: boolean;
  singleImplementerOnly: boolean;
}

export interface SwarmTaskInput {
  id?: string;
  title: string;
  prompt: string;
  roleType?: AnyWorkerRoleId;
  allowedWriteFiles?: readonly string[];
  initialMessages?: ChatMessage[];
}

export interface SwarmTaskResult {
  id: string;
  title: string;
  status: "ok" | "error" | "cancelled";
  content: string;
  reasoning: string;
  error?: string;
  ttftMs: number | null;
  durationMs: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  tokPerSec: number | null;
  reportedBatchSize?: number;
  recommendedBatchSize?: number;
  retries?: number;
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

export interface SwarmProgressUpdate {
  phase: "loading" | "swarm" | "done";
  completed: number;
  total: number;
  batchSize: number;
  message: string;
  liveAggTokPerSec?: number | null;
  isEstimatedTokPerSec?: boolean;
  cacheHitPct?: number;
  snapshot?: LiveSwarmSnapshot;
}

export interface SwarmRunOptions {
  model: string;
  tasks: SwarmTaskInput[];
  sharedContext?: string;
  effort?: string;
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  sessionId?: string;
  cacheKey?: string;
  swarmId?: string;
  waveId?: string;
  role?: SwarmRole;
  affinityToken?: string;
  pinTtlS?: number;
  ephemeral?: boolean;
  hierarchyDepth?: number;
  parentAgentId?: string;
  rootSessionId?: string;
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
  runState?: ExperimentRunState;
  stabilizePrompt?: boolean;
  prefixFingerprint?: { prefixHash: string; prefixBytes: number };
  signal?: AbortSignal;
  onWorkerComplete?: (result: SwarmTaskResult) => void;
  onProgress?: (progress: SwarmProgressUpdate) => void;
}

export interface SwarmRunResult {
  runId: string;
  executionPath: "runParallelSwarm" | "runSwarmWaves";
  swarmId?: string;
  barrierMode?: PrefixBarrierMode;
  affinityToken?: string;
  model: string;
  effort?: string;
  batchSize: number;
  requestedConcurrency: number;
  peakSimultaneousAgents: number;
  peakServerBatchSize?: number;
  peakPhysicalBatchOccupancy?: number;
  avgPhysicalBatchOccupancy?: number;
  effectiveWaveSize?: number;
  waveCount?: number;
  cacheKey: string;
  durationMs: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  aggTokPerSec: number | null;
  barrierMs?: number;
  stragglerRatio?: number;
  estimatedInputSavingsUsd?: number;
  autoBatchTarget?: number;
  autoBatchReason?: AutoBatchReason;
  autoBatchObjective?: AutoBatchObjective;
  escalations?: SwarmEscalation[];
  escalationNeeded?: boolean;
  verification?: SwarmVerificationReport;
  effectivePromptTokPerSec?: number | null;
  firstWaveCacheHitPct?: number | null;
  firstWaveTheoreticalMaxCachePct?: number | null;
  firstWaveCacheEfficiencyPct?: number | null;
  generalizedPrefixCeiling?: GeneralizedPrefixCeiling;
  inheritedSharedContext?: boolean;
  hierarchyDepth?: number;
  topologyTreatment?: TopologyTreatment;
  results: SwarmTaskResult[];
}

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

export interface SwarmToolExecutionContext {
  workerId: string;
  taskTitle: string;
  turn: number;
  toolCall: ChatToolCall;
  args: unknown;
  parseError?: string;
  worktreePath?: string;
  signal: AbortSignal;
}

export type SwarmToolExecutor = (
  ctx: SwarmToolExecutionContext,
) => Promise<string | Record<string, unknown>>;

export interface SwarmWaveProgressUpdate {
  phase: "loading" | "warming" | "wave" | "tools" | "done";
  turn: number;
  waveId: string;
  completed: number;
  total: number;
  activeWorkers: number;
  batchSize: number;
  message: string;
  liveAggTokPerSec?: number | null;
  isEstimatedTokPerSec?: boolean;
  cacheHitPct?: number;
  snapshot?: LiveSwarmSnapshot;
}

export interface SwarmWaveRunOptions {
  model: string;
  tasks: SwarmTaskInput[];
  tools: ChatToolDefinition[];
  executeTool: SwarmToolExecutor;
  sharedContext?: string;
  maxTurns?: number;
  toolTimeoutMs?: number;
  effort?: string;
  maxTokens?: number;
  temperature?: number;
  seed?: number;
  sessionId?: string;
  swarmId?: string;
  role?: SwarmRole;
  affinityToken?: string;
  pinTtlS?: number;
  ephemeral?: boolean;
  cacheKey?: string;
  hierarchyDepth?: number;
  parentAgentId?: string;
  rootSessionId?: string;
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
  runState?: ExperimentRunState;
  stabilizePrompt?: boolean;
  prefixFingerprint?: { prefixHash: string; prefixBytes: number };
  workerPolicies?: ReadonlyMap<string, WorkerOwnershipPolicy>;
  singleImplementerOnly?: boolean;
  allowMultiImplementer?: boolean;
  requireDirtyCheck?: boolean;
  checkDirtyFiles?: (workerId: string, worktreePath?: string) => Promise<string[]>;
  workerWorkspaces?: Map<string, string>;
  getWorkerWorktreePath?: (workerId: string) => string | undefined;
  signal?: AbortSignal;
  onWorkerComplete?: (result: SwarmWaveWorkerResult) => void;
  onProgress?: (progress: SwarmWaveProgressUpdate) => void;
}

export interface SwarmWaveTurnSummary {
  turn: number;
  waveId: string;
  activeWorkers: number;
  peakSimultaneousAgents?: number;
  toolCallsExecuted: number;
  toolBarrierMs: number;
  barrierMs?: number;
  stragglerRatio?: number;
}

export interface SwarmWaveWorkerResult extends Omit<SwarmTaskResult, "status"> {
  status: "ok" | "max_turns" | "error" | "cancelled";
  turns: number;
  toolCallsExecuted: number;
  messages: ChatMessage[];
  lastToolCalls?: ChatToolCall[];
}

export interface SwarmWaveRunResult {
  runId: string;
  executionPath: "runParallelSwarm" | "runSwarmWaves";
  swarmId: string;
  model: string;
  effort?: string;
  batchSize: number;
  requestedConcurrency: number;
  peakSimultaneousAgents: number;
  peakServerBatchSize?: number;
  peakPhysicalBatchOccupancy?: number;
  avgPhysicalBatchOccupancy?: number;
  cacheKey: string;
  barrierMode: PrefixBarrierMode;
  affinityToken?: string;
  wavesExecuted: number;
  turnsExecuted: number;
  totalToolCallsExecuted: number;
  durationMs: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  aggTokPerSec: number | null;
  barrierMs?: number;
  stragglerRatio?: number;
  estimatedInputSavingsUsd?: number;
  autoBatchTarget?: number;
  autoBatchReason?: AutoBatchReason;
  autoBatchObjective?: AutoBatchObjective;
  escalations?: SwarmEscalation[];
  escalationNeeded?: boolean;
  verification?: SwarmVerificationReport;
  effectivePromptTokPerSec?: number | null;
  firstWaveCacheHitPct?: number | null;
  firstWaveTheoreticalMaxCachePct?: number | null;
  firstWaveCacheEfficiencyPct?: number | null;
  generalizedPrefixCeiling?: GeneralizedPrefixCeiling;
  inheritedSharedContext?: boolean;
  hierarchyDepth?: number;
  topologyTreatment?: TopologyTreatment;
  turnSummaries: SwarmWaveTurnSummary[];
  results: SwarmWaveWorkerResult[];
}

export interface SessionTelemetrySnapshot {
  totalRequests: number;
  swarmRuns: number;
  totalSubagents: number;
  requestedConcurrency: { peak: number; last: number };
  actualSimultaneousExecution: { peak: number; last: number };
  serverReportedBatchSize: { peak: number | null; last: number | null };
  physicalBatchOccupancy: {
    peak: number | null;
    last: number | null;
    avg: number | null;
    samples: number;
    lastBucket: number | null;
  };
  /** Backward-compatible alias strictly reflecting serverReportedBatchSize.peak ?? 0. */
  peakBatchSize: number;
  /** Backward-compatible alias strictly reflecting serverReportedBatchSize.last ?? 0. */
  lastBatchSize: number;
  recommendedBatchSize: number | null;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  cacheHitPct: number;
  avgTtftMs: number | null;
  barrierP95Ms: number | null;
  avgStragglerRatio: number | null;
  stragglerBoostCount: number;
  prefixAlignedTokens: number;
  prefixUnalignedTokens: number;
  prefixAlignmentPct: number | null;
  lastQueueDepth: number | null;
  peakQueueDepth: number | null;
  lastFanoutBudget: number | null;
  backgroundTitleRequests: number;
  backgroundTitleTokens: {
    promptTokens: number;
    cachedPromptTokens: number;
    completionTokens: number;
  };
  cacheStatusCounts: {
    hit: number;
    partial: number;
    miss: number;
    coalesced: number;
  };
  avgCoalescedWaitMs: number | null;
  lastPinGrantedS: number | null;
  estimatedInputSavingsUsd: number | null;
  estimatedUncachedInputCostUsd: number | null;
  estimatedActualInputCostUsd: number | null;
  estimatedOutputCostUsd: number | null;
  inputSavingsPct: number | null;
  topologyTreatment: TopologyTreatment;
  maxHierarchyDepthObserved: number;
  globalBudget: ConcurrencyBudgetSnapshot;
  escalations: number;
  verification: {
    runs: number;
    accepted: number;
    rejected: number;
    passRate: number | null;
  };
  frontierTokens: {
    requests: number;
    promptTokens: number;
    cachedPromptTokens: number;
    completionTokens: number;
  };
  delegatedTokens: {
    requests: number;
    promptTokens: number;
    cachedPromptTokens: number;
    completionTokens: number;
  };
  delegatedTokenSharePct: number | null;
  prefixAmortization: {
    lastEffectivePromptTokPerSec: number | null;
    peakEffectivePromptTokPerSec: number | null;
    lastFirstWaveCacheHitPct: number | null;
    lastFirstWaveTheoreticalMaxCachePct: number | null;
    lastFirstWaveCacheEfficiencyPct: number | null;
    peakFirstWaveCacheEfficiencyPct: number | null;
  };
  lastUpdatedAt: string | null;
}

const DEFAULT_BASE_URL = "https://api.cheepinfra.com/v1";

function readString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBool(val: unknown, fallback: boolean): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  return fallback;
}

function readPosInt(val: unknown, fallback: number, min = 1): number {
  const num = typeof val === "number" ? val : typeof val === "string" ? Number(val) : Number.NaN;
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.floor(num));
}

function readModelCapsMap(val: unknown): Record<string, number> | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const id = k.trim();
    const num = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
    if (id && Number.isFinite(num) && num >= 1) {
      out[id] = Math.floor(num);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function resolveConfig(
  raw: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
): CheepInfraPluginConfig {
  const providerId = readString(raw.providerId) ?? "cheepinfra";
  const apiKeyEnv = readString(raw.apiKeyEnv) ?? "CHEEPINFRA_API_KEY";
  const rawBaseUrl = readString(raw.baseUrl) ?? readString(env.CHEEPINFRA_BASE_URL) ?? DEFAULT_BASE_URL;
  const baseUrl = stripTrailingSlash(rawBaseUrl);
  const apiKey = readString(raw.apiKey) ?? readString(env[apiKeyEnv]);
  const defaultEffort = readString(raw.defaultEffort)?.toLowerCase();
  const defaultSubagentModel = readString(raw.defaultSubagentModel);
  const experimentalObj =
    raw.experimental && typeof raw.experimental === "object" && !Array.isArray(raw.experimental)
      ? (raw.experimental as Record<string, unknown>)
      : undefined;
  const experimentalAutoBatchTps = readBool(
    raw.experimentalAutoBatchTps ??
      experimentalObj?.autoBatchTps ??
      env.CHEEPINFRA_EXPERIMENTAL_AUTO_BATCH_TPS,
    false,
  );
  const rawObjective = readString(
    raw.experimentalAutoBatchObjective ??
      experimentalObj?.autoBatchObjective ??
      env.CHEEPINFRA_EXPERIMENTAL_AUTO_BATCH_OBJECTIVE,
  )?.toLowerCase();
  const experimentalAutoBatchObjective: AutoBatchObjective =
    rawObjective === "agg_tps" ? "agg_tps" : "tasks_per_hour";

  const perModelMaxActiveSequences = readModelCapsMap(raw.perModelMaxActiveSequences);
  const enforceDiscoveredModelCaps =
    raw.enforceDiscoveredModelCaps !== undefined
      ? readBool(raw.enforceDiscoveredModelCaps, false)
      : undefined;
  const rawExperiment =
    raw.experiment && typeof raw.experiment === "object" && !Array.isArray(raw.experiment)
      ? (raw.experiment as ResearchExperimentConfig)
      : undefined;

  return {
    providerId,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    apiKeyEnv,
    autoLoad: readBool(raw.autoLoad, true),
    loadTimeoutMs: readPosInt(raw.loadTimeoutMs, 120_000, 100),
    loadPollMs: readPosInt(raw.loadPollMs, 400, 10),
    injectSystemGuidance: readBool(raw.injectSystemGuidance, true),
    injectDelegationGuidance: readBool(raw.injectDelegationGuidance, true),
    ...(defaultSubagentModel ? { defaultSubagentModel } : {}),
    experimentalAutoBatchTps,
    experimentalAutoBatchObjective,
    maxSwarmAgentsCap: readPosInt(raw.maxSwarmAgentsCap, 32, 1),
    ...(defaultEffort ? { defaultEffort } : {}),
    requestTimeoutMs: readPosInt(raw.requestTimeoutMs, 180_000, 100),
    modelCacheTtlMs: readPosInt(raw.modelCacheTtlMs, 30_000, 0),
    maxRetries: readPosInt(raw.maxRetries, 3, 0),
    retryBaseDelayMs: readPosInt(raw.retryBaseDelayMs, 250, 10),
    retryMaxDelayMs: readPosInt(raw.retryMaxDelayMs, 30_000, 50),
    sendExtensionHeaders: readBool(raw.sendExtensionHeaders, true),
    stabilizePrompt: readBool(raw.stabilizePrompt, true),
    warmThresholdBytes: readPosInt(raw.warmThresholdBytes, 16_384, 0),
    warmTimeoutMs: readPosInt(raw.warmTimeoutMs, 10_000, 100),
    leaderStaggerCapMs: readPosInt(raw.leaderStaggerCapMs, 2_500, 10),
    defaultToolLoopPinTtlS: readPosInt(raw.defaultToolLoopPinTtlS, 15, 0),
    defaultSwarmPinTtlS: readPosInt(raw.defaultSwarmPinTtlS, 30, 0),
    releaseTimeoutMs: readPosInt(raw.releaseTimeoutMs, 2_000, 100),
    globalMaxActiveSequences: readPosInt(
      raw.globalMaxActiveSequences ?? env.CHEEPINFRA_GLOBAL_MAX_ACTIVE_SEQUENCES,
      8,
      1,
    ),
    ...(perModelMaxActiveSequences ? { perModelMaxActiveSequences } : {}),
    ...(enforceDiscoveredModelCaps !== undefined ? { enforceDiscoveredModelCaps } : {}),
    ...(rawExperiment ? { experiment: rawExperiment } : {}),
    maxHierarchyDepth: readPosInt(
      raw.maxHierarchyDepth ?? env.CHEEPINFRA_MAX_HIERARCHY_DEPTH,
      2,
      1,
    ),
    maxHierarchyTasks: readPosInt(
      raw.maxHierarchyTasks ?? env.CHEEPINFRA_MAX_HIERARCHY_TASKS,
      32,
      1,
    ),
    requireVerification: readBool(
      raw.requireVerification ?? env.CHEEPINFRA_REQUIRE_VERIFICATION,
      false,
    ),
    singleImplementerOnly: readBool(
      raw.singleImplementerOnly ?? env.CHEEPINFRA_SINGLE_IMPLEMENTER_ONLY,
      true,
    ),
  };
}
