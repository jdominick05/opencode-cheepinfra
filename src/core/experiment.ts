import { createHash } from "node:crypto";
import type { CheepInfraPluginConfig, PrefixBarrierMode, TopologyTreatment } from "./types.js";

export type ToolPermissionProfile = "read_only" | "edit_isolated" | "full";

export interface ExperimentCacheControls {
  cacheSharing: boolean;
  cachePinning: boolean;
  prefixInheritance: boolean;
  prefixBarrier: "auto" | PrefixBarrierMode;
}

export interface ResearchExperimentConfig {
  experimentId?: string;
  tenantId?: string;
  assignedTreatment: TopologyTreatment;
  delegationEnabled?: boolean;
  fixedGlobalConcurrencyCap?: number;
  perModelConcurrencyCaps?: Record<string, number>;
  enforceDiscoveredModelCaps?: boolean;
  adaptiveBatching?: boolean;
  cacheControls?: Partial<ExperimentCacheControls>;
  fixedModel?: string;
  reasoningEffort?: string;
  temperature?: number;
  seed?: number;
  maxOutputTokens?: number;
  maxPromptTokensBudget?: number;
  maxTotalTokensBudget?: number;
  deadlineMs?: number;
  maxHierarchyDepth?: number;
  maxHierarchyTasks?: number;
  toolPermissions?: ToolPermissionProfile;
  allowedTools?: string[];
  deniedTools?: string[];
  requireVerification?: boolean;
}

export interface UnsupportedControlNotice {
  control: string;
  requested: unknown;
  reason: string;
}

export interface ExperimentFallbackEvent {
  tsIso: string;
  elapsedMs: number;
  kind: string;
  detail: string;
  from?: unknown;
  to?: unknown;
}

/**
 * Shared mutable runtime state hoisted across all invocations within a single
 * experiment run (sequential `single_agent` tasks, multi-branch hierarchical
 * runs, and independent verification passes).
 */
export interface ExperimentRunState {
  readonly startedAtMs: number;
  readonly deadlineAtMs?: number;
  readonly signal?: AbortSignal;
  promptTokensUsed: number;
  totalTokensUsed: number;
  budgetExceededReason?: string;
  seedRejectedByServer: boolean;
  seedUnconfirmedNoticed: boolean;
}

export function createExperimentRunState(
  snapshot: ExperimentConfigSnapshot,
  signal?: AbortSignal,
): ExperimentRunState {
  const startedAtMs = Date.now();
  const deadlineMs = snapshot.config.deadlineMs;
  return {
    startedAtMs,
    ...(deadlineMs !== undefined && deadlineMs > 0
      ? { deadlineAtMs: startedAtMs + deadlineMs }
      : {}),
    ...(signal ? { signal } : {}),
    promptTokensUsed: 0,
    totalTokensUsed: 0,
    seedRejectedByServer: false,
    seedUnconfirmedNoticed: false,
  };
}

export interface NormalizedExperimentConfig {
  readonly experimentId: string;
  readonly tenantId?: string;
  readonly assignedTreatment: TopologyTreatment;
  readonly delegationEnabled: boolean;
  readonly fixedGlobalConcurrencyCap?: number;
  readonly perModelConcurrencyCaps?: Readonly<Record<string, number>>;
  readonly enforceDiscoveredModelCaps?: boolean;
  readonly adaptiveBatching: boolean;
  readonly cacheControls: Readonly<ExperimentCacheControls>;
  readonly fixedModel?: string;
  readonly reasoningEffort?: string;
  readonly temperature?: number;
  readonly seed?: number;
  readonly maxOutputTokens?: number;
  readonly maxPromptTokensBudget?: number;
  readonly maxTotalTokensBudget?: number;
  readonly deadlineMs?: number;
  readonly maxHierarchyDepth?: number;
  readonly maxHierarchyTasks?: number;
  readonly toolPermissions: ToolPermissionProfile;
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly requireVerification?: boolean;
}

export interface ExperimentConfigSnapshot {
  readonly experimentId: string;
  readonly config: NormalizedExperimentConfig;
  readonly configHash: string;
  readonly createdAt: string;
  readonly initialFallbacks: readonly ExperimentFallbackEvent[];
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return Object.freeze(value);
}

/**
 * Deterministically serializes JSON values with sorted object keys so
 * semantically identical configurations always produce the exact same hash.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

export function computeConfigHash(normalizedConfig: NormalizedExperimentConfig): string {
  const canonical = canonicalJsonStringify(normalizedConfig);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function cleanString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanPositiveInt(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 1) return undefined;
  return Math.floor(val);
}

function cleanStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) unique.add(trimmed);
    }
  }
  return [...unique].sort();
}

function normalizeModelCaps(raw?: Record<string, number>): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const key of Object.keys(raw).sort()) {
    const trimmed = key.trim();
    const val = raw[key];
    if (trimmed && typeof val === "number" && Number.isFinite(val) && val >= 1) {
      out[trimmed] = Math.floor(val);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Produces an immutable, deeply frozen experiment configuration snapshot with a
 * deterministic SHA-256 `configHash` (excluding volatile `createdAt`).
 */
export function createExperimentSnapshot(
  raw: ResearchExperimentConfig,
): ExperimentConfigSnapshot {
  const createdAt = new Date().toISOString();
  const initialFallbacks: ExperimentFallbackEvent[] = [];

  const assignedTreatment: TopologyTreatment =
    raw.assignedTreatment === "single_agent" ||
    raw.assignedTreatment === "flat_swarm" ||
    raw.assignedTreatment === "hierarchical_delegation"
      ? raw.assignedTreatment
      : "flat_swarm";

  let delegationEnabled: boolean;
  if (assignedTreatment === "single_agent") {
    delegationEnabled = false;
    if (raw.delegationEnabled === true) {
      initialFallbacks.push({
        tsIso: createdAt,
        elapsedMs: 0,
        kind: "delegation_forced_off",
        detail: 'delegationEnabled=true was overridden to false under assignedTreatment="single_agent".',
        from: true,
        to: false,
      });
    }
  } else {
    delegationEnabled = raw.delegationEnabled !== false;
  }

  const rawBarrier = raw.cacheControls?.prefixBarrier;
  const prefixBarrier: "auto" | PrefixBarrierMode =
    rawBarrier === "coalesce" || rawBarrier === "warm" || rawBarrier === "none"
      ? rawBarrier
      : "auto";

  const cacheControls: ExperimentCacheControls = {
    cacheSharing: raw.cacheControls?.cacheSharing !== false,
    cachePinning: raw.cacheControls?.cachePinning !== false,
    prefixInheritance: raw.cacheControls?.prefixInheritance !== false,
    prefixBarrier,
  };

  const toolPermissions: ToolPermissionProfile =
    raw.toolPermissions === "edit_isolated" || raw.toolPermissions === "full"
      ? raw.toolPermissions
      : "read_only";

  const perModelConcurrencyCaps = normalizeModelCaps(raw.perModelConcurrencyCaps);
  const fixedGlobalConcurrencyCap = cleanPositiveInt(raw.fixedGlobalConcurrencyCap);
  const tenantId = cleanString(raw.tenantId);
  const fixedModel = cleanString(raw.fixedModel);
  const reasoningEffort = cleanString(raw.reasoningEffort)?.toLowerCase();
  const temperature =
    typeof raw.temperature === "number" && Number.isFinite(raw.temperature)
      ? raw.temperature
      : undefined;
  const seed =
    typeof raw.seed === "number" && Number.isFinite(raw.seed)
      ? Math.floor(raw.seed)
      : undefined;
  const maxOutputTokens = cleanPositiveInt(raw.maxOutputTokens);
  const maxPromptTokensBudget = cleanPositiveInt(raw.maxPromptTokensBudget);
  const maxTotalTokensBudget = cleanPositiveInt(raw.maxTotalTokensBudget);
  const deadlineMs = cleanPositiveInt(raw.deadlineMs);
  const maxHierarchyDepth = cleanPositiveInt(raw.maxHierarchyDepth);
  const maxHierarchyTasks = cleanPositiveInt(raw.maxHierarchyTasks);
  const allowedTools = cleanStringList(raw.allowedTools);
  const deniedTools = cleanStringList(raw.deniedTools);

  // Build hashable normalized fields (without volatile createdAt).
  const providedExpId = cleanString(raw.experimentId);
  const baseForId: NormalizedExperimentConfig = {
    experimentId: providedExpId ?? "auto",
    ...(tenantId ? { tenantId } : {}),
    assignedTreatment,
    delegationEnabled,
    ...(fixedGlobalConcurrencyCap !== undefined ? { fixedGlobalConcurrencyCap } : {}),
    ...(perModelConcurrencyCaps ? { perModelConcurrencyCaps } : {}),
    ...(raw.enforceDiscoveredModelCaps !== undefined
      ? { enforceDiscoveredModelCaps: Boolean(raw.enforceDiscoveredModelCaps) }
      : {}),
    adaptiveBatching: raw.adaptiveBatching !== false,
    cacheControls,
    ...(fixedModel ? { fixedModel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(maxPromptTokensBudget !== undefined ? { maxPromptTokensBudget } : {}),
    ...(maxTotalTokensBudget !== undefined ? { maxTotalTokensBudget } : {}),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(maxHierarchyDepth !== undefined ? { maxHierarchyDepth } : {}),
    ...(maxHierarchyTasks !== undefined ? { maxHierarchyTasks } : {}),
    toolPermissions,
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
    ...(deniedTools && deniedTools.length > 0 ? { deniedTools } : {}),
    ...(raw.requireVerification !== undefined
      ? { requireVerification: Boolean(raw.requireVerification) }
      : {}),
  };

  const experimentId =
    providedExpId ?? `exp_${computeConfigHash(baseForId).slice(0, 12)}`;
  const config: NormalizedExperimentConfig = {
    ...baseForId,
    experimentId,
  };
  const configHash = computeConfigHash(config);

  return deepFreeze({
    experimentId,
    config,
    configHash,
    createdAt,
    initialFallbacks,
  });
}

/**
 * Computes a tenant- and experiment-scoped project identifier so distinct
 * tenants or experiments never share KV prefix cache keys or cohort swarm IDs.
 */
export function formatTenantScopedProjectId(
  projectId: string,
  tenantId?: string,
  experimentId?: string,
): string {
  const parts = [projectId || "default"];
  if (tenantId && tenantId.trim()) {
    parts.push(`t:${tenantId.trim()}`);
  }
  if (experimentId && experimentId.trim()) {
    parts.push(`e:${experimentId.trim()}`);
  }
  return parts.join("::");
}

/**
 * Projects an immutable `ExperimentConfigSnapshot` onto a resolved plugin config.
 */
export function applyExperimentControlsToConfig(
  baseConfig: CheepInfraPluginConfig,
  snapshot: ExperimentConfigSnapshot,
): CheepInfraPluginConfig {
  const c = snapshot.config;
  const mergedPerModel: Record<string, number> = {
    ...(baseConfig.perModelMaxActiveSequences ?? {}),
    ...(c.perModelConcurrencyCaps ?? {}),
  };

  const next: CheepInfraPluginConfig = {
    ...baseConfig,
    ...(c.fixedGlobalConcurrencyCap !== undefined
      ? { globalMaxActiveSequences: c.fixedGlobalConcurrencyCap }
      : {}),
    ...(Object.keys(mergedPerModel).length > 0
      ? { perModelMaxActiveSequences: mergedPerModel }
      : {}),
    ...(c.enforceDiscoveredModelCaps !== undefined
      ? { enforceDiscoveredModelCaps: c.enforceDiscoveredModelCaps }
      : {}),
    ...(c.adaptiveBatching === false ? { experimentalAutoBatchTps: false } : {}),
    ...(c.fixedModel ? { defaultSubagentModel: c.fixedModel } : {}),
    ...(c.reasoningEffort ? { defaultEffort: c.reasoningEffort } : {}),
    ...(c.cacheControls.cachePinning === false
      ? { defaultSwarmPinTtlS: 0, defaultToolLoopPinTtlS: 0 }
      : {}),
    ...(c.maxHierarchyDepth !== undefined ? { maxHierarchyDepth: c.maxHierarchyDepth } : {}),
    ...(c.maxHierarchyTasks !== undefined ? { maxHierarchyTasks: c.maxHierarchyTasks } : {}),
    ...(c.requireVerification !== undefined ? { requireVerification: c.requireVerification } : {}),
    ...(c.assignedTreatment === "single_agent" || !c.delegationEnabled
      ? { injectDelegationGuidance: false }
      : {}),
    experiment: {
      experimentId: c.experimentId,
      ...(c.tenantId ? { tenantId: c.tenantId } : {}),
      assignedTreatment: c.assignedTreatment,
      delegationEnabled: c.delegationEnabled,
      ...(c.fixedGlobalConcurrencyCap !== undefined
        ? { fixedGlobalConcurrencyCap: c.fixedGlobalConcurrencyCap }
        : {}),
      ...(c.perModelConcurrencyCaps
        ? { perModelConcurrencyCaps: { ...c.perModelConcurrencyCaps } }
        : {}),
      ...(c.enforceDiscoveredModelCaps !== undefined
        ? { enforceDiscoveredModelCaps: c.enforceDiscoveredModelCaps }
        : {}),
      adaptiveBatching: c.adaptiveBatching,
      cacheControls: { ...c.cacheControls },
      ...(c.fixedModel ? { fixedModel: c.fixedModel } : {}),
      ...(c.reasoningEffort ? { reasoningEffort: c.reasoningEffort } : {}),
      ...(c.temperature !== undefined ? { temperature: c.temperature } : {}),
      ...(c.seed !== undefined ? { seed: c.seed } : {}),
      ...(c.maxOutputTokens !== undefined ? { maxOutputTokens: c.maxOutputTokens } : {}),
      ...(c.maxPromptTokensBudget !== undefined
        ? { maxPromptTokensBudget: c.maxPromptTokensBudget }
        : {}),
      ...(c.maxTotalTokensBudget !== undefined
        ? { maxTotalTokensBudget: c.maxTotalTokensBudget }
        : {}),
      ...(c.deadlineMs !== undefined ? { deadlineMs: c.deadlineMs } : {}),
      ...(c.maxHierarchyDepth !== undefined ? { maxHierarchyDepth: c.maxHierarchyDepth } : {}),
      ...(c.maxHierarchyTasks !== undefined ? { maxHierarchyTasks: c.maxHierarchyTasks } : {}),
      toolPermissions: c.toolPermissions,
      ...(c.allowedTools ? { allowedTools: [...c.allowedTools] } : {}),
      ...(c.deniedTools ? { deniedTools: [...c.deniedTools] } : {}),
      ...(c.requireVerification !== undefined
        ? { requireVerification: c.requireVerification }
        : {}),
    },
  };

  return next;
}
