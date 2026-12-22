import type { ExperimentRunState } from "./experiment.js";
import type {
  PrefixAmortizationMetrics,
  SwarmEscalation,
  SwarmRunOptions,
  SwarmRunResult,
  SwarmVerificationReport,
  VerificationCheckResult,
} from "./types.js";

const ESCALATION_FENCE_RE = /```cheepinfra-escalation\s*\r?\n([\s\S]*?)```/i;
const VERIFICATION_FENCE_GLOBAL_RE = /```cheepinfra-verification\s*\r?\n([\s\S]*?)```/gi;
const JSON_FENCE_RE = /```json\s*\r?\n([\s\S]*?)```/gi;

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseEscalationObject(
  raw: unknown,
  meta?: { workerId?: string; taskTitle?: string },
): SwarmEscalation | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;

  const nested = asRecord(obj.escalation);
  const candidate = nested ?? obj;

  // Require an explicit escalation envelope when parsed from generic ```json fences.
  if (candidate.needed !== true) return undefined;

  const reason = typeof candidate.reason === "string" ? candidate.reason.trim() : "";
  const rawBlocking =
    typeof candidate.blockingDecision === "string"
      ? candidate.blockingDecision
      : typeof candidate.blocking_decision === "string"
        ? candidate.blocking_decision
        : "";
  const blockingDecision = rawBlocking.trim();
  if (!reason || !blockingDecision) return undefined;

  let options: string[] = [];
  if (candidate.options !== undefined) {
    const normalized = normalizeStringArray(candidate.options);
    if (!normalized) return undefined;
    options = normalized;
  }

  const rawAffected = candidate.affectedFiles ?? candidate.affected_files;
  const affectedFiles = rawAffected !== undefined ? normalizeStringArray(rawAffected) : undefined;

  return {
    needed: true,
    reason,
    blockingDecision,
    options,
    ...(affectedFiles && affectedFiles.length > 0 ? { affectedFiles } : {}),
    ...(meta?.workerId ? { workerId: meta.workerId } : {}),
    ...(meta?.taskTitle ? { taskTitle: meta.taskTitle } : {}),
  };
}

/**
 * Deterministically parses a structured frontier escalation block emitted by a
 * worker or coordinator. Recognizes fenced ```` ```cheepinfra-escalation ```` blocks
 * or ```` ```json ```` blocks carrying an explicit escalation envelope (`needed: true`
 * plus `reason` and `blockingDecision`/`blocking_decision`).
 */
export function parseEscalationFromOutput(
  text: string,
  meta?: { workerId?: string; taskTitle?: string },
): SwarmEscalation | undefined {
  if (!text || typeof text !== "string") return undefined;

  const dedicatedMatch = text.match(ESCALATION_FENCE_RE);
  if (dedicatedMatch?.[1]) {
    try {
      const parsed = JSON.parse(dedicatedMatch[1].trim());
      const escalation = parseEscalationObject(parsed, meta);
      if (escalation) return escalation;
    } catch {
      // Malformed block does not produce a false positive escalation.
    }
  }

  JSON_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_FENCE_RE.exec(text)) !== null) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const obj = asRecord(parsed);
      if (!obj) continue;
      const hasEnvelope = obj.escalation !== undefined || obj.cheepinfra_escalation === true;
      if (!hasEnvelope) continue;
      const escalation = parseEscalationObject(obj, meta);
      if (escalation) return escalation;
    } catch {
      // Ignore unrelated JSON blocks.
    }
  }

  return undefined;
}

export function extractSwarmEscalations(
  results: Array<{ id: string; title: string; content: string }>,
): SwarmEscalation[] {
  const out: SwarmEscalation[] = [];
  for (const r of results) {
    const parsed = parseEscalationFromOutput(r.content, {
      workerId: r.id,
      taskTitle: r.title,
    });
    if (parsed) {
      out.push(parsed);
    }
  }
  return out;
}

function normalizeCheckArray(raw: unknown): VerificationCheckResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: VerificationCheckResult[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "check";
    const passed = rec.passed === true;
    const summary = typeof rec.summary === "string" ? rec.summary.trim() : passed ? "passed" : "failed";
    const durationMs =
      typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
        ? Math.floor(rec.durationMs)
        : 0;
    const command = typeof rec.command === "string" && rec.command.trim() ? rec.command.trim() : undefined;
    const exitCode =
      typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode)
        ? Math.floor(rec.exitCode)
        : undefined;
    out.push({
      name,
      ...(command ? { command } : {}),
      passed,
      ...(exitCode !== undefined ? { exitCode } : {}),
      durationMs,
      summary,
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseVerdictObject(
  raw: unknown,
): { passed: boolean; summary: string; checks?: VerificationCheckResult[] } | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;

  let passed: boolean | undefined;
  if (typeof obj.passed === "boolean") {
    passed = obj.passed;
  } else if (typeof obj.verdict === "string") {
    const lower = obj.verdict.trim().toLowerCase();
    if (lower === "pass" || lower === "passed" || lower === "accept" || lower === "accepted") {
      passed = true;
    } else if (
      lower === "fail" ||
      lower === "failed" ||
      lower === "reject" ||
      lower === "rejected"
    ) {
      passed = false;
    }
  }

  if (passed === undefined) return undefined;

  const summary =
    typeof obj.summary === "string" && obj.summary.trim()
      ? obj.summary.trim()
      : passed
        ? "Verification passed."
        : "Verification rejected.";
  const checks = normalizeCheckArray(obj.checks);
  return {
    passed,
    summary,
    ...(checks ? { checks } : {}),
  };
}

/**
 * Parses an independent verifier verdict block. Fail-closed: only accepts an
 * explicit ```` ```cheepinfra-verification ```` fenced block (taking the last
 * matching block when quoted text precedes it) or a pure JSON-only response
 * whose entire trimmed body parses as a verdict object. Generic ```` ```json ````
 * blocks embedded inside prose are rejected so quoted worker output cannot
 * spoof a passing verdict.
 */
export function parseVerifierVerdict(text: string): {
  passed: boolean;
  summary: string;
  checks?: VerificationCheckResult[];
} {
  if (!text || typeof text !== "string") {
    return {
      passed: false,
      summary: "Verifier produced empty output (fail-closed).",
    };
  }

  VERIFICATION_FENCE_GLOBAL_RE.lastIndex = 0;
  let lastDedicated: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = VERIFICATION_FENCE_GLOBAL_RE.exec(text)) !== null) {
    lastDedicated = match[1];
  }
  if (lastDedicated !== undefined) {
    try {
      const parsed = JSON.parse(lastDedicated.trim());
      const verdict = parseVerdictObject(parsed);
      if (verdict) return verdict;
      return {
        passed: false,
        summary: "cheepinfra-verification block lacked an explicit passed boolean or verdict (fail-closed).",
      };
    } catch {
      return {
        passed: false,
        summary: "Malformed cheepinfra-verification JSON block (fail-closed).",
      };
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      const verdict = parseVerdictObject(parsed);
      if (verdict) return verdict;
    } catch {
      // Fall through to fail-closed rejection below.
    }
  }

  return {
    passed: false,
    summary: "Verifier output did not contain a valid passing verdict block (fail-closed).",
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export type PrefixProvenance =
  | "tokenized_lcp_page_aligned"
  | "measured_server_aligned"
  | "configured_tokens"
  | "estimated_byte_ratio"
  | "identical_prompt_assumed"
  | "unavailable";

export interface GeneralizedPrefixCeiling {
  workerCount: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  sharedPrefixTokens: number | null;
  sharedPrefixProvenance: PrefixProvenance;
  lcpTokens: number | null;
  pageSizeTokens: number;
  slidingWindowTokens: number;
  alignedReusableTokens: number | null;
  unalignedTailTokens: number | null;
  actualCacheHitPct: number | null;
  theoreticalMaxCacheHitPct: number | null;
  identicalPromptCeilingPct: number | null;
  cacheEfficiencyPct: number | null;
}

export interface ComputeGeneralizedPrefixCeilingOptions {
  workerPromptTokens: number[];
  workerCachedTokens: number[];
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
  measuredAlignedTokens?: number[];
  configuredSharedPrefixTokens?: number;
  prefixByteRatios?: number[];
}

/**
 * Computes the generalized first-wave theoretical prefix-cache hit ceiling:
 *
 *   H_max = ((N - 1) * S) / sum(P_i) * 100
 *
 * where `S` is determined with explicit provenance precedence:
 *   1. `tokenized_lcp_page_aligned` — independent tokenized LCP floored to KV page boundaries
 *   2. `measured_server_aligned` — backend-reported aligned prefix tokens
 *   3. `configured_tokens` — explicitly configured shared prefix token count
 *   4. `estimated_byte_ratio` — derived from prefix/total byte ratios
 *   5. `identical_prompt_assumed` — fallback `S = min(P_i)`, recovering `(N-1)/N`
 *      identically when all workers share equal prompt lengths.
 */
export function computeGeneralizedPrefixCeiling(
  opts: ComputeGeneralizedPrefixCeilingOptions,
): GeneralizedPrefixCeiling {
  const pageSizeTokens =
    typeof opts.pageSizeTokens === "number" &&
    Number.isFinite(opts.pageSizeTokens) &&
    opts.pageSizeTokens >= 1
      ? Math.floor(opts.pageSizeTokens)
      : 128;
  const slidingWindowTokens =
    typeof opts.slidingWindowTokens === "number" &&
    Number.isFinite(opts.slidingWindowTokens) &&
    opts.slidingWindowTokens >= 1
      ? Math.floor(opts.slidingWindowTokens)
      : 2048;

  const prompts = opts.workerPromptTokens
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .map((v) => Math.floor(v));
  const cached = opts.workerCachedTokens
    .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
    .map((v) => Math.floor(v));
  const N = prompts.length;
  const totalPromptTokens = prompts.reduce((a, b) => a + b, 0);
  const totalCachedTokens = cached.reduce(
    (sum, c, idx) => sum + (prompts[idx] !== undefined ? Math.min(prompts[idx], c) : c),
    0,
  );
  const actualCacheHitPct =
    totalPromptTokens > 0
      ? round2(Math.min(100, Math.max(0, (totalCachedTokens / totalPromptTokens) * 100)))
      : null;

  if (N < 2 || totalPromptTokens <= 0) {
    return {
      workerCount: N,
      totalPromptTokens,
      totalCachedTokens,
      sharedPrefixTokens: null,
      sharedPrefixProvenance: "unavailable",
      lcpTokens: null,
      pageSizeTokens,
      slidingWindowTokens,
      alignedReusableTokens: null,
      unalignedTailTokens: null,
      actualCacheHitPct,
      theoreticalMaxCacheHitPct: null,
      identicalPromptCeilingPct: null,
      cacheEfficiencyPct: null,
    };
  }

  const positivePrompts = prompts.filter((p) => p > 0);
  const minPrompt = positivePrompts.length > 0 ? Math.min(...positivePrompts) : 0;

  let sharedPrefixTokens: number | null = null;
  let sharedPrefixProvenance: PrefixProvenance = "unavailable";
  let lcpTokens: number | null = null;
  let alignedReusableTokens: number | null = null;
  let unalignedTailTokens: number | null = null;

  const measured = (opts.measuredAlignedTokens ?? []).filter(
    (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
  );

  if (
    typeof opts.lcpTokens === "number" &&
    Number.isFinite(opts.lcpTokens) &&
    opts.lcpTokens >= 0
  ) {
    const clampedLcp = Math.min(minPrompt, Math.floor(opts.lcpTokens));
    lcpTokens = clampedLcp;
    alignedReusableTokens = Math.floor(clampedLcp / pageSizeTokens) * pageSizeTokens;
    unalignedTailTokens = Math.max(0, clampedLcp - alignedReusableTokens);
    sharedPrefixTokens = alignedReusableTokens;
    sharedPrefixProvenance = "tokenized_lcp_page_aligned";
  } else if (measured.length > 0) {
    const meanAligned = measured.reduce((a, b) => a + b, 0) / measured.length;
    sharedPrefixTokens = Math.min(minPrompt, Math.round(meanAligned));
    alignedReusableTokens = Math.floor(sharedPrefixTokens / pageSizeTokens) * pageSizeTokens;
    unalignedTailTokens = Math.max(0, sharedPrefixTokens - alignedReusableTokens);
    sharedPrefixProvenance = "measured_server_aligned";
  } else if (
    typeof opts.configuredSharedPrefixTokens === "number" &&
    Number.isFinite(opts.configuredSharedPrefixTokens) &&
    opts.configuredSharedPrefixTokens > 0
  ) {
    sharedPrefixTokens = Math.min(minPrompt, Math.round(opts.configuredSharedPrefixTokens));
    sharedPrefixProvenance = "configured_tokens";
  } else if (opts.prefixByteRatios && opts.prefixByteRatios.length > 0) {
    const estimates: number[] = [];
    for (let i = 0; i < Math.min(prompts.length, opts.prefixByteRatios.length); i += 1) {
      const ratio = opts.prefixByteRatios[i];
      if (typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0 && ratio <= 1) {
        estimates.push(prompts[i] * ratio);
      }
    }
    if (estimates.length > 0) {
      sharedPrefixTokens = Math.min(minPrompt, Math.round(Math.min(...estimates)));
      sharedPrefixProvenance = "estimated_byte_ratio";
    }
  }

  if (sharedPrefixTokens === null) {
    sharedPrefixTokens = minPrompt;
    sharedPrefixProvenance = "identical_prompt_assumed";
  }

  const identicalPromptCeilingPct = round2(((N - 1) / N) * 100);
  const theoreticalMaxCacheHitPct =
    sharedPrefixTokens > 0
      ? round2(Math.min(100, Math.max(0, (((N - 1) * sharedPrefixTokens) / totalPromptTokens) * 100)))
      : 0;
  const cacheEfficiencyPct =
    actualCacheHitPct !== null && theoreticalMaxCacheHitPct > 0
      ? round2((actualCacheHitPct / theoreticalMaxCacheHitPct) * 100)
      : null;

  return {
    workerCount: N,
    totalPromptTokens,
    totalCachedTokens,
    sharedPrefixTokens,
    sharedPrefixProvenance,
    lcpTokens,
    pageSizeTokens,
    slidingWindowTokens,
    alignedReusableTokens,
    unalignedTailTokens,
    actualCacheHitPct,
    theoreticalMaxCacheHitPct,
    identicalPromptCeilingPct,
    cacheEfficiencyPct,
  };
}

/**
 * Computes prefix amortization telemetry for a swarm run:
 * - effective prompt tok/s = totalPromptTokens / (durationMs / 1000)
 * - first-wave cache hit % = firstWaveCachedTokens / firstWavePromptTokens * 100
 * - first-wave theoretical max cache % = generalized ceiling (recovering (N - 1) / N * 100 for identical prompts)
 * - first-wave cache efficiency % = actual / theoretical * 100
 */
export function computePrefixAmortization(input: {
  totalPromptTokens: number;
  durationMs: number;
  firstWavePromptTokens: number;
  firstWaveCachedTokens: number;
  firstWaveWorkerCount: number;
  workerPromptTokens?: number[];
  workerCachedTokens?: number[];
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
  measuredAlignedTokens?: number[];
  configuredSharedPrefixTokens?: number;
  prefixByteRatios?: number[];
}): PrefixAmortizationMetrics & { generalizedPrefixCeiling?: GeneralizedPrefixCeiling } {
  const effectivePromptTokPerSec =
    input.totalPromptTokens > 0 && input.durationMs > 0
      ? round1(input.totalPromptTokens / (input.durationMs / 1000))
      : null;

  const hasPerWorkerArrays =
    Array.isArray(input.workerPromptTokens) &&
    input.workerPromptTokens.length > 0 &&
    Array.isArray(input.workerCachedTokens) &&
    input.workerCachedTokens.length > 0;

  if (hasPerWorkerArrays) {
    const ceiling = computeGeneralizedPrefixCeiling({
      workerPromptTokens: input.workerPromptTokens!,
      workerCachedTokens: input.workerCachedTokens!,
      lcpTokens: input.lcpTokens,
      pageSizeTokens: input.pageSizeTokens,
      slidingWindowTokens: input.slidingWindowTokens,
      measuredAlignedTokens: input.measuredAlignedTokens,
      configuredSharedPrefixTokens: input.configuredSharedPrefixTokens,
      prefixByteRatios: input.prefixByteRatios,
    });
    return {
      effectivePromptTokPerSec,
      firstWaveCacheHitPct: ceiling.actualCacheHitPct,
      firstWaveTheoreticalMaxCachePct: ceiling.theoreticalMaxCacheHitPct,
      firstWaveCacheEfficiencyPct: ceiling.cacheEfficiencyPct,
      generalizedPrefixCeiling: ceiling,
    };
  }

  const firstWaveCacheHitPct =
    input.firstWavePromptTokens > 0
      ? round2((Math.min(input.firstWavePromptTokens, input.firstWaveCachedTokens) / input.firstWavePromptTokens) * 100)
      : null;
  const firstWaveTheoreticalMaxCachePct =
    input.firstWaveWorkerCount >= 2
      ? round2(((input.firstWaveWorkerCount - 1) / input.firstWaveWorkerCount) * 100)
      : null;
  const firstWaveCacheEfficiencyPct =
    firstWaveCacheHitPct !== null &&
    firstWaveTheoreticalMaxCachePct !== null &&
    firstWaveTheoreticalMaxCachePct > 0
      ? round2((firstWaveCacheHitPct / firstWaveTheoreticalMaxCachePct) * 100)
      : null;

  return {
    effectivePromptTokPerSec,
    firstWaveCacheHitPct,
    firstWaveTheoreticalMaxCachePct,
    firstWaveCacheEfficiencyPct,
  };
}

export interface VerificationCommandResult {
  passed: boolean;
  exitCode?: number;
  summary: string;
}

export type VerificationCommandExecutor = (
  command: string,
  opts: { signal?: AbortSignal; timeoutMs: number },
) => Promise<VerificationCommandResult>;

export interface RunIndependentVerificationOptions {
  client: {
    runParallelSwarm: (opts: SwarmRunOptions) => Promise<SwarmRunResult>;
  };
  model: string;
  sharedContext?: string;
  swarmId?: string;
  sessionId?: string;
  affinityToken?: string;
  cacheKey?: string;
  workerSummary: string;
  verificationCommands?: string[];
  verificationPrompt?: string;
  executeCommand?: VerificationCommandExecutor;
  toolTimeoutMs?: number;
  hierarchyDepth?: number;
  runState?: ExperimentRunState;
  signal?: AbortSignal;
}

function summarizeWorkerAndChecks(
  workerSummary: string,
  checks: VerificationCheckResult[],
  verificationPrompt?: string,
): string {
  const lines: string[] = [
    "You are an independent verifier reviewing delegated worker output before acceptance.",
    "Evaluate correctness, completeness, and every command check result strictly.",
    "If any check failed or evidence is incomplete, reject (`\"passed\": false`).",
    "",
  ];
  if (verificationPrompt && verificationPrompt.trim()) {
    lines.push("Verification criteria:", verificationPrompt.trim(), "");
  }
  lines.push("Worker output summary:", workerSummary.trim() || "(none)", "");
  if (checks.length > 0) {
    lines.push("Executed verification command results:");
    for (const c of checks) {
      const status = c.passed ? "PASS" : "FAIL";
      const exitPart = c.exitCode !== undefined ? ` (exit ${c.exitCode})` : "";
      lines.push(`- [${status}] ${c.command ?? c.name}${exitPart}: ${c.summary}`);
    }
    lines.push("");
  }
  lines.push(
    "Respond ONLY with a concise assessment followed by a fenced verification verdict block:",
    "```cheepinfra-verification",
    '{ "passed": true, "summary": "concise rationale" }',
    "```",
  );
  return lines.join("\n");
}

/**
 * Executes an independent fail-closed verification gate: runs optional
 * verification commands through the supplied executor and dispatches a verifier
 * inference call stamped with `role: "verifier"` inheriting the cohort prefix.
 */
export async function runIndependentVerification(
  opts: RunIndependentVerificationOptions,
): Promise<SwarmVerificationReport> {
  const startMs = Date.now();
  const timeoutMs = Math.max(100, Math.floor(opts.toolTimeoutMs ?? 30_000));
  const commands = (opts.verificationCommands ?? [])
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const checks: VerificationCheckResult[] = [];

  if (commands.length > 0) {
    if (!opts.executeCommand) {
      checks.push({
        name: "command_executor",
        passed: false,
        durationMs: 0,
        summary: "Verification commands were requested but no command executor is available (fail-closed).",
      });
    } else {
      for (let i = 0; i < commands.length; i += 1) {
        const command = commands[i];
        const cmdStart = Date.now();
        try {
          const res = await opts.executeCommand(command, {
            signal: opts.signal,
            timeoutMs,
          });
          checks.push({
            name: `command_${i + 1}`,
            command,
            passed: res.passed === true,
            ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
            durationMs: Math.max(1, Date.now() - cmdStart),
            summary: res.summary.trim() || (res.passed ? "passed" : "failed"),
          });
        } catch (err) {
          checks.push({
            name: `command_${i + 1}`,
            command,
            passed: false,
            durationMs: Math.max(1, Date.now() - cmdStart),
            summary: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  let verifierPassed = false;
  let verifierSummary = "";
  const verifierStart = Date.now();
  try {
    const prompt = summarizeWorkerAndChecks(opts.workerSummary, checks, opts.verificationPrompt);
    const verifierRun = await opts.client.runParallelSwarm({
      model: opts.model,
      tasks: [{ id: "verifier", title: "Independent Verifier", prompt }],
      sharedContext: opts.sharedContext,
      swarmId: opts.swarmId,
      sessionId: opts.sessionId,
      cacheKey: opts.cacheKey,
      affinityToken: opts.affinityToken,
      role: "verifier",
      ephemeral: false,
      ...(opts.hierarchyDepth !== undefined ? { hierarchyDepth: opts.hierarchyDepth } : {}),
      ...(opts.runState ? { runState: opts.runState } : {}),
      signal: opts.signal,
    });
    const first = verifierRun.results[0];
    if (!first || first.status !== "ok") {
      verifierPassed = false;
      verifierSummary = first?.error
        ? `Verifier request failed: ${first.error} (fail-closed).`
        : "Verifier did not complete successfully (fail-closed).";
    } else {
      const verdict = parseVerifierVerdict(first.content);
      verifierPassed = verdict.passed;
      verifierSummary = verdict.summary;
    }
  } catch (err) {
    verifierPassed = false;
    verifierSummary = `Verifier execution threw: ${err instanceof Error ? err.message : String(err)} (fail-closed).`;
  }

  checks.push({
    name: "independent_verifier",
    passed: verifierPassed,
    durationMs: Math.max(1, Date.now() - verifierStart),
    summary: verifierSummary,
  });

  const passed = checks.length > 0 && checks.every((c) => c.passed) && verifierPassed;
  return {
    status: passed ? "accepted" : "rejected",
    passed,
    checks,
    verifierSummary,
    durationMs: Math.max(1, Date.now() - startMs),
  };
}
