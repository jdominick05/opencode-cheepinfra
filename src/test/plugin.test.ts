import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { Model, Provider, type Plugin } from "@opencode/plugin";
import { runCli } from "../cli.js";
import { buildProviderModels, createCheepInfraPlugin, mapRequestKindToPhase } from "../plugin.js";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("opencode-cheepinfra plugin & cli", () => {
  let server: http.Server;
  let baseUrl = "";
  let loadCalls = 0;
  let modelState: "unloaded" | "loading" | "ready" = "unloaded";
  let statusPollCount = 0;
  let captured: CapturedRequest[] = [];

  before(async () => {
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      captured.push({
        method: req.method ?? "GET",
        url: url.pathname + url.search,
        headers: req.headers,
        body: bodyText,
      });

      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "gemma-4-26b-a4b",
                display_name: "Gemma 4 26B-A4B",
                context_length: 262144,
                max_output_tokens: 8192,
                input_modalities: ["text", "image", "video"],
                pricing: {
                  prompt: "0.00000009",
                  completion: "0.00000030",
                  input_cache_read: "0.000000045",
                },
                cheepinfra: {
                  status: modelState,
                  protocol_version: "swarm/1",
                  effort_levels: ["low", "medium", "high"],
                  default_effort: "medium",
                  context_window: 131072,
                  max_output_tokens: 16384,
                  supports_tool_calls: true,
                  supports_parallel_tool_calls: true,
                  supports_prefix_cache: true,
                  prefix_cache: {
                    max_pin_ttl_s: 10,
                    supports_single_flight: true,
                  },
                  swarm: {
                    enabled: true,
                    max_parallel_agents: 8,
                    optimal_batch_sizes: [1, 4, 8],
                    supports_reasoning_content: true,
                    supports_swarm_release: true,
                  },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/load") {
        loadCalls += 1;
        modelState = "loading";
        statusPollCount = 0;
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: "gemma-4-26b-a4b", status: "loading", progress_pct: 25 }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/load/status") {
        statusPollCount += 1;
        if (modelState === "ready" || statusPollCount >= 2) {
          modelState = "ready";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: "gemma-4-26b-a4b", status: "ready", progress_pct: 100 }));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ model: "gemma-4-26b-a4b", status: "loading", progress_pct: 65 }));
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        const batchHint = String(req.headers["x-cheepinfra-batch-hint"] ?? "1");
        const agentIdx = String(req.headers["x-cheepinfra-agent-index"] ?? "1/1");
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "x-cheepinfra-batch-size": batchHint,
          "x-cheepinfra-ttft-ms": "42.5",
        });
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const lastMsg = messages[messages.length - 1] as Record<string, unknown> | undefined;
        const reply = `done ${agentIdx}: ${String(lastMsg?.content ?? "").slice(0, 24)}`;
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: "checking files", content: reply } }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 200,
              completion_tokens: 20,
              prompt_tokens_details: { cached_tokens: 150 },
            },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/v1/swarms/") && url.pathname.endsWith("/complete")) {
        res.writeHead(204).end();
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("maps request kinds and builds OpenCode provider models with effort variants", () => {
    assert.equal(mapRequestKindToPhase("primary"), "tool_loop");
    assert.equal(mapRequestKindToPhase("compaction"), "compaction");
    assert.equal(mapRequestKindToPhase("title"), "title");
    assert.equal(mapRequestKindToPhase("generate"), "generate");

    const built = buildProviderModels("cheepinfra", [
      {
        id: "gemma-4-26b-a4b",
        displayName: "Gemma 4 26B-A4B",
        status: "ready",
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
        contextWindow: 131072,
        maxOutputTokens: 16384,
        inputModalities: ["text", "image", "video"],
        outputModalities: ["text"],
        pricing: {
          inputPer1M: 0.09,
          outputPer1M: 0.3,
          cacheReadPer1M: 0.045,
        },
        supportsToolCalls: true,
        supportsParallelToolCalls: true,
        supportsPrefixCache: true,
        swarm: {
          enabled: true,
          maxParallelAgents: 8,
          optimalBatchSizes: [1, 4, 8],
          supportsReasoningContent: true,
        },
      },
    ]);
    assert.equal(built.length, 1);
    assert.equal(built[0].limit.context, 131072);
    assert.equal(built[0].limit.output, 16384);
    assert.deepEqual(built[0].capabilities.input, ["text", "image", "video"]);
    assert.deepEqual(built[0].capabilities.output, ["text"]);
    assert.equal(built[0].cost.length, 1);
    assert.equal(built[0].cost[0].input, 0.09);
    assert.equal(built[0].cost[0].cache.read, 0.045);
    assert.equal(built[0].cost[0].output, 0.3);
    assert.equal(built[0].compatibility?.supportsPromptCacheKey, true);
    assert.equal(built[0].compatibility?.reasoningField, "reasoning_content");
    assert.deepEqual(
      built[0].variants.map((v) => v.body),
      [{ reasoning_effort: "low" }, { reasoning_effort: "medium" }, { reasoning_effort: "high" }],
    );
    assert.equal(built[0].experimental?.defaultVariant, "medium");
  });

  it("registers provider, hooks, tools, slash command, and cleans up cleanly", async () => {
    captured = [];
    loadCalls = 0;
    modelState = "unloaded";
    statusPollCount = 0;

    const providers = new Map<string, { info: Provider.Info; models: Model.Info[] }>();
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const synthetics: any[] = [];
    let disposedCount = 0;
    let reloadCount = 0;

    const reg = () => ({
      dispose: async () => {
        disposedCount += 1;
      },
    });

    const mockCtx = {
      location: { project: { id: "proj_test_1" } },
      options: { baseUrl, loadPollMs: 10 },
      provider: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            list: () => [...providers.values()].map((p) => ({ provider: p.info, models: new Map(p.models.map((m) => [m.id, m])) })),
            get: (id: string) => {
              const found = providers.get(id);
              return found ? { provider: found.info, models: new Map(found.models.map((m) => [m.id, m])) } : undefined;
            },
            add: ({ info, models }: { info: Provider.Info; models: Model.Info[] }) => {
              providers.set(info.id, { info, models });
            },
            update: (id: string, fn: (p: any) => void) => {
              const found = providers.get(id);
              if (found) fn(found.info);
            },
            remove: (id: string) => providers.delete(id),
            models: {
              set: (id: string, models: Model.Info[]) => {
                const found = providers.get(id);
                if (found) found.models = models;
              },
              update: () => {},
              remove: () => {},
            },
          });
          return reg();
        },
        reload: async () => {
          reloadCount += 1;
        },
      },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void, opts?: { providerID?: string }) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb, opts });
          hooks.set(name, list);
          return reg();
        },
        synthetic: async (input: any) => {
          synthetics.push(input);
          return {};
        },
      },
      tool: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            add: (tool: any) => tools.set(tool.name, tool),
            list: () => [],
            get: (id: string) => tools.get(id),
            namespace: () => {},
            update: () => {},
            remove: (id: string) => tools.delete(id),
          });
          return reg();
        },
      },
      command: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            add: (cmd: any) => commands.set(cmd.name, cmd),
          });
          return reg();
        },
      },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ loadPollMs: 10 });
    const cleanup = await plugin.setup(mockCtx);

    // 1. Provider registration
    const registered = providers.get("cheepinfra");
    assert.ok(registered);
    assert.equal(registered.info.name, "cheepinfra");
    assert.equal(registered.info.package, "@opencode/ai/providers/openai-compatible");
    assert.equal(registered.info.compatibility?.supportsPromptCacheKey, true);
    assert.equal(registered.models.length, 1);
    assert.equal(registered.models[0].variants.length, 3);

    // 2. Context hook injects system guidance once and sets prompt_cache_key
    const contextHook = hooks.get("context")?.[0];
    assert.equal(contextHook?.opts?.providerID, "cheepinfra");
    const contextInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      system: [] as Array<{ type: string; text: string; metadata?: Record<string, unknown> }>,
      messages: [],
      options: {} as Record<string, unknown>,
    };
    await contextHook!.cb(contextInput);
    await contextHook!.cb(contextInput);
    assert.equal(contextInput.system.length, 1);
    assert.match(String(contextInput.options.prompt_cache_key), /^ci_pfx_[0-9a-f]{16}$/);

    // 3. model.request auto-loads unloaded model and stamps headers
    const reqHook = hooks.get("model.request")?.[0];
    const reqInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      kind: "primary",
      headers: {} as Record<string, string>,
    };
    await reqHook!.cb(reqInput);
    assert.equal(loadCalls, 1);
    assert.equal(modelState, "ready");
    assert.equal(reqInput.headers["x-cheepinfra-client"], "opencode-plugin");
    assert.equal(reqInput.headers["x-cheepinfra-protocol"], "swarm/1");
    assert.equal(reqInput.headers["x-cheepinfra-role"], "solo");
    assert.equal(reqInput.headers["x-cheepinfra-phase"], "tool_loop");
    assert.equal(reqInput.headers["x-cheepinfra-batch-hint"], "1");
    assert.equal(reqInput.headers["x-cheepinfra-cache-pin-ttl-s"], "10");
    assert.equal(reqInput.headers["x-cheepinfra-cache-release"], undefined);
    assert.match(reqInput.headers["x-cheepinfra-swarm-id"], /^swm_[0-9a-f]{16}$/);
    assert.match(reqInput.headers["x-cheepinfra-cache-key"], /^ci_pfx_[0-9a-f]{16}$/);

    // title & compaction requests set pin=0 and cache-release=true
    const titleReqInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      kind: "title",
      headers: {} as Record<string, string>,
    };
    await reqHook!.cb(titleReqInput);
    assert.equal(titleReqInput.headers["x-cheepinfra-cache-pin-ttl-s"], "0");
    assert.equal(titleReqInput.headers["x-cheepinfra-cache-release"], "true");

    const compactionReqInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      kind: "compaction",
      headers: {} as Record<string, string>,
    };
    await reqHook!.cb(compactionReqInput);
    assert.equal(compactionReqInput.headers["x-cheepinfra-cache-pin-ttl-s"], "0");
    assert.equal(compactionReqInput.headers["x-cheepinfra-cache-release"], "true");

    // 4. http.request injects prompt_cache_key & stream_options.include_usage
    const httpReqHook = hooks.get("http.request")?.[0];
    const outgoing = new Request(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemma-4-26b-a4b", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const httpReqInput = { sessionID: "ses_1", request: outgoing };
    await httpReqHook!.cb(httpReqInput);
    const rewrittenBody = JSON.parse(await httpReqInput.request.text()) as Record<string, any>;
    assert.match(rewrittenBody.prompt_cache_key, /^ci_pfx_[0-9a-f]{16}$/);
    assert.equal(rewrittenBody.stream_options?.include_usage, true);

    // 5. http.response records headers AND streams normal-turn SSE usage without buffering
    const httpResHook = hooks.get("http.response")?.[0];
    const encoder = new TextEncoder();
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    const sseStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] })}\n\n`,
          ),
        );
        await secondChunkGate;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n` +
              `data: ${JSON.stringify({
                usage: {
                  prompt_tokens: 100_000,
                  completion_tokens: 1_000,
                  prompt_tokens_details: { cached_tokens: 80_000 },
                },
              })}\n\n` +
              `data: [DONE]\n\n`,
          ),
        );
        controller.close();
      },
    });
    const httpResInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      request: httpReqInput.request,
      response: new Response(sseStream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "x-cheepinfra-batch-size": "4",
          "x-cheepinfra-ttft-ms": "31.5",
          "x-cheepinfra-cache-status": "hit",
          "x-cheepinfra-cache-pin-granted-s": "10",
          "x-cheepinfra-affinity-token": "aff_sess_1",
        },
      }),
    };
    await httpResHook!.cb(httpResInput);

    // Next model.request echoes affinity token observed on http.response
    const reqInput2 = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      kind: "primary",
      headers: {} as Record<string, string>,
    };
    await reqHook!.cb(reqInput2);
    assert.equal(reqInput2.headers["x-cheepinfra-affinity-token"], "aff_sess_1");
    assert.equal(reqInput2.headers["x-cheepinfra-swarm-id"], reqInput.headers["x-cheepinfra-swarm-id"]);

    // Verify zero-buffering pass-through: first chunk arrives BEFORE second chunk is released!
    const reader = httpResInput.response.body!.getReader();
    const decoder = new TextDecoder();
    const firstRead = await reader.read();
    assert.equal(firstRead.done, false);
    assert.match(decoder.decode(firstRead.value), /thinking/);
    releaseSecondChunk();
    let remainingText = "";
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remainingText += decoder.decode(next.value, { stream: true });
    }
    assert.match(remainingText, /hello/);
    assert.match(remainingText, /\[DONE\]/);

    // Also verify non-streaming JSON normal turn & x-cheepinfra-recommended-batch propagation
    const jsonResInput = {
      sessionID: "ses_1",
      model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
      request: new Request(`${baseUrl}/chat/completions`, { method: "POST" }),
      response: new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "non-stream ok" } }],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 400 },
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-cheepinfra-recommended-batch": "2",
          },
        },
      ),
    };
    await httpResHook!.cb(jsonResInput);
    const parsedJson = (await jsonResInput.response.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(parsedJson.choices[0].message.content, "non-stream ok");

    // 6. cheepinfra_swarm executes N=3 subtasks (auto-split to B=2 + B=1 by recommended-batch=2) with progress updates
    const swarmTool = tools.get("cheepinfra_swarm");
    assert.ok(swarmTool);
    const progressEvents: any[] = [];
    const swarmOut = await swarmTool.execute(
      {
        shared_context: "repo: demo project",
        tasks: [
          { title: "auth review", prompt: "Inspect auth logic" },
          { title: "tests check", prompt: "Inspect test coverage" },
          { title: "docs audit", prompt: "Inspect docs" },
        ],
      },
      {
        sessionID: "ses_1",
        signal: new AbortController().signal,
        progress: async (u: any) => {
          progressEvents.push(u);
        },
      },
    );
    assert.match(swarmOut.content, /B=3/);
    assert.match(swarmOut.content, /2 waves @ `B=2`/);
    assert.match(swarmOut.content, /auth review/);
    assert.equal(swarmOut.metadata.batchSize, 3);
    assert.ok(progressEvents.length >= 2);

    // 7. cheepinfra_models list & load
    const modelsTool = tools.get("cheepinfra_models");
    assert.ok(modelsTool);
    const listOut = await modelsTool.execute(
      { action: "list" },
      { sessionID: "ses_1", signal: new AbortController().signal, progress: async () => {} },
    );
    assert.match(listOut.content, /gemma-4-26b-a4b/);
    assert.equal(reloadCount, 1);

    const loadOut = await modelsTool.execute(
      { action: "load", model: "gemma-4-26b-a4b" },
      { sessionID: "ses_1", signal: new AbortController().signal, progress: async () => {} },
    );
    assert.match(loadOut.content, /ready/);

    // 8. /cheepinfra-status command emits synthetic markdown receipt
    const statusCmd = commands.get("cheepinfra-status");
    assert.ok(statusCmd);
    await statusCmd.execute({ sessionID: "ses_1", prompt: {}, delivery: "queue" });
    assert.equal(synthetics.length, 1);
    assert.equal(synthetics[0].resume, false);
    assert.match(synthetics[0].text, /cheepinfra session status/);
    assert.match(synthetics[0].text, /B=4/);
    // Normal-turn SSE (100,000/80,000) + JSON (500/400) + swarm (600/450) captured in status receipt
    assert.match(synthetics[0].text, /101,100/);
    assert.match(synthetics[0].text, /80,850/);
    // Public-price cache savings receipt displayed using only /v1/models list prices
    assert.match(synthetics[0].text, /cache savings \(est\.\):.*\$0\.0036/);
    assert.match(synthetics[0].text, /recommended `B=2`/);
    assert.match(synthetics[0].text, /cache status:.*hit 1/);
    assert.match(synthetics[0].text, /text, image, video/);
    assert.equal(/CheepInfra|CHEEPINFRA/.test(synthetics[0].text), false);

    // 8b. experimental.idle releases ONLY when background is empty
    const idleHook = hooks.get("experimental.idle")?.[0];
    assert.ok(idleHook);
    const activeSwarmId = reqInput.headers["x-cheepinfra-swarm-id"];
    captured = [];
    await idleHook!.cb({
      sessionID: "ses_1",
      background: [{ kind: "shell", sessionID: "ses_1", shellID: "sh1", command: "sleep 1" }],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      captured.some((c) => c.url === `/v1/swarms/${activeSwarmId}/complete`),
      false,
    );

    await idleHook!.cb({ sessionID: "ses_1", background: [] });
    await new Promise((r) => setTimeout(r, 40));
    const releaseCall = captured.find((c) => c.url === `/v1/swarms/${activeSwarmId}/complete`);
    assert.ok(releaseCall);
    assert.equal(JSON.parse(releaseCall.body).reason, "idle");

    // 9. Cleanup disposes all registrations
    assert.equal(typeof cleanup, "function");
    await (cleanup as () => Promise<void>)();
    assert.equal(disposedCount, 8);
  });

  it("strips pre-existing x-cheepinfra-* headers and skips extension endpoints when sendExtensionHeaders is false", async () => {
    captured = [];
    const existingInfo = {
      ...Provider.Info.empty(Provider.ID.make("cheepinfra")),
      name: "cheepinfra",
      headers: {
        "x-cheepinfra-client": "opencode-plugin",
        "x-custom": "keep",
      },
    } as Provider.Info;
    const providers = new Map<string, { info: Provider.Info; models: Model.Info[] }>([
      ["cheepinfra", { info: existingInfo, models: [] }],
    ]);
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
    const reg = () => ({ dispose: async () => {} });
    const mockCtx = {
      location: { project: { id: "proj_no_ext" } },
      options: { baseUrl, sendExtensionHeaders: false },
      provider: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            list: () =>
              [...providers.values()].map((p) => ({
                provider: p.info,
                models: new Map(p.models.map((m) => [m.id, m])),
              })),
            get: (id: string) => {
              const found = providers.get(id);
              return found
                ? { provider: found.info, models: new Map(found.models.map((m) => [m.id, m])) }
                : undefined;
            },
            add: ({ info, models }: { info: Provider.Info; models: Model.Info[] }) => {
              providers.set(info.id, { info, models });
            },
            update: (id: string, fn: (p: any) => void) => {
              const found = providers.get(id);
              if (found) fn(found.info);
            },
            remove: () => {},
            models: { set: () => {}, update: () => {}, remove: () => {} },
          });
          return reg();
        },
        reload: async () => {},
      },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb });
          hooks.set(name, list);
          return reg();
        },
        synthetic: async () => ({}),
      },
      tool: { transform: async () => reg() },
      command: { transform: async () => reg() },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ sendExtensionHeaders: false });
    const cleanup = await plugin.setup(mockCtx);
    try {
      const registered = providers.get("cheepinfra");
      assert.ok(registered);
      assert.equal(registered.info.headers?.["x-cheepinfra-client"], undefined);
      assert.equal(registered.info.headers?.["x-custom"], "keep");

      const reqInput = {
        sessionID: "ses_no_ext",
        model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
        kind: "primary",
        headers: {
          "x-cheepinfra-client": "opencode-plugin",
          "X-Cheepinfra-Custom": "stale",
          "x-custom": "keep",
        } as Record<string, string>,
      };
      await hooks.get("model.request")![0].cb(reqInput);
      assert.deepEqual(
        Object.keys(reqInput.headers).filter((k) => k.toLowerCase().startsWith("x-cheepinfra-")),
        [],
      );
      assert.equal(reqInput.headers["x-custom"], "keep");

      const httpReqInput = {
        sessionID: "ses_no_ext",
        request: new Request(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-cheepinfra-client": "opencode-plugin",
            "x-custom": "keep",
          },
          body: JSON.stringify({ model: "gemma-4-26b-a4b", messages: [{ role: "user", content: "hi" }] }),
        }),
      };
      await hooks.get("http.request")![0].cb(httpReqInput);
      assert.equal(httpReqInput.request.headers.get("x-cheepinfra-client"), null);
      assert.equal(httpReqInput.request.headers.get("x-custom"), "keep");
      const rewritten = JSON.parse(await httpReqInput.request.text()) as Record<string, unknown>;
      assert.match(String(rewritten.prompt_cache_key ?? ""), /^ci_pfx_[a-f0-9]{16}$/);

      captured = [];
      await hooks.get("experimental.idle")![0].cb({ sessionID: "ses_no_ext", background: [] });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        captured.some((c) => c.url.includes("/v1/prefix/warm") || c.url.includes("/complete")),
        false,
      );
    } finally {
      await (cleanup as () => Promise<void>)();
    }
  });

  it("runCli init is idempotent, supports --dry-run, and doctor checks live mock endpoint", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-cli-test-"));
    try {
      const cfgPath = path.join(tmpDir, "opencode.json");
      let out = "";
      let err = "";
      const io = {
        stdout: (t: string) => {
          out += t;
        },
        stderr: (t: string) => {
          err += t;
        },
        env: {},
      };

      // Dry run does not write file
      const dryCode = await runCli(["init", "--config", cfgPath, "--base-url", baseUrl, "--dry-run"], io);
      assert.equal(dryCode, 0);
      assert.match(out, /dry-run/);
      await assert.rejects(() => readFile(cfgPath, "utf8"));

      // First write
      out = "";
      const init1 = await runCli(["init", "--config", cfgPath, "--base-url", baseUrl], io);
      assert.equal(init1, 0);
      const doc1 = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, any>;
      assert.equal(doc1.plugins.length, 1);
      assert.equal(doc1.plugins[0].package, "opencode-cheepinfra");
      assert.equal(doc1.providers.cheepinfra.package, "@opencode/ai/providers/openai-compatible");
      assert.equal(doc1.providers.cheepinfra.settings.baseURL, baseUrl);
      assert.equal(doc1.providers.cheepinfra.headers["x-cheepinfra-client"], "opencode-plugin");

      // Idempotent second write
      const init2 = await runCli(["init", "--config", cfgPath, "--base-url", baseUrl], io);
      assert.equal(init2, 0);
      const doc2 = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, any>;
      assert.equal(doc2.plugins.length, 1);

      // Doctor against mock server
      out = "";
      err = "";
      const docCode = await runCli(["doctor", "--base-url", baseUrl], io);
      assert.equal(docCode, 0, err);
      assert.match(out, /cheepinfra doctor: ok/);
      assert.match(out, /gemma-4-26b-a4b/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
