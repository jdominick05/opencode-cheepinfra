import { createHash } from "node:crypto";
import type {
  CheepInfraPluginConfig,
  PrefixBarrierMode,
  SwarmTaskInput,
  TopologyTreatment,
} from "./types.js";

export type ToolPermissionProfile = "read_only" | "edit_isolated" | "full";

export type TreatmentId = "T0" | "T1" | "T2" | "T3" | "T4" | "T5";

export const VALID_TREATMENT_IDS: readonly TreatmentId[] = Object.freeze([
  "T0",
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
]);

export type ReasoningEffortLevel = "low" | "medium" | "high" | "xhigh";

export const VALID_REASONING_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
]);

export type TitleHelperPolicy = "default" | "suppress" | "cap";

export const VALID_TITLE_HELPER_POLICIES: readonly TitleHelperPolicy[] = Object.freeze([
  "default",
  "suppress",
  "cap",
]);

export type SerializationOrder = "worker_sequential" | "turn_interleaved";

export const VALID_SERIALIZATION_ORDERS: readonly SerializationOrder[] = Object.freeze([
  "worker_sequential",
  "turn_interleaved",
]);

export type OrchestrationMode =
  | "solo"
  | "research_gather"
  | "research_gather_prefill"
  | "impl_swarm";

export const VALID_ORCHESTRATION_MODES: readonly OrchestrationMode[] = Object.freeze([
  "solo",
  "research_gather",
  "research_gather_prefill",
  "impl_swarm",
]);

const VALID_T2_CAPS = new Set<number>([2, 4, 8]);
const VALID_TREATMENT_ID_SET = new Set<string>(VALID_TREATMENT_IDS);
const VALID_EFFORT_SET = new Set<string>(VALID_REASONING_EFFORT_LEVELS);
const VALID_TITLE_POLICY_SET = new Set<string>(VALID_TITLE_HELPER_POLICIES);
const VALID_SERIALIZATION_ORDER_SET = new Set<string>(VALID_SERIALIZATION_ORDERS);
const VALID_ORCHESTRATION_MODE_SET = new Set<string>(VALID_ORCHESTRATION_MODES);

export interface ExperimentCacheControls {
  cacheSharing: boolean;
  cachePinning: boolean;
  prefixInheritance: boolean;
  prefixBarrier: "auto" | PrefixBarrierMode;
}

export interface ResearchExperimentConfig {
  experimentId?: string;
  tenantId?: string;
  treatmentId?: TreatmentId;
  assignedTreatment: TopologyTreatment;
  delegationEnabled?: boolean;
  fixedGlobalConcurrencyCap?: number;
  serializationOrder?: SerializationOrder;
  perModelConcurrencyCaps?: Record<string, number>;
  enforceDiscoveredModelCaps?: boolean;
  adaptiveBatching?: boolean;
  cacheControls?: Partial<ExperimentCacheControls>;
  fixedModel?: string;
  reasoningEffort?: ReasoningEffortLevel | (string & {});
  strictReasoningEffort?: boolean;
  titleHelperPolicy?: TitleHelperPolicy;
  titleHelperMaxTokens?: number;
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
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
  orchestrationMode?: OrchestrationMode;
  researchGatherWorkers?: number;
  maxBriefChars?: number;
  gatherDeadlineMs?: number;
  prefillMinNewTokens?: number;
  singleImplementerOnly?: boolean;
  allowMultiImplementer?: boolean;
  avoidDeadZoneBuckets?: number[];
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
  readonly treatmentId?: TreatmentId;
  readonly assignedTreatment: TopologyTreatment;
  readonly delegationEnabled: boolean;
  readonly fixedGlobalConcurrencyCap?: number;
  readonly serializationOrder?: SerializationOrder;
  readonly perModelConcurrencyCaps?: Readonly<Record<string, number>>;
  readonly enforceDiscoveredModelCaps?: boolean;
  readonly adaptiveBatching: boolean;
  readonly cacheControls: Readonly<ExperimentCacheControls>;
  readonly fixedModel?: string;
  readonly reasoningEffort?: ReasoningEffortLevel | (string & {});
  readonly strictReasoningEffort?: boolean;
  readonly titleHelperPolicy: TitleHelperPolicy;
  readonly titleHelperMaxTokens?: number;
  readonly lcpTokens?: number;
  readonly pageSizeTokens?: number;
  readonly slidingWindowTokens?: number;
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
  readonly orchestrationMode?: OrchestrationMode;
  readonly researchGatherWorkers?: number;
  readonly maxBriefChars?: number;
  readonly gatherDeadlineMs?: number;
  readonly prefillMinNewTokens?: number;
  readonly singleImplementerOnly?: boolean;
  readonly allowMultiImplementer?: boolean;
  readonly avoidDeadZoneBuckets?: readonly number[];
}

export interface ExperimentConfigSnapshot {
  readonly experimentId: string;
  readonly treatmentId: TreatmentId | null;
  readonly reasoningEffort: (ReasoningEffortLevel | (string & {})) | null;
  readonly titleHelperPolicy: TitleHelperPolicy;
  readonly titleHelperMaxTokens: number | null;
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

function cleanNonNegativeInt(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return undefined;
  return Math.floor(val);
}

export function isValidReasoningEffort(value: unknown): value is ReasoningEffortLevel {
  return typeof value === "string" && VALID_EFFORT_SET.has(value.trim().toLowerCase());
}

/**
 * Produces a canonical Phase 1C treatment configuration enforcing the four
 * separated experimental variables (topology, active concurrency, prefix
 * coordination, and scheduling).
 */
export function createTreatmentConfig(
  treatmentId: TreatmentId,
  overrides: Partial<Omit<ResearchExperimentConfig, "treatmentId">> = {},
): ResearchExperimentConfig {
  if (!VALID_TREATMENT_ID_SET.has(treatmentId)) {
    throw new Error(
      `Invalid treatmentId "${String(treatmentId)}": expected one of ${VALID_TREATMENT_IDS.join(", ")}.`,
    );
  }

  switch (treatmentId) {
    case "T0":
      return {
        ...overrides,
        treatmentId: "T0",
        assignedTreatment: "single_agent",
        delegationEnabled: false,
        fixedGlobalConcurrencyCap: 1,
        adaptiveBatching: false,
      };
    case "T1":
      return {
        ...overrides,
        treatmentId: "T1",
        assignedTreatment: "flat_swarm",
        delegationEnabled: true,
        fixedGlobalConcurrencyCap: 1,
        serializationOrder: overrides.serializationOrder ?? "worker_sequential",
        adaptiveBatching: false,
      };
    case "T2": {
      const requestedCap = overrides.fixedGlobalConcurrencyCap ?? 8;
      if (
        typeof requestedCap !== "number" ||
        !Number.isInteger(requestedCap) ||
        !VALID_T2_CAPS.has(requestedCap)
      ) {
        throw new Error(
          `Invalid fixedGlobalConcurrencyCap (${String(requestedCap)}) for T2: expected one of 2, 4, 8.`,
        );
      }
      return {
        ...overrides,
        treatmentId: "T2",
        assignedTreatment: "flat_swarm",
        delegationEnabled: true,
        fixedGlobalConcurrencyCap: requestedCap,
        adaptiveBatching: false,
      };
    }
    case "T3": {
      const requestedCap = overrides.fixedGlobalConcurrencyCap ?? 8;
      if (
        typeof requestedCap !== "number" ||
        !Number.isInteger(requestedCap) ||
        requestedCap < 1
      ) {
        throw new Error(
          `Invalid fixedGlobalConcurrencyCap (${String(requestedCap)}) for T3: expected a positive integer.`,
        );
      }
      return {
        ...overrides,
        treatmentId: "T3",
        assignedTreatment: "hierarchical_delegation",
        delegationEnabled: true,
        maxHierarchyDepth: overrides.maxHierarchyDepth ?? 2,
        fixedGlobalConcurrencyCap: requestedCap,
        adaptiveBatching: false,
        requireVerification: overrides.requireVerification ?? true,
        toolPermissions: overrides.toolPermissions ?? "edit_isolated",
        cacheControls: {
          ...overrides.cacheControls,
          prefixInheritance: overrides.cacheControls?.prefixInheritance ?? true,
        },
      };
    }
    case "T4":
      return {
        ...overrides,
        treatmentId: "T4",
        assignedTreatment: "hierarchical_delegation",
        delegationEnabled: true,
        adaptiveBatching: true,
      };
    case "T5":
      return {
        ...overrides,
        treatmentId: "T5",
        assignedTreatment: "hierarchical_delegation",
        delegationEnabled: true,
        maxHierarchyDepth: overrides.maxHierarchyDepth ?? 2,
        cacheControls: {
          ...overrides.cacheControls,
          prefixInheritance: overrides.cacheControls?.prefixInheritance ?? true,
        },
      };
  }
}

/**
 * Computes a deterministic SHA-256 workload-equivalence digest over the
 * canonicalized submitted `sharedContext`, `tasks`, and `branches` (strictly
 * zero raw prompt/title/context strings leave this function).
 */
export function computeSubmittedWorkloadHash(input: {
  sharedContext?: string;
  tasks?: SwarmTaskInput[];
  branches?: Array<{
    id: string;
    title: string;
    sharedContext?: string;
    tasks: SwarmTaskInput[];
  }>;
}): string {
  const orderedTasks = (input.tasks ?? []).map((t, i) => ({
    id: (t.id ?? "").trim() || `t${i + 1}`,
    title: (t.title ?? "").trim(),
    prompt: (t.prompt ?? "").trim(),
  }));
  const orderedBranches = (input.branches ?? []).map((b, bi) => ({
    id: (b.id ?? "").trim() || `b${bi + 1}`,
    title: (b.title ?? "").trim(),
    sharedContext: (b.sharedContext ?? "").trim(),
    tasks: (b.tasks ?? []).map((t, ti) => ({
      id: (t.id ?? "").trim() || `t${ti + 1}`,
      title: (t.title ?? "").trim(),
      prompt: (t.prompt ?? "").trim(),
    })),
  }));
  const canonicalPayload = canonicalJsonStringify({
    sharedContext: (input.sharedContext ?? "").trim(),
    tasks: orderedTasks,
    branches: orderedBranches,
  });
  return createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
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

  let treatmentId: TreatmentId | undefined;
  if (raw.treatmentId !== undefined) {
    if (typeof raw.treatmentId !== "string" || !VALID_TREATMENT_ID_SET.has(raw.treatmentId)) {
      throw new Error(
        `Invalid treatmentId "${String(raw.treatmentId)}": expected one of ${VALID_TREATMENT_IDS.join(", ")}.`,
      );
    }
    treatmentId = raw.treatmentId as TreatmentId;
  }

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
  let serializationOrder: SerializationOrder | undefined;
  if (raw.serializationOrder !== undefined) {
    if (
      typeof raw.serializationOrder !== "string" ||
      !VALID_SERIALIZATION_ORDER_SET.has(raw.serializationOrder)
    ) {
      throw new Error(
        `Invalid serializationOrder "${String(raw.serializationOrder)}": expected one of ${VALID_SERIALIZATION_ORDERS.join(", ")}.`,
      );
    }
    serializationOrder = raw.serializationOrder as SerializationOrder;
  }
  const tenantId = cleanString(raw.tenantId);
  const fixedModel = cleanString(raw.fixedModel);
  const strictReasoningEffort = raw.strictReasoningEffort === true;
  const rawEffortStr = cleanString(raw.reasoningEffort)?.toLowerCase();
  let reasoningEffort: (ReasoningEffortLevel | (string & {})) | undefined;
  if (strictReasoningEffort) {
    if (!rawEffortStr || !VALID_EFFORT_SET.has(rawEffortStr)) {
      throw new Error(
        `strictReasoningEffort=true requires reasoningEffort to be one of ${VALID_REASONING_EFFORT_LEVELS.join(", ")} (received: ${raw.reasoningEffort === undefined ? "undefined" : JSON.stringify(raw.reasoningEffort)}).`,
      );
    }
    reasoningEffort = rawEffortStr as ReasoningEffortLevel;
  } else if (rawEffortStr !== undefined) {
    reasoningEffort = rawEffortStr;
    if (!VALID_EFFORT_SET.has(rawEffortStr)) {
      initialFallbacks.push({
        tsIso: createdAt,
        elapsedMs: 0,
        kind: "non_standard_reasoning_effort",
        detail: `reasoningEffort="${rawEffortStr}" is outside canonical levels (${VALID_REASONING_EFFORT_LEVELS.join(", ")}); passed through because strictReasoningEffort is false.`,
        from: rawEffortStr,
        to: rawEffortStr,
      });
    }
  }

  let titleHelperPolicy: TitleHelperPolicy = "default";
  if (raw.titleHelperPolicy !== undefined) {
    if (
      typeof raw.titleHelperPolicy !== "string" ||
      !VALID_TITLE_POLICY_SET.has(raw.titleHelperPolicy)
    ) {
      throw new Error(
        `Invalid titleHelperPolicy "${String(raw.titleHelperPolicy)}": expected one of ${VALID_TITLE_HELPER_POLICIES.join(", ")}.`,
      );
    }
    titleHelperPolicy = raw.titleHelperPolicy as TitleHelperPolicy;
  }
  const titleHelperMaxTokens =
    raw.titleHelperMaxTokens !== undefined
      ? cleanPositiveInt(raw.titleHelperMaxTokens)
      : titleHelperPolicy === "cap"
        ? 16
        : undefined;
  const lcpTokens = cleanNonNegativeInt(raw.lcpTokens);
  const pageSizeTokens = cleanPositiveInt(raw.pageSizeTokens);
  const slidingWindowTokens = cleanPositiveInt(raw.slidingWindowTokens);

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
  let orchestrationMode: OrchestrationMode | undefined;
  if (raw.orchestrationMode !== undefined) {
    if (
      typeof raw.orchestrationMode !== "string" ||
      !VALID_ORCHESTRATION_MODE_SET.has(raw.orchestrationMode)
    ) {
      throw new Error(
        `Invalid orchestrationMode "${String(raw.orchestrationMode)}": expected one of ${VALID_ORCHESTRATION_MODES.join(", ")}.`,
      );
    }
    orchestrationMode = raw.orchestrationMode as OrchestrationMode;
  }
  const rawGatherWorkers = cleanPositiveInt(raw.researchGatherWorkers);
  const researchGatherWorkers =
    rawGatherWorkers !== undefined ? Math.max(2, Math.min(8, rawGatherWorkers)) : undefined;
  const maxBriefChars = cleanPositiveInt(raw.maxBriefChars);
  const gatherDeadlineMs = cleanPositiveInt(raw.gatherDeadlineMs);
  const prefillMinNewTokens = cleanNonNegativeInt(raw.prefillMinNewTokens);
  const avoidDeadZoneBuckets = Array.isArray(raw.avoidDeadZoneBuckets)
    ? [
        ...new Set(
          raw.avoidDeadZoneBuckets
            .filter((b): b is number => typeof b === "number" && Number.isFinite(b) && b >= 2)
            .map((b) => Math.floor(b)),
        ),
      ].sort((a, b) => a - b)
    : undefined;

  // Build hashable normalized fields (without volatile createdAt).
  const providedExpId = cleanString(raw.experimentId);
  const baseForId: NormalizedExperimentConfig = {
    experimentId: providedExpId ?? "auto",
    ...(tenantId ? { tenantId } : {}),
    ...(treatmentId ? { treatmentId } : {}),
    assignedTreatment,
    delegationEnabled,
    ...(fixedGlobalConcurrencyCap !== undefined ? { fixedGlobalConcurrencyCap } : {}),
    ...(serializationOrder ? { serializationOrder } : {}),
    ...(perModelConcurrencyCaps ? { perModelConcurrencyCaps } : {}),
    ...(raw.enforceDiscoveredModelCaps !== undefined
      ? { enforceDiscoveredModelCaps: Boolean(raw.enforceDiscoveredModelCaps) }
      : {}),
    adaptiveBatching: raw.adaptiveBatching !== false,
    cacheControls,
    ...(fixedModel ? { fixedModel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(strictReasoningEffort ? { strictReasoningEffort: true } : {}),
    titleHelperPolicy,
    ...(titleHelperMaxTokens !== undefined ? { titleHelperMaxTokens } : {}),
    ...(lcpTokens !== undefined ? { lcpTokens } : {}),
    ...(pageSizeTokens !== undefined ? { pageSizeTokens } : {}),
    ...(slidingWindowTokens !== undefined ? { slidingWindowTokens } : {}),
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
    ...(orchestrationMode ? { orchestrationMode } : {}),
    ...(researchGatherWorkers !== undefined ? { researchGatherWorkers } : {}),
    ...(maxBriefChars !== undefined ? { maxBriefChars } : {}),
    ...(gatherDeadlineMs !== undefined ? { gatherDeadlineMs } : {}),
    ...(prefillMinNewTokens !== undefined ? { prefillMinNewTokens } : {}),
    ...(raw.singleImplementerOnly !== undefined
      ? { singleImplementerOnly: Boolean(raw.singleImplementerOnly) }
      : {}),
    ...(raw.allowMultiImplementer !== undefined
      ? { allowMultiImplementer: Boolean(raw.allowMultiImplementer) }
      : {}),
    ...(avoidDeadZoneBuckets !== undefined ? { avoidDeadZoneBuckets } : {}),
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
    treatmentId: treatmentId ?? null,
    reasoningEffort: reasoningEffort ?? null,
    titleHelperPolicy,
    titleHelperMaxTokens: titleHelperMaxTokens ?? null,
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
      ...(c.treatmentId ? { treatmentId: c.treatmentId } : {}),
      assignedTreatment: c.assignedTreatment,
      delegationEnabled: c.delegationEnabled,
      ...(c.fixedGlobalConcurrencyCap !== undefined
        ? { fixedGlobalConcurrencyCap: c.fixedGlobalConcurrencyCap }
        : {}),
      ...(c.serializationOrder ? { serializationOrder: c.serializationOrder } : {}),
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
      ...(c.strictReasoningEffort !== undefined
        ? { strictReasoningEffort: c.strictReasoningEffort }
        : {}),
      titleHelperPolicy: c.titleHelperPolicy,
      ...(c.titleHelperMaxTokens !== undefined
        ? { titleHelperMaxTokens: c.titleHelperMaxTokens }
        : {}),
      ...(c.lcpTokens !== undefined ? { lcpTokens: c.lcpTokens } : {}),
      ...(c.pageSizeTokens !== undefined ? { pageSizeTokens: c.pageSizeTokens } : {}),
      ...(c.slidingWindowTokens !== undefined
        ? { slidingWindowTokens: c.slidingWindowTokens }
        : {}),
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
      ...(c.orchestrationMode ? { orchestrationMode: c.orchestrationMode } : {}),
      ...(c.researchGatherWorkers !== undefined
        ? { researchGatherWorkers: c.researchGatherWorkers }
        : {}),
      ...(c.maxBriefChars !== undefined ? { maxBriefChars: c.maxBriefChars } : {}),
      ...(c.gatherDeadlineMs !== undefined ? { gatherDeadlineMs: c.gatherDeadlineMs } : {}),
      ...(c.prefillMinNewTokens !== undefined
        ? { prefillMinNewTokens: c.prefillMinNewTokens }
        : {}),
      ...(c.singleImplementerOnly !== undefined
        ? { singleImplementerOnly: c.singleImplementerOnly }
        : {}),
      ...(c.allowMultiImplementer !== undefined
        ? { allowMultiImplementer: c.allowMultiImplementer }
        : {}),
      ...(c.avoidDeadZoneBuckets
        ? { avoidDeadZoneBuckets: [...c.avoidDeadZoneBuckets] }
        : {}),
    },
  };

  return next;
}
