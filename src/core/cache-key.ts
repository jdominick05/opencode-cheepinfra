import { createHash, randomBytes } from "node:crypto";
import type { SwarmTaskInput } from "./types.js";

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

  const sessHash = createHash("sha256");
  sessHash.update(opts.sessionId || "default");
  if (opts.canonicalPrefix && opts.canonicalPrefix.length > 0) {
    sessHash.update("\0");
    sessHash.update(opts.canonicalPrefix);
  }
  const sess8 = sessHash.digest("hex").slice(0, 8);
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

export function deduplicateTasks(
  tasks: SwarmTaskInput[],
  maxAgents: number,
): Array<{ id: string; title: string; prompt: string }> {
  const limit = Math.max(1, Math.floor(maxAgents));
  const used = new Set<string>();
  const out: Array<{ id: string; title: string; prompt: string }> = [];

  for (let i = 0; i < tasks.length && out.length < limit; i++) {
    const raw = tasks[i];
    if (!raw || typeof raw.prompt !== "string") continue;
    const prompt = raw.prompt.trim();
    if (!prompt) continue;

    const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : `Agent ${out.length + 1}`;
    const baseId = sanitizeTaskId(raw.id, out.length + 1);
    let candidate = baseId;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${baseId.slice(0, 26)}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    out.push({ id: candidate, title, prompt });
  }

  return out;
}
