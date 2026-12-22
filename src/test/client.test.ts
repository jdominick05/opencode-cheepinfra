import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  CheepInfraClient,
  TelemetryTracker,
  buildSwarmSystemGuidance,
  computePrefixCacheKey,
  computeUsageCostBreakdown,
  createRunId,
  deduplicateTasks,
  parseRetryAfterMs,
  resolveConfig,
} from "../core/index.js";

function listenMockServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("core helpers", () => {
  it("resolveConfig applies defaults, strips trailing slash, and honors env", () => {
    const cfgDefault = resolveConfig({}, {});
    assert.equal(cfgDefault.providerId, "cheepinfra");
    assert.equal(cfgDefault.baseUrl, "https://api.cheepinfra.com/v1");
    assert.equal(cfgDefault.autoLoad, true);
    assert.equal(cfgDefault.maxSwarmAgentsCap, 32);

    const cfgEnv = resolveConfig(
      { apiKeyEnv: "CUSTOM_KEY", maxSwarmAgentsCap: 16 },
      { CHEEPINFRA_BASE_URL: "http://127.0.0.1:9000/v1///", CUSTOM_KEY: "ci_live_abc" },
    );
    assert.equal(cfgEnv.baseUrl, "http://127.0.0.1:9000/v1");
    assert.equal(cfgEnv.apiKey, "ci_live_abc");
    assert.equal(cfgEnv.maxSwarmAgentsCap, 16);
  });

  it("computePrefixCacheKey and createRunId produce deterministic / formatted IDs", () => {
    const k1 = computePrefixCacheKey("proj-a", "sess-1", "shared repo map");
    const k2 = computePrefixCacheKey("proj-a", "sess-1", "shared repo map");
    const k3 = computePrefixCacheKey("proj-a", "sess-1", "different map");
    assert.match(k1, /^ci_pfx_[a-f0-9]{16}$/);
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
    assert.match(createRunId(), /^run_[a-f0-9]{12}$/);
  });

  it("deduplicateTasks clamps maxAgents, filters empty prompts, and suffixes collisions", () => {
    const out = deduplicateTasks(
      [
        { id: "t1", title: "First", prompt: "analyze A" },
        { id: "t1", title: "Second", prompt: "analyze B" },
        { id: "t1", title: "Empty", prompt: "   " },
        { id: "t1", title: "Third", prompt: "analyze C" },
        { id: "t4", title: "Fourth", prompt: "analyze D" },
      ],
      3,
    );
    assert.equal(out.length, 3);
    assert.deepEqual(
      out.map((t) => t.id),
      ["t1", "t1_2", "t1_3"],
    );
  });

  it("TelemetryTracker tracks headers, usage, and formats lowercase cheepinfra receipt", () => {
    const tracker = new TelemetryTracker();
    tracker.recordHttpResponse({
      "x-cheepinfra-batch-size": "8",
      "x-cheepinfra-ttft-ms": "120",
    });
    tracker.recordUsage({
      promptTokens: 1000,
      cachedTokens: 800,
      completionTokens: 250,
    });
    const snap = tracker.snapshot();
    assert.equal(snap.totalRequests, 1);
    assert.equal(snap.peakBatchSize, 8);
    assert.equal(snap.lastBatchSize, 8);
    assert.equal(snap.cacheHitPct, 80);
    assert.equal(snap.avgTtftMs, 120);

    const md = tracker.formatMarkdownReceipt({ baseUrl: "https://api.cheepinfra.com/v1" });
    assert.match(md, /cheepinfra session status/);
    assert.equal(/CheepInfra|CHEEPINFRA/.test(md), false);
  });

  it("buildSwarmSystemGuidance exposes capacity and effort semantics in lowercase brand", () => {
    const text = buildSwarmSystemGuidance({
      id: "gemma-4-26b-a4b",
      displayName: "Gemma 4 26B-A4B",
      status: "ready",
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
      contextWindow: 131072,
      maxOutputTokens: 16384,
      inputModalities: ["text", "image", "video"],
      outputModalities: ["text"],
      supportsToolCalls: true,
      supportsParallelToolCalls: true,
      supportsPrefixCache: true,
      swarm: {
        enabled: true,
        maxParallelAgents: 16,
        optimalBatchSizes: [1, 4, 8, 16],
        supportsReasoningContent: true,
      },
    });
    assert.match(text, /up to 16 parallel agents/);
    assert.match(text, /\[1, 4, 8, 16\]/);
    assert.match(text, /thinking depth only/);
    assert.equal(/CheepInfra|CHEEPINFRA/.test(text), false);
  });
});

describe("CheepInfraClient", () => {
  it("discoverModels normalizes cheepinfra extensions and plain OpenAI entries", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gemma-4-26b-a4b",
                cheepinfra: {
                  display_name: "Gemma 4 26B-A4B",
                  status: "ready",
                  context_window: 131072,
                  effort_levels: ["low", "medium", "high"],
                  default_effort: "medium",
                  supports_tool_calls: true,
                  supports_parallel_tool_calls: true,
                  supports_prefix_cache: true,
                  swarm: {
                    enabled: true,
                    max_parallel_agents: 16,
                    optimal_batch_sizes: [1, 4, 8, 16],
                    supports_reasoning_content: true,
                  },
                },
              },
              {
                id: "plain-openai-model",
              },
              {
                id: "partial-supported-params-model",
                supported_parameters: ["temperature"],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, apiKey: "ci_test" }));
      const models = await client.discoverModels();
      assert.equal(models.length, 3);
      assert.equal(models[0].swarm.maxParallelAgents, 16);
      assert.deepEqual(models[0].swarm.optimalBatchSizes, [1, 4, 8, 16]);
      assert.equal(models[0].contextWindow, 131072);

      // Plain OpenAI entry gets safe defaults
      assert.equal(models[1].status, "ready");
      assert.equal(models[1].maxOutputTokens, 16384);
      assert.deepEqual(models[1].effortLevels, ["low", "medium", "high"]);
      assert.equal(models[1].swarm.maxParallelAgents, 8);
      assert.equal(models[1].supportsPrefixCache, true);
      assert.deepEqual(models[1].inputModalities, ["text"]);
      assert.deepEqual(models[1].outputModalities, ["text"]);

      // Partial supported_parameters must not flip omitted capability defaults to false
      assert.equal(models[2].supportsToolCalls, true);
      assert.equal(models[2].supportsParallelToolCalls, true);
      assert.equal(models[2].swarm.supportsReasoningContent, true);
    } finally {
      await mock.close();
    }
  });

  it("discoverModels parses OpenRouter Schema v2.4 multimodal fields and public pricing for launch models", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "meta-models/Muse-Glimmer-1.5-30B",
                name: "Muse Glimmer 1.5 30B",
                context_length: 1048560,
                max_output_tokens: 8192,
                architecture: {
                  modality: "text+image+video->text",
                  input_modalities: ["text", "image", "video"],
                  output_modalities: ["text"],
                },
                input_modalities_details: {
                  image: { encoding: ["base64", "url"] },
                  video: { encoding: ["base64"] },
                },
                pricing: {
                  prompt: "0.00000025",
                  completion: "0.00000100",
                  input_cache_read: "0.000000035",
                },
                supported_parameters: ["tools", "reasoning_effort", "prompt_cache_key"],
              },
              {
                id: "google/gemma-4-26B-A4B-it",
                name: "Gemma 4 26B A4B IT",
                context_length: 262144,
                top_provider: {
                  context_length: 262144,
                  max_completion_tokens: 8192,
                },
                input_modalities: ["text", "image", "video"],
                pricing: {
                  prompt: "0.00000009",
                  completion: "0.00000030",
                  input_cache_read: "0.000000045",
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url }));
      const models = await client.discoverModels();
      assert.equal(models.length, 2);

      const muse = models[0];
      assert.equal(muse.id, "meta-models/Muse-Glimmer-1.5-30B");
      assert.equal(muse.displayName, "Muse Glimmer 1.5 30B");
      assert.equal(muse.contextWindow, 1048560);
      assert.equal(muse.maxOutputTokens, 8192);
      assert.deepEqual(muse.inputModalities, ["text", "image", "video"]);
      assert.deepEqual(muse.outputModalities, ["text"]);
      assert.deepEqual(muse.inputModalitiesDetails?.video?.encoding, ["base64"]);
      assert.deepEqual(muse.pricing, {
        inputPer1M: 0.25,
        outputPer1M: 1,
        cacheReadPer1M: 0.035,
      });

      const gemma = models[1];
      assert.equal(gemma.id, "google/gemma-4-26B-A4B-it");
      assert.equal(gemma.contextWindow, 262144);
      assert.equal(gemma.maxOutputTokens, 8192);
      assert.deepEqual(gemma.inputModalities, ["text", "image", "video"]);
      assert.deepEqual(gemma.pricing, {
        inputPer1M: 0.09,
        outputPer1M: 0.3,
        cacheReadPer1M: 0.045,
      });

      const museCost = computeUsageCostBreakdown(
        { promptTokens: 1_000_000, cachedTokens: 800_000, completionTokens: 100_000 },
        muse.pricing!,
      );
      assert.equal(museCost.uncachedInputCostUsd, 0.25);
      assert.equal(museCost.actualInputCostUsd, 0.078);
      assert.equal(museCost.inputSavingsUsd, 0.172);
      assert.equal(museCost.outputCostUsd, 0.1);

      const gemmaCost = computeUsageCostBreakdown(
        { promptTokens: 1_000_000, cachedTokens: 800_000, completionTokens: 100_000 },
        gemma.pricing!,
      );
      assert.equal(gemmaCost.uncachedInputCostUsd, 0.09);
      assert.equal(gemmaCost.actualInputCostUsd, 0.054);
      assert.equal(gemmaCost.inputSavingsUsd, 0.036);
      assert.equal(gemmaCost.outputCostUsd, 0.03);
    } finally {
      await mock.close();
    }
  });

  it("ensureModelLoaded polls cold->ready, deduplicates concurrent /load, and falls back on 404", async () => {
    let loadPosts = 0;
    let statusPolls = 0;
    const mock = await listenMockServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "POST" && url === "/v1/load") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          loadPosts += 1;
          const body = JSON.parse(raw || "{}");
          if (body.model === "always-hot") {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ model: body.model, status: "loading", progress_pct: 35 }));
        });
        return;
      }
      if (req.method === "GET" && url.startsWith("/v1/load/status")) {
        statusPolls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (statusPolls === 1) {
          res.end(JSON.stringify({ model: "deepseek-v4.1-flash", status: "loading", progress_pct: 80 }));
        } else {
          res.end(JSON.stringify({ model: "deepseek-v4.1-flash", status: "ready", progress_pct: 100 }));
        }
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, loadPollMs: 15 }));
      const pcts: number[] = [];
      const [r1, r2] = await Promise.all([
        client.ensureModelLoaded("deepseek-v4.1-flash", {
          effort: "high",
          onProgress: (s) => pcts.push(s.progressPct),
        }),
        client.ensureModelLoaded("deepseek-v4.1-flash", { effort: "high" }),
      ]);
      assert.equal(loadPosts, 1);
      assert.equal(r1.status, "ready");
      assert.equal(r2.status, "ready");
      assert.deepEqual(pcts, [35, 80, 100]);

      const hot = await client.ensureModelLoaded("always-hot");
      assert.equal(hot.status, "ready");
      assert.equal(hot.progressPct, 100);
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm fans out N=4 simultaneous requests with cache/batch headers and aggregates SSE", async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/load") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          received.push({ headers: req.headers, body });
          const idx = String(req.headers["x-cheepinfra-agent-index"] ?? "");
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "x-cheepinfra-batch-size": "4",
            "x-cheepinfra-ttft-ms": "42",
          });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `r-${idx}` } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok-${idx}` } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                prompt_tokens_details: { cached_tokens: 75 },
              },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, apiKey: "ci_live_test" }),
        telemetry,
      );
      const res = await client.runParallelSwarm({
        model: "gemma-4-26b-a4b",
        effort: "high",
        sessionId: "sess-42",
        sharedContext: "SHARED_REPO_PREFIX",
        tasks: [
          { id: "a", title: "Arch", prompt: "check arch" },
          { id: "b", title: "Perf", prompt: "check perf" },
          { id: "c", title: "Tests", prompt: "check tests" },
          { id: "d", title: "Security", prompt: "check security" },
        ],
      });

      assert.equal(received.length, 4);
      assert.equal(res.batchSize, 4);
      assert.equal(res.totalPromptTokens, 400);
      assert.equal(res.totalCachedTokens, 300);
      assert.equal(res.totalCompletionTokens, 80);

      const indices = received.map((r) => r.headers["x-cheepinfra-agent-index"]).sort();
      assert.deepEqual(indices, ["1/4", "2/4", "3/4", "4/4"]);
      for (const r of received) {
        assert.equal(r.headers["x-cheepinfra-client"], "opencode-plugin");
        assert.equal(r.headers["x-cheepinfra-phase"], "subagent");
        assert.equal(r.headers["x-cheepinfra-batch-hint"], "4");
        assert.equal(r.headers["x-cheepinfra-session-id"], "sess-42");
        assert.equal(r.headers["x-cheepinfra-cache-key"], res.cacheKey);
        assert.equal(r.headers.authorization, "Bearer ci_live_test");
        assert.equal(r.body.prompt_cache_key, res.cacheKey);
        assert.equal(r.body.reasoning_effort, "high");
        assert.deepEqual(r.body.stream_options, { include_usage: true });
        const msgs = r.body.messages as Array<{ role: string; content: string }>;
        assert.equal(msgs[0].role, "system");
        assert.equal(msgs[0].content, "SHARED_REPO_PREFIX");
      }

      const snap = telemetry.snapshot();
      assert.equal(snap.swarmRuns, 1);
      assert.equal(snap.peakBatchSize, 4);
      assert.equal(snap.cacheHitPct, 75);
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm propagates AbortSignal immediately across workers", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/load") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
        // Hold stream open until client aborts
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }));
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 60);
      const res = await client.runParallelSwarm({
        model: "gemma-4-26b-a4b",
        signal: ac.signal,
        tasks: [
          { title: "One", prompt: "slow 1" },
          { title: "Two", prompt: "slow 2" },
        ],
      });
      assert.equal(res.results.length, 2);
      assert.ok(res.results.every((r) => r.status === "cancelled"));
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm triggers ttftMs on reasoning_content and tool_calls without waiting for content", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const prompt = body.messages[body.messages.length - 1]?.content ?? "";
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          // Role-only chunk must NOT trigger TTFT
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`);

          if (prompt.includes("reasoning-first")) {
            setTimeout(() => {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "step 1" } }] })}\n\n`);
            }, 25);
            setTimeout(() => {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
              res.write(
                `data: ${JSON.stringify({
                  usage: { prompt_tokens: 100, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 80 } },
                })}\n\n`,
              );
              res.write("data: [DONE]\n\n");
              res.end();
            }, 170);
          } else {
            // Tool-call-only response (never sends delta.content)
            setTimeout(() => {
              res.write(
                `data: ${JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          { index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } },
                        ],
                      },
                    },
                  ],
                })}\n\n`,
              );
              res.write(
                `data: ${JSON.stringify({
                  usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } },
                })}\n\n`,
              );
              res.write("data: [DONE]\n\n");
              res.end();
            }, 25);
          }
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }));
      const res = await client.runParallelSwarm({
        model: "meta-models/Muse-Glimmer-1.5-30B",
        tasks: [
          { id: "r", title: "Reasoning", prompt: "reasoning-first task" },
          { id: "t", title: "ToolCall", prompt: "tool-call-only task" },
        ],
      });
      const rRes = res.results.find((r) => r.id === "r");
      const tRes = res.results.find((r) => r.id === "t");
      assert.ok(rRes && rRes.ttftMs !== null);
      assert.ok(rRes.ttftMs >= 15 && rRes.ttftMs < 130, `expected reasoning TTFT < 130ms, got ${rRes.ttftMs}`);
      assert.equal(rRes.reasoning, "step 1");
      assert.equal(rRes.content, "done");

      assert.ok(tRes && tRes.ttftMs !== null);
      assert.ok(tRes.ttftMs >= 15 && tRes.ttftMs < 130, `expected tool_calls TTFT < 130ms, got ${tRes.ttftMs}`);
    } finally {
      await mock.close();
    }
  });

  it("parseRetryAfterMs parses delta seconds, HTTP dates, and clamps to maxDelayMs", () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    assert.equal(parseRetryAfterMs("2", 10_000, now), 2000);
    assert.equal(parseRetryAfterMs("0.25", 10_000, now), 250);
    assert.equal(parseRetryAfterMs("90", 5_000, now), 5000);
    assert.equal(parseRetryAfterMs("Mon, 01 Jun 2026 12:00:03 GMT", 10_000, now), 3000);
    assert.equal(parseRetryAfterMs("invalid-value", 10_000, now), undefined);
  });

  it("runParallelSwarm retries 429/502/503 with Retry-After and auto-splits B=16 into 2x B=8 waves", async () => {
    let inflight = 0;
    const waveHints: number[] = [];
    let transient502Injected = false;

    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "meta-models/Muse-Glimmer-1.5-30B",
                context_length: 1048560,
                max_output_tokens: 8192,
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 16, optimal_batch_sizes: [1, 8, 16] },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const hint = Number(req.headers["x-cheepinfra-batch-hint"] ?? "1");
          waveHints.push(hint);
          inflight += 1;

          // Reject concurrency > 8 with 429 + Retry-After + x-cheepinfra-recommended-batch: 8
          if (inflight > 8) {
            inflight -= 1;
            res.writeHead(429, {
              "Content-Type": "application/json",
              "Retry-After": "0.02",
              "x-cheepinfra-recommended-batch": "8",
            });
            res.end(JSON.stringify({ error: "saturated" }));
            return;
          }

          // Also inject a single transient 502 once to verify 502 retry recovery
          if (!transient502Injected && hint === 8) {
            transient502Injected = true;
            inflight -= 1;
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "bad gateway" }));
            return;
          }

          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const prompt = body.messages[body.messages.length - 1]?.content ?? "";
          setTimeout(() => {
            inflight -= 1;
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "x-cheepinfra-batch-size": String(Math.min(hint, 8)),
              "x-cheepinfra-recommended-batch": "8",
            });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${prompt}` } }] })}\n\n`);
            res.write(
              `data: ${JSON.stringify({
                usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } },
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }, 25);
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.url,
          autoLoad: false,
          maxRetries: 3,
          retryBaseDelayMs: 15,
          retryMaxDelayMs: 200,
        }),
      );
      await client.discoverModels();

      const tasks16 = Array.from({ length: 16 }, (_, i) => ({
        id: `t${i + 1}`,
        title: `Task ${i + 1}`,
        prompt: `work-${i + 1}`,
      }));

      // Run 1: starts at B=16, hits saturation on slots 9..16, splits to B=8, recovers transient 502
      const run1 = await client.runParallelSwarm({
        model: "meta-models/Muse-Glimmer-1.5-30B",
        tasks: tasks16,
      });
      assert.equal(run1.results.length, 16);
      assert.ok(run1.results.every((r) => r.status === "ok"));
      assert.deepEqual(
        run1.results.map((r) => r.content),
        tasks16.map((t) => `ok:${t.prompt}`),
      );
      assert.ok((run1.waveCount ?? 1) >= 2);
      assert.equal(client.getRecommendedBatch("meta-models/Muse-Glimmer-1.5-30B"), 8);

      // Run 2: pre-splits B=16 cleanly into 2x B=8 waves with zero 429s
      waveHints.length = 0;
      const run2 = await client.runParallelSwarm({
        model: "meta-models/Muse-Glimmer-1.5-30B",
        tasks: tasks16,
      });
      assert.equal(run2.results.length, 16);
      assert.ok(run2.results.every((r) => r.status === "ok"));
      assert.equal(run2.waveCount, 2);
      assert.equal(run2.effectiveWaveSize, 8);
      assert.ok(waveHints.every((h) => h === 8));
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm steps down through optimal buckets on 503 saturation without recommended-batch header", async () => {
    const seenHints: number[] = [];
    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "google/gemma-4-26B-A4B-it",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const hint = Number(req.headers["x-cheepinfra-batch-hint"] ?? "1");
          seenHints.push(hint);
          if (hint > 4) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "overloaded" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, retryBaseDelayMs: 10, retryMaxDelayMs: 50 }),
      );
      await client.discoverModels();
      const tasks8 = Array.from({ length: 8 }, (_, i) => ({ title: `T${i + 1}`, prompt: `p${i + 1}` }));
      const res = await client.runParallelSwarm({
        model: "google/gemma-4-26B-A4B-it",
        tasks: tasks8,
      });
      assert.equal(res.results.length, 8);
      assert.ok(res.results.every((r) => r.status === "ok"));
      assert.ok(seenHints.includes(8));
      assert.ok(seenHints.includes(4));
      assert.equal(client.getRecommendedBatch("google/gemma-4-26B-A4B-it"), 4);
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm respects maxRetries bound and aborts cleanly during Retry-After backoff", async () => {
    let calls = 0;
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        calls += 1;
        const retrySec = calls <= 3 ? "0.01" : "5";
        res.writeHead(429, {
          "Content-Type": "application/json",
          "Retry-After": retrySec,
        });
        res.end(JSON.stringify({ error: "rate_limited" }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, maxRetries: 2, retryBaseDelayMs: 10, retryMaxDelayMs: 5000 }),
      );

      // 1. Exhausts maxRetries=2 (1 initial + 2 retries = 3 attempts) and returns error cleanly
      const exhausted = await client.runParallelSwarm({
        model: "google/gemma-4-26B-A4B-it",
        tasks: [{ id: "only", title: "Always 429", prompt: "test" }],
      });
      assert.equal(calls, 3);
      assert.equal(exhausted.results[0].status, "error");
      assert.match(exhausted.results[0].error ?? "", /HTTP 429 after 2 retries/);

      // 2. Aborting during Retry-After=5s cancels immediately without waiting 5s
      const ac = new AbortController();
      const start = Date.now();
      setTimeout(() => ac.abort(), 45);
      const aborted = await client.runParallelSwarm({
        model: "google/gemma-4-26B-A4B-it",
        signal: ac.signal,
        tasks: [{ id: "slow-retry", title: "Abort retry", prompt: "test" }],
      });
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 1000, `expected quick abort during backoff, took ${elapsed}ms`);
      assert.equal(aborted.results[0].status, "cancelled");
    } finally {
      await mock.close();
    }
  });
});
