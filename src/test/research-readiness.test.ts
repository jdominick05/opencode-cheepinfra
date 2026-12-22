import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { runCli } from "../cli.js";
import {
  CheepInfraClient,
  GlobalConcurrencyBudget,
  WorkspaceIsolationManager,
  computeGeneralizedPrefixCeiling,
  createExperimentSnapshot,
  createHeadlessExperimentRunner,
  resolveConfig,
  validateResearchEventLine,
  validateResearchReceipt,
} from "../core/index.js";

const execFileAsync = promisify(execFile);

interface RecordedMockRequest {
  seq: number;
  requestId: string;
  responseId: string;
  model: string;
  cacheKey?: string;
  swarmId?: string;
  seed?: number;
  pinTtlS?: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  status: number;
  occupancy?: number;
  batchSize?: number;
  userPrompt: string;
  systemPrompt?: string;
}

interface MockBackendOptions {
  delayMs?: number;
  reportOccupancy?: boolean;
  reportBatchSize?: boolean;
  confirmSeed?: boolean;
  rejectSeedWith400?: boolean;
  recommendedBatch?: number;
  retryOnceIndices?: Set<number>;
  models?: Array<{ id: string; maxParallelAgents: number }>;
  verifierPass?: boolean;
}

async function startMockBackend(opts: MockBackendOptions = {}) {
  const recorded: RecordedMockRequest[] = [];
  let seq = 0;
  let active = 0;
  let peakActive = 0;
  const activeByModel = new Map<string, number>();
  const peakByModel = new Map<string, number>();
  const retriedOnce = new Set<number>();

  const models = opts.models ?? [
    { id: "model-alpha", maxParallelAgents: 8 },
    { id: "model-beta", maxParallelAgents: 4 },
  ];

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: models.map((m) => ({
            id: m.id,
            name: m.id,
            status: "ready",
            pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000002" },
            cheepinfra: {
              protocol_version: "swarm/1",
              swarm: {
                enabled: true,
                max_parallel_agents: m.maxParallelAgents,
                optimal_batch_sizes: [1, 2, 4, 8],
              },
              prefix_cache: {
                supports_single_flight: false,
                supports_prefix_warm: true,
                max_pin_ttl_s: 60,
              },
            },
          })),
        }),
      );
      return;
    }

    if (req.method === "POST" && url.includes("/prefix/warm")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-cheepinfra-cache-status": "miss",
        });
        res.end(JSON.stringify({ ok: true, affinity_token: "aff_mock_1" }));
      });
      return;
    }

    if (req.method === "POST" && url.includes("/complete")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    if (req.method === "POST" && url.includes("/chat/completions")) {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
        prompt_cache_key?: string;
        seed?: number;
      };

      const reqSeq = ++seq;
      const requestId = `req-mock-${reqSeq}`;
      const responseId = `chatcmpl-mock-${reqSeq}`;
      const model = body.model ?? "model-alpha";

      if (opts.rejectSeedWith400 && body.seed !== undefined) {
        recorded.push({
          seq: reqSeq,
          requestId,
          responseId,
          model,
          cacheKey: body.prompt_cache_key,
          seed: body.seed,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          status: 400,
          userPrompt: "",
        });
        res.writeHead(400, {
          "content-type": "application/json",
          "x-request-id": requestId,
        });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: seed" } }));
        return;
      }

      if (opts.retryOnceIndices?.has(reqSeq) && !retriedOnce.has(reqSeq)) {
        retriedOnce.add(reqSeq);
        recorded.push({
          seq: reqSeq,
          requestId,
          responseId,
          model,
          cacheKey: body.prompt_cache_key,
          seed: body.seed,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          status: 429,
          userPrompt: "",
        });
        res.writeHead(429, {
          "content-type": "application/json",
          "x-request-id": requestId,
          "retry-after": "0",
        });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }

      active += 1;
      if (active > peakActive) peakActive = active;
      const mAct = (activeByModel.get(model) ?? 0) + 1;
      activeByModel.set(model, mAct);
      if (mAct > (peakByModel.get(model) ?? 0)) peakByModel.set(model, mAct);

      try {
        if (opts.delayMs && opts.delayMs > 0) {
          await new Promise((r) => setTimeout(r, opts.delayMs));
        }

        const systemPrompt = body.messages?.find((m) => m.role === "system")?.content;
        const userPrompt = body.messages?.find((m) => m.role === "user")?.content ?? "";
        const isVerifier = req.headers["x-cheepinfra-role"] === "verifier";
        const content = isVerifier
          ? opts.verifierPass
            ? '```cheepinfra-verification\n{"passed": true, "summary": "All checks passed."}\n```'
            : '```cheepinfra-verification\n{"passed": false, "summary": "Regression detected."}\n```'
          : `ok:${userPrompt.slice(0, 40)}`;

        const promptTokens = 100 + (reqSeq % 5) * 10;
        const cachedTokens = systemPrompt ? 80 : 0;
        const completionTokens = 20;
        const occupancy = opts.reportOccupancy ? Math.min(1, Number((active / 8).toFixed(4))) : undefined;
        const reportedBatch = opts.reportBatchSize ? active : undefined;

        recorded.push({
          seq: reqSeq,
          requestId,
          responseId,
          model,
          cacheKey: body.prompt_cache_key,
          swarmId: typeof req.headers["x-cheepinfra-swarm-id"] === "string" ? req.headers["x-cheepinfra-swarm-id"] : undefined,
          seed: body.seed,
          pinTtlS: typeof req.headers["x-cheepinfra-cache-pin-ttl-s"] === "string" ? req.headers["x-cheepinfra-cache-pin-ttl-s"] : undefined,
          promptTokens,
          cachedTokens,
          completionTokens,
          status: 200,
          occupancy,
          batchSize: reportedBatch,
          userPrompt,
          systemPrompt,
        });

        const headers: Record<string, string> = {
          "content-type": "text/event-stream",
          "x-request-id": requestId,
          "x-cheepinfra-cache-status": cachedTokens > 0 ? "hit" : "miss",
        };
        if (reportedBatch !== undefined) {
          headers["x-cheepinfra-batch-size"] = String(reportedBatch);
        }
        if (occupancy !== undefined) {
          headers["x-cheepinfra-batch-occupancy"] = String(occupancy);
        }
        if (opts.recommendedBatch !== undefined) {
          headers["x-cheepinfra-recommended-batch"] = String(opts.recommendedBatch);
        }
        if (opts.confirmSeed) {
          headers["x-cheepinfra-seed-applied"] = "true";
        }
        res.writeHead(200, headers);
        res.write(
          `data: ${JSON.stringify({
            id: responseId,
            ...(opts.confirmSeed ? { system_fingerprint: "fp_det_1" } : {}),
            choices: [{ delta: { content } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: responseId,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              prompt_tokens_details: { cached_tokens: cachedTokens },
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      } finally {
        active = Math.max(0, active - 1);
        const nextModel = Math.max(0, (activeByModel.get(model) ?? 1) - 1);
        activeByModel.set(model, nextModel);
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    recorded,
    getPeakActive: () => peakActive,
    getPeakByModel: (model: string) => peakByModel.get(model) ?? 0,
    resetCounters: () => {
      recorded.length = 0;
      peakActive = 0;
      peakByModel.clear();
      retriedOnce.clear();
      seq = 0;
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function initTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-repo-"));
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  await writeFile(path.join(dir, "shared.txt"), "line1\nline2\nline3\n", "utf8");
  await writeFile(path.join(dir, "a.txt"), "initial a\n", "utf8");
  await writeFile(path.join(dir, "b.txt"), "initial b\n", "utf8");
  await execFileAsync("git", ["add", "-A"], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

describe("v0.6.0 research readiness suite", () => {
  it("executes 100 independent tasks at concurrency caps 1, 2, 4, and 8 with zero drops or oversubscription", async () => {
    const backend = await startMockBackend({ delayMs: 8, reportOccupancy: false, reportBatchSize: false });
    try {
      const tasks = Array.from({ length: 100 }, (_, i) => ({
        id: `task_${i + 1}`,
        title: `Task ${i + 1}`,
        prompt: `Process item ${i + 1}`,
      }));

      for (const cap of [1, 2, 4, 8]) {
        backend.resetCounters();
        const runner = createHeadlessExperimentRunner({
          config: {
            baseUrl: backend.baseUrl,
            autoLoad: false,
            maxHierarchyTasks: 200,
            retryBaseDelayMs: 10,
            globalMaxActiveSequences: cap,
          },
        });
        const output = await runner.run({
          experiment: {
            experimentId: `exp_100_c${cap}`,
            assignedTreatment: "flat_swarm",
            fixedGlobalConcurrencyCap: cap,
            adaptiveBatching: false,
            maxHierarchyTasks: 200,
            cacheControls: { cacheSharing: true, cachePinning: false, prefixInheritance: false, prefixBarrier: "none" },
          },
          model: "model-alpha",
          tasks,
        });

        assert.equal(output.completedCount, 100, `cap=${cap} must complete all 100 tasks`);
        assert.equal(output.failedCount, 0);
        assert.equal(output.cancelledCount, 0);
        const ids = new Set(output.taskResults.map((r) => r.id));
        assert.equal(ids.size, 100, `cap=${cap} must produce 100 unique task IDs`);
        assert.ok(
          backend.getPeakActive() <= cap,
          `cap=${cap}: mock server observed peak ${backend.getPeakActive()} > ${cap}`,
        );
        assert.equal(output.receipt.measured.budget?.currentActive, 0);
        assert.equal(output.receipt.measured.budget?.currentQueued, 0);
      }
    } finally {
      await backend.close();
    }
  });

  it("enforces workload equivalence (8 tasks at cap 2) and rejects hierarchy budget overflow", async () => {
    const backend = await startMockBackend({ delayMs: 5 });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false, maxHierarchyTasks: 8 },
      });
      const eightTasks = Array.from({ length: 8 }, (_, i) => ({
        id: `eq_${i + 1}`,
        title: `Eq ${i + 1}`,
        prompt: `Evaluate ${i + 1}`,
      }));

      const okOut = await runner.run({
        experiment: {
          assignedTreatment: "flat_swarm",
          fixedGlobalConcurrencyCap: 2,
          adaptiveBatching: false,
          maxHierarchyTasks: 8,
        },
        model: "model-alpha",
        tasks: eightTasks,
      });
      assert.equal(okOut.completedCount, 8);
      assert.ok(backend.getPeakActive() <= 2);

      const nineTasks = [...eightTasks, { id: "eq_9", title: "Eq 9", prompt: "Overflow" }];
      await assert.rejects(
        runner.run({
          experiment: {
            assignedTreatment: "flat_swarm",
            fixedGlobalConcurrencyCap: 2,
            maxHierarchyTasks: 8,
          },
          model: "model-alpha",
          tasks: nineTasks,
        }),
        /Hierarchy task budget exceeded/i,
      );
    } finally {
      await backend.close();
    }
  });

  it("reconciles telemetry 1:1 with mock backend records and marks unreported occupancy unavailable", async () => {
    const backendNoOcc = await startMockBackend({
      delayMs: 5,
      reportOccupancy: false,
      reportBatchSize: false,
      retryOnceIndices: new Set([2]),
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backendNoOcc.baseUrl, autoLoad: false, maxRetries: 2, retryBaseDelayMs: 10 },
      });
      const output = await runner.run({
        experiment: {
          experimentId: "exp_reconcile_no_occ",
          assignedTreatment: "flat_swarm",
          fixedGlobalConcurrencyCap: 4,
          adaptiveBatching: false,
          maxHierarchyTasks: 32,
        },
        model: "model-alpha",
        sharedContext: "SHARED_CONTEXT_SECRET_DO_NOT_LEAK",
        tasks: [
          { id: "r1", title: "R1", prompt: "USER_PROMPT_SECRET_1" },
          { id: "r2", title: "R2", prompt: "USER_PROMPT_SECRET_2" },
          { id: "r3", title: "R3", prompt: "USER_PROMPT_SECRET_3" },
          { id: "r4", title: "R4", prompt: "USER_PROMPT_SECRET_4" },
        ],
      });

      const okServerReqs = backendNoOcc.recorded.filter((r) => r.status === 200);
      const retryServerReqs = backendNoOcc.recorded.filter((r) => r.status === 429);
      assert.equal(output.receipt.measured.totalRequests, backendNoOcc.recorded.length);
      assert.equal(output.receipt.measured.successfulRequests, okServerReqs.length);
      assert.equal(output.receipt.measured.totalRetries, retryServerReqs.length);

      for (const req of okServerReqs) {
        assert.ok(
          output.receipt.measured.backendRequestIds.includes(req.requestId),
          `Missing backendRequestId ${req.requestId}`,
        );
      }

      const expectedPrompt = okServerReqs.reduce((a, r) => a + r.promptTokens, 0);
      const expectedCached = okServerReqs.reduce((a, r) => a + r.cachedTokens, 0);
      const expectedCompletion = okServerReqs.reduce((a, r) => a + r.completionTokens, 0);
      assert.equal(output.receipt.measured.tokens.totalPrompt, expectedPrompt);
      assert.equal(output.receipt.measured.tokens.totalCachedPrompt, expectedCached);
      assert.equal(output.receipt.measured.tokens.totalCompletion, expectedCompletion);

      // Unreported occupancy MUST be null and explicitly listed in unavailable[]
      assert.equal(output.receipt.measured.physicalBatchOccupancy, null);
      assert.equal(output.receipt.derived.timeWeightedPhysicalOccupancy, null);
      assert.ok(
        output.receipt.unavailable.some((u) => u.metric === "measured.physicalBatchOccupancy"),
      );
      assert.ok(
        output.receipt.unavailable.some((u) => u.metric === "derived.timeWeightedPhysicalOccupancy"),
      );

      // Schema validation + ZERO prompt leakage check
      const receiptCheck = validateResearchReceipt(output.receipt);
      assert.equal(receiptCheck.valid, true, receiptCheck.errors.join("; "));
      const jsonlLines = output.eventsJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
      assert.ok(jsonlLines.length >= 5);
      for (const line of jsonlLines) {
        const lineCheck = validateResearchEventLine(line);
        assert.equal(lineCheck.valid, true, lineCheck.errors.join("; "));
      }
      assert.equal(output.eventsJsonl.includes("SHARED_CONTEXT_SECRET_DO_NOT_LEAK"), false);
      assert.equal(output.eventsJsonl.includes("USER_PROMPT_SECRET_1"), false);
      const receiptStr = JSON.stringify(output.receipt);
      assert.equal(receiptStr.includes("SHARED_CONTEXT_SECRET_DO_NOT_LEAK"), false);
      assert.equal(receiptStr.includes("USER_PROMPT_SECRET_1"), false);
    } finally {
      await backendNoOcc.close();
    }
  });

  it("enforces reported occupancy & experimental controls (seed, adaptiveBatching=false, cacheSharing=false, cachePinning=false, single_agent)", async () => {
    const backend = await startMockBackend({
      delayMs: 5,
      reportOccupancy: true,
      reportBatchSize: true,
      rejectSeedWith400: true,
      recommendedBatch: 1,
    });
    try {
      const snap1 = createExperimentSnapshot({
        experimentId: "exp_ctrl_1",
        assignedTreatment: "flat_swarm",
        fixedGlobalConcurrencyCap: 4,
        adaptiveBatching: false,
        seed: 42,
        cacheControls: { cacheSharing: false, cachePinning: false, prefixInheritance: false, prefixBarrier: "none" },
      });
      const snap2 = createExperimentSnapshot({
        experimentId: "exp_ctrl_1",
        assignedTreatment: "flat_swarm",
        fixedGlobalConcurrencyCap: 4,
        adaptiveBatching: false,
        seed: 42,
        cacheControls: { cacheSharing: false, cachePinning: false, prefixInheritance: false, prefixBarrier: "none" },
      });
      assert.equal(snap1.configHash, snap2.configHash, "Identical configs must yield identical configHash");

      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_ctrl_1",
          assignedTreatment: "flat_swarm",
          fixedGlobalConcurrencyCap: 4,
          adaptiveBatching: false,
          seed: 42,
          cacheControls: { cacheSharing: false, cachePinning: false, prefixInheritance: false, prefixBarrier: "none" },
        },
        model: "model-alpha",
        sharedContext: "SHARED_PREFIX",
        tasks: [
          { id: "c1", title: "C1", prompt: "P1" },
          { id: "c2", title: "C2", prompt: "P2" },
          { id: "c3", title: "C3", prompt: "P3" },
          { id: "c4", title: "C4", prompt: "P4" },
        ],
      });

      assert.equal(out.completedCount, 4);
      assert.equal(out.receipt.assignedTreatment, "flat_swarm");
      assert.ok(out.receipt.measured.physicalBatchOccupancy !== null);
      assert.ok(out.receipt.derived.timeWeightedPhysicalOccupancy !== null);

      const okReqs = backend.recorded.filter((r) => r.status === 200);
      // cacheSharing: false -> all 4 requests have distinct isolated cache keys!
      const uniqueKeys = new Set(okReqs.map((r) => r.cacheKey));
      assert.equal(uniqueKeys.size, 4);
      // cachePinning: false -> pin TTL must be 0
      assert.ok(okReqs.every((r) => r.pinTtlS === "0"));
      // seed rejected -> recorded in unsupportedControls & fallbackEvents
      assert.ok(
        out.receipt.unsupportedControls.some((u) => u.control === "seed"),
        "Expected unsupported control entry for rejected seed",
      );
      assert.ok(
        out.receipt.fallbackEvents.some((f) => f.kind === "seed_stripped_retry"),
        "Expected fallback event for stripped seed retry",
      );
      // adaptiveBatching: false -> recommendedBatch=1 logged as fallback without shrinking wave
      assert.ok(
        out.receipt.fallbackEvents.some((f) => f.kind === "recommended_batch_ignored_fixed_cap"),
      );

      // single_agent forces delegationEnabled: false and logs override if caller asked true
      backend.resetCounters();
      const singleOut = await runner.run({
        experiment: {
          experimentId: "exp_single",
          assignedTreatment: "single_agent",
          delegationEnabled: true,
        },
        model: "model-alpha",
        tasks: [
          { id: "s1", title: "S1", prompt: "SP1" },
          { id: "s2", title: "S2", prompt: "SP2" },
        ],
      });
      assert.equal(singleOut.completedCount, 2);
      assert.equal(singleOut.receipt.assignedTreatment, "single_agent");
      assert.equal(singleOut.receipt.observedTreatment, "single_agent");
      assert.equal(singleOut.configSnapshot.config.delegationEnabled, false);
      assert.ok(backend.getPeakActive() === 1);
      assert.ok(singleOut.receipt.fallbackEvents.some((f) => f.kind === "delegation_forced_off"));
    } finally {
      await backend.close();
    }
  });

  it("isolates tenantId and reset() with zero cross-tenant or cross-run cache contamination", async () => {
    const backend = await startMockBackend({ delayMs: 2 });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      await runner.run({
        experiment: {
          experimentId: "exp_t_same",
          tenantId: "tenant-A",
          assignedTreatment: "flat_swarm",
        },
        model: "model-alpha",
        sharedContext: "IDENTICAL_PREFIX",
        tasks: [{ id: "t1", title: "T1", prompt: "hello" }],
      });
      const keyA = backend.recorded[0]?.cacheKey;

      runner.reset();
      backend.resetCounters();

      await runner.run({
        experiment: {
          experimentId: "exp_t_same",
          tenantId: "tenant-B",
          assignedTreatment: "flat_swarm",
        },
        model: "model-alpha",
        sharedContext: "IDENTICAL_PREFIX",
        tasks: [{ id: "t1", title: "T1", prompt: "hello" }],
      });
      const keyB = backend.recorded[0]?.cacheKey;

      assert.ok(keyA && keyB);
      assert.notEqual(keyA, keyB, "Distinct tenants must never share cache keys");
    } finally {
      await backend.close();
    }
  });

  it("supports independent verification gate rejecting broken output and accepting fixed output", async () => {
    const failBackend = await startMockBackend({ verifierPass: false });
    const passBackend = await startMockBackend({ verifierPass: true });
    try {
      const failRunner = createHeadlessExperimentRunner({
        config: { baseUrl: failBackend.baseUrl, autoLoad: false },
        executeVerificationCommand: async () => ({ passed: false, exitCode: 1, summary: "unit test failed" }),
      });
      const rejected = await failRunner.run({
        experiment: {
          assignedTreatment: "flat_swarm",
          requireVerification: true,
        },
        model: "model-alpha",
        tasks: [{ id: "impl", title: "Impl", prompt: "Implement feature" }],
        verification: { commands: ["npm test"] },
      });
      assert.equal(rejected.verification?.status, "rejected");
      assert.equal(rejected.verification?.passed, false);

      const passRunner = createHeadlessExperimentRunner({
        config: { baseUrl: passBackend.baseUrl, autoLoad: false },
        executeVerificationCommand: async () => ({ passed: true, exitCode: 0, summary: "all passed" }),
      });
      const accepted = await passRunner.run({
        experiment: {
          assignedTreatment: "flat_swarm",
          requireVerification: true,
        },
        model: "model-alpha",
        tasks: [{ id: "impl", title: "Impl", prompt: "Implement fixed feature" }],
        verification: { commands: ["npm test"] },
      });
      assert.equal(accepted.verification?.status, "accepted");
      assert.equal(accepted.verification?.passed, true);
    } finally {
      await failBackend.close();
      await passBackend.close();
    }
  });

  it("isolates concurrent edits in git worktrees, integrates disjoint patches, and detects conflicts cleanly", async () => {
    const repoDir = await initTempGitRepo();
    const mgr = new WorkspaceIsolationManager({ repoDir });
    try {
      const wt1 = await mgr.createWorkerWorkspace({ workerId: "w1", taskIndex: 0, taskTitle: "Edit A" });
      const wt2 = await mgr.createWorkerWorkspace({ workerId: "w2", taskIndex: 1, taskTitle: "Edit B" });

      await writeFile(path.join(wt1.worktreePath, "a.txt"), "updated by w1\n", "utf8");
      await writeFile(path.join(wt1.worktreePath, "new_w1.txt"), "brand new file\n", "utf8");
      await writeFile(path.join(wt2.worktreePath, "b.txt"), "updated by w2\n", "utf8");

      const patch1 = await mgr.captureWorkerPatch(wt1);
      const patch2 = await mgr.captureWorkerPatch(wt2);
      assert.equal(patch1.status, "has_changes");
      assert.equal(patch2.status, "has_changes");

      const report = await mgr.integratePatches([patch1, patch2], { applyToTarget: true });
      assert.equal(report.integrated, true);
      assert.equal(report.conflicts.length, 0);
      assert.equal(await readFile(path.join(repoDir, "a.txt"), "utf8"), "updated by w1\n");
      assert.equal(await readFile(path.join(repoDir, "new_w1.txt"), "utf8"), "brand new file\n");
      assert.equal(await readFile(path.join(repoDir, "b.txt"), "utf8"), "updated by w2\n");
    } finally {
      await mgr.cleanupAll();
      await rm(repoDir, { recursive: true, force: true });
    }

    // Conflict scenario: two workers modify the exact same line in shared.txt
    const conflictRepo = await initTempGitRepo();
    const cmgr = new WorkspaceIsolationManager({ repoDir: conflictRepo });
    try {
      const c1 = await cmgr.createWorkerWorkspace({ workerId: "cw1", taskIndex: 0, taskTitle: "Conflict 1" });
      const c2 = await cmgr.createWorkerWorkspace({ workerId: "cw2", taskIndex: 1, taskTitle: "Conflict 2" });
      await writeFile(path.join(c1.worktreePath, "shared.txt"), "line1-workerA\nline2\nline3\n", "utf8");
      await writeFile(path.join(c2.worktreePath, "shared.txt"), "line1-workerB\nline2\nline3\n", "utf8");

      const cp1 = await cmgr.captureWorkerPatch(c1);
      const cp2 = await cmgr.captureWorkerPatch(c2);
      const report = await cmgr.integratePatches([cp1, cp2], { applyToTarget: true });
      assert.equal(report.integrated, false);
      assert.equal(report.conflicts.length, 1);
      assert.equal(report.conflicts[0].workerId, "cw2");
      assert.ok(report.conflicts[0].files.includes("shared.txt"));
      // Target repo must remain untouched on conflict!
      assert.equal(await readFile(path.join(conflictRepo, "shared.txt"), "utf8"), "line1\nline2\nline3\n");
    } finally {
      await cmgr.cleanupAll();
      await rm(conflictRepo, { recursive: true, force: true });
    }
  });

  it("handles mid-run abort cancellation cleanly with zero leaked leases", async () => {
    const backend = await startMockBackend({ delayMs: 80 });
    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: backend.baseUrl,
          autoLoad: false,
          globalMaxActiveSequences: 2,
          requestTimeoutMs: 5000,
        }),
      );
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException("cancel test", "AbortError")), 40);

      const res = await client.runParallelSwarm({
        model: "model-alpha",
        tasks: Array.from({ length: 12 }, (_, i) => ({
          id: `ab_${i + 1}`,
          title: `Abort ${i + 1}`,
          prompt: `work ${i + 1}`,
        })),
        signal: ac.signal,
      });

      assert.ok(res.results.some((r) => r.status === "cancelled"));
      const snap = client.getConcurrencyBudget().snapshot();
      assert.equal(snap.currentActive, 0);
      assert.equal(snap.currentQueued, 0);
    } finally {
      await backend.close();
    }
  });

  it("exports & validates JSONL + JSON receipt through CLI experiment subcommands", async () => {
    const backend = await startMockBackend({ delayMs: 2, reportOccupancy: true, reportBatchSize: true });
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-cli-exp-"));
    try {
      const specPath = path.join(tmpDir, "spec.json");
      await writeFile(
        specPath,
        JSON.stringify({
          experiment: {
            experimentId: "cli_exp_1",
            assignedTreatment: "flat_swarm",
            fixedGlobalConcurrencyCap: 2,
          },
          model: "model-alpha",
          sharedContext: "PREFIX",
          tasks: [
            { id: "k1", title: "K1", prompt: "one" },
            { id: "k2", title: "K2", prompt: "two" },
          ],
        }),
        "utf8",
      );

      let out = "";
      let err = "";
      const runCode = await runCli(
        ["experiment", "run", "--config", specPath, "--out-dir", tmpDir, "--base-url", backend.baseUrl],
        { stdout: (t) => (out += t), stderr: (t) => (err += t), env: {} },
      );
      assert.equal(runCode, 0, err);
      const summary = JSON.parse(out) as { exported: { receiptPath: string; eventsPath: string } };

      let valOut = "";
      const valCode = await runCli(
        [
          "experiment",
          "validate",
          "--receipt",
          summary.exported.receiptPath,
          "--events",
          summary.exported.eventsPath,
        ],
        { stdout: (t) => (valOut += t), stderr: () => {}, env: {} },
      );
      assert.equal(valCode, 0);
      const valJson = JSON.parse(valOut) as { valid: boolean; eventLinesChecked: number; errors: string[] };
      assert.equal(valJson.valid, true, valJson.errors.join("; "));
      assert.ok(valJson.eventLinesChecked >= 4);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
      await backend.close();
    }
  });

  it("verifies generalized prefix ceiling with non-zero suffixes and identical-prompt fallback", () => {
    const identical = computeGeneralizedPrefixCeiling({
      workerPromptTokens: [1000, 1000, 1000, 1000],
      workerCachedTokens: [0, 1000, 1000, 1000],
    });
    assert.equal(identical.sharedPrefixProvenance, "identical_prompt_assumed");
    assert.equal(identical.theoreticalMaxCacheHitPct, 75);
    assert.equal(identical.identicalPromptCeilingPct, 75);
    assert.equal(identical.cacheEfficiencyPct, 100);

    const measured = computeGeneralizedPrefixCeiling({
      workerPromptTokens: [1000, 1200, 1400, 1400], // sum = 5000
      workerCachedTokens: [0, 800, 800, 800], // total cached = 2400
      measuredAlignedTokens: [800, 800, 800],
    });
    assert.equal(measured.sharedPrefixProvenance, "measured_server_aligned");
    assert.equal(measured.sharedPrefixTokens, 800);
    // H_max = (3 * 800) / 5000 * 100 = 48.0%
    assert.equal(measured.theoreticalMaxCacheHitPct, 48);
    assert.equal(measured.actualCacheHitPct, 48);
    assert.equal(measured.cacheEfficiencyPct, 100);
  });

  it("prevents cross-model head-of-line blocking under unified global + stricter per-model caps", async () => {
    const budget = new GlobalConcurrencyBudget(4, { "model-b": 2 });
    const b1 = await budget.acquire({ modelId: "model-b", role: "worker" });
    const b2 = await budget.acquire({ modelId: "model-b", role: "worker" });

    let b3Admitted = false;
    const b3Promise = budget
      .acquire({ modelId: "model-b", role: "verifier" })
      .then((l) => {
        b3Admitted = true;
        return l;
      });

    // Model A must NOT be blocked by higher-priority Model B verifier waiting on Model B's cap!
    const a1 = await budget.acquire({ modelId: "model-a", role: "worker" });
    assert.equal(b3Admitted, false);
    assert.equal(budget.snapshot().currentActive, 3);
    assert.equal(budget.snapshot().perModelActive["model-b"], 2);
    assert.equal(budget.snapshot().perModelActive["model-a"], 1);

    b1.release("completed");
    const b3 = await b3Promise;
    assert.equal(b3Admitted, true);
    b2.release("completed");
    b3.release("completed");
    a1.release("completed");

    const finalSnap = budget.snapshot();
    assert.equal(finalSnap.currentActive, 0);
    assert.equal(finalSnap.currentQueued, 0);
    assert.equal(finalSnap.perModelPeak["model-b"], 2);
  });
});
