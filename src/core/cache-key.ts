import { createHash, randomBytes } from "node:crypto";
import { computePrefixFingerprint, type PrefixFingerprint } from "./protocol.js";
import type { ChatMessage, ChatToolDefinition, SwarmTaskInput } from "./types.js";

export function computePrefixCacheKey(
  projectId: string,
  sessionId: string,
  sharedPrefix?: string,
): string {
  const hash = createHash("sha256");
  hash.update(projectId || "default");
  hash.update("\0");
  hash.update(sessionId || "default");
  if (sharedPrefix && sharedPrefix.length > 0) {
    hash.update("\0");
    hash.update(sharedPrefix);
  }
  return `ci_pfx_${hash.digest("hex").slice(0, 16)}`;
}

/**
 * Shared canonical prefix fingerprint computed over an exact ordered message
 * list plus optional canonicalized tool definitions. Used by both
 * `IncrementalPrefillQueue` (`/v1/prefix/warm`) and `runSwarmWaves` /
 * `runParallelSwarm` so `x-cheepinfra-prefix-hash` and
 * `x-cheepinfra-prefix-bytes` match exactly between warm and main requests.
 */
export function computeCanonicalMessagesPrefixFingerprint(
  messages: readonly ChatMessage[],
  tools?: readonly ChatToolDefinition[],
): PrefixFingerprint {
  const parts: string[] = [];
  for (const msg of messages) {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : msg.content === null || msg.content === undefined
          ? ""
          : JSON.stringify(msg.content);
    parts.push(`${msg.role}:${content}`);
  }
  if (tools && tools.length > 0) {
    parts.push(`tools:${JSON.stringify(tools)}`);
  }
  return computePrefixFingerprint(parts.join("\n\0\n"));
}

/**
 * Produces an isolated per-request / per-worker cache key used when
 * `cacheSharing: false` so requests never share KV prefix cache entries.
 */
export function computeIsolatedCacheKey(opts: {
  experimentId?: string;
  runId: string;
  workerId: string;
  turn?: number;
  attempt?: number;
}): string {
  const hash = createHash("sha256");
  hash.update(opts.experimentId || "default");
  hash.update("\0");
  hash.update(opts.runId);
  hash.update("\0");
  hash.update(opts.workerId);
  hash.update("\0");
  hash.update(String(opts.turn ?? 1));
  hash.update("\0");
  hash.update(String(opts.attempt ?? 0));
  return `ci_iso_${hash.digest("hex").slice(0, 16)}`;
}

export function computeBranchKey(sessionId: string): string {
  const digest = createHash("sha256")
    .update(sessionId || "default")
    .digest("hex")
    .slice(0, 8);
  return `br_${digest}`;
}

export function computeHierarchicalCacheKey(opts: {
  projectId: string;
  rootSessionId: string;
  sessionId: string;
  canonicalPrefix?: string;
  isSwarmCohort?: boolean;
}): { cacheKey: string; branchKey: string } {
  const root8 = createHash("sha256")
    .update(opts.projectId || "default")
    .update("\0")
    .update(opts.rootSessionId || "default")
    .digest("hex")
    .slice(0, 8);
  const branchKey = computeBranchKey(opts.sessionId);

  if (opts.isSwarmCohort) {
    const pfx8 = createHash("sha256")
      .update(opts.canonicalPrefix || opts.rootSessionId || "default")
      .digest("hex")
      .slice(0, 8);
    return {
      cacheKey: `ci_v1_${root8}_${pfx8}`,
      branchKey,
    };
  }

  // Solo sessions hash sessionId alone so prompt_cache_key stays stable across turns
  // even when stabilizePrompt is false or volatile system text changes.
  const sess8 = createHash("sha256")
    .update(opts.sessionId || "default")
    .digest("hex")
    .slice(0, 8);
  return {
    cacheKey: `ci_v1_${root8}_${sess8}`,
    branchKey,
  };
}

export function createRunId(): string {
  return `run_${randomBytes(6).toString("hex")}`;
}

function sanitizeTaskId(rawId: string | undefined, fallbackIndex: number): string {
  const trimmed = (rawId ?? "").trim();
  if (!trimmed) return `t${fallbackIndex}`;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return cleaned || `t${fallbackIndex}`;
}

export interface DeduplicateTasksOptions {
  /** Optional explicit task count cap (never inferred from concurrency limits). */
  maxTotalTasks?: number;
  /** When true and valid tasks exceed maxTotalTasks, throw instead of truncating. */
  strictLimit?: boolean;
}

/**
 * Filters invalid/empty tasks and deduplicates task IDs without silently
 * truncating submitted work against concurrency caps or physical batch capacity.
 *
 * When `opts.maxTotalTasks` is explicitly provided with `strictLimit: true`,
 * throws an explicit Error if valid tasks exceed that limit.
 */
export function deduplicateTasks(
  tasks: SwarmTaskInput[],
  opts?: DeduplicateTasksOptions | number,
): Array<
  { id: string; title: string; prompt: string } & Pick<
    SwarmTaskInput,
    "initialMessages" | "roleType" | "allowedWriteFiles"
  >
> {
  const normalizedOpts: DeduplicateTasksOptions =
    typeof opts === "number"
      ? { maxTotalTasks: opts, strictLimit: false }
      : opts ?? {};
  const hasLimit =
    typeof normalizedOpts.maxTotalTasks === "number" &&
    Number.isFinite(normalizedOpts.maxTotalTasks);
  const limit = hasLimit ? Math.max(1, Math.floor(normalizedOpts.maxTotalTasks!)) : undefined;
  const strictLimit = Boolean(normalizedOpts.strictLimit);

  const used = new Set<string>();
  const out: Array<
    { id: string; title: string; prompt: string } & Pick<
      SwarmTaskInput,
      "initialMessages" | "roleType" | "allowedWriteFiles"
    >
  > = [];

  for (let i = 0; i < tasks.length; i++) {
    if (!strictLimit && limit !== undefined && out.length >= limit) {
      break;
    }
    const raw = tasks[i];
    if (!raw) continue;
    const hasInitialMessages =
      Array.isArray(raw.initialMessages) && raw.initialMessages.length > 0;
    const rawPrompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
    if (!rawPrompt && !hasInitialMessages) continue;
    const prompt = rawPrompt || "Proceed using the provided conversation messages.";

    const title =
      typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : `Agent ${out.length + 1}`;
    const baseId = sanitizeTaskId(raw.id, out.length + 1);
    let candidate = baseId;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${baseId.slice(0, 26)}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    out.push({
      id: candidate,
      title,
      prompt,
      ...(hasInitialMessages ? { initialMessages: raw.initialMessages } : {}),
      ...(raw.roleType !== undefined ? { roleType: raw.roleType } : {}),
      ...(raw.allowedWriteFiles !== undefined ? { allowedWriteFiles: raw.allowedWriteFiles } : {}),
    });
  }

  if (strictLimit && limit !== undefined && out.length > limit) {
    throw new Error(
      `Submitted task count (${out.length}) exceeds configured task limit (${limit})`,
    );
  }

  return out;
}
