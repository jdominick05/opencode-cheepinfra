import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { Plugin } from "@opencode/plugin";
import { runCli } from "../cli.js";
import {
  CheepInfraClient,
  GlobalConcurrencyBudget,
  ResearchTelemetryRecorder,
  computeGeneralizedPrefixCeiling,
  computeSubmittedWorkloadHash,
  createExperimentSnapshot,
  createHeadlessExperimentRunner,
  createTreatmentConfig,
  parseCheepInfraStreamMeta,
  parseEqualCapacityArm,
  parseSwarmResponseHeaders,
  resolveConfig,
  runEqualCapacityMultiplex,
  validateResearchEventLine,
  validateResearchReceipt,
} from "../core/index.js";
import { createCheepInfraPlugin } from "../plugin.js";

interface CapturedMockRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface MockServerOptions {
  delayMs?: number;
  kvSharedPages?: number;
  acceleratorWideOccupancy?: number;
  fanoutBudget?: number;
  recommendedBatch?: number;
  cachedTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  verifierPass?: boolean;
}

async function startMockServer(opts: MockServerOptions = {}) {
  const captured: CapturedMockRequest[] = [];
  let active = 0;
  let peakActive = 0;
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "model-alpha",
              name: "model-alpha",
              status: "ready",
              pricing: {
                prompt: "0.000001",
                completion: "0.000002",
                input_cache_read: "0.0000002",
              },
              cheepinfra: {
                protocol_version: "swarm/1",
                effort_levels: ["low", "medium", "high", "xhigh"],
                default_effort: "medium",
                swarm: {
                  enabled: true,
                  max_parallel_agents: 8,
                  optimal_batch_sizes: [1, 2, 4, 8],
                },
                prefix_cache: {
                  supports_single_flight: true,
                  supports_prefix_warm: false,
                  max_pin_ttl_s: 30,
                },
              },
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.includes("/complete")) {
      req.resume();
      req.on("end", () => {
        res.writeHead(204).end();
      });
      return;
    }

    if (req.method === "POST" && url.includes("/chat/completions")) {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const id = ++seq;

      captured.push({ url, headers: req.headers, body });

      active += 1;
      if (active > peakActive) peakActive = active;
      try {
        if (opts.delayMs && opts.delayMs > 0) {
          await new Promise((r) => setTimeout(r, opts.delayMs));
        }

        const isVerifier = req.headers["x-cheepinfra-role"] === "verifier";
        const content = isVerifier
          ? opts.verifierPass !== false
            ? '```cheepinfra-verification\n{"passed": true, "summary": "Verified OK."}\n```'
            : '```cheepinfra-verification\n{"passed": false, "summary": "Rejected."}\n```'
          : `ok-${id}`;

        const promptTokens = opts.promptTokens ?? 400;
        const cachedTokens = opts.cachedTokens ?? 256;
        const completionTokens = opts.completionTokens ?? 40;

        const headers: Record<string, string> = {
          "content-type": "text/event-stream",
          "x-request-id": `req-${id}`,
          "x-cheepinfra-batch-size": String(active),
          "x-cheepinfra-cache-status": cachedTokens > 0 ? "hit" : "miss",
        };
        if (opts.kvSharedPages !== undefined) {
          headers["x-cheepinfra-kv-shared-pages"] = String(opts.kvSharedPages);
        }
        if (opts.acceleratorWideOccupancy !== undefined) {
          headers["x-cheepinfra-accelerator-occupancy"] = String(opts.acceleratorWideOccupancy);
        }
        if (opts.fanoutBudget !== undefined) {
          headers["x-cheepinfra-fanout-budget"] = String(opts.fanoutBudget);
        }
        if (opts.recommendedBatch !== undefined) {
          headers["x-cheepinfra-recommended-batch"] = String(opts.recommendedBatch);
        }

        res.writeHead(200, headers);
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${id}`,
            choices: [{ delta: { content } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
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
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
    captured,
    getPeakActive: () => peakActive,
    resetMetrics: () => {
      captured.length = 0;
      peakActive = 0;
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createMockPluginContext(baseUrl: string, options: Record<string, unknown> = {}) {
  const hooks = new Map<
    string,
    Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>
  >();
  const tools = new Map<string, any>();
  let rpcHandlers: Record<string, (input?: any) => Promise<any>> | undefined;
  const reg = () => ({ dispose: async () => {} });

  const ctx = {
    location: { project: { id: "proj_phase1c" } },
    options: { baseUrl, autoLoad: false, ...options },
    rpc: {
      register: async (_def: any, handlers: Record<string, (input?: any) => Promise<any>>) => {
        rpcHandlers = handlers;
        return {
          events: { emit: async () => {} },
          dispose: async () => {},
        };
      },
    },
    provider: {
      transform: async () => reg(),
      reload: async () => {},
    },
    session: {
      hook: async (
        name: string,
        cb: (input: any) => Promise<void> | void,
        opts?: { providerID?: string },
      ) => {
        const list = hooks.get(name) ?? [];
        list.push({ cb, opts });
        hooks.set(name, list);
        return reg();
      },
      synthetic: async () => ({}),
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (tool: any) => tools.set(tool.name, tool),
          list: () => [...tools.values()],
          get: (id: string) => tools.get(id),
          namespace: () => {},
          update: () => {},
          remove: (id: string) => tools.delete(id),
        });
        return reg();
      },
    },
    command: {
      transform: async () => reg(),
    },
  } as unknown as Plugin.Context;

  return {
    ctx,
    hooks,
    tools,
    getRpcStatus: async () => {
      assert.ok(rpcHandlers?.getStatus, "Expected rpc getStatus handler");
      return rpcHandlers!.getStatus({});
    },
  };
}

describe("v0.6.1 Phase 1C research protocol alignment", () => {
  it("enforces T0-T5 treatment presets and paired T1 vs T2 workload-equivalence hashing", async () => {
    // T0 cannot re-enable delegation, raise cap > 1, or enable adaptiveBatching
    const t0 = createTreatmentConfig("T0", {
      delegationEnabled: true,
      fixedGlobalConcurrencyCap: 8,
      adaptiveBatching: true,
    });
    assert.equal(t0.treatmentId, "T0");
    assert.equal(t0.assignedTreatment, "single_agent");
    assert.equal(t0.delegationEnabled, false);
    assert.equal(t0.fixedGlobalConcurrencyCap, 1);
    assert.equal(t0.adaptiveBatching, false);

    // T1 forces serialized flat_swarm with cap 1
    const t1 = createTreatmentConfig("T1", {
      fixedGlobalConcurrencyCap: 8,
      adaptiveBatching: true,
    });
    assert.equal(t1.treatmentId, "T1");
    assert.equal(t1.assignedTreatment, "flat_swarm");
    assert.equal(t1.delegationEnabled, true);
    assert.equal(t1.fixedGlobalConcurrencyCap, 1);
    assert.equal(t1.adaptiveBatching, false);

    // T2 validates A in {2, 4, 8}
    const t2Default = createTreatmentConfig("T2");
    assert.equal(t2Default.fixedGlobalConcurrencyCap, 8);
    const t2Cap4 = createTreatmentConfig("T2", { fixedGlobalConcurrencyCap: 4 });
    assert.equal(t2Cap4.fixedGlobalConcurrencyCap, 4);
    assert.throws(() => createTreatmentConfig("T2", { fixedGlobalConcurrencyCap: 3 }), /T2/);

    // T3/T4/T5 defaults
    const t3 = createTreatmentConfig("T3");
    assert.equal(t3.assignedTreatment, "hierarchical_delegation");
    assert.equal(t3.maxHierarchyDepth, 2);
    assert.equal(t3.fixedGlobalConcurrencyCap, 8);
    assert.equal(t3.adaptiveBatching, false);
    assert.equal(t3.requireVerification, true);
    assert.equal(t3.toolPermissions, "edit_isolated");
    assert.equal(t3.cacheControls?.prefixInheritance, true);

    const t4 = createTreatmentConfig("T4");
    assert.equal(t4.adaptiveBatching, true);

    const t5 = createTreatmentConfig("T5");
    assert.equal(t5.assignedTreatment, "hierarchical_delegation");
    assert.equal(t5.maxHierarchyDepth, 2);
    assert.equal(t5.cacheControls?.prefixInheritance, true);

    // Paired T1 vs T2 live mock run
    const mock = await startMockServer({ delayMs: 35 });
    try {
      const secretContext = "SECRET_SHARED_REPO_CONTEXT_DO_NOT_LEAK";
      const secretPrompt = "SECRET_WORKER_PROMPT_TEXT_DO_NOT_LEAK";
      const tasks = [
        { id: "w1", title: "Task 1", prompt: `${secretPrompt} 1` },
        { id: "w2", title: "Task 2", prompt: `${secretPrompt} 2` },
        { id: "w3", title: "Task 3", prompt: `${secretPrompt} 3` },
        { id: "w4", title: "Task 4", prompt: `${secretPrompt} 4` },
      ];
      const expectedHash = computeSubmittedWorkloadHash({ sharedContext: secretContext, tasks });

      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
      });

      const outT1 = await runner.run({
        experiment: createTreatmentConfig("T1", {
          experimentId: "exp_t1_pair",
          reasoningEffort: "medium",
        }),
        model: "model-alpha",
        sharedContext: secretContext,
        tasks,
      });
      const peakT1 = mock.getPeakActive();
      assert.equal(peakT1, 1, "T1 must enforce serialized peakActive === 1");
      assert.equal(outT1.receipt.treatmentId, "T1");
      assert.equal(outT1.receipt.submittedWorkloadHash, expectedHash);
      assert.equal(validateResearchReceipt(outT1.receipt).valid, true);

      mock.resetMetrics();

      const outT2 = await runner.run({
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_t2_pair",
          fixedGlobalConcurrencyCap: 4,
          reasoningEffort: "medium",
        }),
        model: "model-alpha",
        sharedContext: secretContext,
        tasks,
      });
      const peakT2 = mock.getPeakActive();
      assert.ok(peakT2 >= 2, `T2 must execute in parallel (got peakActive=${peakT2})`);
      assert.equal(outT2.receipt.treatmentId, "T2");
      assert.equal(outT2.receipt.submittedWorkloadHash, expectedHash);
      assert.equal(validateResearchReceipt(outT2.receipt).valid, true);

      const t1RunStart = outT1.events.find((e) => e.type === "run_start");
      const t2RunStart = outT2.events.find((e) => e.type === "run_start");
      assert.ok(t1RunStart, "T1 must emit run_start event");
      assert.ok(t2RunStart, "T2 must emit run_start event");
      assert.equal(t1RunStart.data.submittedWorkloadHash, expectedHash);
      assert.equal(t2RunStart.data.submittedWorkloadHash, expectedHash);
      assert.equal(t1RunStart.data.treatmentId, "T1");
      assert.equal(t2RunStart.data.treatmentId, "T2");

      // Strict ZDR: zero raw prompt/context text in receipts or JSONL events
      const serialized =
        JSON.stringify(outT1.receipt) +
        outT1.eventsJsonl +
        JSON.stringify(outT2.receipt) +
        outT2.eventsJsonl;
      assert.equal(serialized.includes(secretContext), false);
      assert.equal(serialized.includes(secretPrompt), false);
      for (const line of outT2.eventsJsonl.trim().split("\n")) {
        assert.equal(validateResearchEventLine(line).valid, true);
      }
    } finally {
      await mock.close();
    }
  });

  it("enforces strict reasoning_effort pinning and isolates titleHelperPolicy cap/suppress", async () => {
    // 1. Fail closed in createExperimentSnapshot when strictReasoningEffort is true and effort missing/invalid
    assert.throws(
      () =>
        createExperimentSnapshot({
          assignedTreatment: "flat_swarm",
          strictReasoningEffort: true,
        }),
      /strictReasoningEffort/,
    );
    assert.throws(
      () =>
        createExperimentSnapshot({
          assignedTreatment: "flat_swarm",
          strictReasoningEffort: true,
          reasoningEffort: "turbo" as any,
        }),
      /strictReasoningEffort/,
    );
    // Non-strict mode preserves v0.6.0 backward compatibility for non-standard effort strings
    const minimalSnap = createExperimentSnapshot({
      assignedTreatment: "flat_swarm",
      strictReasoningEffort: false,
      reasoningEffort: "minimal",
    });
    assert.equal(minimalSnap.reasoningEffort, "minimal");
    assert.equal(minimalSnap.config.reasoningEffort, "minimal");
    assert.ok(
      minimalSnap.initialFallbacks.some((f) => f.kind === "non_standard_reasoning_effort"),
      "Non-standard effort under non-strict mode should record a non-fatal fallback notice",
    );
    assert.throws(
      () =>
        createExperimentSnapshot({
          assignedTreatment: "flat_swarm",
          strictReasoningEffort: true,
          reasoningEffort: "minimal",
        }),
      /strictReasoningEffort/,
    );

    // 2. Fail closed in client dispatch when strictReasoningEffort is true without effort
    const mock = await startMockServer();
    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.baseUrl,
          autoLoad: false,
          experiment: {
            assignedTreatment: "flat_swarm",
            strictReasoningEffort: true,
            reasoningEffort: "high",
          },
        }),
      );
      await client.discoverModels();
      // Even if caller tries to pass a different effort, snapshot pin wins ("high")
      await client.runParallelSwarm({
        model: "model-alpha",
        effort: "low",
        tasks: [{ id: "w1", title: "Pin check", prompt: "hello" }],
      });
      assert.equal(mock.captured.length, 1);
      assert.equal(mock.captured[0].body.reasoning_effort, "high");

      // Check reasoningEffort logged in JSONL events via HeadlessExperimentRunner
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
      });
      const pinnedOut = await runner.run({
        experiment: {
          experimentId: "exp_effort_pin",
          assignedTreatment: "flat_swarm",
          strictReasoningEffort: true,
          reasoningEffort: "xhigh",
        },
        model: "model-alpha",
        effort: "low",
        tasks: [{ id: "e1", title: "Effort", prompt: "check effort" }],
      });
      const reqStart = pinnedOut.events.find((e) => e.type === "request.start");
      const reqComplete = pinnedOut.events.find((e) => e.type === "request.complete");
      assert.equal(reqStart?.data.reasoningEffort, "xhigh");
      assert.equal(reqComplete?.data.reasoningEffort, "xhigh");
      assert.equal(pinnedOut.receipt.measured.pluginHookAudit?.reasoningEffortSent, "xhigh");

      // 3. Plugin hooks: strict effort pinning + titleHelperPolicy="cap" isolation
      const capHost = createMockPluginContext(mock.baseUrl, {
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_title_cap",
          reasoningEffort: "high",
          strictReasoningEffort: true,
          titleHelperPolicy: "cap",
          titleHelperMaxTokens: 16,
        }),
      });
      const capPlugin = createCheepInfraPlugin();
      const capCleanup = await capPlugin.setup(capHost.ctx);
      try {
        const httpReqHook = capHost.hooks.get("http.request")![0];
        const httpResHook = capHost.hooks.get("http.response")![0];

        // Primary request gets reasoning_effort="high"
        const primaryReq = {
          sessionID: "ses_cap",
          kind: "primary",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          request: new Request(`${mock.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "model-alpha",
              reasoning_effort: "low",
              stream: true,
              messages: [{ role: "user", content: "solve task" }],
            }),
          }),
        };
        await httpReqHook.cb(primaryReq);
        const primaryBody = JSON.parse(await primaryReq.request.text()) as Record<string, unknown>;
        assert.equal(primaryBody.reasoning_effort, "high");

        // Primary response records 500 prompt / 50 completion
        const primaryRes = {
          sessionID: "ses_cap",
          kind: "primary",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          request: primaryReq.request,
          response: new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "done" } }],
              usage: { prompt_tokens: 500, completion_tokens: 50 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        };
        await httpResHook.cb(primaryRes);
        await primaryRes.response.text();

        // Title request under "cap" clamps max_tokens to 16 & isolates tokens from primary aggregates
        const titleReq = {
          sessionID: "ses_cap",
          kind: "title",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          request: new Request(`${mock.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "model-alpha",
              max_tokens: 256,
              max_completion_tokens: 256,
              messages: [{ role: "user", content: "generate title" }],
            }),
          }),
        };
        await httpReqHook.cb(titleReq);
        const titleBody = JSON.parse(await titleReq.request.text()) as Record<string, unknown>;
        assert.equal(titleBody.max_tokens, 16);
        assert.equal(titleBody.max_completion_tokens, 16);
        assert.equal(titleBody.reasoning_effort, "high");

        const titleRes = {
          sessionID: "ses_cap",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          // Deliberately omit `kind` on response to prove WeakMap preservation across Request rewrite!
          request: titleReq.request,
          response: new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "Title" } }],
              usage: { prompt_tokens: 900, completion_tokens: 16 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        };
        await httpResHook.cb(titleRes);
        await titleRes.response.text();

        const status = await capHost.getRpcStatus();
        assert.equal(status.telemetry.totalRequests, 1, "Title helper must not inflate primary requests");
        assert.equal(status.telemetry.promptTokens, 500, "Title helper must not pollute primary promptTokens");
        assert.equal(status.telemetry.completionTokens, 50, "Title helper must not pollute primary completionTokens");
        assert.equal(status.telemetry.backgroundTitleRequests, 1);
        assert.equal(status.telemetry.backgroundTitleTokens.promptTokens, 900);
        assert.equal(status.telemetry.backgroundTitleTokens.completionTokens, 16);
        assert.equal(status.pluginHookAudit.firstTurnPromptTokens, 500);
        assert.equal(status.pluginHookAudit.reasoningEffortSent, "high");
      } finally {
        await (capCleanup as () => Promise<void>)();
      }

      // 4. titleHelperPolicy="suppress" caps max_tokens to 1 and records fallback
      const supHost = createMockPluginContext(mock.baseUrl, {
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_title_suppress",
          reasoningEffort: "medium",
          titleHelperPolicy: "suppress",
        }),
      });
      const supPlugin = createCheepInfraPlugin();
      const supCleanup = await supPlugin.setup(supHost.ctx);
      try {
        const httpReqHook = supHost.hooks.get("http.request")![0];
        const titleReq = {
          sessionID: "ses_sup",
          kind: "title",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          request: new Request(`${mock.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "model-alpha",
              max_tokens: 128,
              messages: [{ role: "user", content: "title" }],
            }),
          }),
        };
        await httpReqHook.cb(titleReq);
        const body = JSON.parse(await titleReq.request.text()) as Record<string, unknown>;
        assert.equal(body.max_tokens, 1);
      } finally {
        await (supCleanup as () => Promise<void>)();
      }
    } finally {
      await mock.close();
    }
  });

  it("audits pluginHookAudit cleanly: T0 strips swarm tools/guidance while T1/T2/T3 inject them", async () => {
    const mock = await startMockServer();
    try {
      // T0 plugin check
      const t0Host = createMockPluginContext(mock.baseUrl, {
        experiment: createTreatmentConfig("T0", { experimentId: "exp_t0_audit" }),
      });
      const t0Plugin = createCheepInfraPlugin();
      const t0Cleanup = await t0Plugin.setup(t0Host.ctx);
      try {
        assert.equal(t0Host.tools.has("cheepinfra_swarm"), false, "T0 must strip cheepinfra_swarm");
        assert.equal(t0Host.tools.has("cheepinfra_models"), true);
        const ctxHook = t0Host.hooks.get("context")![0];
        const ctxInput = {
          sessionID: "ses_t0",
          model: { id: "model-alpha", providerID: "cheepinfra" },
          system: [] as Array<{ type: string; text: string; metadata?: Record<string, unknown> }>,
          messages: [],
          options: {},
        };
        await ctxHook.cb(ctxInput);
        assert.equal(ctxInput.system.length, 0, "T0 must not inject swarm system guidance");
        const status = await t0Host.getRpcStatus();
        assert.equal(status.pluginHookAudit.providerIdMatched, true);
        assert.equal(status.pluginHookAudit.systemGuidanceInjected, false);
        assert.equal(status.pluginHookAudit.delegationToolsStripped, true);
        assert.equal(status.pluginHookAudit.registeredTools.includes("cheepinfra_swarm"), false);
      } finally {
        await (t0Cleanup as () => Promise<void>)();
      }

      // T1 / T2 / T3 plugin checks
      for (const tid of ["T1", "T2", "T3"] as const) {
        const host = createMockPluginContext(mock.baseUrl, {
          experiment: createTreatmentConfig(tid, { experimentId: `exp_${tid}_audit` }),
        });
        const plugin = createCheepInfraPlugin();
        const cleanup = await plugin.setup(host.ctx);
        try {
          assert.equal(host.tools.has("cheepinfra_swarm"), true, `${tid} must register cheepinfra_swarm`);
          const ctxHook = host.hooks.get("context")![0];
          const ctxInput = {
            sessionID: `ses_${tid}`,
            model: { id: "model-alpha", providerID: "cheepinfra" },
            system: [] as Array<{ type: string; text: string; metadata?: Record<string, unknown> }>,
            messages: [],
            options: {},
          };
          await ctxHook.cb(ctxInput);
          assert.equal(ctxInput.system.length, 1, `${tid} must inject swarm system guidance`);
          const status = await host.getRpcStatus();
          assert.equal(status.pluginHookAudit.providerIdMatched, true);
          assert.equal(status.pluginHookAudit.systemGuidanceInjected, true);
          assert.equal(status.pluginHookAudit.delegationToolsStripped, false);
          assert.equal(status.pluginHookAudit.registeredTools.includes("cheepinfra_swarm"), true);
        } finally {
          await (cleanup as () => Promise<void>)();
        }
      }

      // Headless T0 vs T2 audit verification — honest zero fabricated plugin hook activations
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
      });
      const hT0 = await runner.run({
        experiment: createTreatmentConfig("T0", { experimentId: "exp_ht0" }),
        model: "model-alpha",
        tasks: [{ id: "s1", title: "Solo", prompt: "solo" }],
      });
      assert.equal(hT0.receipt.measured.pluginHookAudit?.providerIdMatched, false);
      assert.equal(hT0.receipt.measured.pluginHookAudit?.systemGuidanceInjected, false);
      assert.equal(hT0.receipt.measured.pluginHookAudit?.delegationToolsStripped, true);
      assert.deepEqual(hT0.receipt.measured.pluginHookAudit?.registeredTools, []);

      const hT2 = await runner.run({
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_ht2",
          fixedGlobalConcurrencyCap: 2,
        }),
        model: "model-alpha",
        tasks: [
          { id: "p1", title: "P1", prompt: "one" },
          { id: "p2", title: "P2", prompt: "two" },
        ],
      });
      assert.equal(hT2.receipt.measured.pluginHookAudit?.providerIdMatched, false);
      assert.equal(hT2.receipt.measured.pluginHookAudit?.systemGuidanceInjected, false);
      assert.equal(hT2.receipt.measured.pluginHookAudit?.delegationToolsStripped, false);
      assert.deepEqual(hT2.receipt.measured.pluginHookAudit?.registeredTools, []);
      assert.equal(hT2.receipt.measured.pluginHookAudit?.firstTurnPromptTokens, 400);
    } finally {
      await mock.close();
    }
  });

  it("computes tokenized_lcp_page_aligned ceiling and separates the 4 prefix-efficiency metrics", async () => {
    const ceiling = computeGeneralizedPrefixCeiling({
      workerPromptTokens: [500, 500, 500, 500],
      workerCachedTokens: [0, 310, 310, 310],
      lcpTokens: 310,
      pageSizeTokens: 128,
      slidingWindowTokens: 2048,
      measuredAlignedTokens: [128, 128, 128, 128], // lcpTokens must take precedence
    });
    assert.equal(ceiling.sharedPrefixProvenance, "tokenized_lcp_page_aligned");
    assert.equal(ceiling.lcpTokens, 310);
    assert.equal(ceiling.pageSizeTokens, 128);
    assert.equal(ceiling.slidingWindowTokens, 2048);
    assert.equal(ceiling.alignedReusableTokens, 256);
    assert.equal(ceiling.unalignedTailTokens, 54);
    assert.equal(ceiling.sharedPrefixTokens, 256);

    // Header/stream meta parsers
    const parsedHdr = parseSwarmResponseHeaders({
      "x-cheepinfra-kv-shared-pages": "14",
      "x-cheepinfra-accelerator-occupancy": "0.625",
      "x-cheepinfra-fanout-budget": "6",
    });
    assert.equal(parsedHdr.physicalKvSharedPages, 14);
    assert.equal(parsedHdr.acceleratorWideOccupancy, 0.625);
    assert.equal(parsedHdr.fanoutBudget, 6);

    const parsedMeta = parseCheepInfraStreamMeta({
      physical_kv_shared_pages: 18,
      accelerator_wide_occupancy: 0.75,
      fanout_budget: 4,
    });
    assert.equal(parsedMeta?.physicalKvSharedPages, 18);
    assert.equal(parsedMeta?.acceleratorWideOccupancy, 0.75);
    assert.equal(parsedMeta?.fanoutBudget, 4);

    // Without backend COW page telemetry: physicalKvSharedPages is null + unavailable reason
    const mockAbsent = await startMockServer({
      promptTokens: 500,
      cachedTokens: 310,
      completionTokens: 20,
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mockAbsent.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_prefix_absent",
          fixedGlobalConcurrencyCap: 4,
          lcpTokens: 310,
          pageSizeTokens: 128,
          slidingWindowTokens: 2048,
        }),
        model: "model-alpha",
        sharedContext: "shared prefix",
        tasks: [
          { id: "w1", title: "W1", prompt: "a" },
          { id: "w2", title: "W2", prompt: "b" },
          { id: "w3", title: "W3", prompt: "c" },
          { id: "w4", title: "W4", prompt: "d" },
        ],
      });
      // logicalCachedTokens = 4 * 310 = 1240
      assert.equal(out.receipt.measured.prefixEfficiency.logicalCachedTokens, 1240);
      assert.equal(out.receipt.measured.prefixEfficiency.physicalKvSharedPages, null);
      assert.ok(
        out.receipt.unavailable.some(
          (u) =>
            u.metric === "physicalKvSharedPages" &&
            u.reason === "backend_cow_page_telemetry_absent",
        ),
      );
      // avoidedPrefillTokens MUST use alignedReusableTokens (256), NOT raw lcpTokens (310): (4-1)*256 = 768
      assert.equal(out.receipt.derived.prefixEfficiency.avoidedPrefillTokens, 768);
      assert.ok((out.receipt.derived.effectivePromptTokPerSec ?? 0) > (out.receipt.derived.physicalPrefillTokPerSec ?? 0));
      assert.equal(
        out.receipt.derived.prefixEfficiency.effectivePromptTokPerSec,
        out.receipt.derived.effectivePromptTokPerSec,
      );
      assert.equal(
        out.receipt.derived.prefixEfficiency.physicalPrefillTokPerSec,
        out.receipt.derived.physicalPrefillTokPerSec,
      );
      assert.equal(validateResearchReceipt(out.receipt).valid, true);
    } finally {
      await mockAbsent.close();
    }

    // With backend COW page telemetry + acceleratorWideOccupancy + fanoutBudget
    const mockPresent = await startMockServer({
      promptTokens: 500,
      cachedTokens: 256,
      kvSharedPages: 2,
      acceleratorWideOccupancy: 0.75,
      fanoutBudget: 3,
      recommendedBatch: 2, // Must NOT shrink fixed cap when adaptiveBatching=false
      delayMs: 25,
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mockPresent.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: createTreatmentConfig("T2", {
          experimentId: "exp_prefix_present",
          fixedGlobalConcurrencyCap: 4,
          lcpTokens: 256,
        }),
        model: "model-alpha",
        sharedContext: "shared prefix",
        tasks: [
          { id: "w1", title: "W1", prompt: "a" },
          { id: "w2", title: "W2", prompt: "b" },
          { id: "w3", title: "W3", prompt: "c" },
          { id: "w4", title: "W4", prompt: "d" },
        ],
      });
      assert.equal(out.receipt.measured.prefixEfficiency.physicalKvSharedPages, 8);
      assert.equal(out.receipt.unavailable.some((u) => u.metric === "physicalKvSharedPages"), false);
      assert.equal(out.receipt.measured.acceleratorWideOccupancy, 0.75);
      assert.equal(out.receipt.unavailable.some((u) => u.metric === "acceleratorWideOccupancy"), false);
      assert.equal(out.receipt.measured.lastFanoutBudget, 3);
      assert.equal(mockPresent.getPeakActive(), 4, "Passive fanoutBudget must not alter fixed cap");
      assert.equal(validateResearchReceipt(out.receipt).valid, true);
    } finally {
      await mockPresent.close();
    }
  });

  it("tracks parentSuspensionMode and detects parent-child concurrent lease overlap", async () => {
    const mock = await startMockServer({ delayMs: 20, verifierPass: true });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: createTreatmentConfig("T3", {
          experimentId: "exp_t3_suspend",
          toolPermissions: "read_only",
          requireVerification: true,
        }),
        model: "model-alpha",
        sharedContext: "hierarchy root",
        branches: [
          {
            id: "b1",
            title: "Branch 1",
            tasks: [
              { id: "b1_w1", title: "W1", prompt: "work 1" },
              { id: "b1_w2", title: "W2", prompt: "work 2" },
            ],
          },
          {
            id: "b2",
            title: "Branch 2",
            tasks: [{ id: "b2_w1", title: "W3", prompt: "work 3" }],
          },
        ],
      });
      assert.equal(out.receipt.parentSuspensionMode, "headless_zero_lease");
      assert.equal(out.receipt.measured.parentChildConcurrentLeaseOverlapMs, 0);
      assert.equal(validateResearchReceipt(out.receipt).valid, true);
    } finally {
      await mock.close();
    }

    // Positive detector test: overlapping parent (depth 0) + child (depth 1, same rootSessionId) leases
    const budget = new GlobalConcurrencyBudget(4);
    const recorder = new ResearchTelemetryRecorder({ experimentId: "exp_overlap_pos" });
    const unsub = budget.subscribe((evt) => recorder.recordBudgetTransition(evt));
    try {
      const snap = createExperimentSnapshot({
        experimentId: "exp_overlap_pos",
        assignedTreatment: "hierarchical_delegation",
      });
      recorder.startExperiment(snap, { parentSuspensionMode: "native_stream_end_release" });

      const parentLease = await budget.acquire({
        role: "coordinator",
        agentId: "parent_0",
        rootSessionId: "root_overlap",
        depth: 0,
      });
      const childLease = await budget.acquire({
        role: "worker",
        agentId: "child_1",
        parentAgentId: "parent_0",
        rootSessionId: "root_overlap",
        depth: 1,
      });
      await new Promise((r) => setTimeout(r, 45));
      childLease.release("completed");
      parentLease.release("completed");

      recorder.endExperiment();
      const receipt = recorder.buildReceipt({ budgetSnapshot: budget.snapshot() });
      assert.equal(receipt.parentSuspensionMode, "native_stream_end_release");
      assert.ok(
        receipt.measured.parentChildConcurrentLeaseOverlapMs >= 20,
        `Expected positive overlap >= 20ms, got ${receipt.measured.parentChildConcurrentLeaseOverlapMs}`,
      );
      assert.equal(validateResearchReceipt(receipt).valid, true);
    } finally {
      unsub();
      budget.reset();
    }
  });

  it("runs equal-capacity 2x4 and 4x2 multiplex cohorts via SDK and CLI with strict tenant/secret isolation", async () => {
    assert.deepEqual(parseEqualCapacityArm("2x4"), { customerCount: 2, agentsPerCustomer: 4 });
    assert.deepEqual(parseEqualCapacityArm("4x2"), { customerCount: 4, agentsPerCustomer: 2 });
    assert.throws(() => parseEqualCapacityArm("3x3"), /equalCapacityArm/);

    const mock = await startMockServer({ delayMs: 25, fanoutBudget: 5 });
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-multiplex-"));
    try {
      const secretA = "sk-test-tenant-alpha-99999";
      const secretB = "sk-test-tenant-beta-88888";
      const env = {
        CHEEPINFRA_KEY_A: secretA,
        CHEEPINFRA_KEY_B: secretB,
      };

      // 2x4 via SDK
      const out2x4 = await runEqualCapacityMultiplex({
        cohortId: "cohort_2x4",
        equalCapacityArm: "2x4",
        baseConfig: { baseUrl: mock.baseUrl, autoLoad: false },
        env,
        customers: [
          { tenantId: "tenant_a", apiKeyEnv: "CHEEPINFRA_KEY_A" },
          { tenantId: "tenant_b", apiKeyEnv: "CHEEPINFRA_KEY_B" },
        ],
        baseSpec: {
          experiment: createTreatmentConfig("T2", {
            experimentId: "exp_mux",
            fixedGlobalConcurrencyCap: 4,
            reasoningEffort: "medium",
          }),
          model: "model-alpha",
          sharedContext: "shared mux context",
          tasks: [
            { id: "m1", title: "M1", prompt: "mux 1" },
            { id: "m2", title: "M2", prompt: "mux 2" },
            { id: "m3", title: "M3", prompt: "mux 3" },
            { id: "m4", title: "M4", prompt: "mux 4" },
          ],
        },
      });
      assert.equal(out2x4.customerCount, 2);
      assert.equal(out2x4.agentsPerCustomer, 4);
      assert.equal(out2x4.customers.length, 2);
      const tenants2x4 = new Set(out2x4.customers.map((c) => c.configSnapshot.config.tenantId));
      assert.equal(tenants2x4.size, 2);

      for (let i = 0; i < out2x4.customers.length; i += 1) {
        const cust = out2x4.customers[i];
        assert.equal(cust.receipt.cohortId, "cohort_2x4");
        assert.equal(cust.receipt.equalCapacityArm, "2x4");
        assert.equal(cust.receipt.customerCount, 2);
        assert.equal(cust.receipt.agentsPerCustomer, 4);
        assert.equal(cust.receipt.customerIndex, i + 1);
        assert.equal(cust.receipt.concurrencyBudgetScope, "plugin_instance_only");
        assert.equal(cust.receipt.measured.acceleratorWideOccupancy, null);
        assert.ok(
          cust.receipt.unavailable.some(
            (u) => u.metric === "acceleratorWideOccupancy" && u.reason === "not_reported_by_backend",
          ),
        );
        assert.equal(cust.receipt.measured.lastFanoutBudget, 5);
        assert.equal(validateResearchReceipt(cust.receipt).valid, true);

        for (const evt of cust.events) {
          assert.equal(evt.data.cohortId, "cohort_2x4");
          assert.equal(evt.data.equalCapacityArm, "2x4");
          assert.equal(evt.data.customerCount, 2);
          assert.equal(evt.data.agentsPerCustomer, 4);
          assert.equal(evt.data.customerIndex, i + 1);
        }

        // Zero secret leakage
        const dump = JSON.stringify(cust.receipt) + cust.eventsJsonl + JSON.stringify(cust.configSnapshot);
        assert.equal(dump.includes(secretA), false);
        assert.equal(dump.includes(secretB), false);
      }

      // Duplicate tenantId must throw
      await assert.rejects(
        () =>
          runEqualCapacityMultiplex({
            cohortId: "cohort_dup",
            equalCapacityArm: "2x4",
            baseConfig: { baseUrl: mock.baseUrl, autoLoad: false },
            customers: [{ tenantId: "same" }, { tenantId: "same" }],
            baseSpec: {
              experiment: createTreatmentConfig("T2", { fixedGlobalConcurrencyCap: 4 }),
              model: "model-alpha",
              tasks: [{ id: "d1", title: "D1", prompt: "dup" }],
            },
          }),
        /Duplicate tenantId/,
      );

      // 4x2 via CLI `experiment multiplex --spec <file> --out-dir <dir> --api-key-env CUSTOM_KEY`
      mock.resetMetrics();
      const customSecret = "sk-test-custom-env-token-77777";
      const specPath = path.join(tmpDir, "mux-4x2.json");
      const outDir = path.join(tmpDir, "out-4x2");
      await writeFile(
        specPath,
        JSON.stringify({
          cohortId: "cohort_4x2_cli",
          equalCapacityArm: "4x2",
          baseConfig: { autoLoad: false },
          baseSpec: {
            experiment: createTreatmentConfig("T2", {
              experimentId: "cli_mux",
              fixedGlobalConcurrencyCap: 2,
              reasoningEffort: "low",
            }),
            model: "model-alpha",
            tasks: [
              { id: "c1", title: "C1", prompt: "cli 1" },
              { id: "c2", title: "C2", prompt: "cli 2" },
            ],
          },
        }),
        "utf8",
      );

      let stdout = "";
      let stderr = "";
      const code = await runCli(
        [
          "experiment",
          "multiplex",
          "--spec",
          specPath,
          "--out-dir",
          outDir,
          "--base-url",
          mock.baseUrl,
          "--api-key-env",
          "CUSTOM_KEY",
        ],
        {
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
          env: { CUSTOM_KEY: customSecret },
        },
      );
      assert.equal(code, 0, `CLI multiplex failed: ${stderr}`);
      assert.ok(
        mock.captured.length >= 8 &&
          mock.captured.every((req) => req.headers.authorization === `Bearer ${customSecret}`),
        "Every CLI multiplex request must forward Authorization header from --api-key-env CUSTOM_KEY",
      );
      const cliSummary = JSON.parse(stdout) as {
        cohortId: string;
        equalCapacityArm: string;
        customerCount: number;
        agentsPerCustomer: number;
        concurrencyBudgetScope: string;
        exported: { manifestPath: string; customers: Array<{ receiptPath: string; eventsPath: string }> };
      };
      assert.equal(cliSummary.cohortId, "cohort_4x2_cli");
      assert.equal(cliSummary.equalCapacityArm, "4x2");
      assert.equal(cliSummary.customerCount, 4);
      assert.equal(cliSummary.agentsPerCustomer, 2);
      assert.equal(cliSummary.concurrencyBudgetScope, "plugin_instance_only");

      const manifestRaw = await readFile(cliSummary.exported.manifestPath, "utf8");
      assert.equal(manifestRaw.includes(customSecret), false, "Cohort manifest must never contain API keys");
      for (const custExp of cliSummary.exported.customers) {
        const rcRaw = await readFile(custExp.receiptPath, "utf8");
        const evRaw = await readFile(custExp.eventsPath, "utf8");
        assert.equal(rcRaw.includes(customSecret), false, "Customer receipt must never contain API keys");
        assert.equal(evRaw.includes(customSecret), false, "Customer events must never contain API keys");
      }
      const manifest = JSON.parse(manifestRaw) as { customers: Array<{ tenantId: string }> };
      assert.equal(manifest.customers.length, 4);
      assert.equal(new Set(manifest.customers.map((c) => c.tenantId)).size, 4);

      // Pre-launch validation: missing experiment or invalid customer config fails BEFORE any HTTP call
      mock.resetMetrics();
      await assert.rejects(
        () =>
          runEqualCapacityMultiplex({
            cohortId: "cohort_missing_exp",
            equalCapacityArm: "2x4",
            baseConfig: { baseUrl: mock.baseUrl, autoLoad: false },
            baseSpec: {
              model: "model-alpha",
              tasks: [{ id: "m1", title: "M1", prompt: "x" }],
            } as any,
          }),
        /missing a valid `experiment` object/,
      );
      assert.equal(mock.captured.length, 0, "Missing experiment must send zero HTTP requests");

      await assert.rejects(
        () =>
          runEqualCapacityMultiplex({
            cohortId: "cohort_invalid_c2",
            equalCapacityArm: "2x4",
            baseConfig: { baseUrl: mock.baseUrl, autoLoad: false },
            customers: [
              { tenantId: "good_c1" },
              {
                tenantId: "bad_c2",
                experiment: { strictReasoningEffort: true, reasoningEffort: undefined },
              },
            ],
            baseSpec: {
              experiment: createTreatmentConfig("T2", {
                fixedGlobalConcurrencyCap: 4,
                reasoningEffort: "medium",
              }),
              model: "model-alpha",
              tasks: [{ id: "m1", title: "M1", prompt: "x" }],
            },
          }),
        /strictReasoningEffort/,
      );
      assert.equal(mock.captured.length, 0, "Invalid customer #2 must abort BEFORE launching customer #1");

      // CLI missing experiment error
      const badSpecPath = path.join(tmpDir, "bad-mux.json");
      await writeFile(
        badSpecPath,
        JSON.stringify({
          equalCapacityArm: "2x4",
          baseSpec: { model: "model-alpha", tasks: [{ id: "x", title: "X", prompt: "x" }] },
        }),
        "utf8",
      );
      let badStderr = "";
      const badCode = await runCli(["experiment", "multiplex", "--spec", badSpecPath], {
        stdout: () => {},
        stderr: (t) => {
          badStderr += t;
        },
        env: {},
      });
      assert.equal(badCode, 1);
      assert.match(badStderr, /experiment/);
    } finally {
      await mock.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
