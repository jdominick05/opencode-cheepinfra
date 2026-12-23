import { createHash } from "node:crypto";
import { computeBranchKey } from "./cache-key.js";
import { clampPinTtlS } from "./protocol.js";
import type { SwarmRole } from "./types.js";

const DEFAULT_INFLIGHT_TTL_MS = 180_000;
const DEFAULT_TOOL_LOOP_PIN_TTL_S = 15;
const MAX_RECENT_TOOL_SAMPLES = 5;
const VERIFIER_AGENT_RE = /verif|review|test|audit|check/i;

export interface SessionNode {
  sessionId: string;
  parentId?: string;
  rootSessionId: string;
  agent?: string;
  busy: boolean;
  /** True while a newly registered child has not yet gone idle in its current burst. */
  pendingBurst: boolean;
  createdAtMs: number;
}

export interface SessionTopologyContext {
  sessionId: string;
  parentId?: string;
  rootSessionId: string;
  depth: number;
  isSwarmCohort: boolean;
  role: SwarmRole;
  swarmId: string;
  waveId: string;
  batchHint: number;
  swarmSize: number;
  swarmRemaining: number;
  branchKey: string;
  adaptivePinTtlS: number;
}

export interface HierarchyLimitCheckResult {
  allowed: boolean;
  reason?: string;
  currentDepth: number;
  spawnDepth: number;
  maxHierarchyDepth: number;
  usedTasks: number;
  requestedTasks: number;
  maxHierarchyTasks: number;
}

interface RootCohortState {
  waveNum: number;
  burstChildren: Set<string>;
  recentToolDurationsMs: number[];
  totalDelegatedTasks: number;
}

interface InflightEntry {
  sessionId: string;
  expiresAtMs: number;
}

export function deriveCohortSwarmId(projectId: string, rootSessionId: string): string {
  const hash = createHash("sha256");
  hash.update(projectId || "default");
  hash.update("\0");
  hash.update(rootSessionId || "default");
  return `swm_${hash.digest("hex").slice(0, 16)}`;
}

export class SwarmTopologyTracker {
  private readonly nodes = new Map<string, SessionNode>();
  private readonly roots = new Map<string, RootCohortState>();
  private readonly inflightByRoot = new Map<string, Map<string, InflightEntry>>();
  private readonly inflightOrderBySession = new Map<string, string[]>();
  private readonly sharedContextBySession = new Map<string, string>();
  private anonymousReqSeq = 0;

  private ensureRootState(rootSessionId: string): RootCohortState {
    let state = this.roots.get(rootSessionId);
    if (!state) {
      state = {
        waveNum: 0,
        burstChildren: new Set(),
        recentToolDurationsMs: [],
        totalDelegatedTasks: 0,
      };
      this.roots.set(rootSessionId, state);
    }
    return state;
  }

  private resolveRootSessionId(sessionId: string): string {
    const visited = new Set<string>([sessionId]);
    let current = sessionId;
    while (true) {
      const node = this.nodes.get(current);
      const parentId = node?.parentId;
      if (!parentId || visited.has(parentId)) {
        return current;
      }
      visited.add(parentId);
      current = parentId;
    }
  }

  private wouldCreateCycle(sessionId: string, candidateParentId: string): boolean {
    if (sessionId === candidateParentId) return true;
    const visited = new Set<string>([sessionId]);
    let current: string | undefined = candidateParentId;
    while (current) {
      if (visited.has(current)) return true;
      visited.add(current);
      current = this.nodes.get(current)?.parentId;
    }
    return false;
  }

  private pruneInflight(rootSessionId: string, nowMs: number): Map<string, InflightEntry> | undefined {
    const map = this.inflightByRoot.get(rootSessionId);
    if (!map) return undefined;
    for (const [reqId, entry] of map.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        map.delete(reqId);
        const list = this.inflightOrderBySession.get(entry.sessionId);
        if (list) {
          const idx = list.indexOf(reqId);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.inflightOrderBySession.delete(entry.sessionId);
        }
      }
    }
    if (map.size === 0) {
      this.inflightByRoot.delete(rootSessionId);
      return undefined;
    }
    return map;
  }

  private getActiveChildIds(rootSessionId: string): Set<string> {
    const active = new Set<string>();
    for (const node of this.nodes.values()) {
      if (node.sessionId === rootSessionId) continue;
      if (!node.parentId) continue;
      if (this.resolveRootSessionId(node.sessionId) !== rootSessionId) continue;
      if (node.busy || node.pendingBurst) {
        active.add(node.sessionId);
      }
    }
    return active;
  }

  private getLiveInflightSessionIds(rootSessionId: string, nowMs: number): {
    count: number;
    sessions: Set<string>;
  } {
    const map = this.pruneInflight(rootSessionId, nowMs);
    const sessions = new Set<string>();
    if (!map) return { count: 0, sessions };
    for (const entry of map.values()) {
      sessions.add(entry.sessionId);
    }
    return { count: map.size, sessions };
  }

  private refreshDescendantRoots(): void {
    for (const node of this.nodes.values()) {
      node.rootSessionId = this.resolveRootSessionId(node.sessionId);
    }
  }

  private recordBurstChild(rootSessionId: string, childSessionId: string, wasZeroActive: boolean): void {
    const rootState = this.ensureRootState(rootSessionId);
    if (wasZeroActive || rootState.waveNum === 0) {
      rootState.waveNum += 1;
      rootState.burstChildren = new Set([childSessionId]);
    } else {
      rootState.burstChildren.add(childSessionId);
    }
  }

  registerSession(
    sessionId: string,
    opts?: { parentId?: string; agent?: string; nowMs?: number },
  ): SessionNode | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const nowMs = opts?.nowMs ?? Date.now();
    const rawParent = opts?.parentId?.trim();
    const validParent =
      rawParent && rawParent.length > 0 && !this.wouldCreateCycle(id, rawParent)
        ? rawParent
        : undefined;
    const agent = opts?.agent?.trim() || undefined;

    let existing = this.nodes.get(id);
    const isNewNode = !existing;
    const prevParent = existing?.parentId;

    if (!existing) {
      existing = {
        sessionId: id,
        ...(validParent ? { parentId: validParent } : {}),
        rootSessionId: validParent ? validParent : id,
        ...(agent ? { agent } : {}),
        busy: false,
        pendingBurst: Boolean(validParent),
        createdAtMs: nowMs,
      };
      this.nodes.set(id, existing);
    } else {
      if (validParent && !existing.parentId) {
        existing.parentId = validParent;
        if (!existing.busy) {
          existing.pendingBurst = true;
        }
      }
      if (agent) {
        existing.agent = agent;
      }
    }

    if (existing.parentId && !this.nodes.has(existing.parentId)) {
      this.nodes.set(existing.parentId, {
        sessionId: existing.parentId,
        rootSessionId: existing.parentId,
        busy: false,
        pendingBurst: false,
        createdAtMs: nowMs,
      });
    }

    const prevRoot = existing.rootSessionId;
    const resolvedRoot = this.resolveRootSessionId(id);

    const becameChild = Boolean(existing.parentId) && (isNewNode || !prevParent);
    if (becameChild && resolvedRoot !== id) {
      const activeBefore = this.getActiveChildIds(resolvedRoot);
      activeBefore.delete(id);
      this.recordBurstChild(resolvedRoot, id, activeBefore.size === 0);
    }

    existing.rootSessionId = resolvedRoot;
    if (prevRoot !== resolvedRoot) {
      this.refreshDescendantRoots();
      const oldRootState = this.roots.get(prevRoot);
      if (oldRootState && oldRootState.totalDelegatedTasks > 0) {
        const destState = this.ensureRootState(resolvedRoot);
        destState.totalDelegatedTasks += oldRootState.totalDelegatedTasks;
        oldRootState.totalDelegatedTasks = 0;
      }
      // Move any in-flight entries recorded under the old root to the resolved root.
      const oldInflight = this.inflightByRoot.get(prevRoot);
      if (oldInflight) {
        let dest = this.inflightByRoot.get(resolvedRoot);
        if (!dest) {
          dest = new Map();
          this.inflightByRoot.set(resolvedRoot, dest);
        }
        for (const [reqId, entry] of oldInflight.entries()) {
          if (this.resolveRootSessionId(entry.sessionId) === resolvedRoot) {
            dest.set(reqId, entry);
            oldInflight.delete(reqId);
          }
        }
        if (oldInflight.size === 0) {
          this.inflightByRoot.delete(prevRoot);
        }
      }
    } else if (validParent && !prevParent) {
      this.refreshDescendantRoots();
    }

    return { ...existing };
  }

  hasSession(sessionId: string): boolean {
    return this.nodes.has(sessionId.trim());
  }

  getNode(sessionId: string): SessionNode | undefined {
    const node = this.nodes.get(sessionId.trim());
    return node ? { ...node } : undefined;
  }

  setSessionStatus(sessionId: string, status: "busy" | "idle" | "retry"): void {
    const id = sessionId.trim();
    if (!id) return;
    let node = this.nodes.get(id);
    if (!node) {
      node = this.registerSession(id);
      if (!node) return;
      node = this.nodes.get(id)!;
    }

    const rootSessionId = this.resolveRootSessionId(id);
    node.rootSessionId = rootSessionId;

    if (status === "idle") {
      node.busy = false;
      node.pendingBurst = false;
      return;
    }

    // "busy" or "retry"
    const wasActive = node.busy || node.pendingBurst;
    const isChild = Boolean(node.parentId) && rootSessionId !== id;
    if (isChild && !wasActive) {
      const activeBefore = this.getActiveChildIds(rootSessionId);
      node.busy = true;
      this.recordBurstChild(rootSessionId, id, activeBefore.size === 0);
    } else {
      node.busy = true;
    }
  }

  removeSession(sessionId: string): void {
    const id = sessionId.trim();
    if (!id) return;
    const node = this.nodes.get(id);
    if (!node) return;

    const rootSessionId = this.resolveRootSessionId(id);
    this.nodes.delete(id);
    this.sharedContextBySession.delete(id);

    // Clean up any in-flight entries owned by this session
    const order = this.inflightOrderBySession.get(id);
    if (order) {
      const rootInflight = this.inflightByRoot.get(rootSessionId);
      if (rootInflight) {
        for (const reqId of order) {
          rootInflight.delete(reqId);
        }
        if (rootInflight.size === 0) {
          this.inflightByRoot.delete(rootSessionId);
        }
      }
      this.inflightOrderBySession.delete(id);
    }

    // If a root was deleted and no descendants remain, remove its cohort state.
    if (id === rootSessionId && !this.hasKnownDescendants(id)) {
      this.roots.delete(id);
      this.inflightByRoot.delete(id);
    } else {
      this.refreshDescendantRoots();
    }
  }

  private hasKnownDescendants(rootSessionId: string): boolean {
    for (const node of this.nodes.values()) {
      if (node.sessionId !== rootSessionId && node.parentId) {
        if (this.resolveRootSessionId(node.sessionId) === rootSessionId) {
          return true;
        }
      }
    }
    return false;
  }

  beginRequest(
    sessionId: string,
    requestId?: string,
    timeoutMs: number = DEFAULT_INFLIGHT_TTL_MS,
    nowMs: number = Date.now(),
  ): string {
    const id = sessionId.trim();
    if (!this.nodes.has(id)) {
      this.registerSession(id, { nowMs });
    }
    const rootSessionId = this.resolveRootSessionId(id);
    this.pruneInflight(rootSessionId, nowMs);

    const reqId = requestId?.trim() || `req_${++this.anonymousReqSeq}`;
    const ttl = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_INFLIGHT_TTL_MS;

    let rootMap = this.inflightByRoot.get(rootSessionId);
    if (!rootMap) {
      rootMap = new Map();
      this.inflightByRoot.set(rootSessionId, rootMap);
    }
    rootMap.set(reqId, {
      sessionId: id,
      expiresAtMs: nowMs + ttl,
    });

    let order = this.inflightOrderBySession.get(id);
    if (!order) {
      order = [];
      this.inflightOrderBySession.set(id, order);
    }
    if (!order.includes(reqId)) {
      order.push(reqId);
    }
    return reqId;
  }

  touchRequest(
    sessionId: string,
    requestId: string,
    timeoutMs: number = DEFAULT_INFLIGHT_TTL_MS,
    nowMs: number = Date.now(),
  ): void {
    const id = sessionId.trim();
    const reqId = requestId.trim();
    if (!id || !reqId) return;
    const rootSessionId = this.resolveRootSessionId(id);
    const rootMap = this.pruneInflight(rootSessionId, nowMs);
    const entry = rootMap?.get(reqId);
    if (!entry || entry.sessionId !== id) return;
    const ttl = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_INFLIGHT_TTL_MS;
    entry.expiresAtMs = nowMs + ttl;
  }

  endRequest(sessionId: string, requestId?: string, nowMs: number = Date.now()): void {
    const id = sessionId.trim();
    if (!id) return;
    const rootSessionId = this.resolveRootSessionId(id);
    const rootMap = this.pruneInflight(rootSessionId, nowMs);
    const order = this.inflightOrderBySession.get(id);

    let targetId = requestId?.trim();
    if (!targetId && order && order.length > 0) {
      targetId = order[0];
    }
    if (!targetId) return;

    if (rootMap) {
      const entry = rootMap.get(targetId);
      if (entry && entry.sessionId !== id) return;
      rootMap.delete(targetId);
      if (rootMap.size === 0) {
        this.inflightByRoot.delete(rootSessionId);
      }
    }
    if (order) {
      const idx = order.indexOf(targetId);
      if (idx >= 0) order.splice(idx, 1);
      if (order.length === 0) this.inflightOrderBySession.delete(id);
    }
  }

  recordToolDuration(sessionId: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const id = sessionId.trim();
    if (!id) return;
    if (!this.nodes.has(id)) {
      this.registerSession(id);
    }
    const rootSessionId = this.resolveRootSessionId(id);
    const rootState = this.ensureRootState(rootSessionId);
    rootState.recentToolDurationsMs.push(durationMs);
    if (rootState.recentToolDurationsMs.length > MAX_RECENT_TOOL_SAMPLES) {
      rootState.recentToolDurationsMs.shift();
    }
  }

  getSessionDepth(sessionId: string): number {
    const id = sessionId.trim();
    if (!id) return 0;
    const visited = new Set<string>([id]);
    let current = id;
    let depth = 0;
    while (true) {
      const parentId = this.nodes.get(current)?.parentId;
      if (!parentId || visited.has(parentId)) {
        return depth;
      }
      visited.add(parentId);
      current = parentId;
      depth += 1;
    }
  }

  checkHierarchyLimits(
    sessionId: string,
    requestedTasks: number,
    limits: { maxHierarchyDepth: number; maxHierarchyTasks: number },
  ): HierarchyLimitCheckResult {
    const id = sessionId.trim();
    const currentDepth = this.getSessionDepth(id);
    const spawnDepth = currentDepth + 1;
    const rootSessionId = id ? this.resolveRootSessionId(id) : id;
    const usedTasks = this.roots.get(rootSessionId)?.totalDelegatedTasks ?? 0;
    const req = Math.max(0, Math.floor(Number.isFinite(requestedTasks) ? requestedTasks : 0));
    const maxHierarchyDepth = Number.isFinite(limits.maxHierarchyDepth)
      ? Math.max(1, Math.floor(limits.maxHierarchyDepth))
      : 1;
    const maxHierarchyTasks = Number.isFinite(limits.maxHierarchyTasks)
      ? Math.max(1, Math.floor(limits.maxHierarchyTasks))
      : 1;

    if (spawnDepth > maxHierarchyDepth) {
      return {
        allowed: false,
        reason: `Hierarchy depth limit exceeded: spawning workers from depth ${currentDepth} would reach depth ${spawnDepth} (maxHierarchyDepth=${maxHierarchyDepth}).`,
        currentDepth,
        spawnDepth,
        maxHierarchyDepth,
        usedTasks,
        requestedTasks: req,
        maxHierarchyTasks,
      };
    }

    if (usedTasks + req > maxHierarchyTasks) {
      return {
        allowed: false,
        reason: `Hierarchy task budget exceeded: requesting ${req} task(s) with ${usedTasks} already delegated would reach ${usedTasks + req} (maxHierarchyTasks=${maxHierarchyTasks}).`,
        currentDepth,
        spawnDepth,
        maxHierarchyDepth,
        usedTasks,
        requestedTasks: req,
        maxHierarchyTasks,
      };
    }

    return {
      allowed: true,
      currentDepth,
      spawnDepth,
      maxHierarchyDepth,
      usedTasks,
      requestedTasks: req,
      maxHierarchyTasks,
    };
  }

  reserveHierarchyTasks(sessionId: string, count: number): number {
    const id = sessionId.trim();
    if (!id) return 0;
    if (!this.nodes.has(id)) {
      this.registerSession(id);
    }
    const rootSessionId = this.resolveRootSessionId(id);
    const rootState = this.ensureRootState(rootSessionId);
    const add = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    rootState.totalDelegatedTasks += add;
    return rootState.totalDelegatedTasks;
  }

  /**
   * Atomically checks depth & cumulative per-root task limits and reserves the
   * requested task count in a single synchronous step when allowed. Never
   * consumes budget when rejected.
   */
  checkAndReserveHierarchyTasks(
    sessionId: string,
    requestedTasks: number,
    limits: { maxHierarchyDepth: number; maxHierarchyTasks: number },
  ): HierarchyLimitCheckResult {
    const check = this.checkHierarchyLimits(sessionId, requestedTasks, limits);
    if (!check.allowed) {
      return check;
    }
    this.reserveHierarchyTasks(sessionId, check.requestedTasks);
    return check;
  }

  /**
   * Releases previously reserved hierarchy tasks when pre-dispatch validation
   * fails before any worker request is launched.
   */
  releaseHierarchyTasks(sessionId: string, count: number): number {
    const id = sessionId.trim();
    if (!id) return 0;
    const rootSessionId = this.resolveRootSessionId(id);
    const rootState = this.roots.get(rootSessionId);
    if (!rootState) return 0;
    const sub = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    rootState.totalDelegatedTasks = Math.max(0, rootState.totalDelegatedTasks - sub);
    return rootState.totalDelegatedTasks;
  }

  setSessionSharedContext(sessionId: string, sharedContext: string): void {
    const id = sessionId.trim();
    if (!id) return;
    const trimmed = sharedContext.trim();
    if (!trimmed) {
      this.sharedContextBySession.delete(id);
      return;
    }
    this.sharedContextBySession.set(id, trimmed);
  }

  getInheritedSharedContext(sessionId: string): string | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const visited = new Set<string>();
    let current: string | undefined = id;
    while (current && !visited.has(current)) {
      visited.add(current);
      const ctx = this.sharedContextBySession.get(current);
      if (ctx) return ctx;
      current = this.nodes.get(current)?.parentId;
    }
    return undefined;
  }

  resolveInheritedSharedContext(
    sessionId: string,
    childContext?: string,
    inherit: boolean = true,
  ): { sharedContext?: string; inherited: boolean } {
    const trimmedChild = childContext?.trim() || undefined;
    if (!inherit) {
      return {
        ...(trimmedChild ? { sharedContext: trimmedChild } : {}),
        inherited: false,
      };
    }

    const id = sessionId.trim();
    let ancestor: string | undefined;
    if (id) {
      const visited = new Set<string>([id]);
      let current = this.nodes.get(id)?.parentId;
      while (current && !visited.has(current)) {
        visited.add(current);
        const found = this.sharedContextBySession.get(current);
        if (found) {
          ancestor = found;
          break;
        }
        current = this.nodes.get(current)?.parentId;
      }
      if (!ancestor) {
        ancestor = this.sharedContextBySession.get(id);
      }
    }

    if (!ancestor) {
      return {
        ...(trimmedChild ? { sharedContext: trimmedChild } : {}),
        inherited: false,
      };
    }
    if (!trimmedChild) {
      return { sharedContext: ancestor, inherited: true };
    }
    if (trimmedChild === ancestor || trimmedChild.startsWith(ancestor)) {
      return { sharedContext: trimmedChild, inherited: true };
    }
    return {
      sharedContext: `${ancestor}\n\n${trimmedChild}`,
      inherited: true,
    };
  }

  hasActiveChildren(rootSessionId: string): boolean {
    const rootId = rootSessionId.trim();
    if (!rootId) return false;
    return this.getActiveChildIds(rootId).size > 0;
  }

  getActiveSwarmId(sessionId: string, projectId: string = "default"): string | undefined {
    const id = sessionId.trim();
    if (!id) return undefined;
    const node = this.nodes.get(id);
    const rootSessionId = this.resolveRootSessionId(id);
    const isChild = Boolean(node?.parentId) && rootSessionId !== id;
    if (isChild || this.hasActiveChildren(rootSessionId) || this.roots.has(rootSessionId)) {
      return deriveCohortSwarmId(projectId, rootSessionId);
    }
    return undefined;
  }

  reset(): void {
    this.nodes.clear();
    this.roots.clear();
    this.inflightByRoot.clear();
    this.inflightOrderBySession.clear();
    this.sharedContextBySession.clear();
    this.anonymousReqSeq = 0;
  }

  getSessionContext(
    sessionId: string,
    opts?: {
      projectId?: string;
      defaultToolLoopPinTtlS?: number;
      maxPinTtlS?: number;
      nowMs?: number;
    },
  ): SessionTopologyContext {
    const id = sessionId.trim();
    const nowMs = opts?.nowMs ?? Date.now();
    const node = this.nodes.get(id);
    const rootSessionId = this.resolveRootSessionId(id);
    const parentId = node?.parentId;
    const isChild = Boolean(parentId) && rootSessionId !== id;

    const activeChildIds = this.getActiveChildIds(rootSessionId);
    const { count: liveInflightCount, sessions: inflightSessions } =
      this.getLiveInflightSessionIds(rootSessionId, nowMs);

    const isSwarmCohort = isChild || activeChildIds.size >= 1 || liveInflightCount >= 2;

    let role: SwarmRole = "solo";
    if (isChild) {
      role = node?.agent && VERIFIER_AGENT_RE.test(node.agent) ? "verifier" : "worker";
    } else if (activeChildIds.size >= 1) {
      role = "coordinator";
    }

    const rootState = this.roots.get(rootSessionId);
    const waveNum = rootState && rootState.waveNum > 0 ? rootState.waveNum : 1;
    const batchHint = Math.max(activeChildIds.size, liveInflightCount, 1);
    const burstSize = rootState?.burstChildren.size ?? 0;
    const swarmSize = Math.max(burstSize, batchHint);

    const activeUnique = new Set<string>(activeChildIds);
    for (const sid of inflightSessions) {
      activeUnique.add(sid);
    }
    const swarmRemaining = Math.max(activeUnique.size, liveInflightCount > 0 ? 1 : 0, 1);

    const defaultPin = opts?.defaultToolLoopPinTtlS ?? DEFAULT_TOOL_LOOP_PIN_TTL_S;
    const recentSamples = rootState?.recentToolDurationsMs ?? [];
    const recentToolMs = recentSamples.length > 0 ? Math.max(...recentSamples) : 0;
    const adaptiveRaw =
      recentToolMs > 0
        ? Math.max(defaultPin, Math.ceil((recentToolMs / 1000) * 2))
        : defaultPin;
    const adaptivePinTtlS = clampPinTtlS(adaptiveRaw, opts?.maxPinTtlS);

    return {
      sessionId: id,
      ...(parentId ? { parentId } : {}),
      rootSessionId,
      depth: this.getSessionDepth(id),
      isSwarmCohort,
      role,
      swarmId: deriveCohortSwarmId(opts?.projectId ?? "default", rootSessionId),
      waveId: `w_${waveNum}`,
      batchHint,
      swarmSize,
      swarmRemaining,
      branchKey: computeBranchKey(id),
      adaptivePinTtlS,
    };
  }
}
