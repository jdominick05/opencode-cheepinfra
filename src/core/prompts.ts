import type { NormalizedModel } from "./types.js";

export function buildSwarmSystemGuidance(model?: NormalizedModel): string {
  const maxAgents = model?.swarm.maxParallelAgents ?? 8;
  const buckets = model?.swarm.optimalBatchSizes ?? [1, 4, 8];
  const modelLabel = model ? `${model.displayName} (\`${model.id}\`)` : "the active cheepinfra model";
  const efforts = model?.effortLevels?.join(", ") ?? "low, medium, high";

  return [
    `[cheepinfra parallel runtime guidance]`,
    `Active model: ${modelLabel}. Capacity: up to ${maxAgents} parallel agents (optimal batch sizes: [${buckets.join(", ")}]).`,
    `Use \`cheepinfra_swarm\` when work splits into independent tracks (multi-file exploration, parallel code reviews, independent module analysis, or test generation). Always pass a concise \`shared_context\` so all parallel subagents reuse the same prefix KV-cache.`,
    `Stay direct (B=1) for simple questions or trivial single-file edits — avoid unnecessary fan-out.`,
    `Note: reasoning \`effort\` (${efforts}) controls thinking depth only, not parallel agent count.`,
  ].join("\n");
}
