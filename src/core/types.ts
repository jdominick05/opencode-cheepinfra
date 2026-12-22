export type ModelLoadState = "ready" | "unloaded" | "loading" | "error";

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
}

export interface NormalizedModel {
  id: string;
  displayName: string;
  status: ModelLoadState;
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
  maxSwarmAgentsCap: number;
  defaultEffort?: string;
  requestTimeoutMs: number;
  modelCacheTtlMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
}

export interface SwarmTaskInput {
  id?: string;
  title: string;
  prompt: string;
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
}

export interface SwarmProgressUpdate {
  phase: "loading" | "swarm" | "done";
  completed: number;
  total: number;
  batchSize: number;
  message: string;
}

export interface SwarmRunOptions {
  model: string;
  tasks: SwarmTaskInput[];
  sharedContext?: string;
  effort?: string;
  maxTokens?: number;
  temperature?: number;
  sessionId?: string;
  cacheKey?: string;
  signal?: AbortSignal;
  onProgress?: (progress: SwarmProgressUpdate) => void;
}

export interface SwarmRunResult {
  runId: string;
  model: string;
  effort?: string;
  batchSize: number;
  effectiveWaveSize?: number;
  waveCount?: number;
  cacheKey: string;
  durationMs: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  aggTokPerSec: number | null;
  estimatedInputSavingsUsd?: number;
  results: SwarmTaskResult[];
}

export interface SessionTelemetrySnapshot {
  totalRequests: number;
  swarmRuns: number;
  totalSubagents: number;
  peakBatchSize: number;
  lastBatchSize: number;
  recommendedBatchSize: number | null;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  cacheHitPct: number;
  avgTtftMs: number | null;
  estimatedInputSavingsUsd: number | null;
  estimatedUncachedInputCostUsd: number | null;
  estimatedActualInputCostUsd: number | null;
  estimatedOutputCostUsd: number | null;
  inputSavingsPct: number | null;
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

  return {
    providerId,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    apiKeyEnv,
    autoLoad: readBool(raw.autoLoad, true),
    loadTimeoutMs: readPosInt(raw.loadTimeoutMs, 120_000, 100),
    loadPollMs: readPosInt(raw.loadPollMs, 400, 10),
    injectSystemGuidance: readBool(raw.injectSystemGuidance, true),
    maxSwarmAgentsCap: readPosInt(raw.maxSwarmAgentsCap, 32, 1),
    ...(defaultEffort ? { defaultEffort } : {}),
    requestTimeoutMs: readPosInt(raw.requestTimeoutMs, 180_000, 100),
    modelCacheTtlMs: readPosInt(raw.modelCacheTtlMs, 30_000, 0),
    maxRetries: readPosInt(raw.maxRetries, 3, 0),
    retryBaseDelayMs: readPosInt(raw.retryBaseDelayMs, 250, 10),
    retryMaxDelayMs: readPosInt(raw.retryMaxDelayMs, 30_000, 50),
  };
}
