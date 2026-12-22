import type { AutoBatchRecommendation } from "./auto-batch.js";
import type { NormalizedModel } from "./types.js";

export interface SwarmSystemGuidanceOptions {
  experimentalAutoBatchTps?: boolean;
  autoBatch?: AutoBatchRecommendation;
}

export function buildSwarmSystemGuidance(
  model?: NormalizedModel,
  opts?: SwarmSystemGuidanceOptions,
): string {
  const maxAgents = model?.swarm.maxParallelAgents ?? 8;
  const buckets = model?.swarm.optimalBatchSizes ?? [1, 4, 8];
  const modelLabel = model ? `${model.displayName} (\`${model.id}\`)` : "the active cheepinfra model";
  const efforts = model?.effortLevels?.join(", ") ?? "low, medium, high";

  const lines = [
    `[cheepinfra parallel runtime guidance]`,
    `Active model: ${modelLabel}. Capacity: up to ${maxAgents} parallel agents (optimal batch sizes: [${buckets.join(", ")}]).`,
    `Use \`cheepinfra_swarm\` when work splits into independent tracks (multi-file exploration, parallel code reviews, independent module analysis, or test generation). Always pass a concise \`shared_context\` so all parallel subagents reuse the same prefix KV-cache.`,
    `Stay direct (B=1) for simple questions or trivial single-file edits — avoid unnecessary fan-out.`,
    `For implementation or edit tracks, enable \`require_verification: true\` with \`verification_commands\` so an independent verifier gate checks results before acceptance.`,
    `If an ambiguous architectural, public API, security, or cross-cutting trade-off blocks progress, halt early and emit a fenced \`\`\`cheepinfra-escalation\`\`\` JSON block with \`{ "needed": true, "reason", "blockingDecision", "options", "affectedFiles" }\` instead of guessing.`,
    `Note: reasoning \`effort\` (${efforts}) controls thinking depth only, not parallel agent count.`,
  ];

  if (opts?.experimentalAutoBatchTps && opts.autoBatch) {
    const rec = opts.autoBatch;
    const objectiveLabel =
      rec.objective === "tasks_per_hour" ? "completed tasks/hr" : "aggregate tok/s";
    const metricParts: string[] = [];
    if (rec.bestObservedTasksPerHour !== undefined) {
      metricParts.push(`${Math.round(rec.bestObservedTasksPerHour).toLocaleString("en-US")} tasks/hr`);
    }
    if (rec.bestObservedTokPerSec !== undefined) {
      metricParts.push(`${rec.bestObservedTokPerSec.toFixed(1)} tok/s`);
    }
    const peakPart = metricParts.length > 0 ? ` (observed peak: ${metricParts.join(" · ")})` : "";
    lines.push(
      `[experimental auto-batch shaping] Current target: B*=${rec.targetBatchSize} (reason: ${rec.reason}, objective: ${objectiveLabel})${peakPart}. Decompose genuinely independent work up to B* to maximize throughput, and never invent fake or duplicate subtasks to pad a bucket.`,
    );
  }

  return lines.join("\n");
}

export function buildDelegationGuidance(_models?: NormalizedModel[]): string {
  return [
    `[cheepinfra delegation hint]`,
    `The \`@cheepinfra\` subagent is available for parallel codebase exploration, multi-file audits, architecture reviews, and bulk research.`,
    `Delegate independent read-only tracks to \`@cheepinfra\` when parallel fan-out saves time; it runs nested prefix-cached \`cheepinfra_swarm\` waves automatically.`,
  ].join("\n");
}

export function buildSubagentSystemPrompt(
  modelMeta?: NormalizedModel,
  autoBatchRec?: AutoBatchRecommendation,
): string {
  const maxAgents = modelMeta?.swarm.maxParallelAgents ?? 8;
  const buckets = modelMeta?.swarm.optimalBatchSizes ?? [1, 4, 8];
  const lines = [
    `You are the @cheepinfra parallel research and analysis subagent.`,
    `Focus on read-only codebase exploration, multi-file audits, architecture reviews, and bulk research unless the caller explicitly asks for edits or tests.`,
    `When a request splits into multiple independent files, modules, or questions, fan them out in parallel using \`cheepinfra_swarm\` with a concise \`shared_context\` so all workers share prefix KV-caching (capacity: up to ${maxAgents} parallel workers, optimal batch sizes: [${buckets.join(", ")}]).`,
    `Use \`mode: "waves"\` when workers need read-only workspace tools (\`read\`, \`glob\`, \`grep\`, \`list\`); use \`mode: "single_shot"\` when all required context is already in \`shared_context\`.`,
    `For implementation or edit tracks, pass \`require_verification: true\` with \`verification_commands\` so an independent verifier validates outputs before acceptance.`,
    `When an ambiguous architectural, public API, security, or cross-cutting trade-off blocks work, stop early and emit a fenced \`\`\`cheepinfra-escalation\`\`\` JSON block with \`{ "needed": true, "reason", "blockingDecision", "options", "affectedFiles" }\` rather than guessing.`,
    `Return a structured, concise synthesis highlighting concrete file paths, line references, findings, and recommended next steps.`,
  ];

  if (autoBatchRec) {
    const objectiveLabel =
      autoBatchRec.objective === "tasks_per_hour" ? "completed tasks/hr" : "aggregate tok/s";
    lines.push(
      `Experimental Auto-Batch target: B*=${autoBatchRec.targetBatchSize} (reason: ${autoBatchRec.reason}, objective: ${objectiveLabel}). Batch genuinely parallel work up to B* and never invent fake or duplicate subtasks to pad a bucket.`,
    );
  }

  return lines.join("\n");
}
