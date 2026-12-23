import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  CheepInfraClient,
  buildEightWorkerPlan,
  buildResearchGatherPlan,
  buildWorkerPoliciesFromTasks,
  checkWorkerToolPermission,
  createExperimentSnapshot,
  createHeadlessExperimentRunner,
  resolveConfig,
  revertUnauthorizedFiles,
  runContextAcquisitionPipeline,
  validateResearchEventLine,
  validateResearchReceipt,
  type ChatToolDefinition,
} from "../core/index.js";

const execFileAsync = promisify(execFile);

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: async () => {
          server.closeAllConnections?.();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const ch of req) {
    chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

const READ_WRITE_TOOLS: ChatToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "write_file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
];

describe("context-acquisition pipeline & ownership guardrails (v0.7.0-rc1)", () => {
  it("runSwarmWaves rejects >1 scoped_source writer by default and allows explicit allowMultiImplementer", async () => {
    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "m1", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] } } }],
          }),
        );
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      await readJsonBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.baseUrl, autoLoad: false }));
      await client.discoverModels({ force: true });

      const multiPlan = buildEightWorkerPlan({
        taskId: "M1",
        taskTitle: "Multi-impl test",
        srcFiles: ["a.ts", "b.ts"],
      });

      await assert.rejects(
        () =>
          client.runSwarmWaves({
            model: "m1",
            tasks: [...multiPlan.tasks],
            tools: READ_WRITE_TOOLS,
            executeTool: async () => "ok",
            workerPolicies: multiPlan.policies,
          }),
        /Single-implementer guardrail violation/,
      );

      const allowedRes = await client.runSwarmWaves({
        model: "m1",
        tasks: [...multiPlan.tasks],
        tools: READ_WRITE_TOOLS,
        executeTool: async () => "ok",
        workerPolicies: multiPlan.policies,
        allowMultiImplementer: true,
      });
      assert.equal(allowedRes.results.length, 8);
      assert.ok(allowedRes.results.every((r) => r.status === "ok"));
    } finally {
      await mock.close();
    }
  });

  it("blocks forbidden tool writes at dispatch and catches unauthorized dirty files post-turn", async () => {
    let executedWriteTool = false;
    let seq = 0;

    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
      const id = ++seq;
      const isSourceDiscovery = JSON.stringify(body.messages ?? []).includes("Source Discovery");
      res.writeHead(200, { "content-type": "application/json" });
      if (!hasTool) {
        res.end(
          JSON.stringify({
            id: `c_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `tc_${id}`,
                      type: "function",
                      function: {
                        name: isSourceDiscovery ? "write_file" : "read_file",
                        arguments: JSON.stringify(
                          isSourceDiscovery
                            ? { path: "src/secret.ts", content: "hacked" }
                            : { path: "src/index.ts" },
                        ),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 10 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: `c_${id}`,
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 60, completion_tokens: 10 },
        }),
      );
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.baseUrl, autoLoad: false }));
      await client.discoverModels({ force: true });
      const plan = buildResearchGatherPlan({
        taskId: "RO",
        taskTitle: "Check read-only isolation",
        workerCount: 2,
      });

      const res = await client.runSwarmWaves({
        model: "m1",
        tasks: [...plan.tasks],
        tools: READ_WRITE_TOOLS,
        workerPolicies: plan.policies,
        maxTurns: 3,
        executeTool: async (ctx) => {
          if (ctx.toolCall.function.name === "write_file") {
            executedWriteTool = true;
          }
          return "read-ok";
        },
        // Simulate dependency_tracer bypassing tools and dirtying a file
        checkDirtyFiles: async (workerId) =>
          workerId.includes("dependency_tracer") ? ["src/mutated_outside_tool.ts"] : [],
      });

      assert.equal(executedWriteTool, false, "Read-only worker must NEVER invoke write_file executor");
      const sd = res.results.find((r) => r.id.includes("source_discovery"))!;
      const toolMsg = sd.messages.find((m) => m.role === "tool");
      assert.ok(toolMsg?.content?.includes("read_only"), "Expected fail-closed read_only JSON error");

      const dt = res.results.find((r) => r.id.includes("dependency_tracer"))!;
      assert.equal(dt.status, "error");
      assert.match(dt.error ?? "", /ownership_violation/);
    } finally {
      await mock.close();
    }
  });

  it("defaults serialized runs to worker_sequential unless turn_interleaved is explicitly requested", async () => {
    const order: string[] = [];
    let seq = 0;

    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m1", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const userText = body.messages?.find((m) => m.role === "user")?.content ?? "";
      const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
      const label = userText.includes("W1") ? "W1" : "W2";
      order.push(`${label}:${hasTool ? "t2" : "t1"}`);
      const id = ++seq;
      res.writeHead(200, { "content-type": "application/json" });
      if (!hasTool) {
        res.end(
          JSON.stringify({
            id: `c_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: `tc_${id}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ id: `c_${id}`, choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 30, completion_tokens: 5 } }));
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.baseUrl, autoLoad: false, globalMaxActiveSequences: 1 }));
      client.setExperimentSnapshot(
        createExperimentSnapshot({
          experimentId: "exp_seq_default",
          assignedTreatment: "flat_swarm",
          fixedGlobalConcurrencyCap: 1,
          adaptiveBatching: false,
        }),
      );
      await client.discoverModels({ force: true });

      await client.runSwarmWaves({
        model: "m1",
        tasks: [
          { id: "w1", title: "W1", prompt: "W1 task" },
          { id: "w2", title: "W2", prompt: "W2 task" },
        ],
        tools: READ_WRITE_TOOLS,
        executeTool: async () => "ok",
        maxTurns: 3,
      });
      assert.deepEqual(order, ["W1:t1", "W1:t2", "W2:t1", "W2:t2"]);
    } finally {
      await mock.close();
    }
  });

  it("T1 (research_gather): runs 4 read-only workers concurrently with 0 warm calls and complete ZDR telemetry", async () => {
    let warmCalls = 0;
    let peakResearchInflight = 0;
    let currentInflight = 0;
    let seq = 0;

    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m1",
                status: "ready",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                  prefix_cache: { supports_single_flight: true, supports_prefix_warm: true, max_pin_ttl_s: 120 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (url.includes("/prefix/warm")) {
        warmCalls += 1;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const allText = JSON.stringify(body.messages ?? []);
      const isMain = allText.includes("[evidence | role=");
      const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
      const id = ++seq;

      if (!isMain) {
        currentInflight += 1;
        if (currentInflight > peakResearchInflight) peakResearchInflight = currentInflight;
        await new Promise((r) => setTimeout(r, 40));
        currentInflight = Math.max(0, currentInflight - 1);
      }

      res.writeHead(200, { "content-type": "application/json", "x-request-id": `t1_${id}` });
      if (isMain && !hasTool) {
        res.end(
          JSON.stringify({
            id: `cmpl_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `tc_${id}`,
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "src/app.ts", content: "export const ok = true;\n" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 800, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 0 } },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: `cmpl_${id}`,
          choices: [{ message: { role: "assistant", content: `SECRET_BRIEF_MARKER_${id} ` + "finding ".repeat(90) } }],
          usage: { prompt_tokens: isMain ? 850 : 200, completion_tokens: 50, prompt_tokens_details: { cached_tokens: isMain ? 800 : 100 } },
        }),
      );
    });

    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false, globalMaxActiveSequences: 4 },
        executeTool: async (ctx) =>
          ctx.toolCall.function.name === "write_file" ? "OK: wrote file" : "read-data",
      });

      const out = await runner.run({
        experiment: {
          experimentId: "exp_t1_gather",
          assignedTreatment: "flat_swarm",
          orchestrationMode: "research_gather",
          researchGatherWorkers: 4,
          reasoningEffort: "medium",
          strictReasoningEffort: true,
        },
        model: "m1",
        sharedContext: "SHARED_SUPER_SECRET_SYSTEM_PREFIX",
        tasks: [{ id: "task1", title: "Fix parser", prompt: "Fix SUPER_SECRET_PROMPT_TEXT" }],
        tools: READ_WRITE_TOOLS,
        maxTurns: 4,
      });

      assert.equal(warmCalls, 0, "T1 research_gather must make 0 /v1/prefix/warm calls");
      assert.equal(peakResearchInflight, 4, "All 4 read-only workers should run concurrently");
      assert.equal(out.completedCount, 5);
      assert.equal(out.failedCount, 0);
      assert.equal(out.receipt.orchestrationMode, "research_gather");

      const ca = out.receipt.measured.contextAcquisition;
      assert.ok(ca, "contextAcquisition telemetry must be recorded");
      assert.equal(ca.orchestrationMode, "research_gather");
      assert.equal(ca.researchWorkerCount, 4);
      assert.equal(ca.prefillWarmCount, 0);
      assert.ok(ca.evidenceBytesTotal > 0);
      assert.ok(ca.researchPhaseMs >= 0);
      assert.equal(ca.workerCompletionTimestampsMs.length, 4);
      assert.ok(typeof ca.timeToFirstEditMs === "number" && ca.timeToFirstEditMs >= 0);
      assert.equal(ca.tokensByPhase.prefill_warm.promptTokens, 0);
      assert.equal(ca.tokensByPhase.research.promptTokens, 800);
      assert.equal(ca.tokensByPhase.implementation.promptTokens, 1650);

      // Strict receipt + ZDR event validation
      const rc = validateResearchReceipt(out.receipt);
      assert.equal(rc.valid, true, rc.errors.join("; "));
      for (const line of out.eventsJsonl.trim().split("\n")) {
        const lc = validateResearchEventLine(line);
        assert.equal(lc.valid, true, lc.errors.join("; "));
        assert.equal(line.includes("SECRET_BRIEF_MARKER"), false, "Brief text must never leak into JSONL events");
        assert.equal(line.includes("SUPER_SECRET_PROMPT_TEXT"), false, "Prompt text must never leak into JSONL events");
      }
      assert.equal(
        JSON.stringify(out.receipt).includes("SECRET_BRIEF_MARKER"),
        false,
        "Brief text must never leak into receipt",
      );
    } finally {
      await mock.close();
    }
  });

  it("T2 (research_gather_prefill): overlaps & coalesces incremental warms with byte-for-byte prefix equality", async () => {
    const warmBodies: Array<{
      body: {
        messages: Array<{ role: string; content: string | null }>;
        tools?: unknown[];
        prompt_cache_key: string;
        pin_ttl_s?: number;
      };
      headers: http.IncomingHttpHeaders;
    }> = [];
    let mainTurn1Body: {
      messages: Array<{ role: string; content: string | null }>;
      tools?: unknown[];
      prompt_cache_key: string;
    } | null = null;
    let mainTurn1Headers: http.IncomingHttpHeaders | null = null;
    let seq = 0;

    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m2",
                status: "ready",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                  prefix_cache: { supports_single_flight: true, supports_prefix_warm: true, max_pin_ttl_s: 120 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (url.includes("/prefix/warm")) {
        const body = await readJsonBody<{
          messages: Array<{ role: string; content: string | null }>;
          tools?: unknown[];
          prompt_cache_key: string;
          pin_ttl_s?: number;
        }>(req);
        warmBodies.push({ body, headers: req.headers });
        const warmIdx = warmBodies.length;
        // Hold warm #1 for 110ms so workers 2 and 3 finish during it and coalesce!
        await new Promise((r) => setTimeout(r, warmIdx === 1 ? 110 : 20));
        res.writeHead(200, {
          "content-type": "application/json",
          "x-cheepinfra-affinity-token": `aff_warm_${warmIdx}`,
          "x-cheepinfra-cache-status": warmIdx === 1 ? "miss" : "partial",
        });
        res.end(
          JSON.stringify({
            ok: true,
            affinity_token: `aff_warm_${warmIdx}`,
            prompt_tokens: body.messages.length * 250,
            page_aligned_tokens: body.messages.length * 240,
            pin_ttl_s: 60,
          }),
        );
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }

      const body = await readJsonBody<{
        messages: Array<{ role: string; content: string | null }>;
        tools?: unknown[];
        prompt_cache_key: string;
      }>(req);
      const allText = JSON.stringify(body.messages);
      const isMain = allText.includes("[evidence | role=");
      const hasTool = Boolean(body.messages.some((m) => m.role === "tool"));
      const id = ++seq;

      if (!isMain) {
        // Stagger research worker completions: 10ms, 40ms, 60ms, 220ms
        const delayMs = allText.includes("Source Discovery")
          ? 10
          : allText.includes("Dependency")
            ? 40
            : allText.includes("Test & Regression")
              ? 60
              : 220;
        await new Promise((r) => setTimeout(r, delayMs));
        res.writeHead(200, { "content-type": "application/json", "x-request-id": `t2_r_${id}` });
        res.end(
          JSON.stringify({
            id: `cmpl_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: `SECRET_T2_BRIEF_${id} ` + "evidence_detail ".repeat(80),
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 150 } },
          }),
        );
        return;
      }

      if (!hasTool && !mainTurn1Body) {
        mainTurn1Body = body;
        mainTurn1Headers = req.headers;
        res.writeHead(200, { "content-type": "application/json", "x-request-id": `t2_m1` });
        res.end(
          JSON.stringify({
            id: `cmpl_m1`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_edit_1",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "src/feature.ts", content: "export const v = 2;\n" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 1200, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 1080 } },
          }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json", "x-request-id": `t2_m2` });
      res.end(
        JSON.stringify({
          id: `cmpl_m2`,
          choices: [{ message: { role: "assistant", content: "Implemented and verified." } }],
          usage: { prompt_tokens: 1250, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 1200 } },
        }),
      );
    });

    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false, globalMaxActiveSequences: 4 },
        executeTool: async () => "OK: wrote src/feature.ts",
      });

      const out = await runner.run({
        experiment: {
          experimentId: "exp_t2_prefill",
          assignedTreatment: "flat_swarm",
          orchestrationMode: "research_gather_prefill",
          researchGatherWorkers: 4,
          prefillMinNewTokens: 128,
          reasoningEffort: "medium",
          strictReasoningEffort: true,
        },
        model: "m2",
        sharedContext: "CANONICAL_SHARED_PREFIX_FOR_T2",
        mainSystemPrompt: "MAIN_SOLO_SYSTEM_PROMPT",
        tasks: [{ id: "t2", title: "Implement feature", prompt: "Implement SUPER_SECRET_T2_TASK" }],
        // Deliberately unsorted tools to prove warm & main share exact canonicalized order!
        tools: READ_WRITE_TOOLS,
        maxTurns: 4,
      });

      const capturedMain = mainTurn1Body as {
        messages: Array<{ role: string; content: string | null }>;
        tools?: unknown[];
        prompt_cache_key: string;
      } | null;
      const capturedHeaders = mainTurn1Headers as http.IncomingHttpHeaders | null;
      assert.ok(warmBodies.length >= 2, `Expected >= 2 incremental warm calls, got ${warmBodies.length}`);
      assert.ok(capturedMain !== null, "Main implementation turn 1 request must be captured");
      assert.ok(capturedHeaders !== null);

      const lastWarm = warmBodies[warmBodies.length - 1];
      // Byte-for-byte prefix equality check (messages + tools + prompt_cache_key + affinity token)!
      assert.equal(
        JSON.stringify(capturedMain.messages.slice(0, lastWarm.body.messages.length)),
        JSON.stringify(lastWarm.body.messages),
        "Main turn 1 leading messages MUST be byte-for-byte identical to the last completed warm",
      );
      assert.equal(
        JSON.stringify(capturedMain.tools),
        JSON.stringify(lastWarm.body.tools),
        "Main turn 1 tools[] MUST be byte-for-byte identical to the last completed warm",
      );
      assert.equal(capturedMain.prompt_cache_key, lastWarm.body.prompt_cache_key);
      assert.equal(
        capturedHeaders["x-cheepinfra-affinity-token"],
        `aff_warm_${warmBodies.length}`,
      );
      assert.equal(
        capturedHeaders["x-cheepinfra-prefix-hash"],
        lastWarm.headers["x-cheepinfra-prefix-hash"],
        "Main turn 1 x-cheepinfra-prefix-hash MUST match the final /v1/prefix/warm call",
      );
      assert.equal(
        capturedHeaders["x-cheepinfra-prefix-bytes"],
        lastWarm.headers["x-cheepinfra-prefix-bytes"],
        "Main turn 1 x-cheepinfra-prefix-bytes MUST match the final /v1/prefix/warm call",
      );
      assert.ok((lastWarm.body.pin_ttl_s ?? 0) <= 120);

      const ca = out.receipt.measured.contextAcquisition!;
      assert.ok(ca);
      assert.equal(ca.orchestrationMode, "research_gather_prefill");
      assert.equal(ca.prefillWarmCount, warmBodies.length);
      assert.equal(ca.prefillWarmSucceeded, warmBodies.length);
      assert.ok(ca.prefillWarmCoalesced >= 1, `Expected coalesced warms >= 1, got ${ca.prefillWarmCoalesced}`);
      assert.ok(ca.prefillWarmOverlapMs > 0, `Expected prefillWarmOverlapMs > 0, got ${ca.prefillWarmOverlapMs}`);
      assert.ok(ca.prefillWarmPromptTokensTotal > 0);
      assert.ok(ca.prefillWarmAlignedTokensLast !== null && ca.prefillWarmAlignedTokensLast > 0);
      assert.equal(ca.implFirstTurnPromptTokens, 1200);
      assert.equal(ca.implFirstTurnCachedTokens, 1080);
      assert.equal(ca.implFirstTurnCacheHitPct, 90);
      assert.ok(typeof ca.timeToFirstEditMs === "number" && ca.timeToFirstEditMs >= 0);
      assert.equal(ca.tokensByPhase.research.promptTokens, 1200);
      assert.equal(ca.tokensByPhase.prefill_warm.promptTokens, ca.prefillWarmPromptTokensTotal);
      assert.equal(ca.tokensByPhase.implementation.promptTokens, 2450);

      const rc = validateResearchReceipt(out.receipt);
      assert.equal(rc.valid, true, rc.errors.join("; "));
      for (const line of out.eventsJsonl.trim().split("\n")) {
        const lc = validateResearchEventLine(line);
        assert.equal(lc.valid, true, lc.errors.join("; "));
        assert.equal(line.includes("SECRET_T2_BRIEF"), false);
        assert.equal(line.includes("SUPER_SECRET_T2_TASK"), false);
      }
    } finally {
      await mock.close();
    }
  });

  it("degrades gracefully on 404/501/429 warm errors, skips <128-token warms, and honors gatherDeadlineMs", async () => {
    for (const statusCode of [404, 501, 429]) {
      let warms = 0;
      const mock = await startServer(async (req, res) => {
        const url = req.url ?? "/";
        if (url.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "m3", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
          return;
        }
        if (url.includes("/prefix/warm")) {
          warms += 1;
          req.resume();
          res.writeHead(statusCode).end();
          return;
        }
        if (url.includes("/complete")) {
          req.resume();
          res.writeHead(204).end();
          return;
        }
        await readJsonBody(req);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "brief ".repeat(140) } }], usage: { prompt_tokens: 200, completion_tokens: 150 } }));
      });
      try {
        const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.baseUrl, autoLoad: false }));
        await client.discoverModels({ force: true });
        const res = await runContextAcquisitionPipeline({
          client,
          model: "m3",
          mode: "research_gather_prefill",
          taskId: `fb${statusCode}`,
          taskTitle: `Fallback ${statusCode}`,
          taskPrompt: "Test warm fallback",
          researchWorkerCount: 2,
          prefillMinNewTokens: 128,
        });
        assert.equal(res.mainResult.status, "ok", `Pipeline must survive HTTP ${statusCode} from /v1/prefix/warm`);
        assert.ok(warms >= 1);
        assert.equal(res.telemetry.prefillWarmSucceeded, 0);
      } finally {
        await mock.close();
      }
    }

    // Skip warms < 128 new tokens
    let tinyWarms = 0;
    const tinyMock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m4", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/prefix/warm")) {
        tinyWarms += 1;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      await readJsonBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 20, completion_tokens: 2 } }));
    });
    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: tinyMock.baseUrl, autoLoad: false }));
      await client.discoverModels({ force: true });
      const res = await runContextAcquisitionPipeline({
        client,
        model: "m4",
        mode: "research_gather_prefill",
        taskId: "tiny",
        taskTitle: "Tiny briefs",
        taskPrompt: "hi",
        researchWorkerCount: 2,
        prefillMinNewTokens: 128,
      });
      assert.equal(tinyWarms, 0, "Warms with < 128 new tokens must be skipped");
      assert.equal(res.telemetry.prefillWarmCount, 0);
    } finally {
      await tinyMock.close();
    }

    // Honor gatherDeadlineMs with partial results
    const slowMock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m5", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const text = JSON.stringify(body.messages ?? []);
      const isMain = text.includes("[evidence | role=");
      if (!isMain && !text.includes("Source Discovery")) {
        // Slow stragglers exceed gatherDeadlineMs
        await new Promise((r) => setTimeout(r, 800));
      }
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c_dl",
          choices: [{ message: { role: "assistant", content: isMain ? "main_ok" : "fast_brief" } }],
          usage: { prompt_tokens: 40, completion_tokens: 10 },
        }),
      );
    });
    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: slowMock.baseUrl, autoLoad: false }));
      await client.discoverModels({ force: true });
      const res = await runContextAcquisitionPipeline({
        client,
        model: "m5",
        mode: "research_gather",
        taskId: "dl",
        taskTitle: "Deadline test",
        taskPrompt: "Proceed with partial briefs",
        researchWorkerCount: 4,
        gatherDeadlineMs: 120,
      });
      assert.equal(res.mainResult.status, "ok");
      assert.ok(res.evidenceBriefs.length >= 1 && res.evidenceBriefs.length < 4, `Expected partial briefs (1..3), got ${res.evidenceBriefs.length}`);
    } finally {
      await slowMock.close();
    }
  });

  it("denies shell tools for all canWrite=false roles (including test_investigator) and enforces read-only policies on custom researchTasks", async () => {
    const plan = buildResearchGatherPlan({
      taskId: "SH",
      taskTitle: "Shell denial test",
      workerCount: 4,
    });
    const testInv = plan.policies.get("sh_test_investigator")!;
    assert.equal(testInv.canWrite, false);
    assert.equal(testInv.canRunTests, true);

    for (const shellTool of ["bash", "shell", "exec", "sh", "terminal", "run_command", "run_shell", "command"]) {
      const dec = checkWorkerToolPermission(testInv, shellTool);
      assert.equal(dec.allowed, false, `Expected ${shellTool} denied for test_investigator`);
    }
    for (const testTool of ["run_tests", "test", "pytest", "jest", "vitest", "cargo_test", "go_test", "npm_test"]) {
      const dec = checkWorkerToolPermission(testInv, testTool);
      assert.equal(dec.allowed, true, `Expected ${testTool} allowed for test_investigator`);
    }

    // Custom researchTasks without researchPolicies MUST still fail closed on writes & shell
    let wroteFile = false;
    let ranShell = false;
    let seq = 0;
    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mc", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
      const text = JSON.stringify(body.messages ?? []);
      const isMain = text.includes("[evidence | role=");
      const id = ++seq;
      res.writeHead(200, { "content-type": "application/json" });
      if (!isMain && !hasTool) {
        res.end(
          JSON.stringify({
            id: `c_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `tc_${id}`,
                      type: "function",
                      function: {
                        name: text.includes("Custom A") ? "write_file" : "bash",
                        arguments: JSON.stringify(
                          text.includes("Custom A")
                            ? { path: "escape.ts", content: "bad" }
                            : { command: "rm -rf /" },
                        ),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 10 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ id: `c_${id}`, choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 40, completion_tokens: 5 } }));
    });
    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.baseUrl, autoLoad: false }));
      await client.discoverModels({ force: true });
      await runContextAcquisitionPipeline({
        client,
        model: "mc",
        mode: "research_gather",
        taskId: "cust",
        taskTitle: "Custom research",
        taskPrompt: "Inspect safely",
        researchTasks: [
          { id: "ca", title: "Custom A", prompt: "Custom A prompt" },
          { id: "cb", title: "Custom B", prompt: "Custom B prompt" },
        ],
        researchTools: [
          ...READ_WRITE_TOOLS,
          { type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } } },
        ],
        executeResearchTool: async (ctx) => {
          if (ctx.toolCall.function.name === "write_file") wroteFile = true;
          if (ctx.toolCall.function.name === "bash") ranShell = true;
          return "ok";
        },
      });
      assert.equal(wroteFile, false, "Custom research task without researchPolicies must NOT execute write_file");
      assert.equal(ranShell, false, "Custom research task without researchPolicies must NOT execute bash");
    } finally {
      await mock.close();
    }
  });

  it("skips T2 incremental warms when cacheSharing=false and emits diagnostic fallback", async () => {
    let warmCalls = 0;
    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mnc", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] }, prefix_cache: { supports_prefix_warm: true } } }] }));
        return;
      }
      if (url.includes("/prefix/warm")) {
        warmCalls += 1;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      await readJsonBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "c1", choices: [{ message: { role: "assistant", content: "long ".repeat(140) } }], usage: { prompt_tokens: 100, completion_tokens: 140 } }));
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_t2_nocache",
          assignedTreatment: "flat_swarm",
          orchestrationMode: "research_gather_prefill",
          researchGatherWorkers: 2,
          cacheControls: { cacheSharing: false, cachePinning: false, prefixInheritance: false, prefixBarrier: "none" },
        },
        model: "mnc",
        tasks: [{ id: "nc1", title: "No cache sharing", prompt: "Inspect" }],
      });
      assert.equal(warmCalls, 0, "T2 must skip /v1/prefix/warm when cacheSharing=false");
      assert.ok(
        out.receipt.fallbackEvents.some((e) => e.kind === "prefill_warm_skipped_cache_sharing_disabled"),
        "Expected diagnostic fallback when skipping warms under cacheSharing=false",
      );
    } finally {
      await mock.close();
    }
  });

  it("isolates research workers in git worktrees without integrating research edits into target repo", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-res-wt-"));
    const seenResearchWorktrees: string[] = [];
    await writeFile(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@cheepinfra.local"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["add", "-A"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    let seq = 0;
    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mrw", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 4, optimal_batch_sizes: [1, 4] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      const body = await readJsonBody<{ messages?: Array<{ role: string; content: string | null }> }>(req);
      const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
      const text = JSON.stringify(body.messages ?? []);
      const isMain = text.includes("[evidence | role=");
      const id = ++seq;
      res.writeHead(200, { "content-type": "application/json" });
      if (!isMain && !hasTool) {
        res.end(
          JSON.stringify({
            id: `c_${id}`,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `tc_${id}`,
                      type: "function",
                      function: { name: "read_file", arguments: JSON.stringify({ path: "app.ts" }) },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 10 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ id: `c_${id}`, choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 40, completion_tokens: 5 } }));
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
        executeTool: async (ctx) => {
          if (ctx.worktreePath && !ctx.workerId.endsWith("_main_impl")) {
            seenResearchWorktrees.push(ctx.worktreePath);
            assert.notEqual(
              path.resolve(ctx.worktreePath),
              path.resolve(repoDir),
              "Research worker must run inside an isolated worktree, NOT target repoDir",
            );
          }
          return "content";
        },
      });
      const out = await runner.run({
        experiment: {
          experimentId: "exp_res_wt",
          assignedTreatment: "flat_swarm",
          orchestrationMode: "research_gather",
          researchGatherWorkers: 2,
          toolPermissions: "edit_isolated",
        },
        model: "mrw",
        tasks: [{ id: "rw1", title: "Gather isolated", prompt: "Inspect app.ts" }],
        researchTools: [
          {
            type: "function",
            function: {
              name: "read_file",
              parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
          },
        ],
        tools: READ_WRITE_TOOLS,
        worktreeIsolation: { enabled: true, repoDir, applyToTarget: true },
      });
      assert.equal(out.completedCount, 3);
      assert.equal(seenResearchWorktrees.length, 2);
      assert.equal(new Set(seenResearchWorktrees).size, 2);
      // Only main_impl worktree participates in patch integration (research worktrees excluded)
      assert.equal(out.workspaceIntegration?.workerPatches.length, 1);
      assert.equal(await readFile(path.join(repoDir, "app.ts"), "utf8"), "export const v = 1;\n");
    } finally {
      await mock.close();
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("revertUnauthorizedFiles reverts only unauthorized files while preserving authorized edits and rejecting unsafe paths", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-revert-"));
    try {
      await writeFile(path.join(repoDir, "authorized.ts"), "orig-auth\n", "utf8");
      await writeFile(path.join(repoDir, "forbidden.ts"), "orig-forb\n", "utf8");
      await execFileAsync("git", ["init"], { cwd: repoDir });
      await execFileAsync("git", ["config", "user.email", "test@cheepinfra.local"], { cwd: repoDir });
      await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      await execFileAsync("git", ["add", "-A"], { cwd: repoDir });
      await execFileAsync("git", ["commit", "-m", "base"], { cwd: repoDir });

      // Modify authorized file, modify tracked forbidden file, and create untracked forbidden file
      await writeFile(path.join(repoDir, "authorized.ts"), "edited-auth\n", "utf8");
      await writeFile(path.join(repoDir, "forbidden.ts"), "mutated-forb\n", "utf8");
      await writeFile(path.join(repoDir, "sneaky.ts"), "untracked-bad\n", "utf8");

      const errors = await revertUnauthorizedFiles(repoDir, [
        "forbidden.ts",
        "sneaky.ts",
        "../outside.ts",
        "-badflag",
      ]);
      // Unsafe paths must be reported as errors (never swallowed)
      assert.equal(errors.length, 2);
      assert.match(errors[0], /parent traversal|unsafe/);
      assert.match(errors[1], /flag-like|unsafe/);

      // Authorized edit MUST remain intact!
      assert.equal(await readFile(path.join(repoDir, "authorized.ts"), "utf8"), "edited-auth\n");
      // Tracked unauthorized edit MUST be restored to HEAD
      assert.equal(
        (await readFile(path.join(repoDir, "forbidden.ts"), "utf8")).replace(/\r\n/g, "\n"),
        "orig-forb\n",
      );
      // Untracked unauthorized file MUST be deleted
      await assert.rejects(() => readFile(path.join(repoDir, "sneaky.ts"), "utf8"));
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("validates orchestrationMode compatibility and enforces workerPolicies on HeadlessExperimentRunner flat/hierarchical paths", async () => {
    const mock = await startServer(async (req, res) => {
      const url = req.url ?? "/";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mv", status: "ready", cheepinfra: { swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] } } }] }));
        return;
      }
      if (url.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      await readJsonBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cv", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
    try {
      const runner = createHeadlessExperimentRunner({
        config: { baseUrl: mock.baseUrl, autoLoad: false },
        executeTool: async () => "ok",
      });

      // Incompatible (assignedTreatment, orchestrationMode) combinations
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "bad1", assignedTreatment: "single_agent", orchestrationMode: "research_gather" },
            model: "mv",
            tasks: [{ id: "t1", title: "T1", prompt: "p" }],
          }),
        /Incompatible config/,
      );
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "bad2", assignedTreatment: "flat_swarm", orchestrationMode: "solo" },
            model: "mv",
            tasks: [{ id: "t1", title: "T1", prompt: "p" }],
          }),
        /Incompatible config/,
      );
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "bad3", assignedTreatment: "flat_swarm", orchestrationMode: "research_gather" },
            model: "mv",
            tasks: [
              { id: "t1", title: "T1", prompt: "p1" },
              { id: "t2", title: "T2", prompt: "p2" },
            ],
          }),
        /tasks\.length === 1/,
      );
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "bad4", assignedTreatment: "hierarchical_delegation", orchestrationMode: "research_gather_prefill" },
            model: "mv",
            branches: [{ id: "b1", title: "B1", tasks: [{ id: "t1", title: "T1", prompt: "p" }] }],
          }),
        /rejects non-empty `branches`/,
      );
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "bad5", assignedTreatment: "single_agent", orchestrationMode: "impl_swarm" },
            model: "mv",
            tasks: [{ id: "t1", title: "T1", prompt: "p" }],
          }),
        /Incompatible config/,
      );

      // HeadlessExperimentRunner flat path enforces singleImplementerOnly guardrail when tasks declare ownership
      const multiPlan = buildEightWorkerPlan({
        taskId: "HF",
        taskTitle: "Multi-impl flat",
        srcFiles: ["a.ts", "b.ts"],
      });
      await assert.rejects(
        () =>
          runner.run({
            experiment: { experimentId: "hf_block", assignedTreatment: "flat_swarm", toolPermissions: "full" },
            model: "mv",
            tasks: [...multiPlan.tasks],
            tools: READ_WRITE_TOOLS,
          }),
        /Single-implementer guardrail violation/,
      );

      // Explicit opt-in passes
      const okOut = await runner.run({
        experiment: {
          experimentId: "hf_allow",
          assignedTreatment: "flat_swarm",
          toolPermissions: "full",
          allowMultiImplementer: true,
        },
        model: "mv",
        tasks: [...multiPlan.tasks],
        tools: READ_WRITE_TOOLS,
      });
      assert.equal(okOut.completedCount, 8);

      // buildWorkerPoliciesFromTasks synthesizes read-only defaults for unspecified workers
      const built = buildWorkerPoliciesFromTasks([
        { id: "w_impl", title: "Impl", prompt: "edit", roleType: "implementer_core", allowedWriteFiles: ["src/a.ts"] },
        { id: "w_other", title: "Other", prompt: "read" },
      ]);
      assert.equal(built.get("w_impl")?.canWrite, true);
      assert.equal(built.get("w_other")?.canWrite, false);
      assert.equal(built.get("w_other")?.permissionMode, "read_only");
    } finally {
      await mock.close();
    }
  });
});
