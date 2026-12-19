import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  CheepInfraClient,
  TelemetryTracker,
  buildSwarmSystemGuidance,
  computePrefixCacheKey,
  createRunId,
  deduplicateTasks,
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
      assert.equal(models.length, 2);
      assert.equal(models[0].swarm.maxParallelAgents, 16);
      assert.deepEqual(models[0].swarm.optimalBatchSizes, [1, 4, 8, 16]);
      assert.equal(models[0].contextWindow, 131072);

      // Plain OpenAI entry gets safe defaults
      assert.equal(models[1].status, "ready");
      assert.deepEqual(models[1].effortLevels, ["low", "medium", "high"]);
      assert.equal(models[1].swarm.maxParallelAgents, 8);
      assert.equal(models[1].supportsPrefixCache, true);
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
});
