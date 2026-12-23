import { filterOptimalBatchBuckets, type AutoBatchRecommendation } from "./auto-batch.js";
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
  const buckets = filterOptimalBatchBuckets(model?.swarm.optimalBatchSizes, maxAgents);
  const modelLabel = model ? `${model.displayName} (\`${model.id}\`)` : "the active cheepinfra model";
  const efforts = model?.effortLevels?.join(", ") ?? "low, medium, high";

  const lines = [
    `[cheepinfra parallel runtime guidance]`,
    `Active model: ${modelLabel}. Capacity: up to ${maxAgents} parallel agents (optimal batch sizes: [${buckets.join(", ")}]).`,
    `Stay solo (B=1) for all implementation and editing work — never split coupled source-file edits across parallel implementer workers.`,
    `Use \`cheepinfra_swarm\` strictly for read-only parallel context acquisition (file discovery, caller/dependency tracing, test/regression auditing, and architectural constraint inspection). Always pass a concise \`shared_context\` so all parallel subagents reuse the same prefix KV-cache and return compact structured evidence for the single main agent to implement and verify.`,
    `Avoid small dead-zone fan-out targets (prefer B=1 solo or >= 4 genuinely independent read-only tracks; never invent fake or duplicate subtasks to pad a bucket).`,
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
    `The \`@cheepinfra\` subagent is available for read-only parallel context acquisition (file discovery, caller/dependency tracing, test/regression auditing, and architectural constraint inspection).`,
    `Keep implementation and edits solo (B=1) in the main agent; delegate independent read-only discovery tracks to \`@cheepinfra\`, which runs prefix-cached \`cheepinfra_swarm\` waves and returns compact structured evidence.`,
  ].join("\n");
}

export function buildSubagentSystemPrompt(
  modelMeta?: NormalizedModel,
  autoBatchRec?: AutoBatchRecommendation,
): string {
  const maxAgents = modelMeta?.swarm.maxParallelAgents ?? 8;
  const buckets = filterOptimalBatchBuckets(modelMeta?.swarm.optimalBatchSizes, maxAgents);
  const lines = [
    `You are the @cheepinfra read-only parallel context-acquisition and analysis subagent.`,
    `Focus strictly on read-only file discovery, caller/dependency tracing, test/regression auditing, and architectural constraint inspection. Do not edit source files or split coupled implementation edits across parallel workers; return compact structured evidence so the single main agent (B=1) implements and verifies changes.`,
    `When a request splits into multiple independent read-only files, modules, or questions, fan them out in parallel using \`cheepinfra_swarm\` with a concise \`shared_context\` so all workers share prefix KV-caching (capacity: up to ${maxAgents} parallel workers, optimal batch sizes: [${buckets.join(", ")}]).`,
    `Use \`mode: "waves"\` when workers need read-only workspace tools (\`read\`, \`glob\`, \`grep\`, \`list\`); use \`mode: "single_shot"\` when all required context is already in \`shared_context\`.`,
    `For implementation or edit tracks, pass \`require_verification: true\` with \`verification_commands\` so an independent verifier validates outputs before acceptance.`,
    `When an ambiguous architectural, public API, security, or cross-cutting trade-off blocks work, stop early and emit a fenced \`\`\`cheepinfra-escalation\`\`\` JSON block with \`{ "needed": true, "reason", "blockingDecision", "options", "affectedFiles" }\` rather than guessing.`,
    `Return a structured, concise evidence brief highlighting concrete file paths, line references, findings, and constraints.`,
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
