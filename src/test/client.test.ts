import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  CheepInfraClient,
  SWARM_PROTOCOL_VERSION,
  TelemetryTracker,
  buildSwarmRequestHeaders,
  buildSwarmSystemGuidance,
  clampPinTtlS,
  computePrefixCacheKey,
  computePrefixFingerprint,
  computeUsageCostBreakdown,
  createRunId,
  createSwarmId,
  deduplicateTasks,
  mergeSwarmStreamMeta,
  parseCheepInfraStreamMeta,
  parseRetryAfterMs,
  parseSwarmResponseHeaders,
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
          globalMaxActiveSequences: 16,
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

describe("swarm/1 wire protocol", () => {
  it("protocol helpers format IDs, fingerprints, clamped pin TTLs, and headers", () => {
    assert.equal(SWARM_PROTOCOL_VERSION, "swarm/1");
    assert.match(createSwarmId(), /^swm_[a-f0-9]{16}$/);

    const fp1 = computePrefixFingerprint("hello world 🌍");
    const fp2 = computePrefixFingerprint("hello world 🌍");
    assert.equal(fp1.prefixHash, fp2.prefixHash);
    assert.match(fp1.prefixHash, /^sha256:[a-f0-9]{32}$/);
    assert.equal(fp1.prefixBytes, Buffer.byteLength("hello world 🌍", "utf8"));

    assert.equal(clampPinTtlS(30, 10), 10);
    assert.equal(clampPinTtlS(15, 60), 15);
    assert.equal(clampPinTtlS(-5, 60), 0);
    assert.equal(clampPinTtlS(20, undefined), 20);
    assert.equal(clampPinTtlS(20, 0), 0);

    const cfg = resolveConfig({}, {});
    assert.equal(cfg.sendExtensionHeaders, true);
    assert.equal(cfg.warmThresholdBytes, 16_384);
    assert.equal(cfg.warmTimeoutMs, 10_000);
    assert.equal(cfg.leaderStaggerCapMs, 2_500);
    assert.equal(cfg.defaultToolLoopPinTtlS, 15);
    assert.equal(cfg.defaultSwarmPinTtlS, 30);
    assert.equal(cfg.releaseTimeoutMs, 2_000);

    const cfgWarm = resolveConfig({ warmTimeoutMs: 500 }, {});
    assert.equal(cfgWarm.warmTimeoutMs, 500);

    const suppressed = buildSwarmRequestHeaders({
      sendExtensionHeaders: false,
      swarmId: "swm_0123456789abcdef",
      role: "worker",
      pinTtlS: 30,
    });
    assert.deepEqual(suppressed, {});

    // Always pin protocol header to implemented swarm/1 (never echo unknown server version)
    const pinnedProto = buildSwarmRequestHeaders({
      protocolVersion: "swarm/2",
      swarmId: "swm_0123456789abcdef",
    });
    assert.equal(pinnedProto["x-cheepinfra-protocol"], "swarm/1");

    const built = buildSwarmRequestHeaders({
      swarmId: "swm_0123456789abcdef",
      waveId: "w_1",
      swarmSize: 4,
      swarmRemaining: 8,
      role: "worker",
      prefixHash: fp1.prefixHash,
      prefixBytes: fp1.prefixBytes,
      prefixBoundaryMsg: 0,
      prefixBarrier: "coalesce",
      affinityToken: "aff_abc",
      pinTtlS: 30,
      cacheRelease: true,
      runId: "run_1",
      batchHint: 4,
      agentIndex: "1/4",
      sessionId: "sess_1",
      cacheKey: "ci_pfx_1",
      phase: "subagent",
    });
    assert.equal(built["x-cheepinfra-protocol"], "swarm/1");
    assert.equal(built["x-cheepinfra-swarm-id"], "swm_0123456789abcdef");
    assert.equal(built["x-cheepinfra-wave-id"], "w_1");
    assert.equal(built["x-cheepinfra-swarm-size"], "4");
    assert.equal(built["x-cheepinfra-swarm-remaining"], "8");
    assert.equal(built["x-cheepinfra-role"], "worker");
    assert.equal(built["x-cheepinfra-prefix-hash"], fp1.prefixHash);
    assert.equal(built["x-cheepinfra-prefix-bytes"], String(fp1.prefixBytes));
    assert.equal(built["x-cheepinfra-prefix-boundary-msg"], "0");
    assert.equal(built["x-cheepinfra-prefix-barrier"], "coalesce");
    assert.equal(built["x-cheepinfra-affinity-token"], "aff_abc");
    assert.equal(built["x-cheepinfra-cache-pin-ttl-s"], "30");
    assert.equal(built["x-cheepinfra-cache-release"], "true");

    const parsed = parseSwarmResponseHeaders({
      "X-cheepinfra-cache-status": "COALESCED",
      "x-cheepinfra-coalesced-wait-ms": "18.5",
      "x-cheepinfra-cache-pin-granted-s": "12",
      "x-cheepinfra-affinity-token": "aff_xyz",
      "x-cheepinfra-recommended-batch": "8",
      "x-cheepinfra-batch-size": "4",
      "x-cheepinfra-ttft-ms": "45.2",
    });
    assert.deepEqual(parsed, {
      cacheStatus: "coalesced",
      coalescedWaitMs: 18.5,
      pinGrantedS: 12,
      affinityToken: "aff_xyz",
      recommendedBatchSize: 8,
      batchSize: 4,
      ttftMs: 45.2,
    });
  });

  it("discoverModels parses protocol_version, prefix_cache, and swarm flags with safe defaults", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "swarm-v1-model",
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    page_size_tokens: 16,
                    min_prefix_tokens: 128,
                    max_pin_ttl_s: 60,
                    supports_single_flight: true,
                    coalesce_window_ms: 250,
                    supports_prefix_warm: true,
                    supports_boundary_marker: true,
                  },
                  swarm: {
                    enabled: true,
                    max_parallel_agents: 16,
                    supports_straggler_boost: true,
                    supports_swarm_release: true,
                  },
                },
              },
              {
                id: "legacy-model",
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
      assert.equal(models[0].protocolVersion, "swarm/1");
      assert.deepEqual(models[0].prefixCache, {
        pageSizeTokens: 16,
        minPrefixTokens: 128,
        maxPinTtlS: 60,
        supportsSingleFlight: true,
        coalesceWindowMs: 250,
        supportsPrefixWarm: true,
        supportsBoundaryMarker: true,
      });
      assert.equal(models[0].swarm.supportsStragglerBoost, true);
      assert.equal(models[0].swarm.supportsSwarmRelease, true);

      assert.equal(models[1].protocolVersion, undefined);
      assert.equal(models[1].prefixCache, undefined);
      assert.equal(models[1].swarm.supportsStragglerBoost, undefined);
      assert.equal(models[1].swarm.supportsSwarmRelease, undefined);
    } finally {
      await mock.close();
    }
  });

  it("Path A (coalesce): dispatches B=4 simultaneously with swarm/1 headers and coalesced telemetry", async () => {
    const receivedHeaders: http.IncomingHttpHeaders[] = [];
    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "coalesce-model",
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    supports_single_flight: true,
                    supports_prefix_warm: false,
                    max_pin_ttl_s: 20,
                  },
                  swarm: { max_parallel_agents: 8 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        receivedHeaders.push(req.headers);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "x-cheepinfra-cache-status": receivedHeaders.length === 1 ? "miss" : "coalesced",
          "x-cheepinfra-coalesced-wait-ms": receivedHeaders.length === 1 ? "0" : "24",
          "x-cheepinfra-cache-pin-granted-s": "20",
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/swarms/")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, defaultSwarmPinTtlS: 45 }),
        telemetry,
      );
      await client.discoverModels();
      const sharedContext = "SHARED_COALESCE_PREFIX";
      const expectedFp = computePrefixFingerprint(sharedContext);
      const res = await client.runParallelSwarm({
        model: "coalesce-model",
        sharedContext,
        tasks: [
          { title: "T1", prompt: "p1" },
          { title: "T2", prompt: "p2" },
          { title: "T3", prompt: "p3" },
          { title: "T4", prompt: "p4" },
        ],
      });

      assert.equal(res.barrierMode, "coalesce");
      assert.match(res.swarmId ?? "", /^swm_[a-f0-9]{16}$/);
      assert.equal(receivedHeaders.length, 4);
      for (const h of receivedHeaders) {
        assert.equal(h["x-cheepinfra-protocol"], "swarm/1");
        assert.equal(h["x-cheepinfra-prefix-barrier"], "coalesce");
        assert.equal(h["x-cheepinfra-prefix-hash"], expectedFp.prefixHash);
        assert.equal(h["x-cheepinfra-prefix-bytes"], String(expectedFp.prefixBytes));
        assert.equal(h["x-cheepinfra-prefix-boundary-msg"], "0");
        assert.equal(h["x-cheepinfra-swarm-id"], res.swarmId);
        assert.equal(h["x-cheepinfra-wave-id"], "w_1");
        assert.equal(h["x-cheepinfra-swarm-size"], "4");
        assert.equal(h["x-cheepinfra-swarm-remaining"], "4");
        assert.equal(h["x-cheepinfra-role"], "worker");
        assert.equal(h["x-cheepinfra-cache-pin-ttl-s"], "20");
        assert.equal(h["x-cheepinfra-cache-release"], undefined);
      }

      const snap = telemetry.snapshot();
      assert.equal(snap.cacheStatusCounts.miss, 1);
      assert.equal(snap.cacheStatusCounts.coalesced, 3);
      assert.equal(snap.avgCoalescedWaitMs, 18);
      assert.equal(snap.lastPinGrantedS, 20);
      const md = telemetry.formatMarkdownReceipt();
      assert.match(md, /cache status:.*coalesced 3/);
      assert.equal(/CheepInfra|CHEEPINFRA/.test(md), false);
    } finally {
      await mock.close();
    }
  });

  it("Path A takes precedence over Path B when both single-flight and prefix-warm are advertised", async () => {
    let warmCalls = 0;
    const chatHeaders: http.IncomingHttpHeaders[] = [];

    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "both-model",
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/2",
                  prefix_cache: {
                    supports_single_flight: true,
                    supports_prefix_warm: true,
                  },
                  swarm: { max_parallel_agents: 8 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/prefix/warm") {
        warmCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ affinity_token: "should_not_be_used" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        chatHeaders.push(req.headers);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/swarms/")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, warmThresholdBytes: 16 }),
      );
      await client.discoverModels();
      const res = await client.runParallelSwarm({
        model: "both-model",
        sharedContext: "B".repeat(64),
        tasks: [
          { title: "T1", prompt: "p1" },
          { title: "T2", prompt: "p2" },
          { title: "T3", prompt: "p3" },
          { title: "T4", prompt: "p4" },
        ],
      });
      assert.equal(warmCalls, 0);
      assert.equal(res.barrierMode, "coalesce");
      assert.equal(chatHeaders.length, 4);
      for (const h of chatHeaders) {
        assert.equal(h["x-cheepinfra-prefix-barrier"], "coalesce");
        assert.equal(h["x-cheepinfra-protocol"], "swarm/1");
      }
    } finally {
      await mock.close();
    }
  });

  it("Path B (explicit warm): calls /v1/prefix/warm when single-flight is false, caches 404 fallback, resets on forced discovery", async () => {
    let warmCalls = 0;
    let warmMode: "ok" | "404" = "ok";
    const chatHeaders: http.IncomingHttpHeaders[] = [];

    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "warm-model",
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    supports_prefix_warm: true,
                    supports_single_flight: false,
                  },
                  swarm: { max_parallel_agents: 8 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/prefix/warm") {
        warmCalls += 1;
        if (warmMode === "404") {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            affinity_token: "aff_warm_123",
            prompt_tokens: 512,
            page_aligned_tokens: 512,
            pin_ttl_s: 30,
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        chatHeaders.push(req.headers);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "x-cheepinfra-cache-status": "hit",
        });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "warmed" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/swarms/")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, warmThresholdBytes: 16 }),
      );
      await client.discoverModels();
      const longPrefix = "A".repeat(64);
      const tasks = [
        { title: "T1", prompt: "p1" },
        { title: "T2", prompt: "p2" },
        { title: "T3", prompt: "p3" },
        { title: "T4", prompt: "p4" },
      ];

      // 1. Successful warm
      const r1 = await client.runParallelSwarm({
        model: "warm-model",
        sharedContext: longPrefix,
        tasks,
      });
      assert.equal(warmCalls, 1);
      assert.equal(r1.barrierMode, "warm");
      assert.equal(r1.affinityToken, "aff_warm_123");
      assert.equal(chatHeaders.length, 4);
      for (const h of chatHeaders) {
        assert.equal(h["x-cheepinfra-prefix-barrier"], "warm");
        assert.equal(h["x-cheepinfra-affinity-token"], "aff_warm_123");
      }

      // 2. 404 disables prefix/warm and falls back to Path C (none) without error
      warmMode = "404";
      warmCalls = 0;
      chatHeaders.length = 0;
      const r2 = await client.runParallelSwarm({
        model: "warm-model",
        sharedContext: longPrefix,
        tasks,
      });
      assert.equal(warmCalls, 1);
      assert.equal(r2.barrierMode, "none");
      assert.ok(r2.results.every((r) => r.status === "ok"));

      // 3. Subsequent run skips /v1/prefix/warm entirely (cached unsupported flag)
      const r3 = await client.runParallelSwarm({
        model: "warm-model",
        sharedContext: longPrefix,
        tasks,
      });
      assert.equal(warmCalls, 1);
      assert.equal(r3.barrierMode, "none");

      // 4. Forced discoverModels resets unsupported latch so warm works again
      warmMode = "ok";
      await client.discoverModels({ force: true });
      const r4 = await client.runParallelSwarm({
        model: "warm-model",
        sharedContext: longPrefix,
        tasks,
      });
      assert.equal(warmCalls, 2);
      assert.equal(r4.barrierMode, "warm");
    } finally {
      await mock.close();
    }
  });

  it("Path C (leader-stagger): gates workers 2..4 on first SSE token, enforces cap timeout, and aborts cleanly", async () => {
    const arrivals: Array<{ idx: string; at: number }> = [];
    let leaderFinishedAt = 0;
    let mode: "token" | "slow" = "token";

    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const idx = String(req.headers["x-cheepinfra-agent-index"] ?? "");
        const at = Date.now();
        arrivals.push({ idx, at });
        res.writeHead(200, { "Content-Type": "text/event-stream" });

        if (idx === "1/4") {
          if (mode === "token") {
            setTimeout(() => {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "first" } }] })}\n\n`);
            }, 40);
            setTimeout(() => {
              leaderFinishedAt = Date.now();
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " end" } }] })}\n\n`);
              res.write("data: [DONE]\n\n");
              res.end();
            }, 220);
          } else {
            // Never emits token before abort/cap
            req.on("close", () => {
              if (!res.writableEnded) res.end();
            });
          }
          return;
        }

        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "follower" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, leaderStaggerCapMs: 120 }),
      );
      const tasks = [
        { title: "T1", prompt: "p1" },
        { title: "T2", prompt: "p2" },
        { title: "T3", prompt: "p3" },
        { title: "T4", prompt: "p4" },
      ];

      // 1. Token-triggered release: followers start after leader's first token, before leader finishes!
      const r1 = await client.runParallelSwarm({
        model: "vanilla-model",
        sharedContext: "SHARED_VANILLA_PREFIX",
        tasks,
      });
      assert.equal(r1.barrierMode, "none");
      assert.equal(arrivals.length, 4);
      const leaderArr = arrivals.find((a) => a.idx === "1/4")!;
      const followers = arrivals.filter((a) => a.idx !== "1/4");
      assert.ok(followers.every((f) => f.at >= leaderArr.at + 25));
      assert.ok(followers.every((f) => f.at < leaderFinishedAt));

      // 2. Bounded cap timeout releases followers even if leader emits no tokens
      mode = "slow";
      arrivals.length = 0;
      const slowClient = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.url,
          autoLoad: false,
          leaderStaggerCapMs: 80,
          requestTimeoutMs: 250,
        }),
      );
      const r2 = await slowClient.runParallelSwarm({
        model: "vanilla-model",
        sharedContext: "SHARED_VANILLA_PREFIX",
        tasks,
      });
      assert.equal(arrivals.length, 4);
      const slowLeader = arrivals.find((a) => a.idx === "1/4")!;
      const slowFollowers = arrivals.filter((a) => a.idx !== "1/4");
      assert.ok(slowFollowers.every((f) => f.at - slowLeader.at >= 60));
      assert.ok(slowFollowers.every((f) => f.at - slowLeader.at < 240));
      assert.ok(r2.results.filter((r) => r.id !== "t1").every((r) => r.status === "ok"));

      // 3. AbortSignal during stagger wait cancels followers without ever dispatching them
      arrivals.length = 0;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 35);
      const abortClient = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false, leaderStaggerCapMs: 2_000 }),
      );
      const r3 = await abortClient.runParallelSwarm({
        model: "vanilla-model",
        sharedContext: "SHARED_VANILLA_PREFIX",
        signal: ac.signal,
        tasks,
      });
      assert.equal(arrivals.length, 1);
      assert.equal(arrivals[0].idx, "1/4");
      assert.ok(r3.results.every((r) => r.status === "cancelled"));
    } finally {
      await mock.close();
    }
  });

  it("Path C retries still stagger wave 2 when wave 1 failed with 429, then skip stagger on wave 3 once warm", async () => {
    const waveArrivals: Array<{ wave: string; idx: string; at: number }> = [];
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const wave = String(req.headers["x-cheepinfra-wave-id"] ?? "");
        const idx = String(req.headers["x-cheepinfra-agent-index"] ?? "");
        waveArrivals.push({ wave, idx, at: Date.now() });

        if (wave === "w_1") {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "0.02",
            "x-cheepinfra-recommended-batch": "2",
          });
          res.end(JSON.stringify({ error: "saturated" }));
          return;
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (wave === "w_2" && idx === "1/4") {
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lead" } }] })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, 45);
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "follow" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.url,
          autoLoad: false,
          leaderStaggerCapMs: 500,
          retryBaseDelayMs: 10,
          retryMaxDelayMs: 50,
        }),
      );
      const res = await client.runParallelSwarm({
        model: "vanilla-retry",
        sharedContext: "SHARED_RETRY_PREFIX",
        tasks: [
          { id: "t1", title: "T1", prompt: "p1" },
          { id: "t2", title: "T2", prompt: "p2" },
          { id: "t3", title: "T3", prompt: "p3" },
          { id: "t4", title: "T4", prompt: "p4" },
        ],
      });
      assert.ok(res.results.every((r) => r.status === "ok"));
      const w2 = waveArrivals.filter((a) => a.wave === "w_2");
      assert.equal(w2.length, 2);
      const w2Lead = w2.find((a) => a.idx === "1/4")!;
      const w2Follow = w2.find((a) => a.idx !== "1/4")!;
      assert.ok(
        w2Follow.at - w2Lead.at >= 30,
        `expected wave 2 stagger >= 30ms, got ${w2Follow.at - w2Lead.at}ms`,
      );
      const w3 = waveArrivals.filter((a) => a.wave === "w_3");
      assert.equal(w3.length, 2);
    } finally {
      await mock.close();
    }
  });

  it("completeSwarm fires on completion/cancel, auto-disables on 404, and sendExtensionHeaders=false suppresses headers and extension endpoints", async () => {
    const completeCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let warmCalls = 0;
    let lastChatHeaders: http.IncomingHttpHeaders = {};
    let lastChatBody: Record<string, unknown> = {};
    let completeStatus = 200;

    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "m-ext",
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    supports_single_flight: false,
                    supports_prefix_warm: true,
                  },
                  swarm: { max_parallel_agents: 8, supports_swarm_release: true },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/prefix/warm") {
        warmCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ affinity_token: "aff_1" }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/swarms/") && req.url.endsWith("/complete")) {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          completeCalls.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") });
          res.writeHead(completeStatus).end();
        });
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          lastChatHeaders = req.headers;
          lastChatBody = JSON.parse(raw || "{}");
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
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }));
      const r1 = await client.runParallelSwarm({
        model: "m1",
        swarmId: "swm_test_complete_1",
        sharedContext: "PFX",
        tasks: [{ title: "T1", prompt: "hello" }],
      });
      assert.equal(r1.results[0].status, "ok");
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(completeCalls.length, 1);
      assert.equal(completeCalls[0].url, "/v1/swarms/swm_test_complete_1/complete");
      assert.equal(completeCalls[0].body.reason, "completed");

      // 404 disables future completeSwarm calls
      completeStatus = 404;
      const ok404 = await client.completeSwarm("swm_404", { reason: "completed" });
      assert.equal(ok404, false);
      assert.equal(completeCalls.length, 2);
      const skipped = await client.completeSwarm("swm_after_404", { reason: "completed" });
      assert.equal(skipped, false);
      assert.equal(completeCalls.length, 2);

      // supportsSwarmRelease: false skips without network call
      const skippedFlag = await client.completeSwarm("swm_no_rel", {
        supportsSwarmRelease: false,
      });
      assert.equal(skippedFlag, false);
      assert.equal(completeCalls.length, 2);

      // sendExtensionHeaders: false suppresses all x-cheepinfra-* headers AND extension endpoints
      completeCalls.length = 0;
      warmCalls = 0;
      const noExtClient = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.url,
          autoLoad: false,
          sendExtensionHeaders: false,
          warmThresholdBytes: 1,
        }),
      );
      await noExtClient.discoverModels();
      await noExtClient.runParallelSwarm({
        model: "m-ext",
        sharedContext: "PFX_LONG_ENOUGH",
        tasks: [
          { title: "T1", prompt: "hi 1" },
          { title: "T2", prompt: "hi 2" },
        ],
      });
      await new Promise((r) => setTimeout(r, 40));
      const ciHeaders = Object.keys(lastChatHeaders).filter((k) =>
        k.toLowerCase().startsWith("x-cheepinfra-"),
      );
      assert.deepEqual(ciHeaders, []);
      assert.equal(warmCalls, 0);
      assert.equal(completeCalls.length, 0);
      assert.match(String(lastChatBody.prompt_cache_key ?? ""), /^ci_pfx_[a-f0-9]{16}$/);
    } finally {
      await mock.close();
    }
  });

  it("falls back to Path C leader-stagger when sendExtensionHeaders is false even if supports_single_flight is true", async () => {
    const arrivals: Array<{ task: string; atMs: number; headers: http.IncomingHttpHeaders }> = [];
    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "m-sf",
                cheepinfra: {
                  status: "ready",
                  prefix_cache: { supports_single_flight: true, supports_prefix_warm: true },
                  swarm: { max_parallel_agents: 4, optimal_batch_sizes: [1, 4] },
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
          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const task = body.messages[body.messages.length - 1]?.content ?? "";
          arrivals.push({ task, atMs: Date.now(), headers: req.headers });
          const delayMs = task === "leader" ? 80 : 10;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${task}` } }] })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, delayMs);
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
          sendExtensionHeaders: false,
          leaderStaggerCapMs: 500,
        }),
      );
      await client.discoverModels();
      const res = await client.runParallelSwarm({
        model: "m-sf",
        sharedContext: "SHARED_PREFIX_SF",
        tasks: [
          { title: "Leader", prompt: "leader" },
          { title: "Follower", prompt: "follower" },
        ],
      });
      assert.equal(res.barrierMode, "none");
      assert.equal(arrivals.length, 2);
      assert.equal(arrivals[0].task, "leader");
      assert.ok(arrivals[1].atMs - arrivals[0].atMs >= 50, `expected follower staggered behind leader, gap=${arrivals[1].atMs - arrivals[0].atMs}ms`);
      assert.deepEqual(
        Object.keys(arrivals[0].headers).filter((k) => k.toLowerCase().startsWith("x-cheepinfra-")),
        [],
      );
    } finally {
      await mock.close();
    }
  });

  it("does not mark prefixKnownWarm=true on non-retryable worker errors in wave 1", async () => {
    let calls = 0;
    const seenByTask = new Map<string, number>();
    let wave2LeaderStart = 0;
    let wave2FollowerStart = 0;
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          calls += 1;
          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const task = body.messages[body.messages.length - 1]?.content ?? "";
          const attempt = (seenByTask.get(task) ?? 0) + 1;
          seenByTask.set(task, attempt);
          if (task === "w1-leader") {
            res.writeHead(400, {
              "Content-Type": "application/json",
              "x-cheepinfra-recommended-batch": "2",
            });
            res.end(JSON.stringify({ error: "bad_request" }));
            return;
          }
          if ((task === "w1-f1" || task === "w1-f2") && attempt === 1) {
            res.writeHead(503, {
              "Content-Type": "application/json",
              "Retry-After": "0.01",
              "x-cheepinfra-recommended-batch": "2",
            });
            res.end(JSON.stringify({ error: "retry" }));
            return;
          }
          if (wave2LeaderStart === 0) {
            wave2LeaderStart = Date.now();
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            setTimeout(() => {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${task}` } }] })}\n\n`);
              res.write("data: [DONE]\n\n");
              res.end();
            }, 80);
            return;
          }
          if (wave2FollowerStart === 0) {
            wave2FollowerStart = Date.now();
          }
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${task}` } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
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
          maxRetries: 1,
          retryBaseDelayMs: 10,
          leaderStaggerCapMs: 500,
        }),
      );
      const res = await client.runParallelSwarm({
        model: "m-err",
        sharedContext: "SHARED_PREFIX_ERR",
        tasks: [
          { id: "l1", title: "L1", prompt: "w1-leader" },
          { id: "f1", title: "F1", prompt: "w1-f1" },
          { id: "f2", title: "F2", prompt: "w1-f2" },
        ],
      });
      assert.equal(res.results[0].status, "error");
      assert.equal(res.results[1].status, "ok");
      assert.equal(res.results[2].status, "ok");
      assert.ok(wave2LeaderStart > 0 && wave2FollowerStart > 0);
      assert.ok(
        wave2FollowerStart - wave2LeaderStart >= 50,
        `expected wave 2 follower to stagger after wave 1 error, gap=${wave2FollowerStart - wave2LeaderStart}ms`,
      );
      assert.ok(calls >= 5);
    } finally {
      await mock.close();
    }
  });

  it("runParallelSwarm computes barrierMs and stragglerRatio and records them in TelemetryTracker", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const task = body.messages[body.messages.length - 1]?.content ?? "";
          const delayMs = task === "slow" ? 110 : 25;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `ok:${task}` } }] })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, delayMs);
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, autoLoad: false }),
        telemetry,
      );
      const res = await client.runParallelSwarm({
        model: "m-barrier",
        tasks: [
          { title: "Fast1", prompt: "fast1" },
          { title: "Fast2", prompt: "fast2" },
          { title: "Slow", prompt: "slow" },
        ],
      });
      assert.ok(typeof res.barrierMs === "number" && res.barrierMs >= 90);
      assert.ok(typeof res.stragglerRatio === "number" && res.stragglerRatio > 1.5);
      const snap = telemetry.snapshot();
      assert.equal(snap.barrierP95Ms, Math.round(res.barrierMs * 10) / 10);
      assert.equal(snap.avgStragglerRatio, res.stragglerRatio);
    } finally {
      await mock.close();
    }
  });
});

describe("swarm/1 v0.3.0 wire lockstep & 4-tier batch telemetry", () => {
  it("D1: GET /v1/models sends x-cheepinfra-protocol: swarm/1 when enabled and omits extension headers when disabled", async () => {
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        seenHeaders.push({ ...req.headers });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "model-b8",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                },
              },
              {
                id: "model-b16",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { max_parallel_agents: 16, optimal_batch_sizes: [1, 8, 16] },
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
      const enabledClient = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, sendExtensionHeaders: true }),
      );
      const models = await enabledClient.discoverModels();
      assert.equal(models.length, 2);
      assert.equal(models[0].swarm.maxParallelAgents, 8);
      assert.equal(models[1].swarm.maxParallelAgents, 16);
      assert.equal(seenHeaders[0]["x-cheepinfra-client"], "opencode-plugin");
      assert.equal(seenHeaders[0]["x-cheepinfra-protocol"], SWARM_PROTOCOL_VERSION);

      const disabledClient = new CheepInfraClient(
        resolveConfig({ baseUrl: mock.url, sendExtensionHeaders: false }),
      );
      await disabledClient.discoverModels({ force: true });
      assert.equal(seenHeaders[1]["x-cheepinfra-client"], undefined);
      assert.equal(seenHeaders[1]["x-cheepinfra-protocol"], undefined);
    } finally {
      await mock.close();
    }
  });

  it("D3 & D7: parses extended TTFT headers, stream metadata, rejects invalid occupancy, and avoids double-counting", () => {
    const parsed = parseSwarmResponseHeaders({
      "x-cheepinfra-batch-size": "6",
      "x-cheepinfra-cache-status": "hit",
      "x-cheepinfra-coalesced-wait-ms": "12.5",
      "x-cheepinfra-prefix-aligned-tokens": "1024",
      "x-cheepinfra-prefix-unaligned-tokens": "128",
      "x-cheepinfra-queue-depth": "3",
      "x-cheepinfra-straggler-boosted": "true",
      "x-cheepinfra-batch-occupancy": "0.75",
      "x-cheepinfra-batch-bucket": "8",
    });
    assert.deepEqual(parsed, {
      batchSize: 6,
      cacheStatus: "hit",
      coalescedWaitMs: 12.5,
      prefixAlignedTokens: 1024,
      prefixUnalignedTokens: 128,
      queueDepth: 3,
      stragglerBoosted: true,
      physicalBatchOccupancy: 0.75,
      compiledBatchBucket: 8,
    });

    // Alias headers + out-of-range / NaN occupancy rejection
    const aliasParsed = parseSwarmResponseHeaders({
      "x-cheepinfra-physical-batch-occupancy": "1.25",
      "x-cheepinfra-compiled-batch-bucket": "16",
      "x-cheepinfra-straggler-boosted": "false",
    });
    assert.equal(aliasParsed.physicalBatchOccupancy, undefined);
    assert.equal(aliasParsed.compiledBatchBucket, 16);
    assert.equal(aliasParsed.stragglerBoosted, false);

    const nanParsed = parseSwarmResponseHeaders({
      "x-cheepinfra-batch-occupancy": "NaN",
      "x-cheepinfra-batch-bucket": "0",
    });
    assert.equal(nanParsed.physicalBatchOccupancy, undefined);
    assert.equal(nanParsed.compiledBatchBucket, undefined);

    const streamMeta = parseCheepInfraStreamMeta({
      straggler_boosted: true,
      coalesced_wait_ms: 8.5,
      cache_status: "coalesced",
      prefix_aligned_tokens: 2048,
      prefix_unaligned_tokens: 64,
      queue_depth: 5,
      batch_size: 7,
      physical_batch_occupancy: 0.875,
      compiled_batch_bucket: 8,
    });
    assert.deepEqual(streamMeta, {
      stragglerBoosted: true,
      coalescedWaitMs: 8.5,
      cacheStatus: "coalesced",
      prefixAlignedTokens: 2048,
      prefixUnalignedTokens: 64,
      queueDepth: 5,
      batchSize: 7,
      physicalBatchOccupancy: 0.875,
      compiledBatchBucket: 8,
    });

    const camelMeta = parseCheepInfraStreamMeta({
      batchOccupancy: 0.5,
      batchBucket: 4,
      stragglerBoosted: false,
      queueDepth: 2,
    });
    assert.deepEqual(camelMeta, {
      physicalBatchOccupancy: 0.5,
      compiledBatchBucket: 4,
      stragglerBoosted: false,
      queueDepth: 2,
    });

    const merged = mergeSwarmStreamMeta(
      { batchSize: 6, pinGrantedS: 30, cacheStatus: "hit" },
      { physicalBatchOccupancy: 0.75, compiledBatchBucket: 8 },
    );
    assert.equal(merged.batchSize, 6);
    assert.equal(merged.pinGrantedS, 30);
    assert.equal(merged.cacheStatus, "hit");
    assert.equal(merged.physicalBatchOccupancy, 0.75);
    assert.equal(merged.compiledBatchBucket, 8);

    // Zero double-counting: repeating header fields in streamMeta MUST NOT double-count
    const telemetry = new TelemetryTracker();
    const h1 = telemetry.recordHttpResponse({
      "x-cheepinfra-batch-size": "6",
      "x-cheepinfra-cache-status": "hit",
      "x-cheepinfra-coalesced-wait-ms": "20",
      "x-cheepinfra-prefix-aligned-tokens": "1000",
      "x-cheepinfra-prefix-unaligned-tokens": "200",
      "x-cheepinfra-queue-depth": "4",
      "x-cheepinfra-straggler-boosted": "true",
      "x-cheepinfra-batch-occupancy": "0.75",
      "x-cheepinfra-batch-bucket": "8",
    });
    telemetry.recordStreamMeta(
      {
        batchSize: 6,
        cacheStatus: "hit",
        coalescedWaitMs: 20,
        prefixAlignedTokens: 1000,
        prefixUnalignedTokens: 200,
        queueDepth: 4,
        stragglerBoosted: true,
        physicalBatchOccupancy: 0.75,
        compiledBatchBucket: 8,
      },
      h1.recorded,
    );
    // Request 2: header reports stragglerBoosted=false, final chunk upgrades to true -> counted once
    const h2 = telemetry.recordHttpResponse({
      "x-cheepinfra-straggler-boosted": "false",
    });
    telemetry.recordStreamMeta(
      {
        stragglerBoosted: true,
        queueDepth: 6,
        prefixAlignedTokens: 500,
        prefixUnalignedTokens: 0,
        physicalBatchOccupancy: 0.5,
        compiledBatchBucket: 4,
      },
      h2.recorded,
    );
    const snap = telemetry.snapshot();
    assert.equal(snap.cacheStatusCounts.hit, 1);
    assert.equal(snap.avgCoalescedWaitMs, 20);
    assert.equal(snap.prefixAlignedTokens, 1500);
    assert.equal(snap.prefixUnalignedTokens, 200);
    assert.equal(snap.prefixAlignmentPct, 88.2);
    assert.equal(snap.stragglerBoostCount, 2);
    assert.equal(snap.peakQueueDepth, 6);
    assert.equal(snap.lastQueueDepth, 6);
    assert.equal(snap.physicalBatchOccupancy.samples, 2);
    assert.equal(snap.physicalBatchOccupancy.peak, 0.75);
    assert.equal(snap.physicalBatchOccupancy.last, 0.5);
    assert.equal(snap.physicalBatchOccupancy.avg, 0.625);
    assert.equal(snap.physicalBatchOccupancy.lastBucket, 4);
  });

  it("4-tier telemetry strictly separates requested=16, simultaneous=8, serverBatch=6, occupancy=0.75 and leaves vanilla unreported", async () => {
    let inflight = 0;
    let mode: "reported" | "vanilla" = "reported";
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m-split",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  prefix_cache: { supports_single_flight: true },
                  swarm: {
                    max_parallel_agents: 16,
                    optimal_batch_sizes: [1, 4, 8, 16],
                    recommended_batch_size: 8,
                  },
                },
              },
              {
                id: "m-vanilla",
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        inflight += 1;
        res.on("close", () => {
          inflight = Math.max(0, inflight - 1);
        });
        req.resume();
        req.on("end", () => {
          const headers: Record<string, string> =
            mode === "reported"
              ? {
                  "Content-Type": "text/event-stream",
                  "x-cheepinfra-batch-size": "6",
                  "x-cheepinfra-batch-occupancy": "0.75",
                  "x-cheepinfra-batch-bucket": "8",
                  "x-cheepinfra-prefix-aligned-tokens": "512",
                  "x-cheepinfra-prefix-unaligned-tokens": "64",
                  "x-cheepinfra-queue-depth": "2",
                }
              : {
                  "Content-Type": "text/event-stream",
                };
          res.writeHead(200, headers);
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: {} }],
                usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } },
                ...(mode === "reported"
                  ? {
                      cheepinfra: {
                        straggler_boosted: true,
                        batch_size: 6,
                        physical_batch_occupancy: 0.75,
                        compiled_batch_bucket: 8,
                        prefix_aligned_tokens: 512,
                        prefix_unaligned_tokens: 64,
                        queue_depth: 2,
                      },
                    }
                  : {}),
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }, 25);
        });
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/complete")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      // Case 1: 4 distinct numbers on swarm/1 server
      const t1 = new TelemetryTracker();
      const c1 = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }), t1);
      await c1.discoverModels();
      const tasks16 = Array.from({ length: 16 }, (_, i) => ({
        id: `t${i + 1}`,
        title: `Task ${i + 1}`,
        prompt: `run ${i + 1}`,
      }));
      const r1 = await c1.runParallelSwarm({
        model: "m-split",
        sharedContext: "SHARED",
        tasks: tasks16,
      });
      assert.equal(r1.executionPath, "runParallelSwarm");
      assert.equal(r1.requestedConcurrency, 16);
      assert.equal(r1.peakSimultaneousAgents, 8);
      assert.equal(r1.peakServerBatchSize, 6);
      assert.equal(r1.peakPhysicalBatchOccupancy, 0.75);
      assert.equal(r1.avgPhysicalBatchOccupancy, 0.75);

      const s1 = t1.snapshot();
      assert.deepEqual(s1.requestedConcurrency, { peak: 16, last: 16 });
      assert.deepEqual(s1.actualSimultaneousExecution, { peak: 8, last: 8 });
      assert.deepEqual(s1.serverReportedBatchSize, { peak: 6, last: 6 });
      assert.equal(s1.peakBatchSize, 6);
      assert.equal(s1.lastBatchSize, 6);
      assert.equal(s1.physicalBatchOccupancy.peak, 0.75);
      assert.equal(s1.physicalBatchOccupancy.avg, 0.75);
      assert.equal(s1.physicalBatchOccupancy.last, 0.75);
      assert.equal(s1.physicalBatchOccupancy.samples, 16);
      assert.equal(s1.physicalBatchOccupancy.lastBucket, 8);
      assert.equal(s1.stragglerBoostCount, 16);
      assert.equal(s1.prefixAlignedTokens, 16 * 512);
      assert.equal(s1.prefixUnalignedTokens, 16 * 64);

      const md1 = t1.formatMarkdownReceipt();
      assert.match(md1, /requested concurrency:.*`16`/);
      assert.match(md1, /actual simultaneous execution:.*`8`/);
      assert.match(md1, /server inference batch size:.*`B=6`/);
      assert.match(md1, /physical batch occupancy:.*`75\.0%`.*bucket `8`/);
      assert.match(md1, /prefix alignment:/);
      assert.match(md1, /straggler boosts:/);
      assert.match(md1, /queue depth:/);

      // Case 2: Vanilla endpoint never fabricates server batch size or occupancy
      mode = "vanilla";
      const t2 = new TelemetryTracker();
      const c2 = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }), t2);
      await c2.discoverModels();
      const r2 = await c2.runParallelSwarm({
        model: "m-vanilla",
        tasks: [
          { title: "A", prompt: "a" },
          { title: "B", prompt: "b" },
          { title: "C", prompt: "c" },
          { title: "D", prompt: "d" },
        ],
      });
      assert.equal(r2.requestedConcurrency, 4);
      assert.equal(r2.peakSimultaneousAgents, 4);
      assert.equal(r2.peakServerBatchSize, undefined);
      assert.equal(r2.peakPhysicalBatchOccupancy, undefined);

      const s2 = t2.snapshot();
      assert.deepEqual(s2.serverReportedBatchSize, { peak: null, last: null });
      assert.equal(s2.peakBatchSize, 0);
      assert.equal(s2.lastBatchSize, 0);
      assert.deepEqual(s2.physicalBatchOccupancy, {
        peak: null,
        last: null,
        avg: null,
        samples: 0,
        lastBucket: null,
      });
      const md2 = t2.formatMarkdownReceipt();
      assert.match(md2, /server inference batch size:\*\* — \(unreported\)/);
      assert.match(md2, /physical batch occupancy:\*\* — \(unreported\)/);
    } finally {
      await mock.close();
    }
  });

  it("D4: warmPrefix sends explicit messages[] and records honest 1x uncached prefill billing", async () => {
    let warmBody: Record<string, unknown> | undefined;
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m-warm",
                pricing: {
                  prompt: "0.00000100",
                  completion: "0.00000200",
                  input_cache_read: "0.00000010",
                },
                cheepinfra: {
                  prefix_cache: { supports_prefix_warm: true },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/prefix/warm") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          warmBody = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, {
            "Content-Type": "application/json",
            "x-cheepinfra-cache-status": "miss",
            "x-cheepinfra-cache-pin-granted-s": "25",
            "x-cheepinfra-affinity-token": "tok_warm_1",
          });
          res.end(
            JSON.stringify({
              ok: true,
              prompt_tokens: 4096,
              page_aligned_tokens: 4096,
              pin_ttl_s: 25,
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }), telemetry);
      await client.discoverModels();
      const explicitMsgs = [
        { role: "system" as const, content: "Exact system prompt" },
        { role: "developer" as const, content: "Exact dev prompt" },
      ] as any;
      const warmRes = await client.warmPrefix({
        model: "m-warm",
        cacheKey: "ci_v1_root_abc",
        prefixHash: "sha256:0123",
        prefixBytes: 20480,
        prefix: "fallback-ignored",
        messages: explicitMsgs,
      });
      assert.equal(warmRes.ok, true);
      assert.equal(warmRes.affinityToken, "tok_warm_1");
      assert.equal(warmRes.cacheStatus, "miss");
      assert.equal(warmRes.prefixAlignedTokens, 4096);
      assert.deepEqual(warmBody?.messages, explicitMsgs);

      const snap = telemetry.snapshot();
      assert.equal(snap.promptTokens, 4096);
      assert.equal(snap.cachedPromptTokens, 0);
      assert.equal(snap.cacheHitPct, 0);
      assert.equal(snap.estimatedInputSavingsUsd, 0);
      assert.equal(snap.cacheStatusCounts.miss, 1);
      assert.equal(snap.lastPinGrantedS, 25);
      assert.equal(snap.prefixAlignedTokens, 4096);
    } finally {
      await mock.close();
    }
  });

  it("D5: rotates affinity token mid-swarm (tok_1 -> tok_2) across waves", async () => {
    const seenTokens: Array<string | undefined> = [];
    let callNum = 0;
    const mock = await listenMockServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m-rot",
                cheepinfra: {
                  swarm: { max_parallel_agents: 4, recommended_batch_size: 2 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        req.resume();
        req.on("end", () => {
          callNum += 1;
          seenTokens.push(req.headers["x-cheepinfra-affinity-token"] as string | undefined);
          const nextToken = callNum <= 2 ? "tok_2" : "tok_3";
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "x-cheepinfra-affinity-token": nextToken,
          });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/complete")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const client = new CheepInfraClient(resolveConfig({ baseUrl: mock.url, autoLoad: false }));
      await client.discoverModels();
      const res = await client.runParallelSwarm({
        model: "m-rot",
        affinityToken: "tok_1",
        tasks: [
          { title: "1", prompt: "1" },
          { title: "2", prompt: "2" },
          { title: "3", prompt: "3" },
          { title: "4", prompt: "4" },
        ],
      });
      assert.deepEqual(seenTokens.slice(0, 2), ["tok_1", "tok_1"]);
      assert.deepEqual(seenTokens.slice(2, 4), ["tok_2", "tok_2"]);
      assert.equal(res.affinityToken, "tok_3");
    } finally {
      await mock.close();
    }
  });

  it("emits live streaming progress snapshots with estimated->exact tok/s reconciliation and zero dangling timers", async () => {
    const mock = await listenMockServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "12345678".repeat(5) } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "abcdefgh".repeat(5) } }] })}\n\n`);
        }, 190);
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {} }],
              usage: { prompt_tokens: 200, completion_tokens: 42, prompt_tokens_details: { cached_tokens: 150 } },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 280);
        return;
      }
      res.writeHead(204).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: mock.url,
          autoLoad: false,
          experimentalAutoBatchTps: true,
        }),
      );
      const updates: Array<{
        phase: string;
        liveAggTokPerSec?: number | null;
        isEstimatedTokPerSec?: boolean;
        cacheHitPct?: number;
        state?: string;
      }> = [];

      const res = await client.runParallelSwarm({
        model: "live-model",
        tasks: [
          { id: "a", title: "Alpha", prompt: "go a" },
          { id: "b", title: "Beta", prompt: "go b" },
        ],
        onProgress: (p) => {
          updates.push({
            phase: p.phase,
            liveAggTokPerSec: p.liveAggTokPerSec,
            isEstimatedTokPerSec: p.isEstimatedTokPerSec,
            cacheHitPct: p.cacheHitPct,
            state: p.snapshot?.workers[0]?.state,
          });
        },
      });

      assert.equal(res.autoBatchTarget, 2 <= 8 ? 8 : 8);
      assert.equal(res.autoBatchObjective, "tasks_per_hour");
      assert.ok(updates.some((u) => u.state === "warming"), "Expected warming transition");
      assert.ok(updates.some((u) => u.state === "streaming"), "Expected streaming transition");
      assert.ok(
        updates.some((u) => u.isEstimatedTokPerSec === true && (u.liveAggTokPerSec ?? 0) > 0),
        "Expected live estimated tok/s while streaming",
      );
      const finalUpdate = updates[updates.length - 1];
      assert.equal(finalUpdate.phase, "done");
      assert.equal(finalUpdate.isEstimatedTokPerSec, false);
      assert.equal(finalUpdate.cacheHitPct, 75);
      assert.ok((finalUpdate.liveAggTokPerSec ?? 0) > 0);
    } finally {
      await mock.close();
    }
  });

  it("caps concurrent runParallelSwarm calls at globalMaxActiveSequences=8, reclaims slots before retry backoff, and records prefix amortization & escalations", async () => {
    let inflight = 0;
    let peakInflight = 0;
    let injected429 = false;
    let activeDuringBackoff = -1;
    let otherStartedDuringBackoff = false;
    let backoffStartMs = 0;

    const mock = await listenMockServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "cap-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 16, optimal_batch_sizes: [1, 4, 8, 16] },
                  prefix_cache: { supports_single_flight: true },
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
          const body = JSON.parse(raw) as { messages: Array<{ content: string }> };
          const prompt = body.messages[body.messages.length - 1]?.content ?? "";
          inflight += 1;
          if (inflight > peakInflight) peakInflight = inflight;

          if (prompt === "retry-me" && !injected429) {
            injected429 = true;
            backoffStartMs = Date.now();
            inflight -= 1;
            res.writeHead(429, {
              "Content-Type": "application/json",
              "Retry-After": "0.08",
            });
            res.end(JSON.stringify({ error: "rate limited" }));
            return;
          }

          if (backoffStartMs > 0 && Date.now() - backoffStartMs < 70 && prompt !== "retry-me") {
            otherStartedDuringBackoff = true;
            activeDuringBackoff = inflight;
          }

          const reply =
            prompt === "escalate-me"
              ? 'Blocked.\n```cheepinfra-escalation\n{"needed":true,"reason":"Auth ambiguous","blockingDecision":"Pick auth scheme","options":["JWT","Session"]}\n```'
              : `ok:${prompt}`;

          setTimeout(() => {
            inflight -= 1;
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
            res.write(
              `data: ${JSON.stringify({
                usage: {
                  prompt_tokens: 1000,
                  completion_tokens: 20,
                  prompt_tokens_details: { cached_tokens: 875 },
                },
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
          globalMaxActiveSequences: 8,
          retryBaseDelayMs: 20,
        }),
      );
      await client.discoverModels();

      const tasksA = Array.from({ length: 8 }, (_, i) => ({
        id: `a${i}`,
        title: `A${i}`,
        prompt: i === 0 ? "escalate-me" : `a-${i}`,
      }));
      const tasksB = Array.from({ length: 8 }, (_, i) => ({
        id: `b${i}`,
        title: `B${i}`,
        prompt: i === 0 ? "retry-me" : `b-${i}`,
      }));

      const [resA, resB] = await Promise.all([
        client.runParallelSwarm({ model: "cap-model", tasks: tasksA, sharedContext: "CTX" }),
        client.runParallelSwarm({ model: "cap-model", tasks: tasksB, sharedContext: "CTX" }),
      ]);

      assert.ok(peakInflight <= 8, `Expected peakInflight <= 8, got ${peakInflight}`);
      assert.equal(otherStartedDuringBackoff, true, "Expected queued worker to claim slot during retry backoff");
      assert.ok(activeDuringBackoff >= 1);
      assert.ok(client.getConcurrencyBudget().snapshot().slotReclamations > 0);

      assert.equal(resA.escalationNeeded, true);
      assert.equal(resA.escalations?.length, 1);
      assert.equal(resA.firstWaveCacheHitPct, 87.5);
      assert.equal(resA.firstWaveTheoreticalMaxCachePct, 87.5);
      assert.equal(resA.firstWaveCacheEfficiencyPct, 100);
      assert.ok((resA.effectivePromptTokPerSec ?? 0) > 0);
      assert.ok(resB.results.every((r) => r.status === "ok"));
    } finally {
      await mock.close();
    }
  });
});
