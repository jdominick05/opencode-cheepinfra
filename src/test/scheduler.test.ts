import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  CheepInfraClient,
  SseStreamInspector,
  TelemetryTracker,
  ToolCallAccumulator,
  computeWaveBarrierMetrics,
  executeToolBarrier,
  extractMessageToolCalls,
  parseSseDataLine,
  resolveConfig,
} from "../core/index.js";
import type { ChatToolDefinition } from "../core/index.js";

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

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sseFrame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

const SAMPLE_TOOLS: ChatToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "grep_code",
      description: "Search source files",
      parameters: {
        required: ["query"],
        type: "object",
        properties: {
          query: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from disk",
      parameters: {
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
        type: "object",
      },
    },
  },
];

describe("SSE tool-call delta accumulation", () => {
  it("accumulates multi-chunk parallel tool_calls alongside reasoning and content", () => {
    const inspector = new SseStreamInspector();
    const acc = new ToolCallAccumulator();
    let reasoning = "";
    let content = "";
    let firstTokenEvents = 0;

    const raw = [
      sseFrame({ choices: [{ delta: { reasoning_content: "Thinking..." } }] }),
      sseFrame({
        choices: [
          {
            delta: {
              content: "Let me inspect ",
              tool_calls: [
                {
                  index: 1,
                  id: "call_second",
                  type: "function",
                  function: { name: "grep_", arguments: '{"qu' },
                },
                {
                  index: 0,
                  id: "call_first",
                  type: "function",
                  function: { name: "read_file", arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      }),
      sseFrame({
        choices: [
          {
            delta: {
              content: "both files.",
              tool_calls: [
                { index: 1, function: { name: "code", arguments: 'ery":"foo"}' } },
                { index: 0, function: { arguments: 'th":"a.ts"}' } },
              ],
            },
          },
        ],
      }),
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const onEvt = (evt: ReturnType<typeof parseSseDataLine>) => {
      if (!evt || evt.done) return;
      if (evt.firstToken) firstTokenEvents += 1;
      if (evt.reasoningDelta) reasoning += evt.reasoningDelta;
      if (evt.contentDelta) content += evt.contentDelta;
      if (evt.toolCallDeltas) acc.addDeltas(evt.toolCallDeltas);
    };

    // Split mid-frame to ensure streaming boundary handling works.
    for (let i = 0; i < raw.length; i += 23) {
      inspector.feed(encoder.encode(raw.slice(i, i + 23)), onEvt);
    }
    inspector.finish(onEvt);

    assert.equal(reasoning, "Thinking...");
    assert.equal(content, "Let me inspect both files.");
    assert.equal(firstTokenEvents, 3);
    assert.deepEqual(acc.finalize(), [
      {
        id: "call_first",
        type: "function",
        function: { name: "read_file", arguments: '{"path":"a.ts"}' },
      },
      {
        id: "call_second",
        type: "function",
        function: { name: "grep_code", arguments: '{"query":"foo"}' },
      },
    ]);
  });

  it("assigns deterministic fallback call_<index> when id is omitted and skips empty entries", () => {
    const acc = new ToolCallAccumulator();
    acc.addDeltas([
      { index: 0, type: "function" },
      { index: 2, function: { name: "lookup", arguments: '{"k":1}' } },
    ]);
    assert.deepEqual(acc.finalize(), [
      {
        id: "call_2",
        type: "function",
        function: { name: "lookup", arguments: '{"k":1}' },
      },
    ]);

    const plainEvt = parseSseDataLine(sseFrame({ choices: [{ delta: { content: "hi" } }] }));
    assert.ok(plainEvt);
    assert.equal("toolCallDeltas" in plainEvt, false);
  });

  it("handles incremental, repeat-full-name, and cumulative-prefix function.name chunks", () => {
    const acc = new ToolCallAccumulator();
    // Incremental fragment provider (OpenAI / vLLM / DeepSeek)
    acc.addDeltas([{ index: 0, id: "c0", function: { name: "get_", arguments: "{" } }]);
    acc.addDeltas([{ index: 0, function: { name: "weather", arguments: "}" } }]);
    // Repeat-full-name provider
    acc.addDeltas([{ index: 1, id: "c1", function: { name: "get_weather", arguments: "{" } }]);
    acc.addDeltas([{ index: 1, function: { name: "get_weather", arguments: "}" } }]);
    // Cumulative-prefix provider
    acc.addDeltas([{ index: 2, id: "c2", function: { name: "get_", arguments: "{" } }]);
    acc.addDeltas([{ index: 2, function: { name: "get_weather", arguments: "}" } }]);

    assert.deepEqual(acc.finalize(), [
      { id: "c0", type: "function", function: { name: "get_weather", arguments: "{}" } },
      { id: "c1", type: "function", function: { name: "get_weather", arguments: "{}" } },
      { id: "c2", type: "function", function: { name: "get_weather", arguments: "{}" } },
    ]);
  });

  it("extracts tool_calls from non-streaming message objects", () => {
    const calls = extractMessageToolCalls({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "tc_1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } },
        { type: "function", function: { name: "grep_code", arguments: { query: "bar" } } },
        { type: "function", function: {} },
      ],
    });
    assert.deepEqual(calls, [
      { id: "tc_1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } },
      { id: "call_1", type: "function", function: { name: "grep_code", arguments: '{"query":"bar"}' } },
    ]);
  });
});

describe("scheduler helpers", () => {
  it("computeWaveBarrierMetrics computes barrierMs and stragglerRatio", () => {
    assert.deepEqual(computeWaveBarrierMetrics([]), {});
    assert.deepEqual(computeWaveBarrierMetrics([120]), {});
    assert.deepEqual(computeWaveBarrierMetrics([100, 100, 250]), {
      barrierMs: 250,
      stragglerRatio: 2.5,
    });
    assert.deepEqual(computeWaveBarrierMetrics([100, 200]), {
      barrierMs: 200,
      stragglerRatio: 1.33,
    });
  });

  it("executeToolBarrier runs concurrently, reports parseError, and converts throws/timeouts to JSON errors", async () => {
    let active = 0;
    let peakActive = 0;
    const seenParseErrors: Record<string, string | undefined> = {};

    const res = await executeToolBarrier(
      [
        {
          workerIndex: 0,
          workerId: "w0",
          taskTitle: "W0",
          turn: 1,
          toolCall: { id: "c1", type: "function", function: { name: "ok_tool", arguments: '{"v":1}' } },
        },
        {
          workerIndex: 0,
          workerId: "w0",
          taskTitle: "W0",
          turn: 1,
          toolCall: { id: "c2", type: "function", function: { name: "bad_json", arguments: "{oops" } },
        },
        {
          workerIndex: 1,
          workerId: "w1",
          taskTitle: "W1",
          turn: 1,
          toolCall: { id: "c3", type: "function", function: { name: "throw_tool", arguments: "{}" } },
        },
        {
          workerIndex: 1,
          workerId: "w1",
          taskTitle: "W1",
          turn: 1,
          toolCall: { id: "c4", type: "function", function: { name: "slow_tool", arguments: "{}" } },
        },
      ],
      async (ctx) => {
        active += 1;
        if (active > peakActive) peakActive = active;
        seenParseErrors[ctx.toolCall.id] = ctx.parseError;
        try {
          if (ctx.toolCall.function.name === "throw_tool") {
            throw new Error("boom");
          }
          if (ctx.toolCall.function.name === "slow_tool") {
            await new Promise((r) => setTimeout(r, 250));
            return { late: true };
          }
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, id: ctx.toolCall.id };
        } finally {
          active -= 1;
        }
      },
      { toolTimeoutMs: 60 },
    );

    assert.equal(res.aborted, false);
    assert.equal(res.totalToolCalls, 4);
    assert.ok(peakActive >= 2, `Expected concurrent execution, got peakActive=${peakActive}`);
    assert.ok(seenParseErrors.c2, "Expected parseError for malformed JSON arguments");

    const w0Msgs = res.resultsByWorker.get(0) ?? [];
    assert.equal(w0Msgs.length, 2);
    assert.deepEqual(JSON.parse(w0Msgs[0].content ?? ""), { ok: true, id: "c1" });
    assert.deepEqual(JSON.parse(w0Msgs[1].content ?? ""), { ok: true, id: "c2" });

    const w1Msgs = res.resultsByWorker.get(1) ?? [];
    assert.equal(w1Msgs.length, 2);
    assert.deepEqual(JSON.parse(w1Msgs[0].content ?? ""), { error: "boom" });
    const timeoutErr = JSON.parse(w1Msgs[1].content ?? "") as { error: string };
    assert.match(timeoutErr.error, /timed out/i);
  });
});

describe("CheepInfraClient.runSwarmWaves integration", () => {
  it("runs a 2-turn B=3 multi-worker tool loop with shared cache key, affinity token, adaptive pin, and release", async () => {
    const capturedCompletions: Array<{
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    const completedSwarms: Array<{ url: string; body: Record<string, unknown> }> = [];
    const warmCalls: Array<Record<string, unknown>> = [];

    const server = await listenMockServer(async (req, res) => {
      const url = req.url ?? "";
      if (url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "test-model",
                pricing: {
                  prompt: "0.000001",
                  completion: "0.000002",
                  input_cache_read: "0.0000002",
                },
                cheepinfra: {
                  status: "ready",
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    supports_single_flight: false,
                    supports_prefix_warm: true,
                    max_pin_ttl_s: 60,
                  },
                  swarm: {
                    enabled: true,
                    max_parallel_agents: 8,
                    optimal_batch_sizes: [1, 2, 4, 8],
                    supports_swarm_release: true,
                  },
                },
              },
            ],
          }),
        );
        return;
      }

      if (url === "/v1/prefix/warm") {
        const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
        warmCalls.push(body);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "x-cheepinfra-affinity-token": "aff_warm_1",
        });
        res.end(JSON.stringify({ ok: true, affinity_token: "aff_warm_1" }));
        return;
      }

      if (url.startsWith("/v1/swarms/") && url.endsWith("/complete")) {
        const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
        completedSwarms.push({ url, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url === "/v1/chat/completions") {
        const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
        capturedCompletions.push({ headers: req.headers, body });
        const messages = body.messages as Array<{ role: string; content: string | null }>;
        const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
        const hasToolMsg = messages.some((m) => m.role === "tool");

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "x-cheepinfra-batch-size": hasToolMsg ? "2" : "3",
          "x-cheepinfra-cache-status": hasToolMsg ? "hit" : "miss",
          "x-cheepinfra-ttft-ms": "25",
          "x-cheepinfra-affinity-token": "aff_warm_1",
        });

        await new Promise((r) => setTimeout(r, userMsg.includes("alpha") ? 20 : 10));

        if (!hasToolMsg && (userMsg.includes("alpha") || userMsg.includes("beta"))) {
          const toolName = userMsg.includes("alpha") ? "read_file" : "grep_code";
          const argPart1 = userMsg.includes("alpha") ? '{"pa' : '{"qu';
          const argPart2 = userMsg.includes("alpha") ? 'th":"src/a.ts"}' : 'ery":"todo"}';
          const callId = userMsg.includes("alpha") ? "call_a1" : "call_b1";
          res.write(
            sseFrame({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: callId,
                        type: "function",
                        function: { name: toolName, arguments: argPart1 },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          res.write(
            sseFrame({
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: argPart2 } }],
                  },
                },
              ],
            }),
          );
          res.write(
            sseFrame({
              choices: [],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 20,
                prompt_tokens_details: { cached_tokens: 0 },
              },
            }),
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        const reply = hasToolMsg
          ? `final:${userMsg}`
          : `direct:${userMsg}`;
        res.write(sseFrame({ choices: [{ delta: { content: reply } }] }));
        res.write(
          sseFrame({
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 50,
              prompt_tokens_details: { cached_tokens: 1000 },
            },
          }),
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(
        resolveConfig(
          {
            baseUrl: server.url,
            warmThresholdBytes: 10,
            defaultSwarmPinTtlS: 20,
          },
          {},
        ),
        telemetry,
      );
      await client.discoverModels({ force: true });

      let inFlightTools = 0;
      let peakTools = 0;
      const result = await client.runSwarmWaves({
        model: "test-model",
        sharedContext: "Shared repo context for wave run.",
        tools: SAMPLE_TOOLS,
        sessionId: "sess_wave_1",
        tasks: [
          { id: "w_alpha", title: "Alpha", prompt: "inspect alpha" },
          { id: "w_beta", title: "Beta", prompt: "inspect beta" },
          { id: "w_gamma", title: "Gamma", prompt: "direct gamma" },
        ],
        executeTool: async (ctx) => {
          inFlightTools += 1;
          if (inFlightTools > peakTools) peakTools = inFlightTools;
          await new Promise((r) => setTimeout(r, 20));
          inFlightTools -= 1;
          return { tool: ctx.toolCall.function.name, args: ctx.args };
        },
      });

      // Allow fire-and-forget completeSwarm POST to arrive.
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(result.barrierMode, "warm");
      assert.equal(result.affinityToken, "aff_warm_1");
      assert.equal(result.turnsExecuted, 2);
      assert.equal(result.wavesExecuted, 2);
      assert.equal(result.totalToolCallsExecuted, 2);
      assert.equal(peakTools, 2);
      assert.equal(result.totalPromptTokens, 1000 * 2 + 1200 * 3);
      assert.equal(result.totalCachedTokens, 1000 * 3);
      assert.equal(result.totalCompletionTokens, 20 * 2 + 50 * 3);
      assert.ok(result.estimatedInputSavingsUsd && result.estimatedInputSavingsUsd > 0);
      assert.equal(result.results.every((r) => r.status === "ok"), true);
      assert.equal(result.results[0].turns, 2);
      assert.equal(result.results[0].toolCallsExecuted, 1);
      assert.equal(result.results[2].turns, 1);
      assert.equal(result.results[2].toolCallsExecuted, 0);

      // Warm payload should include canonicalized tools sorted by tool name (grep_code before read_file)
      assert.equal(warmCalls.length, 1);
      const warmTools = warmCalls[0].tools as Array<{ function: { name: string } }>;
      assert.deepEqual(
        warmTools.map((t) => t.function.name),
        ["grep_code", "read_file"],
      );

      assert.equal(capturedCompletions.length, 5);
      const turn1Reqs = capturedCompletions.filter((c) => c.headers["x-cheepinfra-wave-id"] === "w_1");
      const turn2Reqs = capturedCompletions.filter((c) => c.headers["x-cheepinfra-wave-id"] === "w_2");
      assert.equal(turn1Reqs.length, 3);
      assert.equal(turn2Reqs.length, 2);
      for (const req of turn1Reqs) {
        assert.equal(req.headers["x-cheepinfra-swarm-size"], "3");
        assert.equal(req.headers["x-cheepinfra-affinity-token"], "aff_warm_1");
        assert.equal(req.body.prompt_cache_key, result.cacheKey);
        const reqTools = req.body.tools as Array<{ function: { name: string } }>;
        assert.deepEqual(
          reqTools.map((t) => t.function.name),
          ["grep_code", "read_file"],
        );
      }
      for (const req of turn2Reqs) {
        assert.equal(req.headers["x-cheepinfra-swarm-size"], "2");
        assert.equal(req.headers["x-cheepinfra-affinity-token"], "aff_warm_1");
        assert.equal(req.body.prompt_cache_key, result.cacheKey);
        assert.equal(req.headers["x-cheepinfra-cache-pin-ttl-s"], "20");
      }

      // Release fired once
      assert.equal(completedSwarms.length, 1);
      assert.equal(completedSwarms[0].body.reason, "completed");

      // Telemetry captured without double-counting
      const snap = telemetry.snapshot();
      assert.equal(snap.swarmRuns, 1);
      assert.equal(snap.totalSubagents, 3);
      assert.equal(snap.totalRequests, 5);
      assert.equal(snap.promptTokens, result.totalPromptTokens);
      assert.equal(snap.cachedPromptTokens, result.totalCachedTokens);
      assert.equal(snap.completionTokens, result.totalCompletionTokens);
      assert.equal(snap.cacheStatusCounts.miss, 3);
      assert.equal(snap.cacheStatusCounts.hit, 2);
      assert.ok(snap.barrierP95Ms !== null && snap.barrierP95Ms > 0);
      assert.ok(snap.avgStragglerRatio !== null && snap.avgStragglerRatio >= 1);
    } finally {
      await server.close();
    }
  });

  it("recovers from tool execution error and timeout on the next turn", async () => {
    const server = await listenMockServer(async (req, res) => {
      if (req.url === "/v1/chat/completions") {
        const body = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
        const messages = body.messages as Array<{ role: string; content: string | null }>;
        const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
        const toolMsg = messages.find((m) => m.role === "tool");

        res.writeHead(200, { "Content-Type": "application/json" });
        if (!toolMsg) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_err",
                        type: "function",
                        function: {
                          name: userMsg.includes("throw") ? "explode" : "hang",
                          arguments: "{}",
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
          return;
        }

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: `recovered:${toolMsg.content}`,
                },
              },
            ],
            usage: { prompt_tokens: 140, completion_tokens: 15 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: server.url, autoLoad: false }, {}),
      );
      const res = await client.runSwarmWaves({
        model: "test-model",
        tools: SAMPLE_TOOLS,
        toolTimeoutMs: 50,
        tasks: [
          { id: "w_throw", title: "Thrower", prompt: "please throw" },
          { id: "w_hang", title: "Hanger", prompt: "please hang" },
        ],
        executeTool: async (ctx) => {
          if (ctx.toolCall.function.name === "explode") {
            throw new Error("permission denied");
          }
          await new Promise((r) => setTimeout(r, 250));
          return { done: true };
        },
      });

      assert.equal(res.results[0].status, "ok");
      assert.match(res.results[0].content, /permission denied/);
      assert.equal(res.results[1].status, "ok");
      assert.match(res.results[1].content, /timed out/i);
    } finally {
      await server.close();
    }
  });

  it("stops looping workers cleanly at maxTurns with status max_turns and preserves lastToolCalls", async () => {
    let calls = 0;
    const server = await listenMockServer(async (req, res) => {
      if (req.url === "/v1/chat/completions") {
        calls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `loop_${calls}`,
                      type: "function",
                      function: { name: "grep_code", arguments: '{"query":"x"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 5 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: server.url, autoLoad: false }, {}),
      );
      const res = await client.runSwarmWaves({
        model: "test-model",
        tools: SAMPLE_TOOLS,
        maxTurns: 2,
        tasks: [{ id: "looper", title: "Looper", prompt: "loop forever" }],
        executeTool: async () => ({ found: 0 }),
      });

      assert.equal(res.turnsExecuted, 2);
      assert.equal(res.totalToolCallsExecuted, 1);
      assert.equal(res.results[0].status, "max_turns");
      assert.equal(res.results[0].turns, 2);
      assert.equal(res.results[0].toolCallsExecuted, 1);
      assert.equal(res.results[0].lastToolCalls?.length, 1);
      assert.equal(res.results[0].lastToolCalls?.[0].function.name, "grep_code");

      // Returned messages must remain replay-safe (every trailing tool_call has a tool response).
      const msgs = res.results[0].messages;
      let lastAssistantIdx = -1;
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (
          msgs[i].role === "assistant" &&
          Array.isArray(msgs[i].tool_calls) &&
          (msgs[i].tool_calls?.length ?? 0) > 0
        ) {
          lastAssistantIdx = i;
          break;
        }
      }
      assert.ok(lastAssistantIdx >= 0);
      const trailingIds = new Set(
        (msgs[lastAssistantIdx].tool_calls ?? []).map((tc) => tc.id),
      );
      const followingToolIds = new Set(
        msgs
          .slice(lastAssistantIdx + 1)
          .filter((m) => m.role === "tool" && typeof m.tool_call_id === "string")
          .map((m) => m.tool_call_id as string),
      );
      assert.deepEqual(followingToolIds, trailingIds);
    } finally {
      await server.close();
    }
  });

  it("cancels cleanly when AbortSignal fires during the tool barrier", async () => {
    const server = await listenMockServer(async (req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_abort",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path":"slow.txt"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const controller = new AbortController();
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: server.url, autoLoad: false }, {}),
      );
      const start = Date.now();
      const res = await client.runSwarmWaves({
        model: "test-model",
        tools: SAMPLE_TOOLS,
        toolTimeoutMs: 5_000,
        signal: controller.signal,
        tasks: [{ id: "w_abort", title: "Abortable", prompt: "run slow tool" }],
        executeTool: async (ctx) =>
          await new Promise<string>((resolve, reject) => {
            const t = setTimeout(() => resolve("too late"), 5_000);
            ctx.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
            setTimeout(() => controller.abort(), 30);
          }),
      });
      const elapsed = Date.now() - start;

      assert.ok(elapsed < 1000, `Expected prompt abort, took ${elapsed}ms`);
      assert.equal(res.results[0].status, "cancelled");
    } finally {
      await server.close();
    }
  });

  it("omits x-cheepinfra-* headers and skips warm/complete when sendExtensionHeaders is false", async () => {
    const paths: string[] = [];
    const seenExtHeaders: string[] = [];
    let firstTokenSeen = false;

    const server = await listenMockServer(async (req, res) => {
      paths.push(req.url ?? "");
      for (const name of Object.keys(req.headers)) {
        if (name.toLowerCase().startsWith("x-cheepinfra-")) {
          seenExtHeaders.push(name);
        }
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const wasLeader = !firstTokenSeen;
        firstTokenSeen = true;
        if (wasLeader) {
          await new Promise((r) => setTimeout(r, 25));
        }
        res.write(sseFrame({ choices: [{ delta: { content: "ok" } }] }));
        res.write(
          sseFrame({
            choices: [],
            usage: { prompt_tokens: 40, completion_tokens: 4 },
          }),
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig(
          {
            baseUrl: server.url,
            autoLoad: false,
            sendExtensionHeaders: false,
            warmThresholdBytes: 1,
          },
          {},
        ),
      );
      const res = await client.runSwarmWaves({
        model: "gpt-4o",
        sharedContext: "Shared context for OpenAI fallback",
        tools: SAMPLE_TOOLS,
        tasks: [
          { id: "a", title: "A", prompt: "task A" },
          { id: "b", title: "B", prompt: "task B" },
        ],
        executeTool: async () => "unused",
      });
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(res.barrierMode, "none");
      assert.deepEqual(seenExtHeaders, []);
      assert.deepEqual(paths, ["/v1/chat/completions", "/v1/chat/completions"]);
      assert.equal(res.results.every((r) => r.status === "ok"), true);
    } finally {
      await server.close();
    }
  });

  it("retries 429 with wave splitting inside runSwarmWaves", async () => {
    let attempts = 0;
    const server = await listenMockServer(async (req, res) => {
      if (req.url === "/v1/chat/completions") {
        attempts += 1;
        if (attempts <= 2) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "0",
            "x-cheepinfra-recommended-batch": "1",
          });
          res.end(JSON.stringify({ error: "busy" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" } }],
            usage: { prompt_tokens: 30, completion_tokens: 5 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig(
          {
            baseUrl: server.url,
            autoLoad: false,
            maxRetries: 2,
            retryBaseDelayMs: 10,
          },
          {},
        ),
      );
      const res = await client.runSwarmWaves({
        model: "test-model",
        tools: SAMPLE_TOOLS,
        tasks: [
          { id: "r1", title: "R1", prompt: "one" },
          { id: "r2", title: "R2", prompt: "two" },
        ],
        executeTool: async () => "unused",
      });

      assert.equal(res.results.every((r) => r.status === "ok"), true);
      assert.ok(res.wavesExecuted >= 2, `Expected wave split, got ${res.wavesExecuted}`);
      assert.equal(attempts, 4);
    } finally {
      await server.close();
    }
  });

  it("captures executionPath, live simultaneous peak, stream cheepinfra metadata, and mid-swarm affinity rotation", async () => {
    const seenTokensByTurn = new Map<number, Array<string | undefined>>();
    let reqIdx = 0;

    const server = await listenMockServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "wave-meta",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  prefix_cache: { supports_single_flight: true },
                  swarm: { max_parallel_agents: 4 },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const body = JSON.parse(await readRequestBody(req)) as {
          messages: Array<{ role: string }>;
        };
        const isTurn2 = body.messages.some((m) => m.role === "tool");
        const turn = isTurn2 ? 2 : 1;
        const list = seenTokensByTurn.get(turn) ?? [];
        list.push(req.headers["x-cheepinfra-affinity-token"] as string | undefined);
        seenTokensByTurn.set(turn, list);

        reqIdx += 1;
        const current = reqIdx;
        if (turn === 1) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "x-cheepinfra-affinity-token": "tok_2",
            "x-cheepinfra-batch-size": "2",
            "x-cheepinfra-batch-occupancy": "0.5",
            "x-cheepinfra-batch-bucket": "4",
          });
          setTimeout(() => {
            res.write(
              sseFrame({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `call_${current}`,
                          type: "function",
                          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
            res.write(
              sseFrame({
                choices: [{ delta: {} }],
                usage: { prompt_tokens: 200, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 100 } },
                cheepinfra: {
                  batch_size: 2,
                  physical_batch_occupancy: 0.5,
                  compiled_batch_bucket: 4,
                  straggler_boosted: true,
                  queue_depth: 3,
                },
              }),
            );
            res.write("data: [DONE]\n\n");
            res.end();
          }, 25);
        } else {
          // Non-streaming JSON response on turn 2 with sibling cheepinfra metadata
          res.writeHead(200, {
            "Content-Type": "application/json",
            "x-cheepinfra-affinity-token": "tok_3",
          });
          setTimeout(() => {
            res.end(
              JSON.stringify({
                choices: [{ message: { role: "assistant", content: "final answer" } }],
                usage: { prompt_tokens: 260, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 200 } },
                cheepinfra: {
                  batch_size: 2,
                  physical_batch_occupancy: 1.0,
                  compiled_batch_bucket: 2,
                  prefix_aligned_tokens: 256,
                  prefix_unaligned_tokens: 4,
                  queue_depth: 1,
                },
              }),
            );
          }, 25);
        }
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/complete")) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const telemetry = new TelemetryTracker();
      const client = new CheepInfraClient(
        resolveConfig({ baseUrl: server.url, autoLoad: false }, {}),
        telemetry,
      );
      await client.discoverModels();
      const res = await client.runSwarmWaves({
        model: "wave-meta",
        tools: SAMPLE_TOOLS,
        affinityToken: "tok_1",
        tasks: [
          { id: "w1", title: "W1", prompt: "one" },
          { id: "w2", title: "W2", prompt: "two" },
        ],
        executeTool: async () => "file content",
      });

      assert.equal(res.executionPath, "runSwarmWaves");
      assert.equal(res.requestedConcurrency, 2);
      assert.equal(res.peakSimultaneousAgents, 2);
      assert.equal(res.peakServerBatchSize, 2);
      assert.equal(res.peakPhysicalBatchOccupancy, 1.0);
      assert.equal(res.avgPhysicalBatchOccupancy, 0.75);
      assert.equal(res.turnSummaries[0].peakSimultaneousAgents, 2);
      assert.equal(res.turnSummaries[1].peakSimultaneousAgents, 2);
      assert.deepEqual(seenTokensByTurn.get(1), ["tok_1", "tok_1"]);
      assert.deepEqual(seenTokensByTurn.get(2), ["tok_2", "tok_2"]);
      assert.equal(res.affinityToken, "tok_3");

      const snap = telemetry.snapshot();
      assert.equal(snap.stragglerBoostCount, 2);
      assert.equal(snap.prefixAlignedTokens, 512);
      assert.equal(snap.prefixUnalignedTokens, 8);
      assert.equal(snap.peakQueueDepth, 3);
      assert.equal(snap.lastQueueDepth, 1);
      assert.equal(snap.physicalBatchOccupancy.samples, 4);
      assert.equal(snap.physicalBatchOccupancy.lastBucket, 2);
    } finally {
      await server.close();
    }
  });

  it("emits live tool state transitions with activeTool name during executeToolBarrier", async () => {
    let callCount = 0;
    const server = await listenMockServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        callCount += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (callCount === 1) {
          res.write(
            sseFrame({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_live_1",
                        type: "function",
                        function: { name: "read_file", arguments: '{"path":"README.md"}' },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          res.write(sseFrame({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 12 } }));
          res.end("data: [DONE]\n\n");
          return;
        }
        res.write(sseFrame({ choices: [{ delta: { content: "all set" } }] }));
        res.write(sseFrame({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 8 } }));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(204).end();
    });

    try {
      const observedStates: Array<{ state?: string; activeTool?: string; phase: string }> = [];
      const client = new CheepInfraClient(resolveConfig({ baseUrl: server.url, autoLoad: false }, {}));
      await client.runSwarmWaves({
        model: "tool-live",
        tools: SAMPLE_TOOLS,
        tasks: [{ id: "w1", title: "Inspector", prompt: "read readme" }],
        executeTool: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return "readme contents";
        },
        onProgress: (p) => {
          observedStates.push({
            phase: p.phase,
            state: p.snapshot?.workers[0]?.state,
            activeTool: p.snapshot?.workers[0]?.activeTool,
          });
        },
      });

      assert.ok(
        observedStates.some((s) => s.phase === "tools" && s.state === "tool" && s.activeTool === "read_file"),
        `Expected active tool snapshot for read_file, got ${JSON.stringify(observedStates)}`,
      );
      const last = observedStates[observedStates.length - 1];
      assert.equal(last.phase, "done");
      assert.equal(last.state, "done");
    } finally {
      await server.close();
    }
  });

  it("resets requeued wave workers to queued during backoff sleep and syncs autoBatchTarget on stepdown", async () => {
    let attempts = 0;
    const server = await listenMockServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        attempts += 1;
        if (attempts <= 2) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "0.02",
            "x-cheepinfra-recommended-batch": "1",
          });
          res.end(JSON.stringify({ error: "busy" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(sseFrame({ choices: [{ delta: { content: "ok" } }] }));
        res.write(sseFrame({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 6 } }));
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(204).end();
    });

    try {
      const backoffSnapshots: Array<{ state?: string; est?: number; autoBatchTarget?: number; autoBatchReason?: string }> = [];
      const client = new CheepInfraClient(
        resolveConfig(
          {
            baseUrl: server.url,
            autoLoad: false,
            maxRetries: 2,
            retryBaseDelayMs: 20,
            experimentalAutoBatchTps: true,
          },
          {},
        ),
      );
      const res = await client.runSwarmWaves({
        model: "stepdown-model",
        tools: SAMPLE_TOOLS,
        tasks: [
          { id: "q1", title: "Q1", prompt: "one" },
          { id: "q2", title: "Q2", prompt: "two" },
        ],
        executeTool: async () => "unused",
        onProgress: (p) => {
          if (p.message.includes("Backpressure detected")) {
            backoffSnapshots.push({
              state: p.snapshot?.workers[0]?.state,
              est: p.snapshot?.workers[0]?.estimatedTokens,
              autoBatchTarget: p.snapshot?.autoBatchTarget,
              autoBatchReason: p.snapshot?.autoBatchReason,
            });
          }
        },
      });

      assert.ok(backoffSnapshots.length >= 1, "Expected backpressure snapshot");
      assert.equal(backoffSnapshots[0].state, "queued");
      assert.equal(backoffSnapshots[0].est, 0);
      assert.equal(backoffSnapshots[0].autoBatchTarget, 1);
      assert.equal(backoffSnapshots[0].autoBatchReason, "backpressure_stepdown");
      assert.equal(res.autoBatchTarget, 1);
      assert.equal(res.autoBatchReason, "backpressure_stepdown");
    } finally {
      await server.close();
    }
  });

  it("releases global concurrency slots before executeToolBarrier so sibling swarms reclaim them immediately", async () => {
    const server = await listenMockServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "reclaim-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 4, optimal_batch_sizes: [1, 2, 4] },
                  prefix_cache: { supports_single_flight: true },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const ch of req) {
          chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content?: string }>;
        };
        const lastRole = body.messages[body.messages.length - 1]?.role;
        const userText = body.messages.find((m) => m.role === "user")?.content ?? "";

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (userText.includes("need-tool") && lastRole === "user") {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
                    ],
                  },
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        const finalText = userText.includes("sibling")
          ? "sibling-ok"
          : 'done\n```cheepinfra-escalation\n{"needed":true,"reason":"Need decision","blockingDecision":"Pick option","options":["A","B"]}\n```';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: finalText } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            usage: { prompt_tokens: 400, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 200 } },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(204).end();
    });

    try {
      const client = new CheepInfraClient(
        resolveConfig({
          baseUrl: server.url,
          autoLoad: false,
          globalMaxActiveSequences: 1,
        }),
      );
      await client.discoverModels();

      let siblingCompletedWhileToolBlocked = false;
      let releaseTool!: () => void;
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let activeBudgetDuringTool = -1;

      const wavePromise = client.runSwarmWaves({
        model: "reclaim-model",
        tools: SAMPLE_TOOLS,
        tasks: [{ id: "w1", title: "W1", prompt: "need-tool" }],
        executeTool: async () => {
          activeBudgetDuringTool = client.getConcurrencyBudget().snapshot().currentActive;
          await toolGate;
          return { ok: true };
        },
      });

      // Wait until tool barrier starts.
      while (activeBudgetDuringTool === -1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(
        activeBudgetDuringTool,
        0,
        "Expected slot to be released BEFORE executeToolBarrier runs",
      );

      // Sibling swarm MUST complete immediately while wave worker is blocked on the tool!
      const siblingRes = await client.runParallelSwarm({
        model: "reclaim-model",
        tasks: [{ id: "sib", title: "Sibling", prompt: "sibling" }],
      });
      siblingCompletedWhileToolBlocked = siblingRes.results[0]?.content === "sibling-ok";
      releaseTool();

      const waveRes = await wavePromise;
      assert.equal(siblingCompletedWhileToolBlocked, true);
      assert.equal(waveRes.escalationNeeded, true);
      assert.equal(waveRes.escalations?.length, 1);
      assert.equal(waveRes.results[0]?.status, "ok");
    } finally {
      await server.close();
    }
  });
});
