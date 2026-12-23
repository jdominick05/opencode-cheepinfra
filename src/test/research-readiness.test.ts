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
  ResearchTelemetryRecorder,
  WorkspaceIsolationManager,
  computeGeneralizedPrefixCeiling,
  createExperimentRunState,
  createExperimentSnapshot,
  createHeadlessExperimentRunner,
  createTreatmentConfig,
  detectWorkingDirParam,
  resolveConfig,
  rewriteToolArgsForWorktree,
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

  it("P1#1: runs HeadlessExperimentRunner end-to-end worktree isolation (disjoint, conflict, non-git fail-closed)", async () => {
    const startToolWaveMock = async (toolCallsByTask: Record<string, { path: string; content: string }>) => {
      const seenCalls = new Set<string>();
      const server = http.createServer(async (req, res) => {
        const url = req.url ?? "/";
        if (req.method === "GET" && url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "m1", status: "ready" }] }));
          return;
        }
        if (req.method === "POST" && url.includes("/chat/completions")) {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages?: Array<{ role: string; content: string | null }>;
          };
          const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
          const hasToolResult = body.messages?.some((m) => m.role === "tool");
          const spec = toolCallsByTask[userMsg];
          res.writeHead(200, { "content-type": "application/json", "x-request-id": `wt-${seenCalls.size + 1}` });
          if (!hasToolResult && spec) {
            seenCalls.add(userMsg);
            res.end(
              JSON.stringify({
                id: `cmpl-${seenCalls.size}`,
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: `call_${seenCalls.size}`,
                          type: "function",
                          function: { name: "write_file", arguments: JSON.stringify(spec) },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 10 },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                id: `cmpl-done-${Math.random().toString(16).slice(2, 6)}`,
                choices: [{ message: { role: "assistant", content: "edit done" } }],
                usage: { prompt_tokens: 60, completion_tokens: 5 },
              }),
            );
          }
          return;
        }
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const port = (server.address() as { port: number }).port;
      return {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: async () => {
          server.closeAllConnections?.();
          await new Promise<void>((r) => server.close(() => r()));
        },
      };
    };

    const writeToolDef = {
      type: "function" as const,
      function: {
        name: "write_file",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
      },
    };

    // Disjoint edits
    const disjointRepo = await initTempGitRepo();
    const disjointMock = await startToolWaveMock({
      EDIT_A: { path: "a.txt", content: "from-worker-a\n" },
      EDIT_B: { path: "b.txt", content: "from-worker-b\n" },
    });
    try {
      const seenWorktrees: string[] = [];
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: disjointMock.baseUrl, autoLoad: false },
        executeTool: async ({ args, worktreePath }) => {
          const rec = args as { path: string; content: string };
          assert.ok(worktreePath, "executeTool must receive isolated worktreePath");
          seenWorktrees.push(worktreePath!);
          await writeFile(rec.path, rec.content, "utf8");
          return { ok: true };
        },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_wt_disjoint",
          assignedTreatment: "flat_swarm",
          toolPermissions: "edit_isolated",
        },
        model: "m1",
        tools: [writeToolDef],
        worktreeIsolation: { enabled: true, repoDir: disjointRepo, applyToTarget: true },
        tasks: [
          { id: "wa", title: "Worker A", prompt: "EDIT_A" },
          { id: "wb", title: "Worker B", prompt: "EDIT_B" },
        ],
      });
      assert.equal(new Set(seenWorktrees).size, 2);
      assert.equal(out.workspaceIntegration?.integrated, true);
      assert.equal(out.workspaceIntegration?.workerPatches.length, 2);
      assert.equal(out.workspaceIntegration?.conflicts.length, 0);
      assert.equal(await readFile(path.join(disjointRepo, "a.txt"), "utf8"), "from-worker-a\n");
      assert.equal(await readFile(path.join(disjointRepo, "b.txt"), "utf8"), "from-worker-b\n");
    } finally {
      await disjointMock.close();
      await rm(disjointRepo, { recursive: true, force: true });
    }

    // Conflicting edits
    const conflictRepo = await initTempGitRepo();
    const conflictMock = await startToolWaveMock({
      CONFLICT_A: { path: "shared.txt", content: "line1-A\nline2\nline3\n" },
      CONFLICT_B: { path: "shared.txt", content: "line1-B\nline2\nline3\n" },
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: conflictMock.baseUrl, autoLoad: false },
        executeTool: async ({ args }) => {
          const rec = args as { path: string; content: string };
          await writeFile(rec.path, rec.content, "utf8");
          return { ok: true };
        },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_wt_conflict",
          assignedTreatment: "flat_swarm",
          toolPermissions: "edit_isolated",
        },
        model: "m1",
        tools: [writeToolDef],
        worktreeIsolation: { enabled: true, repoDir: conflictRepo, applyToTarget: true },
        tasks: [
          { id: "ca", title: "Conflict A", prompt: "CONFLICT_A" },
          { id: "cb", title: "Conflict B", prompt: "CONFLICT_B" },
        ],
      });
      assert.equal(out.workspaceIntegration?.integrated, false);
      assert.equal(out.workspaceIntegration?.conflicts.length, 1);
      assert.equal(await readFile(path.join(conflictRepo, "shared.txt"), "utf8"), "line1\nline2\nline3\n");
    } finally {
      await conflictMock.close();
      await rm(conflictRepo, { recursive: true, force: true });
    }

    // Non-git directory MUST fail closed
    const nonGitDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-nongit-"));
    const nonGitMock = await startToolWaveMock({});
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: nonGitMock.baseUrl, autoLoad: false },
        executeTool: async () => ({ ok: true }),
      });
      await assert.rejects(
        runner.run({
          experiment: {
            experimentId: "exp_wt_nongit",
            assignedTreatment: "flat_swarm",
            toolPermissions: "edit_isolated",
          },
          model: "m1",
          tools: [writeToolDef],
          worktreeIsolation: { enabled: true, repoDir: nonGitDir },
          tasks: [{ id: "t1", title: "T1", prompt: "noop" }],
        }),
      );
    } finally {
      await nonGitMock.close();
      await rm(nonGitDir, { recursive: true, force: true });
    }

    // Path traversal blocked by rewriteToolArgsForWorktree
    assert.throws(
      () => rewriteToolArgsForWorktree({ path: "../escape.txt" }, "/tmp/repo", "/tmp/wt/w1"),
      /escapes isolated worktree/i,
    );
  });

  it("P1#2: reset() and setExperimentSnapshot() fully restore base caps and auto-batch state", () => {
    const client = new CheepInfraClient(
      resolveConfig({
        baseUrl: "http://127.0.0.1:9999/v1",
        globalMaxActiveSequences: 8,
        perModelMaxActiveSequences: { "base-model": 6 },
        experimentalAutoBatchTps: true,
      }),
    );

    const expSnap = createExperimentSnapshot({
      experimentId: "exp_override",
      assignedTreatment: "flat_swarm",
      fixedGlobalConcurrencyCap: 2,
      perModelConcurrencyCaps: { "exp-only-model": 1 },
      adaptiveBatching: false,
    });
    client.setExperimentSnapshot(expSnap);
    assert.equal(client.getConcurrencyBudget().getMaxActiveSequences(), 2);
    assert.equal(client.getConcurrencyBudget().getModelMaxActiveSequences("exp-only-model"), 1);
    assert.equal(client.getConcurrencyBudget().getModelMaxActiveSequences("base-model"), 6);
    assert.equal(client.isExperimentalAutoBatchTpsEnabled(), false);

    // Clear via reset() -> everything restores cleanly to base config!
    client.reset();
    assert.equal(client.getExperimentSnapshot(), undefined);
    assert.equal(client.getConcurrencyBudget().getMaxActiveSequences(), 8);
    assert.equal(client.getConcurrencyBudget().getModelMaxActiveSequences("exp-only-model"), undefined);
    assert.equal(client.getConcurrencyBudget().getModelMaxActiveSequences("base-model"), 6);
    assert.equal(client.isExperimentalAutoBatchTpsEnabled(), true);

    // Apply again, then clear via setExperimentSnapshot(undefined)
    client.setExperimentSnapshot(expSnap);
    assert.equal(client.getConcurrencyBudget().getMaxActiveSequences(), 2);
    client.setExperimentSnapshot(undefined);
    assert.equal(client.getConcurrencyBudget().getMaxActiveSequences(), 8);
    assert.equal(client.getConcurrencyBudget().getModelMaxActiveSequences("exp-only-model"), undefined);
    assert.equal(client.isExperimentalAutoBatchTpsEnabled(), true);
  });

  it("P1#3: hoists run-wide maxTotalTokensBudget across sequential single_agent tasks", async () => {
    const backend = await startMockBackend({ delayMs: 2 });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      // Each mock request returns 130-160 total tokens (seq 1: 130, seq 2: 140 -> cumulative 270 > 150),
      // so the hoisted run-wide budget must stop task 3 before dispatch.
      const out = await runner.run({
        experiment: {
          experimentId: "exp_budget_hoist",
          assignedTreatment: "single_agent",
          maxTotalTokensBudget: 150,
        },
        model: "model-alpha",
        tasks: [
          { id: "b1", title: "B1", prompt: "first" },
          { id: "b2", title: "B2", prompt: "second" },
          { id: "b3", title: "B3", prompt: "third" },
        ],
      });
      assert.equal(out.completedCount, 2);
      assert.equal(out.cancelledCount, 1);
      assert.ok(out.receipt.fallbackEvents.some((f) => f.kind === "token_budget_exceeded"));
    } finally {
      await backend.close();
    }
  });

  it("P1#4: observedTreatment matches identically between receipt and experiment.end JSONL event", async () => {
    const backend = await startMockBackend({ delayMs: 2, verifierPass: true });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
        executeVerificationCommand: async () => ({ passed: true, exitCode: 0, summary: "ok" }),
      });

      const solo = await runner.run({
        experiment: { experimentId: "exp_ot_solo", assignedTreatment: "single_agent" },
        model: "model-alpha",
        tasks: [{ id: "s1", title: "S1", prompt: "hi" }],
      });
      const soloEnd = solo.events.find((e) => e.type === "experiment.end");
      assert.equal(solo.receipt.observedTreatment, "single_agent");
      assert.equal(soloEnd?.data.observedTreatment, "single_agent");

      const flatVerified = await runner.run({
        experiment: {
          experimentId: "exp_ot_flat_ver",
          assignedTreatment: "flat_swarm",
          requireVerification: true,
        },
        model: "model-alpha",
        tasks: [
          { id: "f1", title: "F1", prompt: "one" },
          { id: "f2", title: "F2", prompt: "two" },
        ],
        verification: { commands: ["echo ok"] },
      });
      const flatEnd = flatVerified.events.find((e) => e.type === "experiment.end");
      assert.equal(flatVerified.verification?.passed, true);
      assert.equal(flatVerified.receipt.observedTreatment, "flat_swarm");
      assert.equal(flatEnd?.data.observedTreatment, "flat_swarm");

      const hier = await runner.run({
        experiment: {
          experimentId: "exp_ot_hier",
          assignedTreatment: "hierarchical_delegation",
          maxHierarchyDepth: 2,
          maxHierarchyTasks: 10,
        },
        model: "model-alpha",
        branches: [
          { id: "br1", title: "Branch 1", tasks: [{ id: "h1", title: "H1", prompt: "p1" }] },
          { id: "br2", title: "Branch 2", tasks: [{ id: "h2", title: "H2", prompt: "p2" }] },
        ],
      });
      const hierEnd = hier.events.find((e) => e.type === "experiment.end");
      assert.equal(hier.receipt.observedTreatment, "hierarchical_delegation");
      assert.equal(hierEnd?.data.observedTreatment, "hierarchical_delegation");
    } finally {
      await backend.close();
    }
  });

  it("NB#1: validateResearchReceipt fails closed on tampered configHash, invalid treatment, or inconsistent unavailable", async () => {
    const backend = await startMockBackend({ delayMs: 1, reportOccupancy: false });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: { experimentId: "exp_val_neg", assignedTreatment: "flat_swarm" },
        model: "model-alpha",
        tasks: [{ id: "v1", title: "V1", prompt: "check" }],
      });
      assert.equal(validateResearchReceipt(out.receipt).valid, true);

      const badHash = structuredClone(out.receipt);
      badHash.configHash = "0000000000000000000000000000000000000000000000000000000000000000";
      assert.equal(validateResearchReceipt(badHash).valid, false);

      const badTreatment = structuredClone(out.receipt) as unknown as Record<string, unknown>;
      badTreatment.observedTreatment = "invalid_mode";
      assert.equal(validateResearchReceipt(badTreatment).valid, false);

      const badUnavailable = structuredClone(out.receipt);
      badUnavailable.unavailable = badUnavailable.unavailable.filter(
        (u) => u.metric !== "measured.physicalBatchOccupancy",
      );
      assert.equal(validateResearchReceipt(badUnavailable).valid, false);
    } finally {
      await backend.close();
    }
  });

  it("NB#2: HTTP 400 seed-strip retry does not consume maxRetries budget for transient 503", async () => {
    let calls = 0;
    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready" }] }));
        return;
      }
      if (req.method === "POST" && url.includes("/chat/completions")) {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { seed?: number };
        calls += 1;
        if (calls === 1 && body.seed !== undefined) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "seed is unsupported" } }));
          return;
        }
        if (calls === 2) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "temporarily unavailable" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "ok-after-both",
            choices: [{ message: { role: "assistant", content: "recovered" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const runner = createHeadlessExperimentRunner({
        config: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          autoLoad: false,
          maxRetries: 1,
          retryBaseDelayMs: 5,
        },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_seed_retry_budget",
          assignedTreatment: "flat_swarm",
          seed: 7,
        },
        model: "m1",
        tasks: [{ id: "sr1", title: "SR1", prompt: "go" }],
      });
      assert.equal(out.completedCount, 1);
      assert.equal(calls, 3);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("NB#3: HeadlessExperimentRunner.run() rejects concurrent overlapping runs on the same instance", async () => {
    const backend = await startMockBackend({ delayMs: 60 });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      const first = runner.run({
        experiment: { experimentId: "exp_sf_1", assignedTreatment: "flat_swarm" },
        model: "model-alpha",
        tasks: [{ id: "s1", title: "S1", prompt: "slow" }],
      });
      await assert.rejects(
        runner.run({
          experiment: { experimentId: "exp_sf_2", assignedTreatment: "flat_swarm" },
          model: "model-alpha",
          tasks: [{ id: "s2", title: "S2", prompt: "overlap" }],
        }),
        /does not support concurrent overlapping runs/i,
      );
      const out = await first;
      assert.equal(out.completedCount, 1);
    } finally {
      await backend.close();
    }
  });

  it("P1-shell: confines bash tool via schema-matched workdir, rejects unsupported shell/patch escapes & nested path escapes", async () => {
    const repoDir = await initTempGitRepo();
    const bashServer = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready" }] }));
        return;
      }
      if (req.method === "POST" && url.includes("/chat/completions")) {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role: string; content: string | null }>;
        };
        const hasTool = body.messages?.some((m) => m.role === "tool");
        const prompt = body.messages?.find((m) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        if (!hasTool) {
          res.end(
            JSON.stringify({
              id: "bash-call-1",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_bash",
                        type: "function",
                        function: {
                          name: "bash",
                          arguments: JSON.stringify({ command: prompt }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 5 },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              id: "bash-done-1",
              choices: [{ message: { role: "assistant", content: "done" } }],
              usage: { prompt_tokens: 25, completion_tokens: 3 },
            }),
          );
        }
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => bashServer.listen(0, "127.0.0.1", () => r()));
    const bashUrl = `http://127.0.0.1:${(bashServer.address() as { port: number }).port}/v1`;
    try {
      // 1. OpenCode bash schema declaring ONLY { command, workdir } (ignores cwd!)
      const bashWithWorkdir = {
        type: "function" as const,
        function: {
          name: "bash",
          parameters: {
            type: "object",
            properties: { command: { type: "string" }, workdir: { type: "string" } },
          },
        },
      };
      assert.equal(detectWorkingDirParam(bashWithWorkdir.function.parameters), "workdir");

      let sawWorkdir: string | undefined;
      let sawCwd: unknown;
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: bashUrl, autoLoad: false },
        executeTool: async ({ args }) => {
          const rec = args as { command: string; workdir?: string; cwd?: string };
          sawWorkdir = rec.workdir;
          sawCwd = rec.cwd;
          assert.ok(rec.workdir, "workdir must be injected when schema declares workdir");
          await writeFile(path.join(rec.workdir!, "bash-out.txt"), "from-bash-workdir\n", "utf8");
          return { ok: true };
        },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_bash_workdir",
          assignedTreatment: "flat_swarm",
          toolPermissions: "edit_isolated",
        },
        model: "m1",
        tools: [bashWithWorkdir],
        worktreeIsolation: { enabled: true, repoDir, applyToTarget: true },
        tasks: [{ id: "bw1", title: "Bash workdir", prompt: "echo from-bash-workdir > bash-out.txt" }],
      });
      assert.ok(sawWorkdir && path.resolve(sawWorkdir) !== path.resolve(repoDir));
      assert.equal(sawCwd, undefined);
      assert.equal(out.workspaceIntegration?.integrated, true);
      assert.equal(await readFile(path.join(repoDir, "bash-out.txt"), "utf8"), "from-bash-workdir\n");

      // 2. Shell tool declaring NEITHER workdir nor cwd MUST be refused cleanly
      const bashNoDir = {
        type: "function" as const,
        function: {
          name: "bash",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      };
      let invokedUnsafe = false;
      const unsafeRunner = createHeadlessExperimentRunner({
        config: { baseUrl: bashUrl, autoLoad: false },
        executeTool: async () => {
          invokedUnsafe = true;
          return { ok: true };
        },
      });
      const unsafeOut = await unsafeRunner.run({
        experiment: {
          experimentId: "exp_bash_nodir",
          assignedTreatment: "flat_swarm",
          toolPermissions: "edit_isolated",
        },
        model: "m1",
        tools: [bashNoDir],
        worktreeIsolation: { enabled: true, repoDir, applyToTarget: true },
        tasks: [{ id: "bu1", title: "Bash unsafe", prompt: "echo nope" }],
      });
      assert.equal(invokedUnsafe, false, "Shell tool without workdir/cwd must never execute");
      assert.equal(unsafeOut.completedCount, 1);

      // 3. Direct helper tests: nested edits, repoDir in command, ../ in command, patch header escape
      const nested = rewriteToolArgsForWorktree(
        { edits: [{ filePath: "sub/a.txt", text: "x" }] },
        repoDir,
        path.join(os.tmpdir(), "wt-test"),
      ) as { edits: Array<{ filePath: string }> };
      assert.equal(
        nested.edits[0].filePath,
        path.resolve(path.join(os.tmpdir(), "wt-test"), "sub/a.txt"),
      );
      assert.throws(
        () =>
          rewriteToolArgsForWorktree(
            { command: `cat "${path.join(repoDir, "shared.txt")}"` },
            repoDir,
            path.join(os.tmpdir(), "wt-test"),
            { workingDirKey: "workdir", isShellTool: true },
          ),
        /references real repository path/i,
      );
      assert.throws(
        () =>
          rewriteToolArgsForWorktree(
            { command: "cat ../secret.txt" },
            repoDir,
            path.join(os.tmpdir(), "wt-test"),
            { workingDirKey: "workdir", isShellTool: true },
          ),
        /parent directory traversal/i,
      );
      assert.throws(
        () =>
          rewriteToolArgsForWorktree(
            { patch: "--- a/../escape.txt\n+++ b/../escape.txt\n" },
            repoDir,
            path.join(os.tmpdir(), "wt-test"),
            { workingDirKey: "workdir", isPatchTool: true },
          ),
        /parent directory traversal/i,
      );
      assert.throws(
        () =>
          rewriteToolArgsForWorktree(
            { command: "ls" },
            repoDir,
            path.join(os.tmpdir(), "wt-test"),
            { isShellTool: true },
          ),
        /missing a supported working directory parameter/i,
      );
    } finally {
      bashServer.closeAllConnections?.();
      await new Promise<void>((r) => bashServer.close(() => r()));
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("NB-runner-reset: setup error inside HeadlessExperimentRunner.run() never bricks isRunning", async () => {
    const backend = await startMockBackend({ delayMs: 2 });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: backend.baseUrl, autoLoad: false },
      });
      await assert.rejects(
        runner.run({
          experiment: undefined as unknown as Parameters<typeof runner.run>[0]["experiment"],
          model: "model-alpha",
          tasks: [{ id: "t1", title: "T1", prompt: "hi" }],
        }),
      );
      const okOut = await runner.run({
        experiment: { experimentId: "exp_after_setup_err", assignedTreatment: "flat_swarm" },
        model: "model-alpha",
        tasks: [{ id: "t2", title: "T2", prompt: "recovered" }],
      });
      assert.equal(okOut.completedCount, 1);
    } finally {
      await backend.close();
    }
  });

  it("NB-direct-deadline: direct CheepInfraClient with runState.deadlineAtMs cancels mid-flight", async () => {
    const backend = await startMockBackend({ delayMs: 350 });
    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: backend.baseUrl, autoLoad: false, requestTimeoutMs: 5000 }),
      );
      const snap = createExperimentSnapshot({
        experimentId: "exp_direct_deadline",
        assignedTreatment: "flat_swarm",
        deadlineMs: 80,
      });
      const runState = createExperimentRunState(snap);
      const t0 = Date.now();
      const res = await client.runParallelSwarm({
        model: "model-alpha",
        tasks: [{ id: "d1", title: "Slow", prompt: "wait" }],
        runState,
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.results[0]?.status, "cancelled");
      assert.ok(elapsed < 300, `Expected mid-flight cancel < 300ms, got ${elapsed}ms`);
    } finally {
      await backend.close();
    }
  });

  it("T0 tool-loop: runs multi-turn tool calls in isolated worktree while keeping observedTreatment === single_agent", async () => {
    const repoDir = await initTempGitRepo();
    let activeRequests = 0;
    let peakActiveRequests = 0;
    let turnCount = 0;
    const seenToolResults: string[] = [];

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready" }] }));
        return;
      }
      if (req.method === "POST" && url.includes("/chat/completions")) {
        activeRequests += 1;
        if (activeRequests > peakActiveRequests) peakActiveRequests = activeRequests;
        try {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            messages?: Array<{ role: string; content: string | null; name?: string }>;
          };
          const userMsg = body.messages?.find((m) => m.role === "user")?.content ?? "";
          const toolMsgs = (body.messages ?? []).filter((m) => m.role === "tool");
          for (const tm of toolMsgs) {
            if (tm.content) seenToolResults.push(tm.content);
          }
          await new Promise((r) => setTimeout(r, 15));
          turnCount += 1;
          res.writeHead(200, {
            "content-type": "application/json",
            "x-request-id": `t0-req-${turnCount}`,
          });

          if (toolMsgs.length === 0) {
            const targetFile = userMsg.includes("SECOND") ? "second.txt" : "solo.txt";
            const targetContent = userMsg.includes("SECOND") ? "from-t0-second\n" : "from-t0-solo\n";
            res.end(
              JSON.stringify({
                id: `cmpl-t0-${turnCount}`,
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: `call_write_${turnCount}`,
                          type: "function",
                          function: {
                            name: "write_file",
                            arguments: JSON.stringify({ path: targetFile, content: targetContent }),
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 45, completion_tokens: 12 },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                id: `cmpl-t0-done-${turnCount}`,
                choices: [{ message: { role: "assistant", content: "T0 multi-turn edit complete" } }],
                usage: { prompt_tokens: 60, completion_tokens: 8 },
              }),
            );
          }
          return;
        } finally {
          activeRequests -= 1;
        }
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const writeToolDef = {
      type: "function" as const,
      function: {
        name: "write_file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
    };

    try {
      const seenWorktrees: string[] = [];
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl, autoLoad: false },
        executeTool: async ({ args, worktreePath }) => {
          const rec = args as { path: string; content: string };
          assert.ok(worktreePath, "T0 executeTool must receive isolated worktreePath");
          seenWorktrees.push(worktreePath!);
          await writeFile(rec.path, rec.content, "utf8");
          return { ok: true, wrote: path.basename(rec.path) };
        },
      });

      const out = await runner.run({
        experiment: createTreatmentConfig("T0", {
          experimentId: "exp_t0_tools_wt",
          toolPermissions: "edit_isolated",
        }),
        model: "m1",
        tools: [writeToolDef],
        maxTurns: 4,
        worktreeIsolation: { enabled: true, repoDir, applyToTarget: true },
        tasks: [
          { id: "t0_a", title: "T0 First", prompt: "Write FIRST file" },
          { id: "t0_b", title: "T0 Second", prompt: "Write SECOND file" },
        ],
      });

      assert.equal(out.completedCount, 2);
      assert.equal(out.failedCount, 0);
      assert.equal(out.cancelledCount, 0);
      assert.equal(peakActiveRequests, 1, "T0 must never issue concurrent requests");
      assert.equal(out.receipt.measured.budget?.maxActiveSequences, 1);
      assert.equal(out.receipt.measured.concurrency.actualSimultaneousPeak, 1);
      assert.equal(out.configSnapshot.config.delegationEnabled, false);
      assert.equal(out.receipt.measured.pluginHookAudit?.delegationToolsStripped, true);
      assert.equal(out.receipt.assignedTreatment, "single_agent");
      assert.equal(out.receipt.observedTreatment, "single_agent");
      const endEvent = out.events.find((e) => e.type === "experiment.end");
      assert.equal(endEvent?.data.observedTreatment, "single_agent");
      assert.equal(out.events.filter((e) => e.type === "tool.start").length, 2);
      assert.equal(out.events.filter((e) => e.type === "tool.end").length, 2);
      assert.ok(seenToolResults.some((s) => s.includes("solo.txt")));
      assert.ok(seenToolResults.some((s) => s.includes("second.txt")));
      assert.equal(seenWorktrees.length, 2);
      assert.equal(out.workspaceIntegration?.integrated, true);
      assert.equal(out.workspaceIntegration?.workerPatches.length, 2);
      assert.equal(out.workspaceIntegration?.conflicts.length, 0);
      assert.equal(await readFile(path.join(repoDir, "solo.txt"), "utf8"), "from-t0-solo\n");
      assert.equal(await readFile(path.join(repoDir, "second.txt"), "utf8"), "from-t0-second\n");
      for (const r of out.taskResults) {
        assert.ok("toolCallsExecuted" in r && r.toolCallsExecuted === 1);
        assert.ok("turns" in r && r.turns === 2);
      }
      const receiptCheck = validateResearchReceipt(out.receipt);
      assert.equal(receiptCheck.valid, true, receiptCheck.errors.join("; "));
      for (const line of out.eventsJsonl.trim().split(/\r?\n/)) {
        const lineCheck = validateResearchEventLine(line);
        assert.equal(lineCheck.valid, true, lineCheck.errors.join("; "));
      }

      // T0 without tools preserves existing single-turn runParallelSwarm behavior.
      const noToolRunner = createHeadlessExperimentRunner({
        config: { baseUrl, autoLoad: false },
      });
      const noToolOut = await noToolRunner.run({
        experiment: createTreatmentConfig("T0", {
          experimentId: "exp_t0_no_tools",
          toolPermissions: "read_only",
        }),
        model: "m1",
        tasks: [{ id: "t0_plain", title: "T0 Plain", prompt: "Answer directly" }],
      });
      assert.equal(noToolOut.completedCount, 1);
      assert.equal(noToolOut.receipt.assignedTreatment, "single_agent");
      assert.equal(noToolOut.receipt.observedTreatment, "single_agent");
      assert.equal(noToolOut.events.filter((e) => e.type === "tool.start").length, 0);
      assert.equal(noToolOut.workspaceIntegration, undefined);
      assert.equal("toolCallsExecuted" in noToolOut.taskResults[0], false);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("T0 telemetry guard: observedTreatment stays single_agent only for role=solo, depth=0, tasks=1", async () => {
    const backend = await startMockBackend({ delayMs: 2 });
    const dummyTool = {
      type: "function" as const,
      function: { name: "noop", parameters: { type: "object", properties: {} } },
    };
    try {
      // 1. Strictly solo: role="solo", hierarchyDepth=0, tasks.length=1 -> single_agent
      const recSolo = new ResearchTelemetryRecorder({ experimentId: "exp_guard_solo" });
      const cSolo = new CheepInfraClient(resolveConfig({ baseUrl: backend.baseUrl, autoLoad: false }));
      cSolo.attachResearchTelemetry(recSolo);
      await cSolo.runSwarmWaves({
        model: "model-alpha",
        tasks: [{ id: "s1", title: "S1", prompt: "one" }],
        tools: [dummyTool],
        executeTool: async () => ({ ok: true }),
        role: "solo",
        hierarchyDepth: 0,
      });
      assert.equal(recSolo.getObservedTreatment(), "single_agent");

      // 2. Multi-task solo misconfiguration: tasks.length=2 -> flat_swarm
      const recMulti = new ResearchTelemetryRecorder({ experimentId: "exp_guard_multi" });
      const cMulti = new CheepInfraClient(resolveConfig({ baseUrl: backend.baseUrl, autoLoad: false }));
      cMulti.attachResearchTelemetry(recMulti);
      await cMulti.runSwarmWaves({
        model: "model-alpha",
        tasks: [
          { id: "m1", title: "M1", prompt: "one" },
          { id: "m2", title: "M2", prompt: "two" },
        ],
        tools: [dummyTool],
        executeTool: async () => ({ ok: true }),
        role: "solo",
        hierarchyDepth: 0,
      });
      assert.equal(recMulti.getObservedTreatment(), "flat_swarm");

      // 3. Elevated depth solo misconfiguration: hierarchyDepth=1 -> flat_swarm
      const recDepth = new ResearchTelemetryRecorder({ experimentId: "exp_guard_depth" });
      const cDepth = new CheepInfraClient(resolveConfig({ baseUrl: backend.baseUrl, autoLoad: false }));
      cDepth.attachResearchTelemetry(recDepth);
      await cDepth.runSwarmWaves({
        model: "model-alpha",
        tasks: [{ id: "d1", title: "D1", prompt: "one" }],
        tools: [dummyTool],
        executeTool: async () => ({ ok: true }),
        role: "solo",
        hierarchyDepth: 1,
      });
      assert.equal(recDepth.getObservedTreatment(), "flat_swarm");
    } finally {
      await backend.close();
    }
  });

  it("T1 serializationOrder defaults to worker_sequential (depth-first, zero KV tail thrashing) and supports turn_interleaved ablation", async () => {
    const t1Default = createTreatmentConfig("T1", { reasoningEffort: "medium" });
    assert.equal(t1Default.serializationOrder, "worker_sequential");
    assert.throws(
      () =>
        createExperimentSnapshot({
          assignedTreatment: "flat_swarm",
          serializationOrder: "bogus" as any,
        }),
      /serializationOrder/,
    );

    const observedOrder: string[] = [];
    const observedCacheKeys: string[] = [];
    let inflight = 0;
    let peakInflight = 0;
    let seq = 0;

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready" }] }));
        return;
      }
      if (req.method === "POST" && url.includes("/complete")) {
        req.resume();
        req.on("end", () => res.writeHead(204).end());
        return;
      }
      if (req.method === "POST" && url.includes("/chat/completions")) {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role: string; content: string | null }>;
          prompt_cache_key?: string;
        };
        const userText = body.messages?.find((m) => m.role === "user")?.content ?? "";
        const workerTag = /W1/.test(userText) ? "w1" : /W2/.test(userText) ? "w2" : "w3";
        const hasToolMsg = Boolean(body.messages?.some((m) => m.role === "tool"));
        observedOrder.push(workerTag);
        if (typeof body.prompt_cache_key === "string") {
          observedCacheKeys.push(body.prompt_cache_key);
        }

        inflight += 1;
        if (inflight > peakInflight) peakInflight = inflight;
        try {
          await new Promise((r) => setTimeout(r, 8));
          const callId = `tc_${++seq}`;
          res.writeHead(200, { "content-type": "application/json", "x-request-id": `req_${seq}` });
          if (!hasToolMsg) {
            res.end(
              JSON.stringify({
                id: `cmpl_${seq}`,
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: callId,
                          type: "function",
                          function: { name: "noop_tool", arguments: JSON.stringify({ workdir: "." }) },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: { prompt_tokens: 200, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 128 } },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                id: `cmpl_${seq}`,
                choices: [{ message: { role: "assistant", content: `done-${workerTag}` }, finish_reason: "stop" }],
                usage: { prompt_tokens: 260, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 200 } },
              }),
            );
          }
        } finally {
          inflight = Math.max(0, inflight - 1);
        }
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    const noopTools = [
      {
        type: "function" as const,
        function: {
          name: "noop_tool",
          parameters: { type: "object", properties: { workdir: { type: "string" } }, required: ["workdir"] },
        },
      },
    ];
    const tasks = [
      { id: "w1", title: "Worker 1", prompt: "Task W1" },
      { id: "w2", title: "Worker 2", prompt: "Task W2" },
      { id: "w3", title: "Worker 3", prompt: "Task W3" },
    ];
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl, autoLoad: false },
        executeTool: async () => "ok",
      });

      // 1. Default T1: worker_sequential (depth-first)
      const seqOut = await runner.run({
        experiment: createTreatmentConfig("T1", {
          experimentId: "exp_t1_worker_seq",
          reasoningEffort: "medium",
          strictReasoningEffort: true,
        }),
        model: "m1",
        sharedContext: "SHARED_PREFIX",
        tasks,
        tools: noopTools,
        maxTurns: 4,
      });
      assert.deepEqual(observedOrder, ["w1", "w1", "w2", "w2", "w3", "w3"]);
      assert.equal(peakInflight, 1);
      assert.equal(seqOut.completedCount, 3);
      assert.equal(seqOut.receipt.assignedTreatment, "flat_swarm");
      assert.equal(seqOut.receipt.observedTreatment, "flat_swarm");
      assert.equal(seqOut.receipt.measured.concurrency.actualSimultaneousPeak, 1);
      assert.equal(new Set(observedCacheKeys).size, 1, "All sequential workers share the cohort prefix cache key");
      for (const r of seqOut.taskResults) {
        assert.ok("turns" in r && r.turns === 2);
      }

      // 2. Explicit turn_interleaved ablation (breadth-first round-robin)
      observedOrder.length = 0;
      observedCacheKeys.length = 0;
      peakInflight = 0;
      const ilvOut = await runner.run({
        experiment: createTreatmentConfig("T1", {
          experimentId: "exp_t1_turn_interleaved",
          reasoningEffort: "medium",
          strictReasoningEffort: true,
          serializationOrder: "turn_interleaved",
        }),
        model: "m1",
        sharedContext: "SHARED_PREFIX",
        tasks,
        tools: noopTools,
        maxTurns: 4,
      });
      assert.deepEqual(observedOrder, ["w1", "w2", "w3", "w1", "w2", "w3"]);
      assert.equal(peakInflight, 1);
      assert.equal(ilvOut.completedCount, 3);
      assert.equal(ilvOut.receipt.submittedWorkloadHash, seqOut.receipt.submittedWorkloadHash);
      assert.notEqual(ilvOut.configHash, seqOut.configHash, "configHash must distinguish serializationOrder");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
