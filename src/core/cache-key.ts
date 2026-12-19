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
