import type { SwarmTaskInput } from "./types.js";

export type WorkerRoleId =
  | "architect"
  | "implementer_core"
  | "implementer_integration"
  | "implementer_companion"
  | "test_unit"
  | "test_edge"
  | "security_static_auditor"
  | "verifier_reviewer";

export type ResearchGatherRoleId =
  | "source_discovery"
  | "dependency_tracer"
  | "test_investigator"
  | "architecture_analyst";

export type AnyWorkerRoleId = WorkerRoleId | ResearchGatherRoleId | (string & {});

export type WorkerRoleCategory =
  | "research"
  | "implementation"
  | "testing"
  | "audit"
  | "verification";

export type WorkerPermissionMode =
  | "read_only"
  | "scoped_source"
  | "scoped_test"
  | "read_and_test";

export interface WorkerRoleDefinition<TId extends string = WorkerRoleId> {
  readonly slotIndex: number;
  readonly id: TId;
  readonly label: string;
  readonly category: WorkerRoleCategory;
  readonly permissionMode: WorkerPermissionMode;
  readonly defaultCanWrite: boolean;
  readonly canRunTests: boolean;
  readonly mandate: string;
}

export const EIGHT_WORKER_ROLE_IDS: readonly WorkerRoleId[] = Object.freeze([
  "architect",
  "implementer_core",
  "implementer_integration",
  "implementer_companion",
  "test_unit",
  "test_edge",
  "security_static_auditor",
  "verifier_reviewer",
]);

/**
 * Canonical 8-slot worker role registry aligned to a full B=8
 * continuous-batching bucket. Each role carries a distinct engineering mandate
 * and fail-closed file ownership boundary so all 8 workers can execute
 * simultaneously without git worktree merge conflicts.
 */
export const EIGHT_WORKER_ROLES: readonly WorkerRoleDefinition[] = Object.freeze([
  Object.freeze({
    slotIndex: 1,
    id: "architect",
    label: "Architect / API Researcher",
    category: "research",
    permissionMode: "read_only",
    defaultCanWrite: false,
    canRunTests: false,
    mandate:
      "Audit public API contracts, cross-module signatures, data invariants, and backward-compatibility requirements across the repository (read-only).",
  }),
  Object.freeze({
    slotIndex: 2,
    id: "implementer_core",
    label: "Core Implementer",
    category: "implementation",
    permissionMode: "scoped_source",
    defaultCanWrite: true,
    canRunTests: true,
    mandate:
      "Implement the primary core module / data-structure changes strictly within your assigned owned source file(s).",
  }),
  Object.freeze({
    slotIndex: 3,
    id: "implementer_integration",
    label: "Integration Implementer",
    category: "implementation",
    permissionMode: "scoped_source",
    defaultCanWrite: true,
    canRunTests: true,
    mandate:
      "Implement secondary parser, caller, or cross-module integration changes strictly within your assigned owned source file(s).",
  }),
  Object.freeze({
    slotIndex: 4,
    id: "implementer_companion",
    label: "Companion Module Implementer",
    category: "implementation",
    permissionMode: "scoped_source",
    defaultCanWrite: true,
    canRunTests: true,
    mandate:
      "Implement companion renderer, codegen, or helper compatibility updates strictly within your assigned owned source file(s).",
  }),
  Object.freeze({
    slotIndex: 5,
    id: "test_unit",
    label: "Unit Test Engineer",
    category: "testing",
    permissionMode: "scoped_test",
    defaultCanWrite: true,
    canRunTests: true,
    mandate:
      "Author focused deterministic unit tests covering primary specification requirements strictly within your assigned isolated test file.",
  }),
  Object.freeze({
    slotIndex: 6,
    id: "test_edge",
    label: "Edge-Case & Regression Test Engineer",
    category: "testing",
    permissionMode: "scoped_test",
    defaultCanWrite: true,
    canRunTests: true,
    mandate:
      "Author boundary, malformed-input, deprecation, and regression test cases strictly within your assigned isolated test file.",
  }),
  Object.freeze({
    slotIndex: 7,
    id: "security_static_auditor",
    label: "Security & Static Auditor",
    category: "audit",
    permissionMode: "read_only",
    defaultCanWrite: false,
    canRunTests: false,
    mandate:
      "Audit input validation, fail-closed error paths, resource/concurrency safety, import cycles, and caller regression risks (read-only).",
  }),
  Object.freeze({
    slotIndex: 8,
    id: "verifier_reviewer",
    label: "Verifier & Release Reviewer",
    category: "verification",
    permissionMode: "read_and_test",
    defaultCanWrite: false,
    canRunTests: true,
    mandate:
      "Run baseline unit tests, compile an independent spec-compliance checklist, and identify integration or rollback risks (no file edits).",
  }),
]);

export const WORKER_ROLE_BY_ID: Readonly<Record<WorkerRoleId, WorkerRoleDefinition>> =
  Object.freeze(
    EIGHT_WORKER_ROLES.reduce(
      (acc, role) => {
        acc[role.id] = role;
        return acc;
      },
      {} as Record<WorkerRoleId, WorkerRoleDefinition>,
    ),
  );

export interface WorkerOwnershipPolicy {
  readonly workerId: string;
  readonly roleId: AnyWorkerRoleId;
  readonly category: WorkerRoleCategory;
  readonly permissionMode: WorkerPermissionMode;
  readonly canWrite: boolean;
  readonly canRunTests: boolean;
  readonly allowedWriteFiles: readonly string[];
}

export type ToolPermissionDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: "read_only" | "out_of_scope" | "tests_disallowed";
      reason: string;
    };

export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write_file",
  "replace_in_file",
  "edit_file",
  "edit",
  "write",
  "multiedit",
  "patch",
  "apply_patch",
  "delete_file",
  "remove_file",
]);

const TEST_TOOL_NAMES = new Set([
  "run_tests",
  "test",
  "pytest",
  "jest",
  "vitest",
  "cargo_test",
  "go_test",
  "npm_test",
]);

const SHELL_BYPASS_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "exec",
  "sh",
  "terminal",
  "run_command",
  "run_shell",
  "command",
]);

export const RESEARCH_GATHER_ROLE_IDS: readonly ResearchGatherRoleId[] = Object.freeze([
  "source_discovery",
  "dependency_tracer",
  "test_investigator",
  "architecture_analyst",
]);

/**
 * Canonical 4-role read-only context-acquisition preset designed to feed a
 * single solo main implementer (`B=1`) with compact, structured evidence.
 */
export const RESEARCH_GATHER_ROLES: readonly WorkerRoleDefinition<ResearchGatherRoleId>[] =
  Object.freeze([
    Object.freeze({
      slotIndex: 1,
      id: "source_discovery",
      label: "Source Discovery Analyst",
      category: "research",
      permissionMode: "read_only",
      defaultCanWrite: false,
      canRunTests: false,
      mandate:
        "Identify relevant source files, entry points, exported symbols, and exact line ranges (READ-ONLY — do not modify files).",
    }),
    Object.freeze({
      slotIndex: 2,
      id: "dependency_tracer",
      label: "Dependency & Caller Tracer",
      category: "research",
      permissionMode: "read_only",
      defaultCanWrite: false,
      canRunTests: false,
      mandate:
        "Trace callers, imports, shared types, and cross-file contracts impacted by the task (READ-ONLY — do not modify files).",
    }),
    Object.freeze({
      slotIndex: 3,
      id: "test_investigator",
      label: "Test & Regression Investigator",
      category: "testing",
      permissionMode: "read_and_test",
      defaultCanWrite: false,
      canRunTests: true,
      mandate:
        "Inspect existing unit tests, fixtures, and regression coverage, and report relevant test commands and assertions (READ-ONLY edits; may execute run_tests).",
    }),
    Object.freeze({
      slotIndex: 4,
      id: "architecture_analyst",
      label: "Architecture & Constraint Analyst",
      category: "audit",
      permissionMode: "read_only",
      defaultCanWrite: false,
      canRunTests: false,
      mandate:
        "Identify invariants, edge cases, error semantics, security boundaries, and related implementations (READ-ONLY — do not modify files).",
    }),
  ]);

export const RESEARCH_GATHER_ROLE_BY_ID: Readonly<
  Record<ResearchGatherRoleId, WorkerRoleDefinition<ResearchGatherRoleId>>
> = Object.freeze(
  RESEARCH_GATHER_ROLES.reduce(
    (acc, role) => {
      acc[role.id] = role;
      return acc;
    },
    {} as Record<ResearchGatherRoleId, WorkerRoleDefinition<ResearchGatherRoleId>>,
  ),
);

export function normalizeScopedRelPath(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/**
 * Synthesizes a strict fail-closed read-only policy for workers with no
 * explicit role or ownership declaration.
 */
export function buildDefaultReadOnlyPolicy(
  workerId: string,
  roleId: AnyWorkerRoleId = "research_read_only",
): WorkerOwnershipPolicy {
  return {
    workerId,
    roleId,
    category: "research",
    permissionMode: "read_only",
    canWrite: false,
    canRunTests: false,
    allowedWriteFiles: [],
  };
}

/**
 * Constructs fail-closed `WorkerOwnershipPolicy` entries for a task list
 * using each task's `roleType` and `allowedWriteFiles`. Any worker without
 * explicit write ownership receives a strict read-only policy when
 * `readOnlyByDefault` is true (default).
 */
export function buildWorkerPoliciesFromTasks(
  tasks: readonly SwarmTaskInput[],
  opts?: { defaultRoleType?: AnyWorkerRoleId; readOnlyByDefault?: boolean },
): Map<string, WorkerOwnershipPolicy> {
  const policies = new Map<string, WorkerOwnershipPolicy>();
  const readOnlyByDefault = opts?.readOnlyByDefault !== false;
  const fallbackRole: AnyWorkerRoleId = opts?.defaultRoleType ?? "research_read_only";

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    const workerId = (task.id ?? "").trim() || `t${i + 1}`;
    const sortedFiles = [
      ...new Set((task.allowedWriteFiles ?? []).map(normalizeScopedRelPath).filter(Boolean)),
    ].sort();
    const roleId: AnyWorkerRoleId = task.roleType ?? fallbackRole;

    if (typeof roleId === "string" && roleId in WORKER_ROLE_BY_ID) {
      const def = WORKER_ROLE_BY_ID[roleId as WorkerRoleId];
      const canWrite = def.defaultCanWrite && sortedFiles.length > 0;
      const permissionMode: WorkerPermissionMode = canWrite
        ? def.permissionMode
        : def.canRunTests
          ? "read_and_test"
          : "read_only";
      policies.set(workerId, {
        workerId,
        roleId,
        category: def.category,
        permissionMode,
        canWrite,
        canRunTests: def.canRunTests,
        allowedWriteFiles: canWrite ? sortedFiles : [],
      });
      continue;
    }

    if (typeof roleId === "string" && roleId in RESEARCH_GATHER_ROLE_BY_ID) {
      const def = RESEARCH_GATHER_ROLE_BY_ID[roleId as ResearchGatherRoleId];
      policies.set(workerId, {
        workerId,
        roleId,
        category: def.category,
        permissionMode: def.canRunTests ? "read_and_test" : "read_only",
        canWrite: false,
        canRunTests: def.canRunTests,
        allowedWriteFiles: [],
      });
      continue;
    }

    if (sortedFiles.length > 0) {
      const isTestRole = typeof task.roleType === "string" && /^test/i.test(task.roleType);
      policies.set(workerId, {
        workerId,
        roleId,
        category: isTestRole ? "testing" : "implementation",
        permissionMode: isTestRole ? "scoped_test" : "scoped_source",
        canWrite: true,
        canRunTests: true,
        allowedWriteFiles: sortedFiles,
      });
      continue;
    }

    if (roleId === "verifier" || roleId === "verifier_reviewer" || roleId === "test_investigator") {
      policies.set(workerId, {
        workerId,
        roleId,
        category: roleId === "test_investigator" ? "testing" : "verification",
        permissionMode: "read_and_test",
        canWrite: false,
        canRunTests: true,
        allowedWriteFiles: [],
      });
      continue;
    }

    if (readOnlyByDefault) {
      policies.set(workerId, buildDefaultReadOnlyPolicy(workerId, roleId));
    }
  }

  return policies;
}

/**
 * Validates a set of worker ownership policies:
 * 1. Verifies zero overlapping `allowedWriteFiles` across writable workers.
 * 2. When `singleImplementerOnly` is active (default: `true` unless
 *    `allowMultiImplementer: true`), fails closed if more than one worker
 *    holds `scoped_source` write permissions.
 */
export function validateWorkerOwnershipPolicies(
  policies: ReadonlyMap<string, WorkerOwnershipPolicy> | Iterable<WorkerOwnershipPolicy>,
  opts?: { singleImplementerOnly?: boolean; allowMultiImplementer?: boolean },
): void {
  const singleImplementerOnly =
    opts?.allowMultiImplementer === true ? false : (opts?.singleImplementerOnly ?? true);
  const iterable = policies instanceof Map ? policies.values() : policies;
  const scopedSourceWriters: string[] = [];
  const ownerByFile = new Map<string, string>();

  for (const pol of iterable) {
    if (
      pol.permissionMode === "scoped_source" &&
      pol.canWrite &&
      pol.allowedWriteFiles.length > 0
    ) {
      scopedSourceWriters.push(pol.workerId);
    }
    if (pol.canWrite) {
      for (const rawFile of pol.allowedWriteFiles) {
        const f = normalizeScopedRelPath(rawFile);
        if (!f) continue;
        const prevOwner = ownerByFile.get(f);
        if (prevOwner && prevOwner !== pol.workerId) {
          throw new Error(
            `Worker ownership overlap: "${f}" is assigned to both "${prevOwner}" and "${pol.workerId}" (fail-closed).`,
          );
        }
        ownerByFile.set(f, pol.workerId);
      }
    }
  }

  if (singleImplementerOnly && scopedSourceWriters.length > 1) {
    throw new Error(
      `Single-implementer guardrail violation: ${scopedSourceWriters.length} workers have scoped_source write permissions ([${scopedSourceWriters.join(", ")}]). Keep implementation solo (B=1) or explicitly opt in with allowMultiImplementer: true for legacy impl_swarm ablations.`,
    );
  }
}

/**
 * Fail-closed tool-level permission check enforcing role ownership boundaries
 * across implementation and read-only research worker roles.
 */
export function checkWorkerToolPermission(
  policy: WorkerOwnershipPolicy | undefined,
  toolName: string,
  relativePath?: string,
): ToolPermissionDecision {
  const tool = String(toolName ?? "").trim().toLowerCase();
  if (!policy) {
    if (WRITE_TOOL_NAMES.has(tool)) {
      return {
        allowed: false,
        code: "read_only",
        reason: `Write denied: worker has no registered ownership policy (fail-closed).`,
      };
    }
    return { allowed: true };
  }

  if (TEST_TOOL_NAMES.has(tool) && !policy.canRunTests) {
    return {
      allowed: false,
      code: "tests_disallowed",
      reason: `Tool "${tool}" is disabled for role "${policy.roleId}" (${policy.permissionMode}); inspect files statically and return your structured findings.`,
    };
  }

  if (SHELL_BYPASS_TOOL_NAMES.has(tool) && policy.canWrite === false) {
    return {
      allowed: false,
      code: "read_only",
      reason: `Shell tool "${tool}" is disabled for non-writable worker "${policy.workerId}" (role "${policy.roleId}", ${policy.permissionMode}) to prevent workspace mutation bypass.`,
    };
  }

  if (WRITE_TOOL_NAMES.has(tool)) {
    const norm = normalizeScopedRelPath(relativePath ?? "");
    if (!policy.canWrite || policy.allowedWriteFiles.length === 0) {
      return {
        allowed: false,
        code: "read_only",
        reason: `Write denied for "${norm}": worker "${policy.workerId}" has role "${policy.roleId}" (${policy.permissionMode}, READ-ONLY). Do not edit or create files; report your findings in your final response.`,
      };
    }
    if (!policy.allowedWriteFiles.includes(norm)) {
      return {
        allowed: false,
        code: "out_of_scope",
        reason: `Write denied for "${norm}": worker "${policy.workerId}" (role "${policy.roleId}") is strictly scoped to modify ONLY [${policy.allowedWriteFiles.join(", ")}] (read access to all other files is permitted). Sibling specialist workers own all other files.`,
      };
    }
  }

  return { allowed: true };
}

export interface ResearchGatherPlanInput {
  taskId: string;
  taskTitle: string;
  taskPrompt?: string;
  sharedContext?: string;
  srcFiles?: string[];
  workerCount?: number;
  maxBriefChars?: number;
}

export interface ResearchGatherPlan {
  readonly taskId: string;
  readonly workerCount: number;
  readonly tasks: readonly SwarmTaskInput[];
  readonly policies: ReadonlyMap<string, WorkerOwnershipPolicy>;
  readonly roleIds: readonly AnyWorkerRoleId[];
}

/**
 * Expands a task into `N` (default `4`, clamped `2..8`) strict read-only
 * context-acquisition workers sharing a single canonical prefix. All workers
 * return compact structured evidence briefs for a single solo main implementer.
 */
export function buildResearchGatherPlan(input: ResearchGatherPlanInput): ResearchGatherPlan {
  const rawPrefix = sanitizeIdPrefix(input.taskId);
  const prefix = rawPrefix.length > 8 ? rawPrefix.slice(0, 8) : rawPrefix;
  const rawCount =
    typeof input.workerCount === "number" && Number.isFinite(input.workerCount)
      ? Math.floor(input.workerCount)
      : 4;
  const workerCount = Math.max(2, Math.min(8, rawCount));
  const maxBriefChars =
    typeof input.maxBriefChars === "number" && Number.isFinite(input.maxBriefChars) && input.maxBriefChars > 0
      ? Math.floor(input.maxBriefChars)
      : 4_000;
  const uniqueSrc = [...new Set((input.srcFiles ?? []).map(normalizeScopedRelPath).filter(Boolean))].sort();
  const scopeLabel = uniqueSrc.length > 0 ? uniqueSrc.join(", ") : "the repository";
  const taskDetail = input.taskPrompt?.trim() ? ` Task details: ${input.taskPrompt.trim()}` : "";

  const tasks: SwarmTaskInput[] = [];
  const policies = new Map<string, WorkerOwnershipPolicy>();
  const roleIds: AnyWorkerRoleId[] = [];

  for (let i = 0; i < workerCount; i += 1) {
    const baseRole = RESEARCH_GATHER_ROLES[i % RESEARCH_GATHER_ROLES.length];
    const isExtended = i >= RESEARCH_GATHER_ROLES.length;
    const roleId: AnyWorkerRoleId = isExtended
      ? `${baseRole.id}_slice_${Math.floor(i / RESEARCH_GATHER_ROLES.length) + 1}`
      : baseRole.id;
    const workerId = `${prefix}_${roleId}`;
    const canRunTests = isExtended ? false : baseRole.canRunTests;
    const permissionMode: WorkerPermissionMode = canRunTests ? "read_and_test" : "read_only";
    const sliceHint = isExtended
      ? ` Focus on secondary/adjacent files not covered by primary ${baseRole.id} pass.`
      : "";

    tasks.push({
      id: workerId,
      title: `[${baseRole.label}${isExtended ? ` #${Math.floor(i / RESEARCH_GATHER_ROLES.length) + 1}` : ""}] ${input.taskTitle}`,
      prompt: `Role: ${baseRole.label} (${permissionMode.toUpperCase()} — do not edit or create files). Target scope: ${scopeLabel}. ${baseRole.mandate}${sliceHint}${taskDetail} Return a compact structured evidence brief (<= ${maxBriefChars} chars) with exact file paths, line ranges, key facts, and constraints.`,
      roleType: roleId,
      allowedWriteFiles: [],
    });
    policies.set(workerId, {
      workerId,
      roleId,
      category: baseRole.category,
      permissionMode,
      canWrite: false,
      canRunTests,
      allowedWriteFiles: [],
    });
    roleIds.push(roleId);
  }

  return {
    taskId: input.taskId,
    workerCount,
    tasks,
    policies,
    roleIds,
  };
}

export interface ExistingSubtaskHint {
  id: string;
  title: string;
  prompt: string;
  allowedWriteFiles: string[];
}

export interface EightWorkerPlanInput {
  taskId: string;
  taskTitle: string;
  sharedContext?: string;
  srcFiles: string[];
  existingSubtasks?: ExistingSubtaskHint[];
  testWriteMode?: "isolated_test_dir" | "read_only";
  singleImplementerOnly?: boolean;
  allowMultiImplementer?: boolean;
}

export interface EightWorkerBranchPlan {
  id: string;
  title: string;
  sharedContext?: string;
  tasks: SwarmTaskInput[];
}

export interface EightWorkerPlan {
  readonly taskId: string;
  readonly tasks: readonly SwarmTaskInput[];
  readonly branches: readonly EightWorkerBranchPlan[];
  readonly policies: ReadonlyMap<string, WorkerOwnershipPolicy>;
  readonly roleIds: readonly WorkerRoleId[];
}

function sanitizeIdPrefix(raw: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return cleaned || "task";
}

function partitionImplementerBuckets(
  srcFiles: string[],
  existingSubtasks?: ExistingSubtaskHint[],
): Array<{ files: string[]; titleHint?: string; promptHint?: string }> {
  const uniqueSrc = [...new Set(srcFiles.map(normalizeScopedRelPath).filter(Boolean))].sort();

  // Preserve human-curated writable subtask partitions whenever they cover all srcFiles disjointly.
  const writableHints = (existingSubtasks ?? []).filter(
    (s) => Array.isArray(s.allowedWriteFiles) && s.allowedWriteFiles.length > 0,
  );
  if (writableHints.length > 0 && writableHints.length <= 3) {
    const seen = new Set<string>();
    let valid = true;
    for (const h of writableHints) {
      for (const f of h.allowedWriteFiles.map(normalizeScopedRelPath)) {
        if (!f || seen.has(f)) {
          valid = false;
          break;
        }
        seen.add(f);
      }
    }
    if (valid && uniqueSrc.every((f) => seen.has(f))) {
      const buckets: Array<{ files: string[]; titleHint?: string; promptHint?: string }> = [
        { files: [] },
        { files: [] },
        { files: [] },
      ];
      for (let i = 0; i < writableHints.length; i += 1) {
        buckets[i] = {
          files: [...new Set(writableHints[i].allowedWriteFiles.map(normalizeScopedRelPath))].sort(),
          titleHint: writableHints[i].title,
          promptHint: writableHints[i].prompt,
        };
      }
      return buckets;
    }
  }

  // Deterministic round-robin disjoint partitioning across the 3 implementer slots.
  const buckets: Array<{ files: string[]; titleHint?: string; promptHint?: string }> = [
    { files: [] },
    { files: [] },
    { files: [] },
  ];
  for (let i = 0; i < uniqueSrc.length; i += 1) {
    buckets[i % 3].files.push(uniqueSrc[i]);
  }
  return buckets;
}

/**
 * Expands a software engineering task into exactly 8 distinct, specialist
 * worker types (`B=8` full continuous-batching bucket utilization) with fail-closed disjoint
 * file ownership and 100% source-file coverage.
 */
export function buildEightWorkerPlan(input: EightWorkerPlanInput): EightWorkerPlan {
  const prefix = sanitizeIdPrefix(input.taskId);
  const uniqueSrc = [...new Set((input.srcFiles ?? []).map(normalizeScopedRelPath).filter(Boolean))].sort();
  const testWriteMode = input.testWriteMode ?? "isolated_test_dir";
  const singleImplActive =
    input.singleImplementerOnly === true || input.allowMultiImplementer === false;
  const implBuckets: Array<{ files: string[]; titleHint?: string; promptHint?: string }> =
    singleImplActive
      ? [{ files: [...uniqueSrc] }, { files: [] }, { files: [] }]
      : partitionImplementerBuckets(uniqueSrc, input.existingSubtasks);

  const unitTestFile =
    testWriteMode === "isolated_test_dir"
      ? `cheepinfra_agent_tests/test_${prefix}_unit.py`
      : null;
  const edgeTestFile =
    testWriteMode === "isolated_test_dir"
      ? `cheepinfra_agent_tests/test_${prefix}_edge.py`
      : null;

  const srcListLabel = uniqueSrc.length > 0 ? uniqueSrc.join(", ") : "repository source files";
  const tasks: SwarmTaskInput[] = [];
  const policies = new Map<string, WorkerOwnershipPolicy>();

  const registerWorker = (
    roleId: WorkerRoleId,
    title: string,
    prompt: string,
    allowedFiles: string[],
  ) => {
    const def = WORKER_ROLE_BY_ID[roleId];
    const workerId = `${prefix}_${roleId}`;
    const sortedFiles = [...new Set(allowedFiles.map(normalizeScopedRelPath).filter(Boolean))].sort();
    const canWrite = def.defaultCanWrite && sortedFiles.length > 0;
    const permissionMode: WorkerPermissionMode = canWrite
      ? def.permissionMode
      : def.canRunTests
        ? "read_and_test"
        : "read_only";

    tasks.push({
      id: workerId,
      title,
      prompt,
      roleType: roleId,
      allowedWriteFiles: sortedFiles,
    });
    policies.set(workerId, {
      workerId,
      roleId,
      category: def.category,
      permissionMode,
      canWrite,
      canRunTests: def.canRunTests,
      allowedWriteFiles: sortedFiles,
    });
  };

  // Slot 1: Architect / API Researcher (read-only)
  registerWorker(
    "architect",
    `[Architect] Audit API contracts and cross-file invariants for ${input.taskId}`,
    `Role: Architect / API Researcher (READ-ONLY — do not modify any files). Inspect ${srcListLabel} and their callers for task "${input.taskTitle}". Produce a concise contract checklist of required signatures, invariants, and backward-compatibility constraints.`,
    [],
  );

  // Slots 2-4: Three disjoint Implementer roles
  const implRoles: readonly WorkerRoleId[] = [
    "implementer_core",
    "implementer_integration",
    "implementer_companion",
  ];
  for (let i = 0; i < implRoles.length; i += 1) {
    const roleId = implRoles[i];
    const def = WORKER_ROLE_BY_ID[roleId];
    const bucket = implBuckets[i];
    if (bucket.files.length > 0) {
      const ownedStr = bucket.files.join(", ");
      const title = bucket.titleHint
        ? `[${def.label}] ${bucket.titleHint}`
        : `[${def.label}] Implement changes in ${ownedStr}`;
      const basePrompt = bucket.promptHint
        ? bucket.promptHint
        : `Implement all specification requirements for "${input.taskTitle}" that belong in ${ownedStr}.`;
      registerWorker(
        roleId,
        title,
        `Role: ${def.label}. Strictly scoped write ownership: ONLY modify [${ownedStr}] (sibling specialist workers own all other files). ${basePrompt}`,
        bucket.files,
      );
    } else {
      registerWorker(
        roleId,
        `[${def.label}] Cross-module compatibility review for ${input.taskId}`,
        `Role: ${def.label} (READ-ONLY fallback — no disjoint source files remain for this slot). Inspect callers and companion modules interacting with ${srcListLabel} and report any subtle compatibility or coupling hazards without modifying files.`,
        [],
      );
    }
  }

  // Slot 5: Unit Test Engineer
  if (unitTestFile) {
    registerWorker(
      "test_unit",
      `[Unit Test Engineer] Author core specification tests in ${unitTestFile}`,
      `Role: Unit Test Engineer. Strictly scoped write ownership: ONLY create/edit "${unitTestFile}" (do not modify repository source files or existing test files). Write concise, deterministic unittest cases covering the core specification requirements for "${input.taskTitle}".`,
      [unitTestFile],
    );
  } else {
    registerWorker(
      "test_unit",
      `[Unit Test Engineer] Design core specification test matrix for ${input.taskId}`,
      `Role: Unit Test Engineer (READ-ONLY). Inspect ${srcListLabel} and existing test suites to specify concrete deterministic unit test cases validating the core requirements of "${input.taskTitle}".`,
      [],
    );
  }

  // Slot 6: Edge-Case & Regression Test Engineer
  if (edgeTestFile) {
    registerWorker(
      "test_edge",
      `[Edge-Case Test Engineer] Author boundary and regression tests in ${edgeTestFile}`,
      `Role: Edge-Case & Regression Test Engineer. Strictly scoped write ownership: ONLY create/edit "${edgeTestFile}" (do not modify repository source files or existing test files). Write concise unittest cases probing boundary inputs, error paths, deprecations, and regressions for "${input.taskTitle}".`,
      [edgeTestFile],
    );
  } else {
    registerWorker(
      "test_edge",
      `[Edge-Case Test Engineer] Identify boundary and regression cases for ${input.taskId}`,
      `Role: Edge-Case & Regression Test Engineer (READ-ONLY). Inspect ${srcListLabel} and enumerate edge cases, malformed-input behaviors, and backwards-compatibility regressions for "${input.taskTitle}".`,
      [],
    );
  }

  // Slot 7: Security & Static Auditor (read-only)
  registerWorker(
    "security_static_auditor",
    `[Security & Static Auditor] Audit fail-closed error handling and static safety for ${input.taskId}`,
    `Role: Security & Static Auditor (READ-ONLY — do not modify files or run tests). Audit ${srcListLabel} for validation gaps, silent error swallowing, resource/lock leaks, circular imports, and type/edge-case hazards relevant to "${input.taskTitle}".`,
    [],
  );

  // Slot 8: Verifier & Release Reviewer (read-only + run_tests)
  registerWorker(
    "verifier_reviewer",
    `[Verifier & Reviewer] Run baseline tests and verify spec readiness for ${input.taskId}`,
    `Role: Verifier & Release Reviewer (READ-ONLY edits; may execute run_tests). Run the repository's existing unit tests to establish the baseline behavior, inspect ${srcListLabel}, and produce a concise verification and rollback-risk checklist for "${input.taskTitle}".`,
    [],
  );

  // Fail-closed invariant verification: exactly 8 distinct roles, 0 file overlaps, 100% src coverage.
  if (tasks.length !== 8 || policies.size !== 8) {
    throw new Error(
      `buildEightWorkerPlan(${input.taskId}) invariant failed: expected 8 workers, got ${tasks.length}.`,
    );
  }
  const seenRoles = new Set<AnyWorkerRoleId>();
  const ownerByFile = new Map<string, string>();
  for (const pol of policies.values()) {
    seenRoles.add(pol.roleId);
    for (const f of pol.allowedWriteFiles) {
      if (ownerByFile.has(f)) {
        throw new Error(
          `buildEightWorkerPlan(${input.taskId}) overlap: "${f}" owned by both "${ownerByFile.get(f)}" and "${pol.workerId}".`,
        );
      }
      ownerByFile.set(f, pol.workerId);
    }
  }
  if (seenRoles.size !== 8) {
    throw new Error(
      `buildEightWorkerPlan(${input.taskId}) invariant failed: expected 8 distinct roles, got ${seenRoles.size}.`,
    );
  }
  const missingSrc = uniqueSrc.filter((f) => !ownerByFile.has(f));
  if (missingSrc.length > 0) {
    throw new Error(
      `buildEightWorkerPlan(${input.taskId}) incomplete coverage: unassigned srcFiles [${missingSrc.join(", ")}].`,
    );
  }
  validateWorkerOwnershipPolicies(policies, {
    singleImplementerOnly: singleImplActive,
    allowMultiImplementer: !singleImplActive,
  });

  const branches: EightWorkerBranchPlan[] = [
    {
      id: `${prefix}_b1_impl`,
      title: `${input.taskId} Branch 1: Architecture & Implementation (Slots 1-4)`,
      ...(input.sharedContext ? { sharedContext: input.sharedContext } : {}),
      tasks: tasks.slice(0, 4),
    },
    {
      id: `${prefix}_b2_quality`,
      title: `${input.taskId} Branch 2: Testing, Security & Verification (Slots 5-8)`,
      ...(input.sharedContext ? { sharedContext: input.sharedContext } : {}),
      tasks: tasks.slice(4, 8),
    },
  ];

  return {
    taskId: input.taskId,
    tasks,
    branches,
    policies,
    roleIds: EIGHT_WORKER_ROLE_IDS,
  };
}
