import { createHash, randomBytes } from "node:crypto";
import type { CacheStatus, CheepInfraStreamMeta, PrefixBarrierMode, SwarmRole } from "./types.js";

export const SWARM_PROTOCOL_VERSION = "swarm/1";

const VALID_CACHE_STATUSES = new Set<CacheStatus>(["hit", "partial", "miss", "coalesced"]);

export interface PrefixFingerprint {
  prefixHash: string;
  prefixBytes: number;
}

export interface SwarmRequestHeadersInput {
  sendExtensionHeaders?: boolean;
  protocolVersion?: string;
  client?: string;
  swarmId?: string;
  rootSessionId?: string;
  branchKey?: string;
  waveId?: string;
  swarmSize?: number;
  swarmRemaining?: number;
  role?: SwarmRole;
  prefixHash?: string;
  prefixBytes?: number;
  prefixBoundaryMsg?: number;
  prefixBarrier?: PrefixBarrierMode;
  affinityToken?: string;
  pinTtlS?: number;
  cacheRelease?: boolean;
  runId?: string;
  batchHint?: number;
  agentIndex?: string;
  sessionId?: string;
  cacheKey?: string;
  phase?: string;
}

export interface ParsedSwarmResponseHeaders {
  cacheStatus?: CacheStatus;
  coalescedWaitMs?: number;
  pinGrantedS?: number;
  affinityToken?: string;
  recommendedBatchSize?: number;
  batchSize?: number;
  ttftMs?: number;
  prefixAlignedTokens?: number;
  prefixUnalignedTokens?: number;
  queueDepth?: number;
  stragglerBoosted?: boolean;
  physicalBatchOccupancy?: number;
  compiledBatchBucket?: number;
  physicalKvSharedPages?: number;
  acceleratorWideOccupancy?: number;
  fanoutBudget?: number;
  requestId?: string;
  seedApplied?: boolean;
}

export function createSwarmId(): string {
  return `swm_${randomBytes(8).toString("hex")}`;
}

export function computePrefixFingerprint(prefix: string): PrefixFingerprint {
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const digest = createHash("sha256").update(prefix, "utf8").digest("hex").slice(0, 32);
  return {
    prefixHash: `sha256:${digest}`,
    prefixBytes,
  };
}

export function clampPinTtlS(requestedS: number, maxPinTtlS?: number): number {
  if (!Number.isFinite(requestedS) || requestedS <= 0) return 0;
  const floored = Math.floor(requestedS);
  if (maxPinTtlS !== undefined && Number.isFinite(maxPinTtlS) && maxPinTtlS >= 0) {
    return Math.max(0, Math.min(floored, Math.floor(maxPinTtlS)));
  }
  return floored;
}

export function getHeaderValue(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function parseNonNegativeFinite(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  const num = parseNonNegativeFinite(raw);
  if (num === undefined) return undefined;
  return Math.floor(num);
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  const num = parseNonNegativeFinite(raw);
  if (num === undefined || num < 1) return undefined;
  return Math.floor(num);
}

function parseBoolFlag(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return undefined;
}

function parseOccupancyRatio(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 && num <= 1 ? num : undefined;
  }
  return undefined;
}

function parseValueNonNegativeFinite(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    return parseNonNegativeFinite(raw);
  }
  return undefined;
}

function parseValueNonNegativeInt(raw: unknown): number | undefined {
  const num = parseValueNonNegativeFinite(raw);
  return num !== undefined ? Math.floor(num) : undefined;
}

function parseValuePositiveInt(raw: unknown): number | undefined {
  const num = parseValueNonNegativeFinite(raw);
  return num !== undefined && num >= 1 ? Math.floor(num) : undefined;
}

function parseCacheStatusValue(raw: unknown): CacheStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_CACHE_STATUSES.has(lower as CacheStatus) ? (lower as CacheStatus) : undefined;
}

export function buildSwarmRequestHeaders(
  input: SwarmRequestHeadersInput,
): Record<string, string> {
  if (input.sendExtensionHeaders === false) {
    return {};
  }

  const headers: Record<string, string> = {
    "x-cheepinfra-client": input.client ?? "opencode-plugin",
    "x-cheepinfra-protocol": SWARM_PROTOCOL_VERSION,
  };

  // Backward-compatible v0.1.0 headers
  if (input.phase) headers["x-cheepinfra-phase"] = input.phase;
  if (input.runId) headers["x-cheepinfra-run-id"] = input.runId;
  if (
    typeof input.batchHint === "number" &&
    Number.isFinite(input.batchHint) &&
    input.batchHint >= 1
  ) {
    headers["x-cheepinfra-batch-hint"] = String(Math.floor(input.batchHint));
  }
  if (input.agentIndex) headers["x-cheepinfra-agent-index"] = input.agentIndex;
  if (input.sessionId) headers["x-cheepinfra-session-id"] = input.sessionId;
  if (input.cacheKey) headers["x-cheepinfra-cache-key"] = input.cacheKey;

  // swarm/1 cohort, prefix-barrier, affinity, and pin/release headers
  if (input.swarmId) headers["x-cheepinfra-swarm-id"] = input.swarmId;
  if (input.rootSessionId) headers["x-cheepinfra-root-session-id"] = input.rootSessionId;
  if (input.branchKey) headers["x-cheepinfra-branch-key"] = input.branchKey;
  if (input.waveId) headers["x-cheepinfra-wave-id"] = input.waveId;
  if (
    typeof input.swarmSize === "number" &&
    Number.isFinite(input.swarmSize) &&
    input.swarmSize >= 1
  ) {
    headers["x-cheepinfra-swarm-size"] = String(Math.floor(input.swarmSize));
  }
  if (
    typeof input.swarmRemaining === "number" &&
    Number.isFinite(input.swarmRemaining) &&
    input.swarmRemaining >= 0
  ) {
    headers["x-cheepinfra-swarm-remaining"] = String(Math.floor(input.swarmRemaining));
  }
  if (input.role) headers["x-cheepinfra-role"] = input.role;
  if (input.prefixHash) headers["x-cheepinfra-prefix-hash"] = input.prefixHash;
  if (
    typeof input.prefixBytes === "number" &&
    Number.isFinite(input.prefixBytes) &&
    input.prefixBytes >= 0
  ) {
    headers["x-cheepinfra-prefix-bytes"] = String(Math.floor(input.prefixBytes));
  }
  if (
    typeof input.prefixBoundaryMsg === "number" &&
    Number.isFinite(input.prefixBoundaryMsg) &&
    input.prefixBoundaryMsg >= 0
  ) {
    headers["x-cheepinfra-prefix-boundary-msg"] = String(Math.floor(input.prefixBoundaryMsg));
  }
  if (input.prefixBarrier) headers["x-cheepinfra-prefix-barrier"] = input.prefixBarrier;
  if (input.affinityToken) headers["x-cheepinfra-affinity-token"] = input.affinityToken;
  if (
    typeof input.pinTtlS === "number" &&
    Number.isFinite(input.pinTtlS) &&
    input.pinTtlS >= 0
  ) {
    headers["x-cheepinfra-cache-pin-ttl-s"] = String(Math.floor(input.pinTtlS));
  }
  if (input.cacheRelease === true) {
    headers["x-cheepinfra-cache-release"] = "true";
  }

  return headers;
}

export function parseSwarmResponseHeaders(
  headers: Headers | Record<string, string | undefined>,
): ParsedSwarmResponseHeaders {
  const rawStatus = getHeaderValue(headers, "x-cheepinfra-cache-status")?.trim().toLowerCase();
  const cacheStatus =
    rawStatus && VALID_CACHE_STATUSES.has(rawStatus as CacheStatus)
      ? (rawStatus as CacheStatus)
      : undefined;

  const coalescedWaitMs = parseNonNegativeFinite(
    getHeaderValue(headers, "x-cheepinfra-coalesced-wait-ms"),
  );
  const pinGrantedS = parseNonNegativeFinite(
    getHeaderValue(headers, "x-cheepinfra-cache-pin-granted-s"),
  );
  const rawAffinity = getHeaderValue(headers, "x-cheepinfra-affinity-token")?.trim();
  const affinityToken = rawAffinity && rawAffinity.length > 0 ? rawAffinity : undefined;
  const recommendedBatchSize = parsePositiveInt(
    getHeaderValue(headers, "x-cheepinfra-recommended-batch"),
  );
  const batchSize = parsePositiveInt(getHeaderValue(headers, "x-cheepinfra-batch-size"));
  const ttftMs = parseNonNegativeFinite(getHeaderValue(headers, "x-cheepinfra-ttft-ms"));
  const prefixAlignedTokens = parseNonNegativeInt(
    getHeaderValue(headers, "x-cheepinfra-prefix-aligned-tokens"),
  );
  const prefixUnalignedTokens = parseNonNegativeInt(
    getHeaderValue(headers, "x-cheepinfra-prefix-unaligned-tokens"),
  );
  const queueDepth = parseNonNegativeInt(getHeaderValue(headers, "x-cheepinfra-queue-depth"));
  const stragglerBoosted = parseBoolFlag(
    getHeaderValue(headers, "x-cheepinfra-straggler-boosted"),
  );
  const physicalBatchOccupancy = parseOccupancyRatio(
    getHeaderValue(headers, "x-cheepinfra-batch-occupancy") ??
      getHeaderValue(headers, "x-cheepinfra-physical-batch-occupancy"),
  );
  const compiledBatchBucket = parsePositiveInt(
    getHeaderValue(headers, "x-cheepinfra-batch-bucket") ??
      getHeaderValue(headers, "x-cheepinfra-compiled-batch-bucket"),
  );
  const physicalKvSharedPages = parseNonNegativeInt(
    getHeaderValue(headers, "x-cheepinfra-kv-shared-pages"),
  );
  const acceleratorWideOccupancy = parseOccupancyRatio(
    getHeaderValue(headers, "x-cheepinfra-accelerator-occupancy"),
  );
  const fanoutBudget = parsePositiveInt(
    getHeaderValue(headers, "x-cheepinfra-fanout-budget"),
  );
  const rawRequestId =
    getHeaderValue(headers, "x-cheepinfra-request-id")?.trim() ??
    getHeaderValue(headers, "x-request-id")?.trim();
  const requestId = rawRequestId && rawRequestId.length > 0 ? rawRequestId : undefined;
  const seedApplied = parseBoolFlag(getHeaderValue(headers, "x-cheepinfra-seed-applied"));

  return {
    ...(cacheStatus !== undefined ? { cacheStatus } : {}),
    ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
    ...(pinGrantedS !== undefined ? { pinGrantedS } : {}),
    ...(affinityToken !== undefined ? { affinityToken } : {}),
    ...(recommendedBatchSize !== undefined ? { recommendedBatchSize } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
    ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
    ...(queueDepth !== undefined ? { queueDepth } : {}),
    ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
    ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
    ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
    ...(physicalKvSharedPages !== undefined ? { physicalKvSharedPages } : {}),
    ...(acceleratorWideOccupancy !== undefined ? { acceleratorWideOccupancy } : {}),
    ...(fanoutBudget !== undefined ? { fanoutBudget } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(seedApplied !== undefined ? { seedApplied } : {}),
  };
}

/**
 * Parses the optional sibling `"cheepinfra"` metadata object emitted in final
 * SSE usage chunks and non-streaming JSON responses.
 */
export function parseCheepInfraStreamMeta(raw: unknown): CheepInfraStreamMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const stragglerBoosted = parseBoolFlag(obj.straggler_boosted ?? obj.stragglerBoosted);
  const coalescedWaitMs = parseValueNonNegativeFinite(
    obj.coalesced_wait_ms ?? obj.coalescedWaitMs,
  );
  const cacheStatus = parseCacheStatusValue(obj.cache_status ?? obj.cacheStatus);
  const prefixAlignedTokens = parseValueNonNegativeInt(
    obj.prefix_aligned_tokens ?? obj.prefixAlignedTokens,
  );
  const prefixUnalignedTokens = parseValueNonNegativeInt(
    obj.prefix_unaligned_tokens ?? obj.prefixUnalignedTokens,
  );
  const queueDepth = parseValueNonNegativeInt(obj.queue_depth ?? obj.queueDepth);
  const batchSize = parseValuePositiveInt(obj.batch_size ?? obj.batchSize);
  const physicalBatchOccupancy = parseOccupancyRatio(
    obj.physical_batch_occupancy ??
      obj.batch_occupancy ??
      obj.physicalBatchOccupancy ??
      obj.batchOccupancy,
  );
  const compiledBatchBucket = parseValuePositiveInt(
    obj.compiled_batch_bucket ??
      obj.batch_bucket ??
      obj.compiledBatchBucket ??
      obj.batchBucket,
  );
  const physicalKvSharedPages = parseValueNonNegativeInt(
    obj.physical_kv_shared_pages ?? obj.physicalKvSharedPages,
  );
  const acceleratorWideOccupancy = parseOccupancyRatio(
    obj.accelerator_wide_occupancy ?? obj.acceleratorWideOccupancy,
  );
  const fanoutBudget = parseValuePositiveInt(
    obj.fanout_budget ?? obj.fanoutBudget,
  );

  const meta: CheepInfraStreamMeta = {
    ...(stragglerBoosted !== undefined ? { stragglerBoosted } : {}),
    ...(coalescedWaitMs !== undefined ? { coalescedWaitMs } : {}),
    ...(cacheStatus !== undefined ? { cacheStatus } : {}),
    ...(prefixAlignedTokens !== undefined ? { prefixAlignedTokens } : {}),
    ...(prefixUnalignedTokens !== undefined ? { prefixUnalignedTokens } : {}),
    ...(queueDepth !== undefined ? { queueDepth } : {}),
    ...(batchSize !== undefined ? { batchSize } : {}),
    ...(physicalBatchOccupancy !== undefined ? { physicalBatchOccupancy } : {}),
    ...(compiledBatchBucket !== undefined ? { compiledBatchBucket } : {}),
    ...(physicalKvSharedPages !== undefined ? { physicalKvSharedPages } : {}),
    ...(acceleratorWideOccupancy !== undefined ? { acceleratorWideOccupancy } : {}),
    ...(fanoutBudget !== undefined ? { fanoutBudget } : {}),
  };

  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Merges final SSE/JSON `cheepinfra` metadata over TTFT response headers so
 * defined fields from `streamMeta` supplement or override without clobbering
 * omitted fields.
 */
export function mergeSwarmStreamMeta(
  headerMeta: ParsedSwarmResponseHeaders,
  streamMeta?: CheepInfraStreamMeta,
): ParsedSwarmResponseHeaders {
  if (!streamMeta) return { ...headerMeta };
  return {
    ...headerMeta,
    ...(streamMeta.cacheStatus !== undefined ? { cacheStatus: streamMeta.cacheStatus } : {}),
    ...(streamMeta.coalescedWaitMs !== undefined
      ? { coalescedWaitMs: streamMeta.coalescedWaitMs }
      : {}),
    ...(streamMeta.batchSize !== undefined ? { batchSize: streamMeta.batchSize } : {}),
    ...(streamMeta.prefixAlignedTokens !== undefined
      ? { prefixAlignedTokens: streamMeta.prefixAlignedTokens }
      : {}),
    ...(streamMeta.prefixUnalignedTokens !== undefined
      ? { prefixUnalignedTokens: streamMeta.prefixUnalignedTokens }
      : {}),
    ...(streamMeta.queueDepth !== undefined ? { queueDepth: streamMeta.queueDepth } : {}),
    ...(streamMeta.stragglerBoosted !== undefined
      ? { stragglerBoosted: streamMeta.stragglerBoosted }
      : {}),
    ...(streamMeta.physicalBatchOccupancy !== undefined
      ? { physicalBatchOccupancy: streamMeta.physicalBatchOccupancy }
      : {}),
    ...(streamMeta.compiledBatchBucket !== undefined
      ? { compiledBatchBucket: streamMeta.compiledBatchBucket }
      : {}),
    ...(streamMeta.physicalKvSharedPages !== undefined
      ? { physicalKvSharedPages: streamMeta.physicalKvSharedPages }
      : {}),
    ...(streamMeta.acceleratorWideOccupancy !== undefined
      ? { acceleratorWideOccupancy: streamMeta.acceleratorWideOccupancy }
      : {}),
    ...(streamMeta.fanoutBudget !== undefined ? { fanoutBudget: streamMeta.fanoutBudget } : {}),
  };
}
