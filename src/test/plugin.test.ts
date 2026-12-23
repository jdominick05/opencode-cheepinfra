import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import { Effect, Schema } from "effect";
import { Model, Provider, type Plugin } from "@opencode/plugin";
import { runCli } from "../cli.js";
import {
  GlobalConcurrencyBudget,
  TelemetryTracker,
  escapeMdCell,
  formatBlockquote,
  tapResponseStream,
} from "../core/index.js";
import { buildProviderModels, createCheepInfraPlugin, mapRequestKindToPhase } from "../plugin.js";

const execFileAsync = promisify(execFile);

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

  beforeEach(() => {
    captured = [];
    loadCalls = 0;
    modelState = "ready";
    statusPollCount = 0;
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
    let registeredCount = 0;
    let disposedCount = 0;
    let reloadCount = 0;

    const reg = () => {
      registeredCount += 1;
      return {
        dispose: async () => {
          disposedCount += 1;
        },
      };
    };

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
    assert.match(String(contextInput.options.prompt_cache_key), /^ci_v1_[0-9a-f]{8}_[0-9a-f]{8}$/);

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
    assert.match(reqInput.headers["x-cheepinfra-cache-key"], /^ci_v1_[0-9a-f]{8}_[0-9a-f]{8}$/);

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
    assert.match(rewrittenBody.prompt_cache_key, /^ci_v1_[0-9a-f]{8}_[0-9a-f]{8}$/);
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

    // 9. Cleanup disposes all registrations (including cross-provider delegation & read-only frontier usage hooks)
    assert.equal(typeof cleanup, "function");
    await (cleanup as () => Promise<void>)();
    assert.ok(registeredCount > 0, "expected plugin setup to register disposables");
    assert.equal(disposedCount, registeredCount, "cleanup must dispose every registered disposable");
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
      assert.equal(registered.info.headers?.["x-cheepinfra-protocol"], undefined);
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
      assert.match(String(rewritten.prompt_cache_key ?? ""), /^ci_v1_[a-f0-9]{8}_[a-f0-9]{8}$/);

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

  it("co-schedules native OpenCode subagent sessions with shared keys, affinity, stabilization, and adaptive pin TTL", async () => {
    captured = [];
    modelState = "ready";

    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
    const toolHooks = new Map<string, Array<(input: any) => Promise<void> | void>>();
    let eventPush!: (evt: any) => void;
    const eventQueue: any[] = [];
    let eventWaiter: ((done: boolean) => void) | undefined;
    let eventClosed = false;
    let disposedCount = 0;
    const reg = () => ({
      dispose: async () => {
        disposedCount += 1;
      },
    });

    const sessionDirectory = new Map<string, { id: string; parentID?: string; agent?: string }>([
      ["root_ses", { id: "root_ses", agent: "build" }],
      ["child_1", { id: "child_1", parentID: "root_ses", agent: "coder" }],
      ["child_2", { id: "child_2", parentID: "root_ses", agent: "explore" }],
      ["child_3", { id: "child_3", parentID: "root_ses", agent: "verifier" }],
    ]);

    eventPush = (evt: any) => {
      eventQueue.push(evt);
      const w = eventWaiter;
      eventWaiter = undefined;
      w?.(false);
    };

    const mockCtx = {
      location: { project: { id: "proj_swarm" } },
      options: { baseUrl, injectSystemGuidance: true, stabilizePrompt: true, defaultToolLoopPinTtlS: 5 },
      event: {
        subscribe: (opts?: { signal?: AbortSignal }) => {
          opts?.signal?.addEventListener(
            "abort",
            () => {
              eventClosed = true;
              const w = eventWaiter;
              eventWaiter = undefined;
              w?.(true);
            },
            { once: true },
          );
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (eventQueue.length === 0 && !eventClosed) {
                    await new Promise<void>((resolve) => {
                      eventWaiter = () => resolve();
                    });
                  }
                  if (eventQueue.length === 0) {
                    return { value: undefined, done: true };
                  }
                  return { value: eventQueue.shift(), done: false };
                },
                async return() {
                  eventClosed = true;
                  const w = eventWaiter;
                  eventWaiter = undefined;
                  w?.(true);
                  return { value: undefined, done: true };
                },
              };
            },
          };
        },
      },
      provider: {
        transform: async () => reg(),
        reload: async () => {},
      },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb });
          hooks.set(name, list);
          return reg();
        },
        get: async ({ sessionID }: { sessionID: string }) => {
          const found = sessionDirectory.get(sessionID);
          if (!found) throw new Error("not found");
          return found;
        },
        synthetic: async () => ({}),
      },
      tool: {
        transform: async () => reg(),
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = toolHooks.get(name) ?? [];
          list.push(cb);
          toolHooks.set(name, list);
          return reg();
        },
      },
      command: { transform: async () => reg() },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({
      baseUrl,
      autoLoad: false,
      defaultToolLoopPinTtlS: 5,
    });
    const cleanup = await plugin.setup(mockCtx);

    try {
      // Emit session.created events for root + 3 children (one discovered lazily via session.get!)
      eventPush({ type: "session.created", data: { sessionID: "root_ses", agent: "build" } });
      eventPush({ type: "session.created", data: { sessionID: "child_1", parentID: "root_ses", agent: "coder" } });
      eventPush({ type: "session.created", data: { sessionID: "child_2", parentID: "root_ses", agent: "explore" } });
      await new Promise((r) => setTimeout(r, 20));

      // Context hook partitions volatile parts after static & canonicalizes tool maps identically
      const ctxHook = hooks.get("context")![0].cb;
      const makeCtxInput = (sessionID: string, agent: string, reversed: boolean) => ({
        sessionID,
        agent,
        model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
        system: reversed
          ? [
              { type: "text", text: "volatile-ts-2", metadata: { volatile: true } },
              { type: "text", text: "STATIC_SYSTEM_PROMPT" },
            ]
          : [
              { type: "text", text: "STATIC_SYSTEM_PROMPT" },
              { type: "text", text: "volatile-ts-1", metadata: { volatile: true } },
            ],
        tools: reversed
          ? {
              zebra: { description: "Z", input: { properties: { b: { type: "string" }, a: { type: "number" } }, type: "object" } },
              alpha: { description: "A", input: { type: "object" } },
            }
          : {
              alpha: { description: "A", input: { type: "object" } },
              zebra: { description: "Z", input: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } } } },
            },
        messages: [],
        options: {} as Record<string, unknown>,
      });

      const c1Ctx = makeCtxInput("child_1", "coder", false);
      const c2Ctx = makeCtxInput("child_2", "explore", true);
      const c3Ctx = makeCtxInput("child_3", "verifier", true); // triggers lazy ctx.session.get!
      await ctxHook(c1Ctx);
      await ctxHook(c2Ctx);
      await ctxHook(c3Ctx);

      // Volatile part moved after static instructions + guidance
      assert.equal(c2Ctx.system[0].text, "STATIC_SYSTEM_PROMPT");
      assert.equal(c2Ctx.system[c2Ctx.system.length - 1].text, "volatile-ts-2");
      assert.deepEqual(Object.keys(c1Ctx.tools), ["alpha", "zebra"]);
      assert.deepEqual(Object.keys(c2Ctx.tools), ["alpha", "zebra"]);

      // All 3 sibling subagents share the EXACT same hierarchical prompt_cache_key!
      assert.match(String(c1Ctx.options.prompt_cache_key), /^ci_v1_[0-9a-f]{8}_[0-9a-f]{8}$/);
      assert.equal(c1Ctx.options.prompt_cache_key, c2Ctx.options.prompt_cache_key);
      assert.equal(c1Ctx.options.prompt_cache_key, c3Ctx.options.prompt_cache_key);

      // model.request stamps shared swarm-id, live batch-hint=3, distinct branch-key, and roles
      const reqHook = hooks.get("model.request")![0].cb;
      const rootReq = { sessionID: "root_ses", agent: "build", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      const c1Req = { sessionID: "child_1", agent: "coder", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      const c2Req = { sessionID: "child_2", agent: "explore", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      const c3Req = { sessionID: "child_3", agent: "verifier", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };

      await reqHook(rootReq);
      // Coordinator completes its dispatch request before the 3 native children execute concurrently
      const httpResHook = hooks.get("http.response")![0].cb;
      const rootRes = {
        sessionID: "root_ses",
        model: { id: "gemma-4-26b-a4b" },
        response: new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      };
      await httpResHook(rootRes);
      await rootRes.response.text();
      await reqHook(c1Req);
      await reqHook(c2Req);
      await reqHook(c3Req);

      assert.equal(rootReq.headers["x-cheepinfra-role"], "coordinator");
      assert.equal(c1Req.headers["x-cheepinfra-role"], "worker");
      assert.equal(c2Req.headers["x-cheepinfra-role"], "worker");
      assert.equal(c3Req.headers["x-cheepinfra-role"], "verifier");
      assert.equal(c1Req.headers["x-cheepinfra-batch-hint"], "3");
      assert.equal(c2Req.headers["x-cheepinfra-batch-hint"], "3");
      assert.equal(c3Req.headers["x-cheepinfra-batch-hint"], "3");
      assert.equal(c1Req.headers["x-cheepinfra-root-session-id"], "root_ses");
      assert.equal(c1Req.headers["x-cheepinfra-cache-key"], c1Ctx.options.prompt_cache_key);
      assert.equal(c2Req.headers["x-cheepinfra-cache-key"], c1Req.headers["x-cheepinfra-cache-key"]);
      assert.equal(c1Req.headers["x-cheepinfra-swarm-id"], rootReq.headers["x-cheepinfra-swarm-id"]);
      assert.equal(c2Req.headers["x-cheepinfra-swarm-id"], rootReq.headers["x-cheepinfra-swarm-id"]);
      assert.equal(c3Req.headers["x-cheepinfra-swarm-id"], rootReq.headers["x-cheepinfra-swarm-id"]);
      assert.equal(
        new Set([
          c1Req.headers["x-cheepinfra-branch-key"],
          c2Req.headers["x-cheepinfra-branch-key"],
          c3Req.headers["x-cheepinfra-branch-key"],
        ]).size,
        3,
      );

      // http.request canonicalizes tools[] & stamps identical x-cheepinfra-prefix-hash
      const httpReqHook = hooks.get("http.request")![0].cb;
      const makeHttpReq = (sessionID: string, reverse: boolean) => ({
        sessionID,
        request: new Request(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gemma-4-26b-a4b",
            messages: [
              { role: "system", content: "SYS" },
              { role: "user", content: sessionID },
            ],
            tools: reverse
              ? [
                  { function: { parameters: { required: ["b", "a"], properties: { b: { type: "string" }, a: { type: "number" } }, type: "object" }, name: "z" }, type: "function" },
                  { type: "function", function: { name: "a", parameters: { type: "object" } } },
                ]
              : [
                  { type: "function", function: { name: "a", parameters: { type: "object" } } },
                  { type: "function", function: { name: "z", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } }, required: ["b", "a"] } } },
                ],
          }),
        }),
      });
      const h1 = makeHttpReq("child_1", false);
      const h2 = makeHttpReq("child_2", true);
      await httpReqHook(h1);
      await httpReqHook(h2);
      assert.equal(h1.request.headers.get("x-cheepinfra-prefix-hash"), h2.request.headers.get("x-cheepinfra-prefix-hash"));
      assert.equal(h1.request.headers.get("x-cheepinfra-prefix-boundary-msg"), "0");
      const body1 = JSON.parse(await h1.request.text()) as { tools: any[] };
      const body2 = JSON.parse(await h2.request.text()) as { tools: any[] };
      assert.equal(JSON.stringify(body1.tools), JSON.stringify(body2.tools));
      assert.deepEqual(body1.tools[1].function.parameters.required, ["b", "a"]);

      // http.response on child_1 records root-scoped affinity token shared with child_2 & child_3
      await httpResHook({
        sessionID: "child_1",
        model: { id: "gemma-4-26b-a4b" },
        request: h1.request,
        response: new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-cheepinfra-affinity-token": "aff_cohort_shared",
          },
        }),
      });

      // Simulate a 4s tool call via Date.now stub so adaptive pinTtlS scales from 5s -> 8s (max 10s)
      const origNow = Date.now;
      let fakeNow = origNow();
      Date.now = () => fakeNow;
      try {
        await toolHooks.get("execute.before")![0]({ id: "call_1", sessionID: "child_2" });
        fakeNow += 4_000;
        await toolHooks.get("execute.after")![0]({ id: "call_1", sessionID: "child_2", status: "completed" });
      } finally {
        Date.now = origNow;
      }

      const c2Req2 = { sessionID: "child_2", agent: "explore", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      await reqHook(c2Req2);
      assert.equal(c2Req2.headers["x-cheepinfra-affinity-token"], "aff_cohort_shared");
      assert.equal(c2Req2.headers["x-cheepinfra-cache-pin-ttl-s"], "8");

      // experimental.idle on root MUST NOT release while children are still active
      captured = [];
      const idleHook = hooks.get("experimental.idle")![0].cb;
      await idleHook({ sessionID: "root_ses", background: [] });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(captured.some((c) => c.url.includes("/complete")), false);

      // Once all children go idle, root idle releases the shared cohort swarm
      eventPush({ type: "session.idle", data: { sessionID: "child_1" } });
      eventPush({ type: "session.idle", data: { sessionID: "child_2" } });
      eventPush({ type: "session.idle", data: { sessionID: "child_3" } });
      await new Promise((r) => setTimeout(r, 25));
      await idleHook({ sessionID: "root_ses", background: [] });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        captured.some((c) => c.url === `/v1/swarms/${rootReq.headers["x-cheepinfra-swarm-id"]}/complete`),
        true,
      );
    } finally {
      await (cleanup as () => Promise<void>)();
      assert.equal(eventClosed, true);
      assert.ok(disposedCount >= 2);
    }
  });

  it("deduplicates concurrent session.get lookups and keeps SSE in-flight tokens active until stream end", async () => {
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
    const reg = () => ({ dispose: async () => {} });
    let childGetCalls = 0;
    let resolveSessionGet!: (value: { id: string; parentID: string; agent: string }) => void;
    const sessionGetGate = new Promise<{ id: string; parentID: string; agent: string }>((resolve) => {
      resolveSessionGet = resolve;
    });

    const mockCtx = {
      location: { project: { id: "proj_race" } },
      options: { baseUrl },
      provider: { transform: async () => reg(), reload: async () => {} },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb });
          hooks.set(name, list);
          return reg();
        },
        get: async ({ sessionID }: { sessionID: string }) => {
          if (sessionID === "race_child") {
            childGetCalls += 1;
            return sessionGetGate;
          }
          return { id: sessionID, agent: "build" };
        },
        synthetic: async () => ({}),
      },
      tool: { transform: async () => reg() },
      command: { transform: async () => reg() },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl, autoLoad: false });
    const cleanup = await plugin.setup(mockCtx);

    try {
      const reqHook = hooks.get("model.request")![0].cb;
      const httpReqHook = hooks.get("http.request")![0].cb;
      const httpResHook = hooks.get("http.response")![0].cb;

      // 1. Two concurrent first requests for unknown child must both await the single session.get call
      const rA = { sessionID: "race_child", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      const rB = { sessionID: "race_child", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      const pA = reqHook(rA);
      const pB = reqHook(rB);
      await new Promise((r) => setTimeout(r, 15));
      resolveSessionGet({ id: "race_child", parentID: "race_root", agent: "worker" });
      await Promise.all([pA, pB]);

      assert.equal(childGetCalls, 1);
      assert.equal(rA.headers["x-cheepinfra-role"], "worker");
      assert.equal(rB.headers["x-cheepinfra-role"], "worker");
      assert.equal(rA.headers["x-cheepinfra-root-session-id"], "race_root");
      assert.equal(rB.headers["x-cheepinfra-root-session-id"], "race_root");

      // 2. Keep SSE stream open while a title response completes; primary in-flight token must remain active
      const sseReq = new Request(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gemma-4-26b-a4b", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      const sseHttpIn = { sessionID: "solo_sse", kind: "primary", request: sseReq };
      const soloPrimary = { sessionID: "solo_sse", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      await reqHook(soloPrimary);
      await httpReqHook(sseHttpIn);

      let closeStream!: () => void;
      const openStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "chunk1" } }] })}\n\n`));
          closeStream = () => controller.close();
        },
      });
      const sseResIn = {
        sessionID: "solo_sse",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b" },
        request: sseHttpIn.request,
        response: new Response(openStream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      };
      await httpResHook(sseResIn);

      // Title response finishes immediately — MUST NOT pop solo_sse's open primary stream token!
      await httpResHook({
        sessionID: "solo_sse",
        kind: "title",
        model: { id: "gemma-4-26b-a4b" },
        request: new Request(`${baseUrl}/chat/completions`, { method: "POST" }),
        response: new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });

      // Second concurrent primary request on solo_sse MUST see batchHint=2 because SSE stream is still open!
      const soloPrimary2 = { sessionID: "solo_sse", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      await reqHook(soloPrimary2);
      assert.equal(soloPrimary2.headers["x-cheepinfra-batch-hint"], "2");

      // Drain and close first SSE stream -> in-flight decrements back to 1
      const reader = sseResIn.response.body!.getReader();
      await reader.read();
      closeStream();
      while (!(await reader.read()).done) {
        // drain
      }
      const soloPrimary3 = { sessionID: "solo_sse", model: { id: "gemma-4-26b-a4b" }, kind: "primary", headers: {} as Record<string, string> };
      await reqHook(soloPrimary3);
      assert.equal(soloPrimary3.headers["x-cheepinfra-batch-hint"], "2"); // soloPrimary2 + soloPrimary3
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
      assert.equal(doc1.providers.cheepinfra.headers["x-cheepinfra-protocol"], "swarm/1");

      // Doctor against mock server
      out = "";
      err = "";
      const docCode = await runCli(["doctor", "--base-url", baseUrl], io);
      assert.equal(docCode, 0, err);
      assert.match(out, /cheepinfra doctor: ok/);
      assert.match(out, /gemma-4-26b-a4b/);
      assert.match(out, /swarm\/1/);
      assert.match(out, /single_flight/);
      assert.match(out, /release/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("D4: staggered native subagents deduplicate POST /v1/prefix/warm with exact leading messages and fallback on 404", async () => {
    let warmCalls = 0;
    let warmBody: Record<string, unknown> | undefined;
    let warmStatus = 200;
    const d4Server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const text = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m-native-warm",
                pricing: { prompt: "0.00000100", completion: "0.00000200", input_cache_read: "0.00000010" },
                cheepinfra: {
                  protocol_version: "swarm/1",
                  prefix_cache: {
                    supports_prefix_warm: true,
                    supports_single_flight: true,
                    max_pin_ttl_s: 30,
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
        warmBody = JSON.parse(text) as Record<string, unknown>;
        if (warmStatus !== 200) {
          res.writeHead(warmStatus).end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "x-cheepinfra-cache-status": "miss",
          "x-cheepinfra-cache-pin-granted-s": "30",
        });
        res.end(
          JSON.stringify({
            ok: true,
            affinity_token: "aff_native_warm_1",
            prompt_tokens: 1024,
            page_aligned_tokens: 1024,
            pin_ttl_s: 30,
          }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => d4Server.listen(0, "127.0.0.1", resolve));
    const d4Url = `http://127.0.0.1:${(d4Server.address() as AddressInfo).port}/v1`;

    try {
      const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
      const commands = new Map<string, any>();
      const synthetics: any[] = [];
      let eventEmit: ((evt: any) => void) | undefined;
      const mockCtx = {
        location: { project: { id: "proj_d4" } },
        options: { baseUrl: d4Url, warmThresholdBytes: 16 },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
            const list = hooks.get(name) ?? [];
            list.push({ cb });
            hooks.set(name, list);
            return { dispose: async () => {} };
          },
          synthetic: async (payload: any) => {
            synthetics.push(payload);
            return {};
          },
        },
        tool: { transform: async () => ({ dispose: async () => {} }) },
        command: {
          transform: async (cb: (editor: any) => void) => {
            cb({ add: (cmd: any) => commands.set(cmd.name, cmd) });
            return { dispose: async () => {} };
          },
        },
        event: {
          subscribe: () => ({
            [Symbol.asyncIterator]: () => {
              const queue: any[] = [];
              let resolver: ((v: IteratorResult<any>) => void) | undefined;
              eventEmit = (evt: any) => {
                if (resolver) {
                  const r = resolver;
                  resolver = undefined;
                  r({ value: evt, done: false });
                } else {
                  queue.push(evt);
                }
              };
              return {
                next: () =>
                  queue.length > 0
                    ? Promise.resolve({ value: queue.shift(), done: false })
                    : new Promise((resolve) => {
                        resolver = resolve;
                      }),
                return: async () => ({ value: undefined, done: true }),
              };
            },
          }),
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({ baseUrl: d4Url, warmThresholdBytes: 16 });
      const cleanup = await plugin.setup(mockCtx);
      try {
        await new Promise((r) => setTimeout(r, 15));
        eventEmit?.({ type: "session.created", data: { sessionID: "root_d4" } });
        eventEmit?.({ type: "session.created", data: { sessionID: "child_a", parentID: "root_d4" } });
        eventEmit?.({ type: "session.created", data: { sessionID: "child_b", parentID: "root_d4" } });
        await new Promise((r) => setTimeout(r, 20));

        const httpReqHook = hooks.get("http.request")![0].cb;
        const sharedSys = "Shared repository architecture prefix text for warming.";
        const mkReq = (sid: string, user: string) => ({
          sessionID: sid,
          kind: "primary",
          model: { id: "m-native-warm" },
          request: new Request(`${d4Url}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: "m-native-warm",
              messages: [
                { role: "system", content: sharedSys },
                { role: "user", content: user },
              ],
              tools: [
                {
                  type: "function",
                  function: { name: "read", parameters: { properties: { path: { type: "string" } }, type: "object" } },
                },
              ],
            }),
          }),
        });

        const reqA = mkReq("child_a", "task A");
        const reqB = mkReq("child_b", "task B");
        await Promise.all([httpReqHook(reqA), httpReqHook(reqB)]);

        // Deduplicated to a single warm call with exact leading messages
        assert.equal(warmCalls, 1);
        assert.deepEqual(warmBody?.messages, [{ role: "system", content: sharedSys }]);
        assert.equal(reqA.request.headers.get("x-cheepinfra-prefix-barrier"), "warm");
        assert.equal(reqB.request.headers.get("x-cheepinfra-prefix-barrier"), "warm");
        assert.equal(reqA.request.headers.get("x-cheepinfra-affinity-token"), "aff_native_warm_1");
        assert.equal(reqB.request.headers.get("x-cheepinfra-affinity-token"), "aff_native_warm_1");

        // Verify honest 1x uncached warm billing in /cheepinfra-status
        await commands.get("cheepinfra-status").execute({ sessionID: "root_d4", prompt: {}, delivery: "queue" });
        assert.match(synthetics[0].text, /1,024/);
        assert.match(synthetics[0].text, /0%.*hit/);

        // When /v1/prefix/warm fails with 404 for a new prefix, fall back cleanly to coalesce
        warmStatus = 404;
        const reqC = mkReq("child_a", "task C");
        const bodyObj = JSON.parse(await reqC.request.text());
        bodyObj.messages[0].content = "Brand new prefix that triggers a 404 warm attempt.";
        const reqC2 = {
          ...reqC,
          request: new Request(`${d4Url}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(bodyObj),
          }),
        };
        await httpReqHook(reqC2);
        assert.equal(reqC2.request.headers.get("x-cheepinfra-prefix-barrier"), "coalesce");
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      await new Promise<void>((resolve) => d4Server.close(() => resolve()));
    }
  });

  it("cheepinfra_swarm supports explicit mode=single_shot vs mode=waves, bridges safe tools, and blocks recursion", async () => {
    const executedTools: string[] = [];
    let reqCount = 0;
    const waveServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const text = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "m-tool-wave",
                cheepinfra: {
                  protocol_version: "swarm/1",
                  swarm: { max_parallel_agents: 8, supports_swarm_release: true },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const body = JSON.parse(text) as { messages: Array<{ role: string }>; tools?: Array<{ function: { name: string } }> };
        reqCount += 1;
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        const hasToolMsg = body.messages.some((m) => m.role === "tool");
        if (hasTools && !hasToolMsg) {
          const toolNames = (body.tools ?? []).map((t) => t.function.name);
          const calledName = toolNames.includes("glob") && reqCount % 2 === 0 ? "glob" : "read";
          const calledArgs =
            calledName === "glob" ? '{"pattern":"**/*.ts"}' : '{"path":"README.md"}';
          res.writeHead(200, {
            "content-type": "application/json",
            "x-cheepinfra-batch-size": "2",
            "x-cheepinfra-batch-occupancy": "0.5",
            "x-cheepinfra-batch-bucket": "4",
          });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: `tc_${reqCount}`,
                        type: "function",
                        function: { name: calledName, arguments: calledArgs },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
        } else {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-cheepinfra-batch-size": "2",
            "x-cheepinfra-batch-occupancy": "0.5",
            "x-cheepinfra-batch-bucket": "4",
          });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: hasTools ? "wave done" : "single done" } }],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
        }
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => waveServer.listen(0, "127.0.0.1", resolve));
    const waveUrl = `http://127.0.0.1:${(waveServer.address() as AddressInfo).port}/v1`;

    try {
      const tools = new Map<string, any>();
      class OpaqueUnconvertibleSchema {}
      const readEffectSchema = Schema.Struct({
        path: Schema.String,
        limit: Schema.optional(Schema.Number),
      });
      const globStandardSchema = {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: (value: unknown) => ({ value }),
          jsonSchema: {
            input: ({ target }: { target: string }) => {
              if (target === "draft-2020-12") {
                throw new Error("draft-2020-12 unsupported");
              }
              return {
                type: "object",
                properties: { pattern: { type: "string" } },
                required: ["pattern"],
              };
            },
          },
        },
      };
      const registeredList: any[] = [
        {
          id: "read",
          description: "Read file (Effect Schema.Struct)",
          input: readEffectSchema,
          execute: async (args: any) => {
            executedTools.push(`read:${args.path}`);
            return { content: "README contents" };
          },
        },
        {
          id: "glob",
          description: "Glob files (StandardSchemaV1 with draft-07 fallback)",
          input: globStandardSchema,
          execute: async (args: any) => {
            executedTools.push(`glob:${args.pattern}`);
            return { content: "a.ts\nb.ts" };
          },
        },
        {
          id: "opaque_tool",
          description: "Should be skipped (unconvertible opaque class instance)",
          input: new OpaqueUnconvertibleSchema(),
          execute: async () => ({ content: "bad" }),
        },
        {
          id: "bash",
          description: "Write/exec tool excluded by default read-only allowlist",
          input: { type: "object", properties: { cmd: { type: "string" } } },
          execute: async () => {
            executedTools.push("bash");
            return { content: "bash output" };
          },
        },
      ];
      const mockCtx = {
        location: { project: { id: "proj_waves" } },
        options: { baseUrl: waveUrl },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          hook: async () => ({ dispose: async () => {} }),
          synthetic: async () => ({}),
        },
        tool: {
          transform: async (cb: (editor: any) => void) => {
            cb({
              add: (t: any) => {
                tools.set(t.name, t);
                registeredList.push({ id: t.name, ...t });
              },
            });
            return { dispose: async () => {} };
          },
          list: async () => registeredList,
        },
        command: { transform: async () => ({ dispose: async () => {} }) },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({ baseUrl: waveUrl });
      const cleanup = await plugin.setup(mockCtx);
      try {
        const swarmTool = tools.get("cheepinfra_swarm");
        assert.ok(swarmTool);

        // 1. Default (no mode, no tools) -> single_shot (runParallelSwarm)
        const singleOut = await swarmTool.execute(
          { tasks: [{ title: "A", prompt: "a" }, { title: "B", prompt: "b" }] },
          { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
        );
        assert.equal(singleOut.metadata.executionPath, "runParallelSwarm");
        assert.match(singleOut.content, /runParallelSwarm/);

        // 2. mode="waves" bridges Effect Schema.Struct (`read`) AND StandardSchemaV1 (`glob`) via fallback execute
        const waveOut = await swarmTool.execute(
          {
            mode: "waves",
            tasks: [{ title: "W1", prompt: "one" }, { title: "W2", prompt: "two" }],
          },
          { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
        );
        assert.equal(waveOut.metadata.executionPath, "runSwarmWaves");
        assert.equal(waveOut.metadata.turnsExecuted, 2);
        assert.equal(waveOut.metadata.totalToolCallsExecuted, 2);
        assert.equal(waveOut.metadata.requestedConcurrency, 2);
        assert.equal(waveOut.metadata.peakSimultaneousAgents, 2);
        assert.equal(waveOut.metadata.peakServerBatchSize, 2);
        assert.equal(waveOut.metadata.peakPhysicalBatchOccupancy, 0.5);
        assert.match(waveOut.content, /runSwarmWaves/);
        assert.deepEqual([...executedTools].sort(), ["glob:**/*.ts", "read:README.md"]);

        // 2b. When host toolCtx.tool.call is present (Effect-returning), route through it instead of matchedTool.execute
        executedTools.length = 0;
        const hostEffectCalls: Array<{ name: string; input: unknown }> = [];
        await swarmTool.execute(
          {
            mode: "waves",
            tools: ["read"],
            tasks: [{ title: "E1", prompt: "effect call" }],
          },
          {
            sessionID: "s_w_eff",
            signal: new AbortController().signal,
            progress: async () => {},
            tool: {
              call: (name: string, input: unknown) =>
                Effect.sync(() => {
                  hostEffectCalls.push({ name, input });
                  return { content: "from host effect call" };
                }),
            },
          },
        );
        assert.deepEqual(executedTools, []);
        assert.deepEqual(hostEffectCalls, [{ name: "read", input: { path: "README.md" } }]);

        // 2c. When host toolCtx.tool.call returns a Promise, await it cleanly
        const hostPromiseCalls: Array<{ name: string; input: unknown }> = [];
        await swarmTool.execute(
          {
            mode: "waves",
            tools: ["read"],
            tasks: [{ title: "P1", prompt: "promise call" }],
          },
          {
            sessionID: "s_w_prom",
            signal: new AbortController().signal,
            progress: async () => {},
            tool: {
              call: async (name: string, input: unknown) => {
                hostPromiseCalls.push({ name, input });
                return { content: "from host promise call" };
              },
            },
          },
        );
        assert.deepEqual(executedTools, []);
        assert.deepEqual(hostPromiseCalls, [{ name: "read", input: { path: "README.md" } }]);

        // 3. Explicit recursion request for cheepinfra_swarm MUST fail with zero compatible tools
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                mode: "waves",
                tools: ["cheepinfra_swarm", "cheepinfra_models"],
                tasks: [{ title: "R", prompt: "recurse" }],
              },
              { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
            ),
          /zero compatible JSON-schema tools/i,
        );

        // 4. Explicit unconvertible opaque schema tool MUST fail with clear error
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                tools: ["opaque_tool"],
                tasks: [{ title: "NS", prompt: "nope" }],
              },
              { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
            ),
          /zero compatible JSON-schema tools/i,
        );

        // 5. Explicit empty tools: [] and whitespace-only tools: ["  "] with mode="waves" MUST throw instead of expanding to defaults
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                mode: "waves",
                tools: [],
                tasks: [{ title: "Empty", prompt: "no tools" }],
              },
              { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
            ),
          /zero compatible JSON-schema tools/i,
        );
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                mode: "waves",
                tools: ["   "],
                tasks: [{ title: "Blank", prompt: "no tools" }],
              },
              { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
            ),
          /zero compatible JSON-schema tools/i,
        );
        // Non-array tools must throw a clear validation error
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                mode: "waves",
                tools: "read",
                tasks: [{ title: "Bad", prompt: "bad tools type" }],
              },
              { sessionID: "s_w", signal: new AbortController().signal, progress: async () => {} },
            ),
          /must be an array/i,
        );
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      await new Promise<void>((resolve) => waveServer.close(() => resolve()));
    }
  });

  it("D3/D7: http.response stream tap records final-chunk cheepinfra metadata without double-counting TTFT headers", async () => {
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
    const commands = new Map<string, any>();
    const synthetics: any[] = [];
    const mockCtx = {
      location: { project: { id: "proj_d3" } },
      options: { baseUrl },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb });
          hooks.set(name, list);
          return { dispose: async () => {} };
        },
        synthetic: async (payload: any) => {
          synthetics.push(payload);
          return {};
        },
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
      command: {
        transform: async (cb: (editor: any) => void) => {
          cb({ add: (cmd: any) => commands.set(cmd.name, cmd) });
          return { dispose: async () => {} };
        },
      },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl });
    const cleanup = await plugin.setup(mockCtx);
    try {
      const httpResHook = hooks.get("http.response")![0].cb;
      const ssePayload = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 400, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 300 } },
          cheepinfra: {
            batch_size: 4,
            cache_status: "hit",
            coalesced_wait_ms: 15,
            prefix_aligned_tokens: 256,
            prefix_unaligned_tokens: 64,
            queue_depth: 2,
            straggler_boosted: true,
            physical_batch_occupancy: 0.5,
            compiled_batch_bucket: 8,
          },
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      const resIn = {
        sessionID: "ses_d3",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b" },
        request: new Request(`${baseUrl}/chat/completions`, { method: "POST" }),
        response: new Response(ssePayload, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-cheepinfra-batch-size": "4",
            "x-cheepinfra-cache-status": "hit",
            "x-cheepinfra-coalesced-wait-ms": "15",
            "x-cheepinfra-prefix-aligned-tokens": "256",
            "x-cheepinfra-prefix-unaligned-tokens": "64",
            "x-cheepinfra-queue-depth": "2",
            "x-cheepinfra-straggler-boosted": "false",
            "x-cheepinfra-batch-occupancy": "0.5",
            "x-cheepinfra-batch-bucket": "8",
          },
        }),
      };
      await httpResHook(resIn);
      await resIn.response.text();

      await commands.get("cheepinfra-status").execute({ sessionID: "ses_d3", prompt: {}, delivery: "queue" });
      const receipt = synthetics[0].text as string;
      // hit=1 (not 2!), aligned=256 (not 512!), unaligned=64 (not 128!), straggler boosted upgraded false->true = 1
      assert.match(receipt, /cache status:.*hit 1/);
      assert.match(receipt, /prefix alignment:\*\* aligned 256 \/ 320 tok \(80%\) · unaligned 64 tok/);
      assert.match(receipt, /straggler boosts:\*\* 1/);
      assert.match(receipt, /physical batch occupancy:\*\* peak `50\.0%` · avg `50\.0%` · last `50\.0%` \(bucket `8`\)/);
    } finally {
      await (cleanup as () => Promise<void>)();
    }
  });

  it("cleans up leaked activePrimaryTokens on session.deleted so actualSimultaneousExecution does not inflate", async () => {
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void }>>();
    const commands = new Map<string, any>();
    const synthetics: any[] = [];
    let eventEmit: ((evt: any) => void) | undefined;

    const mockCtx = {
      location: { project: { id: "proj_leak" } },
      options: { baseUrl },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb });
          hooks.set(name, list);
          return { dispose: async () => {} };
        },
        synthetic: async (payload: any) => {
          synthetics.push(payload);
          return {};
        },
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
      command: {
        transform: async (cb: (editor: any) => void) => {
          cb({ add: (cmd: any) => commands.set(cmd.name, cmd) });
          return { dispose: async () => {} };
        },
      },
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]: () => {
            const queue: any[] = [];
            let resolver: ((v: IteratorResult<any>) => void) | undefined;
            eventEmit = (evt: any) => {
              if (resolver) {
                const r = resolver;
                resolver = undefined;
                r({ value: evt, done: false });
              } else {
                queue.push(evt);
              }
            };
            return {
              next: () =>
                queue.length > 0
                  ? Promise.resolve({ value: queue.shift(), done: false })
                  : new Promise((resolve) => {
                      resolver = resolve;
                    }),
              return: async () => ({ value: undefined, done: true }),
            };
          },
        }),
      },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl });
    const cleanup = await plugin.setup(mockCtx);
    try {
      await new Promise((r) => setTimeout(r, 15));
      const reqHook = hooks.get("model.request")![0].cb;

      // Primary request on ses_orphan NEVER receives http.response
      await reqHook({
        sessionID: "ses_orphan",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b" },
        headers: {},
      });

      // Delete ses_orphan -> its leaked token MUST be evicted
      eventEmit?.({ type: "session.deleted", data: { sessionID: "ses_orphan" } });
      await new Promise((r) => setTimeout(r, 20));

      // Next solo primary request on ses_fresh MUST see actualSimultaneousExecution.last === 1 (and peak === 1!)
      await reqHook({
        sessionID: "ses_fresh",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b" },
        headers: {},
      });
      await commands.get("cheepinfra-status").execute({ sessionID: "ses_fresh", prompt: {}, delivery: "queue" });
      assert.match(synthetics[0].text, /actual simultaneous execution:\*\* peak `1` · last `1`/);
    } finally {
      await (cleanup as () => Promise<void>)();
    }
  });

  it("provisions agents.cheepinfra, experimental.subagent_depth, and --experimental-auto-batch-tps without clobbering user model pin", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-init-v04-"));
    const cfgPath = path.join(tmpDir, "opencode.json");
    try {
      let stdout = "";
      const code1 = await runCli(
        ["init", "--config", cfgPath, "--experimental-auto-batch-tps"],
        { stdout: (t) => { stdout += t; }, stderr: () => {}, env: {} },
      );
      assert.equal(code1, 0);
      assert.match(stdout, /Created/);
      const cfg1 = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, any>;
      assert.equal(cfg1.experimental.subagent_depth, 2);
      assert.equal(cfg1.agents.cheepinfra.mode, "subagent");
      assert.equal(cfg1.agents.cheepinfra.system, undefined, "init must not write static system prompt");
      assert.ok(Array.isArray(cfg1.agents.cheepinfra.permissions));
      assert.equal(cfg1.agents.cheepinfra.permissions[0].action, "read");
      assert.equal(cfg1.agents.cheepinfra.permissions[0].resource, "*");
      assert.equal(cfg1.agents.cheepinfra.permissions[0].effect, "allow");
      const pluginEntry = cfg1.plugins.find((p: any) => p?.package === "opencode-cheepinfra");
      assert.equal(pluginEntry?.options?.experimentalAutoBatchTps, true);

      // Simulate user pinning agents.cheepinfra.model and higher subagent_depth
      cfg1.agents.cheepinfra.model = "anthropic/claude-custom";
      cfg1.experimental.subagent_depth = 4;
      await writeFile(cfgPath, JSON.stringify(cfg1, null, 2), "utf8");

      const code2 = await runCli(["init", "--config", cfgPath], {
        stdout: () => {},
        stderr: () => {},
        env: {},
      });
      assert.equal(code2, 0);
      const cfg2 = JSON.parse(await readFile(cfgPath, "utf8")) as Record<string, any>;
      assert.equal(cfg2.agents.cheepinfra.model, "anthropic/claude-custom");
      assert.equal(cfg2.experimental.subagent_depth, 4);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("registers agent transform, non-invasive cross-provider delegation hint, and portable RPC handlers/events", async () => {
    const contextHooks: Array<{ cb: (input: any) => Promise<void> | void; filter?: any }> = [];
    let rpcDef: any;
    let rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
    const emittedEvents: Array<{ event: string; data: any }> = [];
    const agentDrafts = new Map<string, any>([
      ["cheepinfra", { id: "cheepinfra", mode: "subagent", permissions: [] }],
    ]);
    let agentReloads = 0;

    const mockCtx = {
      location: { project: { id: "proj_rpc" } },
      options: { baseUrl },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      agent: {
        transform: async (cb: (editor: any) => void) => {
          cb({
            get: (id: string) => agentDrafts.get(id),
            update: (id: string, fn: (draft: any) => void) => {
              const draft = agentDrafts.get(id);
              if (draft) fn(draft);
            },
          });
          return { dispose: async () => {} };
        },
        reload: async () => {
          agentReloads += 1;
        },
      },
      rpc: {
        register: async (def: any, handlers: any) => {
          rpcDef = def;
          rpcHandlers = handlers;
          return {
            events: {
              emit: async (event: string, data: any) => {
                emittedEvents.push({ event, data });
              },
            },
            dispose: async () => {},
          };
        },
      },
      session: {
        hook: async (name: string, cb: (input: any) => Promise<void> | void, filter?: any) => {
          if (name === "context") contextHooks.push({ cb, filter });
          return { dispose: async () => {} };
        },
        synthetic: async () => ({}),
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
      command: { transform: async () => ({ dispose: async () => {} }) },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl });
    const cleanup = await plugin.setup(mockCtx);
    try {
      // Agent transform bound discovered cheepinfra model + single system prompt (instructions untouched)
      const boundAgent = agentDrafts.get("cheepinfra");
      assert.equal(String(boundAgent.model.providerID), "cheepinfra");
      assert.ok(boundAgent.model.id);
      assert.match(boundAgent.system, /cheepinfra_swarm/);
      assert.equal(boundAgent.instructions, undefined);

      // Cross-provider delegation hook appends hint without touching tools or prompt_cache_key
      const crossHook = contextHooks.find((h) => !h.filter);
      assert.ok(crossHook, "Expected unfiltered cross-provider context hook");
      const otherInput = {
        sessionID: "ses_other",
        model: { providerID: "anthropic", id: "claude-sonnet" },
        system: [] as any[],
        tools: { read: { description: "keep me" } },
        options: { prompt_cache_key: "existing-key" },
      };
      await crossHook.cb(otherInput);
      assert.equal(otherInput.system.length, 1);
      assert.match(otherInput.system[0].text, /@cheepinfra/);
      assert.equal(otherInput.system[0].metadata.source, "cheepinfra-delegation-guidance");
      assert.deepEqual(otherInput.tools, { read: { description: "keep me" } });
      assert.equal(otherInput.options.prompt_cache_key, "existing-key");
      // Deduplicated on second invocation
      await crossHook.cb(otherInput);
      assert.equal(otherInput.system.length, 1);
      // Skips cheepinfra provider itself
      const selfInput = {
        sessionID: "ses_self",
        model: { providerID: "cheepinfra", id: "gemma-4-26b-a4b" },
        system: [] as any[],
        tools: {},
        options: {},
      };
      await crossHook.cb(selfInput);
      assert.equal(selfInput.system.length, 0);

      // Portable RPC handlers work and emit telemetry_update
      assert.equal(rpcDef.id, "cheepinfra");
      const status = await rpcHandlers.getStatus({}, { signal: new AbortController().signal, error: {} });
      assert.equal(status.providerId, "cheepinfra");
      assert.equal(status.experimentalAutoBatchTps, false);
      assert.equal(status.experimentalAutoBatchObjective, "tasks_per_hour");
      assert.ok(Array.isArray(status.models));
      assert.ok(Array.isArray(status.activeSwarms));

      const toggled = await rpcHandlers.setExperimentalAutoBatchTps(
        { enabled: true },
        { signal: new AbortController().signal, error: {} },
      );
      assert.equal(toggled.enabled, true);
      assert.ok(agentReloads >= 1);
      assert.ok(
        emittedEvents.some(
          (e) => e.event === "telemetry_update" && e.data.experimentalAutoBatchTps === true,
        ),
      );
    } finally {
      await (cleanup as () => Promise<void>)();
    }
  });

  it("preserves explicit user cheepinfra/* model pin, custom system/instructions, and survives ctx.rpc.register rejection", async () => {
    const pinnedAgent = {
      id: "cheepinfra",
      mode: "subagent",
      model: { providerID: "cheepinfra", id: "google/gemma-4-26B-A4B-it" },
      system: "Custom user system prompt",
      instructions: "Custom user instructions",
      permissions: [],
    };
    let transformFn: ((editor: any) => void) | undefined;
    let providerRegistered = false;
    let toolRegistered = false;
    const contextHooks: Array<{ cb: (input: any) => Promise<void> | void; filter?: any }> = [];
    const customServer = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "meta-models/Muse-Glimmer-1.5-30B", cheepinfra: { status: "ready" } },
              { id: "google/gemma-4-26B-A4B-it", cheepinfra: { status: "ready" } },
            ],
          }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const customUrl = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}/v1`;

    try {
      const mockCtx = {
        location: { project: { id: "proj_pin" } },
        options: { baseUrl: customUrl },
        rpc: {
          register: async () => {
            throw new Error("duplicate rpc id");
          },
        },
        agent: {
          transform: async (cb: (editor: any) => void) => {
            transformFn = cb;
            cb({
              get: () => pinnedAgent,
              update: (_id: string, fn: (draft: any) => void) => fn(pinnedAgent),
            });
            return { dispose: async () => {} };
          },
          reload: async () => {},
        },
        provider: {
          transform: async () => {
            providerRegistered = true;
            return { dispose: async () => {} };
          },
          reload: async () => {},
        },
        session: {
          hook: async (name: string, cb: (input: any) => Promise<void> | void, filter?: any) => {
            if (name === "context") contextHooks.push({ cb, filter });
            return { dispose: async () => {} };
          },
          synthetic: async () => ({}),
        },
        tool: {
          transform: async () => {
            toolRegistered = true;
            return { dispose: async () => {} };
          },
        },
        command: { transform: async () => ({ dispose: async () => {} }) },
        event: {
          subscribe: () => {
            let emitted = false;
            return {
              [Symbol.asyncIterator]: () => ({
                next: async () => {
                  if (!emitted) {
                    emitted = true;
                    return {
                      value: {
                        type: "session.created",
                        data: { sessionID: "child_other", parentID: "parent_other" },
                      },
                      done: false,
                    };
                  }
                  return { value: undefined, done: true };
                },
                return: async () => ({ value: undefined, done: true }),
              }),
            };
          },
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({ baseUrl: customUrl });
      const cleanup = await plugin.setup(mockCtx);
      try {
        // Provider and tools still registered despite ctx.rpc.register throwing
        assert.equal(providerRegistered, true);
        assert.equal(toolRegistered, true);
        assert.ok(transformFn);

        // User's explicit cheepinfra/* model pin, system, and instructions are ALL untouched
        assert.equal(pinnedAgent.model.id, "google/gemma-4-26B-A4B-it");
        assert.equal(pinnedAgent.system, "Custom user system prompt");
        assert.equal(pinnedAgent.instructions, "Custom user instructions");

        // Child session on another provider does not receive delegation hint
        await new Promise((r) => setTimeout(r, 15));
        const crossHook = contextHooks.find((h) => !h.filter);
        assert.ok(crossHook);
        const childInput = {
          sessionID: "child_other",
          model: { providerID: "anthropic", id: "claude-sonnet" },
          system: [] as any[],
          tools: {},
          options: {},
        };
        await crossHook.cb(childInput);
        assert.equal(childInput.system.length, 0);
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      customServer.closeAllConnections?.();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("enforces hierarchy limits, inherits byte-identical shared_context & root cache keys, observes frontier usage read-only, runs verifier gate, and reclaims native HTTP slots", async () => {
    const reqLog: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const customServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "hier-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                  prefix_cache: { supports_single_flight: true },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
        reqLog.push({ headers: req.headers, body: parsed });
        const role = req.headers["x-cheepinfra-role"];
        const reply =
          role === "verifier"
            ? 'Verified.\n```cheepinfra-verification\n{"passed":true,"summary":"Shell check and output verified."}\n```'
            : "worker-complete";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 400 } },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(204).end();
    });

    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const customUrl = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}/v1`;

    try {
      const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const synthetics: any[] = [];
      const shellCalls: Array<{ id: string; args: unknown }> = [];
      const sessions = new Map<string, { id: string; parentID?: string; agent?: string }>([
        ["ses_root", { id: "ses_root" }],
        ["ses_child", { id: "ses_child", parentID: "ses_root", agent: "cheepinfra" }],
        ["ses_grand", { id: "ses_grand", parentID: "ses_child", agent: "worker" }],
      ]);

      const mockCtx = {
        location: { project: { id: "proj_hier" } },
        options: { baseUrl: customUrl, maxHierarchyDepth: 2, maxHierarchyTasks: 6 },
        provider: {
          transform: async () => ({ dispose: async () => {} }),
          reload: async () => {},
        },
        agent: {
          transform: async () => ({ dispose: async () => {} }),
          reload: async () => {},
        },
        session: {
          get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID),
          hook: async (name: string, cb: any, opts?: { providerID?: string }) => {
            const list = hooks.get(name) ?? [];
            list.push({ cb, opts });
            hooks.set(name, list);
            return { dispose: async () => {} };
          },
          synthetic: async (payload: any) => {
            synthetics.push(payload);
          },
        },
        tool: {
          list: async () => [
            {
              id: "bash",
              name: "bash",
              description: "Execute shell command",
              input: Schema.Struct({ command: Schema.String }),
              execute: async () => ({ exitCode: 0, output: "unused" }),
            },
          ],
          transform: async (cb: any) => {
            cb({ add: (spec: any) => tools.set(spec.name, spec) });
            return { dispose: async () => {} };
          },
          hook: async () => ({ dispose: async () => {} }),
        },
        command: {
          transform: async (cb: any) => {
            cb({ add: (spec: any) => commands.set(spec.name, spec) });
            return { dispose: async () => {} };
          },
        },
        event: {
          subscribe: () => ({
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ value: undefined, done: true }),
              return: async () => ({ value: undefined, done: true }),
            }),
          }),
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({
        baseUrl: customUrl,
        maxHierarchyDepth: 2,
        maxHierarchyTasks: 6,
      });
      const cleanup = await plugin.setup(mockCtx);
      try {
        const swarmTool = tools.get("cheepinfra_swarm");
        assert.ok(swarmTool);

        const makeToolCtx = (sessionID: string) => ({
          sessionID,
          signal: new AbortController().signal,
          progress: async () => {},
          tool: {
            call: (id: string, args: unknown) => {
              shellCalls.push({ id, args });
              return Effect.succeed({ exitCode: 0, output: "ok 10 tests" });
            },
          },
        });

        // 1. Root swarm (depth 0 -> 1) establishes canonical shared context
        const rootRes = await swarmTool.execute(
          {
            shared_context: "ROOT_CANONICAL_PREFIX",
            tasks: [{ id: "r1", title: "Root Task", prompt: "analyze root" }],
          },
          makeToolCtx("ses_root"),
        );
        assert.equal(rootRes.metadata.hierarchyDepth, 1);
        assert.equal(rootRes.metadata.topologyTreatment, "flat_swarm");
        assert.equal(rootRes.metadata.inheritedSharedContext, false);
        const rootCacheKey = reqLog[0].body.prompt_cache_key;

        // 2. Child swarm (depth 1 -> 2) inherits ROOT_CANONICAL_PREFIX verbatim + verification gate
        const childRes = await swarmTool.execute(
          {
            shared_context: "CHILD_ADDENDUM",
            tasks: [{ id: "c1", title: "Child Task", prompt: "implement child" }],
            require_verification: true,
            verification_commands: ["npm test"],
          },
          makeToolCtx("ses_child"),
        );
        assert.equal(childRes.metadata.hierarchyDepth, 2);
        assert.equal(childRes.metadata.topologyTreatment, "hierarchical_delegation");
        assert.equal(childRes.metadata.inheritedSharedContext, true);
        assert.equal(childRes.metadata.verification?.status, "accepted");
        assert.equal(childRes.metadata.verification?.passed, true);
        assert.equal(shellCalls.length, 1);
        assert.equal(shellCalls[0].id, "bash");
        assert.deepEqual(shellCalls[0].args, { command: "npm test" });

        // Child worker and verifier both saw inherited prefix verbatim and verifier had role=verifier
        const childWorkerReq = reqLog[1];
        const childMessages = childWorkerReq.body.messages as Array<{ role: string; content: string }>;
        assert.equal(childMessages[0].content, "ROOT_CANONICAL_PREFIX\n\nCHILD_ADDENDUM");
        assert.equal(childWorkerReq.headers["x-cheepinfra-swarm-id"], reqLog[0].headers["x-cheepinfra-swarm-id"]);
        assert.equal(reqLog[2].headers["x-cheepinfra-role"], "verifier");
        assert.ok(typeof rootCacheKey === "string" && rootCacheKey.startsWith("ci_v1_"));

        // 3. Grandchild (depth 2 -> 3) rejected by maxHierarchyDepth=2
        await assert.rejects(
          () =>
            swarmTool.execute(
              { tasks: [{ title: "Too Deep", prompt: "nope" }] },
              makeToolCtx("ses_grand"),
            ),
          /depth limit exceeded/i,
        );

        // 4. Task budget cap (maxHierarchyTasks=6; already used 2 -> requesting 5 must reject)
        await assert.rejects(
          () =>
            swarmTool.execute(
              {
                tasks: Array.from({ length: 5 }, (_, i) => ({
                  title: `T${i}`,
                  prompt: `work ${i}`,
                })),
              },
              makeToolCtx("ses_root"),
            ),
          /task budget exceeded/i,
        );

        // 5. Cross-provider read-only http.response hook records frontier usage without altering body
        const frontierResHook = hooks.get("http.response")?.find((h) => !h.opts?.providerID);
        assert.ok(frontierResHook);
        const frontierBody = JSON.stringify({
          id: "msg_1",
          usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 150 },
        });
        const frontierInput = {
          sessionID: "ses_root",
          model: { providerID: "anthropic", id: "claude-sonnet" },
          response: new Response(frontierBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        };
        await frontierResHook.cb(frontierInput);
        assert.equal(await frontierInput.response.text(), frontierBody);

        // 6. Native cheepinfra http.request/http.response acquires and releases slot cleanly
        const modelReqHook = hooks.get("model.request")?.find((h) => h.opts?.providerID === "cheepinfra");
        const httpReqHook = hooks.get("http.request")?.find((h) => h.opts?.providerID === "cheepinfra");
        const httpResHook = hooks.get("http.response")?.find((h) => h.opts?.providerID === "cheepinfra");
        assert.ok(modelReqHook && httpReqHook && httpResHook);
        await modelReqHook.cb({
          sessionID: "ses_root",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "hier-model" },
          headers: {},
        });
        const nativeReq = new Request(`${customUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "hier-model", messages: [{ role: "user", content: "hi" }] }),
        });
        const nativeReqInput = {
          sessionID: "ses_root",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "hier-model" },
          request: nativeReq,
        };
        await httpReqHook.cb(nativeReqInput);
        const nativeResInput = {
          sessionID: "ses_root",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "hier-model" },
          request: nativeReqInput.request,
          response: new Response(
            JSON.stringify({
              choices: [{ message: { content: "hello" } }],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        };
        await httpResHook.cb(nativeResInput);
        await nativeResInput.response.text();

        // 7. /cheepinfra-status reflects hierarchical_delegation, frontier split, verification, and budget
        await commands.get("cheepinfra-status").execute({
          sessionID: "ses_root",
          prompt: {},
          delivery: "queue",
        });
        assert.equal(synthetics.length, 1);
        assert.match(synthetics[0].text, /hierarchical_delegation/);
        assert.match(synthetics[0].text, /global budget:/);
        assert.match(synthetics[0].text, /frontier vs delegated:/);
        assert.match(synthetics[0].text, /verification:\*\* 1\/1 accepted \(100%\)/);
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      customServer.closeAllConnections?.();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("enforces fail-closed verification commands, command timeouts, atomic task reservation, treatment separation, and stream chunk lease touch", async () => {
    const customServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "reg-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                  prefix_cache: { supports_single_flight: true },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const role = req.headers["x-cheepinfra-role"];
        const reply =
          role === "verifier"
            ? '```cheepinfra-verification\n{"passed":true,"summary":"Verifier says ok"}\n```'
            : "worker-done";
        // Slight delay so concurrent sibling calls overlap cleanly.
        await new Promise((r) => setTimeout(r, 25));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(204).end();
    });

    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const customUrl = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}/v1`;

    try {
      const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const synthetics: any[] = [];
      let shellMode: "ambiguous_obj" | "bare_string" | "hang" = "ambiguous_obj";

      const mockCtx = {
        location: { project: { id: "proj_reg" } },
        options: { baseUrl: customUrl, maxHierarchyDepth: 2, maxHierarchyTasks: 3 },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
          hook: async (name: string, cb: any, opts?: { providerID?: string }) => {
            const list = hooks.get(name) ?? [];
            list.push({ cb, opts });
            hooks.set(name, list);
            return { dispose: async () => {} };
          },
          synthetic: async (payload: any) => {
            synthetics.push(payload);
          },
        },
        tool: {
          list: async () => [
            {
              id: "bash",
              name: "bash",
              description: "Shell",
              input: Schema.Struct({ command: Schema.String }),
              execute: async () => ({ content: "unused" }),
            },
          ],
          transform: async (cb: any) => {
            cb({ add: (spec: any) => tools.set(spec.name, spec) });
            return { dispose: async () => {} };
          },
          hook: async () => ({ dispose: async () => {} }),
        },
        command: {
          transform: async (cb: any) => {
            cb({ add: (spec: any) => commands.set(spec.name, spec) });
            return { dispose: async () => {} };
          },
        },
        event: {
          subscribe: () => ({
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ value: undefined, done: true }),
              return: async () => ({ value: undefined, done: true }),
            }),
          }),
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({
        baseUrl: customUrl,
        maxHierarchyDepth: 2,
        maxHierarchyTasks: 3,
      });
      const cleanup = await plugin.setup(mockCtx);
      try {
        // 1. Plain root-level provider alternation stays single_agent
        const frontierResHook = hooks.get("http.response")?.find((h) => !h.opts?.providerID);
        const cheepResHook = hooks.get("http.response")?.find((h) => h.opts?.providerID === "cheepinfra");
        assert.ok(frontierResHook && cheepResHook);
        const fIn = {
          sessionID: "ses_alt",
          model: { providerID: "anthropic", id: "claude" },
          response: new Response(JSON.stringify({ usage: { input_tokens: 500, output_tokens: 50 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        };
        await frontierResHook.cb(fIn);
        await fIn.response.text();
        const cIn = {
          sessionID: "ses_alt",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "reg-model" },
          response: new Response(
            JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        };
        await cheepResHook.cb(cIn);
        await cIn.response.text();
        await commands.get("cheepinfra-status").execute({
          sessionID: "ses_alt",
          prompt: {},
          delivery: "queue",
        });
        assert.match(synthetics[0].text, /topology treatment:\*\* `single_agent`/);

        const swarmTool = tools.get("cheepinfra_swarm");
        const makeToolCtx = (sessionID: string) => ({
          sessionID,
          signal: new AbortController().signal,
          progress: async () => {},
          tool: {
            call: () => {
              if (shellMode === "ambiguous_obj") {
                return Effect.succeed({ content: "1 test failed" });
              }
              if (shellMode === "bare_string") {
                return Effect.succeed("ok");
              }
              return new Promise(() => {
                // intentionally hangs until timeout
              });
            },
          },
        });

        // 2. Fail-closed command results: ambiguous object & bare string MUST reject even if verifier passes
        shellMode = "ambiguous_obj";
        const ambigRes = await swarmTool.execute(
          {
            tasks: [{ id: "t1", title: "T1", prompt: "go" }],
            require_verification: true,
            verification_commands: ["npm test"],
          },
          makeToolCtx("ses_alt"),
        );
        assert.equal(ambigRes.metadata.verification.status, "rejected");
        assert.equal(ambigRes.metadata.verification.passed, false);
        assert.equal(ambigRes.metadata.topologyTreatment, "flat_swarm");

        shellMode = "bare_string";
        const strRes = await swarmTool.execute(
          {
            tasks: [{ id: "t2", title: "T2", prompt: "go" }],
            require_verification: true,
            verification_commands: ["echo ok"],
          },
          makeToolCtx("ses_alt"),
        );
        assert.equal(strRes.metadata.verification.status, "rejected");
        assert.equal(strRes.metadata.verification.passed, false);

        // 3. Hanging verification command times out cleanly via tool_timeout_ms and fails closed
        shellMode = "hang";
        const hangStart = Date.now();
        const hangRes = await swarmTool.execute(
          {
            tasks: [{ id: "t3", title: "T3", prompt: "go" }],
            tool_timeout_ms: 100,
            require_verification: true,
            verification_commands: ["sleep 999"],
          },
          makeToolCtx("ses_alt"),
        );
        assert.equal(hangRes.metadata.verification.status, "rejected");
        assert.equal(hangRes.metadata.verification.passed, false);
        assert.match(hangRes.metadata.verification.checks[0].summary, /timed out/i);
        assert.ok(Date.now() - hangStart < 2000, "Expected bounded timeout termination");

        // 4. Atomic task budget enforcement: two parallel calls of 2 tasks each with cap=3 -> exactly 1 succeeds, 1 rejects
        const settled = await Promise.allSettled([
          swarmTool.execute(
            { tasks: [{ title: "A1", prompt: "a1" }, { title: "A2", prompt: "a2" }] },
            makeToolCtx("ses_atomic"),
          ),
          swarmTool.execute(
            { tasks: [{ title: "B1", prompt: "b1" }, { title: "B2", prompt: "b2" }] },
            makeToolCtx("ses_atomic"),
          ),
        ]);
        const fulfilled = settled.filter((s) => s.status === "fulfilled");
        const rejected = settled.filter((s) => s.status === "rejected");
        assert.equal(fulfilled.length, 1, "Expected exactly one concurrent swarm call to succeed");
        assert.equal(rejected.length, 1, "Expected exactly one concurrent swarm call to reject");
        assert.match(String((rejected[0] as PromiseRejectedResult).reason), /task budget exceeded/i);

        // 5. tapResponseStream onChunk fires per chunk and keeps leased slot alive past inactivity timeout
        const budget = new GlobalConcurrencyBudget(1);
        const heldLease = await budget.acquire({ role: "worker", leaseTimeoutMs: 45 });
        let waiterWoke = false;
        const waiterPromise = budget.acquire({ role: "worker" }).then((l) => {
          waiterWoke = true;
          return l;
        });
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 4; i += 1) {
              await new Promise((r) => setTimeout(r, 20));
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\n`));
            }
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        let chunksSeen = 0;
        const tapped = tapResponseStream(
          new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
          {
            onChunk: () => {
              chunksSeen += 1;
              heldLease.touch();
              assert.equal(waiterWoke, false, "Waiter must stay blocked while stream emits chunks");
            },
            onComplete: () => {
              heldLease.release("completed");
            },
          },
        );
        await tapped.text();
        assert.ok(chunksSeen >= 4);
        const woken = await waiterPromise;
        assert.equal(waiterWoke, true);
        woken.release("completed");
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      customServer.closeAllConnections?.();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("extends activePrimaryTokens TTL during active native streaming so prune does not steal an active slot, while still reclaiming abandoned streams", async () => {
    const customServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "stream-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 4, optimal_batch_sizes: [1, 2, 4] },
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", resolve));
    const customUrl = `http://127.0.0.1:${(customServer.address() as AddressInfo).port}/v1`;

    try {
      const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
      const mockCtx = {
        location: { project: { id: "proj_ttl" } },
        options: { baseUrl: customUrl, globalMaxActiveSequences: 1, requestTimeoutMs: 120 },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
          hook: async (name: string, cb: any, opts?: { providerID?: string }) => {
            const list = hooks.get(name) ?? [];
            list.push({ cb, opts });
            hooks.set(name, list);
            return { dispose: async () => {} };
          },
          synthetic: async () => {},
        },
        tool: {
          list: async () => [],
          transform: async () => ({ dispose: async () => {} }),
          hook: async () => ({ dispose: async () => {} }),
        },
        command: { transform: async () => ({ dispose: async () => {} }) },
        event: {
          subscribe: () => ({
            [Symbol.asyncIterator]: () => ({
              next: async () => ({ value: undefined, done: true }),
              return: async () => ({ value: undefined, done: true }),
            }),
          }),
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({
        baseUrl: customUrl,
        globalMaxActiveSequences: 1,
        requestTimeoutMs: 120,
      });
      const cleanup = await plugin.setup(mockCtx);
      try {
        const modelReqHook = hooks.get("model.request")?.find((h) => h.opts?.providerID === "cheepinfra");
        const httpReqHook = hooks.get("http.request")?.find((h) => h.opts?.providerID === "cheepinfra");
        const httpResHook = hooks.get("http.response")?.find((h) => h.opts?.providerID === "cheepinfra");
        assert.ok(modelReqHook && httpReqHook && httpResHook);

        // 1. Start active native primary stream emitting chunks every 40ms for ~240ms (> 120ms TTL)
        await modelReqHook.cb({
          sessionID: "ses_s1",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          headers: {},
        });
        const req1Input = {
          sessionID: "ses_s1",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          request: new Request(`${customUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "stream-model", stream: true, messages: [{ role: "user", content: "1" }] }),
          }),
        };
        await httpReqHook.cb(req1Input);

        const enc = new TextEncoder();
        let finishStream1!: () => void;
        let stream1Done = false;
        const stream1 = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 6; i += 1) {
              await new Promise((r) => setTimeout(r, 40));
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`));
            }
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        const res1Input = {
          sessionID: "ses_s1",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          request: req1Input.request,
          response: new Response(stream1, { status: 200, headers: { "content-type": "text/event-stream" } }),
        };
        await httpResHook.cb(res1Input);
        const drain1 = res1Input.response.text().then(() => {
          stream1Done = true;
          finishStream1?.();
        });

        // 2. At ~150ms (past original 120ms TTL!), trigger prune via a second model.request + queued http.request
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(stream1Done, false, "Stream 1 should still be actively streaming past 120ms");

        await modelReqHook.cb({
          sessionID: "ses_s2",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          headers: {},
        });
        let req2Admitted = false;
        let req2AdmittedWhileStream1Active = false;
        const req2Input = {
          sessionID: "ses_s2",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          request: new Request(`${customUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "stream-model", messages: [{ role: "user", content: "2" }] }),
          }),
        };
        const req2Promise = Promise.resolve(httpReqHook.cb(req2Input)).then(() => {
          req2Admitted = true;
          if (!stream1Done) {
            req2AdmittedWhileStream1Active = true;
          }
        });

        await new Promise((r) => setTimeout(r, 25));
        assert.equal(req2Admitted, false, "Req 2 must stay queued while stream 1 is actively emitting chunks");

        await drain1;
        await req2Promise;
        assert.equal(req2AdmittedWhileStream1Active, false, "Req 2 must never be admitted before stream 1 finishes");
        assert.equal(req2Admitted, true);

        // 3. Now leave req 2 abandoned with NO http.response / chunks past 120ms TTL -> prune MUST reclaim it!
        await new Promise((r) => setTimeout(r, 160));
        await modelReqHook.cb({
          sessionID: "ses_s3",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          headers: {},
        });
        const req3Input = {
          sessionID: "ses_s3",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          request: new Request(`${customUrl}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "stream-model", messages: [{ role: "user", content: "3" }] }),
          }),
        };
        const req3Promise = Promise.resolve(httpReqHook.cb(req3Input));
        const reclaimed = await Promise.race([
          req3Promise.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 150)),
        ]);
        assert.equal(reclaimed, true, "Abandoned silent lease must be reclaimed after TTL");

        // Complete req 3 cleanly
        const res3Input = {
          sessionID: "ses_s3",
          kind: "primary",
          model: { providerID: "cheepinfra", id: "stream-model" },
          request: req3Input.request,
          response: new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        };
        await httpResHook.cb(res3Input);
        await res3Input.response.text();
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      customServer.closeAllConnections?.();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it("cleans up ghost activeSwarms on mid-run throw/abort, emits terminal swarm_complete, and clears recentSwarms on dispose", async () => {
    const tools = new Map<string, any>();
    let rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
    const emittedEvents: Array<{ event: string; data: any }> = [];
    const mockCtx = {
      location: { project: { id: "proj_ghost" } },
      options: { baseUrl, autoLoad: false },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      rpc: {
        register: async (_def: any, handlers: any) => {
          rpcHandlers = handlers;
          return {
            events: {
              emit: async (event: string, data: any) => {
                emittedEvents.push({ event, data });
              },
            },
            dispose: async () => {},
          };
        },
      },
      session: {
        hook: async () => ({ dispose: async () => {} }),
        synthetic: async () => ({}),
      },
      tool: {
        transform: async (cb: (editor: any) => void) => {
          cb({ add: (t: any) => tools.set(t.name, t) });
          return { dispose: async () => {} };
        },
      },
      command: { transform: async () => ({ dispose: async () => {} }) },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl, autoLoad: false });
    const cleanup = await plugin.setup(mockCtx);
    const rpcCallCtx = { signal: new AbortController().signal, error: {} };
    try {
      const swarmTool = tools.get("cheepinfra_swarm");
      assert.ok(swarmTool);

      // 1. Mid-run synchronous throw before phase="done"
      await assert.rejects(
        () =>
          swarmTool.execute(
            {
              tasks: [
                { id: "g1", title: "Ghost A", prompt: "inspect a" },
                { id: "g2", title: "Ghost B", prompt: "inspect b" },
              ],
            },
            {
              sessionID: "ses_ghost_throw",
              signal: new AbortController().signal,
              progress: (u: any) => {
                if (u.phase === "swarm") {
                  throw new Error("injected progress failure");
                }
              },
            },
          ),
        /injected progress failure/,
      );

      const afterThrow = await rpcHandlers.listActiveSwarms({}, rpcCallCtx);
      assert.equal(afterThrow.activeSwarms.length, 0, "activeSwarms must be cleared after throw");
      assert.equal(afterThrow.recentSwarms.length, 1, "recentSwarms must record terminated run");
      const throwSnap = afterThrow.recentSwarms[0];
      assert.equal(throwSnap.phase, "done");
      assert.equal(throwSnap.activeWorkers, 0);
      assert.equal(throwSnap.completed, 2);
      assert.ok(
        throwSnap.workers.every((w: any) => w.state === "error" && w.error === "Swarm terminated before completion"),
      );

      const throwCompleteEvt = emittedEvents.find(
        (e) => e.event === "swarm_complete" && e.data?.snapshot?.runId === throwSnap.runId,
      );
      assert.ok(throwCompleteEvt, "Expected terminal swarm_complete event on throw");
      assert.equal(throwCompleteEvt.data.snapshot.phase, "done");
      assert.equal(throwCompleteEvt.data.snapshot.activeWorkers, 0);

      // 2. Mid-run abort before phase="done"
      const abortCtrl = new AbortController();
      await assert.rejects(
        () =>
          swarmTool.execute(
            {
              tasks: [
                { id: "a1", title: "Abort A", prompt: "inspect a" },
                { id: "a2", title: "Abort B", prompt: "inspect b" },
              ],
            },
            {
              sessionID: "ses_ghost_abort",
              signal: abortCtrl.signal,
              progress: (u: any) => {
                if (u.phase === "swarm") {
                  abortCtrl.abort();
                  throw new DOMException("Aborted", "AbortError");
                }
              },
            },
          ),
        /Aborted/,
      );

      const afterAbort = await rpcHandlers.listActiveSwarms({}, rpcCallCtx);
      assert.equal(afterAbort.activeSwarms.length, 0, "activeSwarms must be cleared after abort");
      assert.equal(afterAbort.recentSwarms.length, 2, "recentSwarms must record aborted run");
      const abortSnap = afterAbort.recentSwarms[0];
      assert.equal(abortSnap.phase, "done");
      assert.equal(abortSnap.activeWorkers, 0);
      assert.ok(abortSnap.workers.every((w: any) => w.state === "cancelled"));

      const abortCompleteEvt = emittedEvents.find(
        (e) => e.event === "swarm_complete" && e.data?.snapshot?.runId === abortSnap.runId,
      );
      assert.ok(abortCompleteEvt, "Expected terminal swarm_complete event on abort");
      assert.equal(abortCompleteEvt.data.snapshot.phase, "done");
      assert.equal(abortCompleteEvt.data.snapshot.activeWorkers, 0);
    } finally {
      await (cleanup as () => Promise<void>)();
    }

    // 3. Dispose clears recentSwarms as well as activeSwarms
    const afterDispose = await rpcHandlers.listActiveSwarms({}, rpcCallCtx);
    assert.deepEqual(afterDispose.activeSwarms, []);
    assert.deepEqual(afterDispose.recentSwarms, []);
  });

  it("coalesces rapid telemetry_update bursts with a 250ms trailing-edge throttle and cancels pending timers on dispose", async () => {
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
    const emittedEvents: Array<{ event: string; data: any }> = [];
    const mockCtx = {
      location: { project: { id: "proj_throttle" } },
      options: { baseUrl, autoLoad: false },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      rpc: {
        register: async () => ({
          events: {
            emit: async (event: string, data: any) => {
              emittedEvents.push({ event, data });
            },
          },
          dispose: async () => {},
        }),
      },
      session: {
        hook: async (name: string, cb: any, opts?: { providerID?: string }) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb, opts });
          hooks.set(name, list);
          return { dispose: async () => {} };
        },
        synthetic: async () => ({}),
      },
      tool: { transform: async () => ({ dispose: async () => {} }) },
      command: { transform: async () => ({ dispose: async () => {} }) },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl, autoLoad: false });
    const cleanup = await plugin.setup(mockCtx);
    const cheepResHook = hooks.get("http.response")?.find((h) => h.opts?.providerID === "cheepinfra");
    assert.ok(cheepResHook);

    const emitResponse = async (promptTokens: number) => {
      const resIn = {
        sessionID: "ses_throttle",
        kind: "primary",
        model: { providerID: "cheepinfra", id: "gemma-4-26b-a4b" },
        request: new Request(`${baseUrl}/chat/completions`, { method: "POST" }),
        response: new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" } }],
            usage: { prompt_tokens: promptTokens, completion_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      };
      await cheepResHook.cb(resIn);
      await resIn.response.text();
    };

    const telemetryEvents = () => emittedEvents.filter((e) => e.event === "telemetry_update");

    try {
      // 1. First update emits immediately (elapsed >= 250ms from initial 0)
      await emitResponse(100);
      assert.equal(telemetryEvents().length, 1);
      assert.equal(telemetryEvents()[0].data.telemetry.promptTokens, 100);

      // 2. Rapid burst within 250ms is throttled and coalesced into one trailing emit
      await emitResponse(200);
      await emitResponse(300);
      await emitResponse(400);
      assert.equal(telemetryEvents().length, 1, "burst within 250ms must not emit immediately");

      await new Promise((r) => setTimeout(r, 320));
      assert.equal(telemetryEvents().length, 2, "trailing telemetry_update must flush after 250ms");
      assert.equal(telemetryEvents()[1].data.telemetry.promptTokens, 1000);

      // 3. Schedule another trailing timer and immediately dispose; no timer should fire after dispose
      await new Promise((r) => setTimeout(r, 270));
      await emitResponse(50);
      assert.equal(telemetryEvents().length, 3);
      await emitResponse(75);
      assert.equal(telemetryEvents().length, 3, "second rapid emit should arm trailing timer");
    } finally {
      await (cleanup as () => Promise<void>)();
    }

    await new Promise((r) => setTimeout(r, 320));
    assert.equal(
      telemetryEvents().length,
      3,
      "pending trailing telemetry_update timer must not fire after dispose",
    );
  });

  it("emits pluginHookAudit on Turn-1 hooks, includes models on discoverModels refreshes, and threads rootSessionId into child swarm snapshots", async () => {
    const hooks = new Map<string, Array<{ cb: (input: any) => Promise<void> | void; opts?: { providerID?: string } }>>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const emittedEvents: Array<{ event: string; data: any }> = [];
    let rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};

    const sessionDirectory = new Map<string, { id: string; parentID?: string; agent?: string }>([
      ["ses_parent_root", { id: "ses_parent_root", agent: "build" }],
      ["ses_child_swarm", { id: "ses_child_swarm", parentID: "ses_parent_root", agent: "cheepinfra" }],
    ]);

    const mockCtx = {
      location: { project: { id: "proj_live_sync" } },
      options: { baseUrl, autoLoad: false },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      rpc: {
        register: async (_def: any, handlers: any) => {
          rpcHandlers = handlers;
          return {
            events: {
              emit: async (event: string, data: any) => {
                emittedEvents.push({ event, data });
              },
            },
            dispose: async () => {},
          };
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => sessionDirectory.get(sessionID),
        hook: async (name: string, cb: any, opts?: { providerID?: string }) => {
          const list = hooks.get(name) ?? [];
          list.push({ cb, opts });
          hooks.set(name, list);
          return { dispose: async () => {} };
        },
        synthetic: async () => ({}),
      },
      tool: {
        transform: async (cb: (editor: any) => void) => {
          cb({ add: (t: any) => tools.set(t.name, t) });
          return { dispose: async () => {} };
        },
      },
      command: {
        transform: async (cb: (editor: any) => void) => {
          cb({ add: (c: any) => commands.set(c.name, c) });
          return { dispose: async () => {} };
        },
      },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl, autoLoad: false });
    const cleanup = await plugin.setup(mockCtx);
    try {
      const ctxHook = hooks.get("context")?.find((h) => h.opts?.providerID === "cheepinfra");
      const httpReqHook = hooks.get("http.request")?.find((h) => h.opts?.providerID === "cheepinfra");
      const httpResHook = hooks.get("http.response")?.find((h) => h.opts?.providerID === "cheepinfra");
      assert.ok(ctxHook && httpReqHook && httpResHook);

      // 1. Turn-1 context hook emits telemetry_update carrying pluginHookAudit
      await ctxHook.cb({
        sessionID: "ses_parent_root",
        model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
        system: [],
        messages: [],
        options: {},
      });
      const firstTelemetry = emittedEvents.find((e) => e.event === "telemetry_update");
      assert.ok(firstTelemetry, "Expected telemetry_update on Turn-1 context hook");
      assert.equal(firstTelemetry.data.pluginHookAudit.providerIdMatched, true);
      assert.equal(firstTelemetry.data.pluginHookAudit.systemGuidanceInjected, true);
      assert.deepEqual(firstTelemetry.data.pluginHookAudit.registeredTools, [
        "cheepinfra_swarm",
        "cheepinfra_models",
      ]);
      assert.equal(firstTelemetry.data.pluginHookAudit.delegationToolsStripped, false);

      // 2. Turn-1 http.request & http.response populate reasoningEffortSent and firstTurnPromptTokens
      const reqIn = {
        sessionID: "ses_parent_root",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
        request: new Request(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "gemma-4-26b-a4b",
            reasoning_effort: "high",
            messages: [{ role: "user", content: "hello" }],
          }),
        }),
      };
      await httpReqHook.cb(reqIn);
      const resIn = {
        sessionID: "ses_parent_root",
        kind: "primary",
        model: { id: "gemma-4-26b-a4b", providerID: "cheepinfra" },
        request: reqIn.request,
        response: new Response(
          JSON.stringify({
            choices: [{ message: { content: "hi" } }],
            usage: { prompt_tokens: 512, completion_tokens: 16 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      };
      await httpResHook.cb(resIn);
      await resIn.response.text();
      await new Promise((r) => setTimeout(r, 300));

      const afterTurn1 = emittedEvents.filter((e) => e.event === "telemetry_update");
      const latestTurn1 = afterTurn1[afterTurn1.length - 1];
      assert.equal(latestTurn1.data.pluginHookAudit.reasoningEffortSent, "high");
      assert.equal(latestTurn1.data.pluginHookAudit.firstTurnPromptTokens, 512);

      // 3. cheepinfra_models list & /cheepinfra-status refresh emit telemetry_update carrying models
      emittedEvents.length = 0;
      const modelsTool = tools.get("cheepinfra_models");
      assert.ok(modelsTool);
      await modelsTool.execute(
        { action: "list" },
        { sessionID: "ses_parent_root", signal: new AbortController().signal, progress: async () => {} },
      );
      const modelsEvt = emittedEvents.find((e) => e.event === "telemetry_update");
      assert.ok(modelsEvt, "Expected telemetry_update from cheepinfra_models list");
      assert.ok(Array.isArray(modelsEvt.data.models));
      assert.equal(modelsEvt.data.models[0].id, "gemma-4-26b-a4b");

      emittedEvents.length = 0;
      await commands.get("cheepinfra-status").execute({
        sessionID: "ses_parent_root",
        prompt: {},
        delivery: "queue",
      });
      const statusEvt = emittedEvents.find((e) => e.event === "telemetry_update");
      assert.ok(statusEvt, "Expected telemetry_update from /cheepinfra-status");
      assert.ok(Array.isArray(statusEvt.data.models));
      assert.equal(statusEvt.data.models[0].id, "gemma-4-26b-a4b");

      // 4. Child-session swarm threads rootSessionId into LiveSwarmSnapshot payloads
      emittedEvents.length = 0;
      const swarmTool = tools.get("cheepinfra_swarm");
      assert.ok(swarmTool);
      await swarmTool.execute(
        {
          tasks: [{ id: "ch1", title: "Child Subtask", prompt: "inspect child" }],
        },
        {
          sessionID: "ses_child_swarm",
          signal: new AbortController().signal,
          progress: async () => {},
        },
      );
      const swarmUpdates = emittedEvents.filter((e) => e.event === "swarm_update");
      const swarmCompletes = emittedEvents.filter((e) => e.event === "swarm_complete");
      assert.ok(swarmUpdates.length >= 1, "Expected swarm_update event for child swarm");
      assert.equal(swarmCompletes.length, 1, "Expected swarm_complete event for child swarm");
      for (const evt of [...swarmUpdates, ...swarmCompletes]) {
        assert.equal(evt.data.snapshot.sessionId, "ses_child_swarm");
        assert.equal(evt.data.snapshot.rootSessionId, "ses_parent_root");
      }
      const listed = await rpcHandlers.listActiveSwarms(
        {},
        { signal: new AbortController().signal, error: {} },
      );
      assert.equal(listed.recentSwarms[0].rootSessionId, "ses_parent_root");
    } finally {
      await (cleanup as () => Promise<void>)();
    }
  });

  it("formats /cheepinfra-status auto-batch above models table, cached fallback note, 0/0 cache and empty efforts as —, and escapes markdown cells/blockquotes", async () => {
    // 1. Unit checks for escapeMdCell & formatBlockquote
    assert.equal(escapeMdCell("alpha | beta\ngamma\r\ndelta"), "alpha \\| beta gamma delta");
    assert.equal(escapeMdCell("a|b\n\nc"), "a\\|b c");
    assert.equal(
      formatBlockquote("error: ", "first line\nsecond line\r\nthird line"),
      "> error: first line\n> second line\n> third line",
    );
    assert.equal(formatBlockquote("", "single line"), "> single line");

    // 2. Direct TelemetryTracker receipt: 0/0 prompt cache & empty effortLevels render as —; pipes/newlines escaped
    const freshTelemetry = new TelemetryTracker();
    const zeroReceipt = freshTelemetry.formatMarkdownReceipt({
      baseUrl: "https://example.invalid/v1",
      autoBatchLine: "- **experimental auto-batch:** enabled · target `B*=4` (default)",
      models: [
        {
          id: "org/model|v1\nnext",
          displayName: "Model V1",
          status: "ready",
          effortLevels: [],
          defaultEffort: "medium",
          contextWindow: 32768,
          maxOutputTokens: 4096,
          inputModalities: ["text", "image|raw\n2d"],
          outputModalities: ["text"],
          supportsToolCalls: true,
          supportsParallelToolCalls: true,
          supportsPrefixCache: true,
          swarm: {
            enabled: true,
            maxParallelAgents: 4,
            optimalBatchSizes: [1, 4],
            supportsReasoningContent: false,
          },
        },
      ],
    });
    assert.match(zeroReceipt, /prompt 0 \(cached —\)/);
    assert.ok(
      zeroReceipt.indexOf("- **experimental auto-batch:**") <
        zeroReceipt.indexOf("| model | status |"),
      "auto-batch bullet must appear above models table",
    );
    const modelRow = zeroReceipt.split("\n").find((l) => l.startsWith("| `org/model"));
    assert.ok(modelRow, "Expected escaped model row");
    assert.match(modelRow, /\| `org\/model\\\|v1 next` \| ready \| text, image\\\|raw 2d \| — \| 4 \|/);

    // 3. End-to-end /cheepinfra-status live refresh + cached fallback + swarm 0/0 cache + multi-line error/escalation quoting
    let failModels = false;
    const statusServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/v1/models") {
        if (failModels) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporarily unavailable" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "m-receipt-test",
                display_name: "Receipt Model",
                cheepinfra: {
                  status: "ready",
                  effort_levels: ["low", "high"],
                  swarm: { max_parallel_agents: 4, optimal_batch_sizes: [1, 4] },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, any>) : {};
        const lastMsg = Array.isArray(parsed.messages)
          ? String(parsed.messages[parsed.messages.length - 1]?.content ?? "")
          : "";
        if (lastMsg.includes("TRIGGER_FAIL")) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("upstream line one\nupstream line two");
          return;
        }
        const escPayload = JSON.stringify({
          needed: true,
          blocking_decision: "Pick schema migration",
          reason: "Line one reason\nLine two reason",
          options: ["Option A", "Option B"],
          affected_files: ["src/a.ts"],
        });
        const content = `Needs decision.\n\`\`\`cheepinfra-escalation\n${escPayload}\n\`\`\``;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content } }],
            usage: { prompt_tokens: 0, completion_tokens: 8 },
          }),
        );
        return;
      }

      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => statusServer.listen(0, "127.0.0.1", resolve));
    const statusUrl = `http://127.0.0.1:${(statusServer.address() as AddressInfo).port}/v1`;

    try {
      const commands = new Map<string, any>();
      const tools = new Map<string, any>();
      const synthetics: any[] = [];
      const mockCtx = {
        location: { project: { id: "proj_status_md" } },
        options: { baseUrl: statusUrl, experimentalAutoBatchTps: true, modelCacheTtlMs: 0, maxRetries: 0 },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          hook: async () => ({ dispose: async () => {} }),
          synthetic: async (payload: any) => {
            synthetics.push(payload);
            return {};
          },
        },
        tool: {
          transform: async (cb: (editor: any) => void) => {
            cb({ add: (t: any) => tools.set(t.name, t) });
            return { dispose: async () => {} };
          },
        },
        command: {
          transform: async (cb: (editor: any) => void) => {
            cb({ add: (c: any) => commands.set(c.name, c) });
            return { dispose: async () => {} };
          },
        },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({
        baseUrl: statusUrl,
        experimentalAutoBatchTps: true,
        modelCacheTtlMs: 0,
        maxRetries: 0,
        experiment: {
          experimentId: "exp_md_err",
          assignedTreatment: "flat_swarm",
          seed: 42,
        },
      });
      const cleanup = await plugin.setup(mockCtx);
      try {
        // Live refresh succeeds: auto-batch above table, no cached-failure note
        await commands.get("cheepinfra-status").execute({
          sessionID: "ses_md_1",
          prompt: {},
          delivery: "queue",
        });
        const liveReceipt = synthetics[0].text as string;
        assert.ok(liveReceipt.includes("- **experimental auto-batch:**"));
        assert.ok(liveReceipt.includes("| model | status |"));
        assert.ok(
          liveReceipt.indexOf("- **experimental auto-batch:**") <
            liveReceipt.indexOf("| model | status |"),
          "/cheepinfra-status must render auto-batch line above models table",
        );
        assert.equal(liveReceipt.includes("(cached — live refresh failed)"), false);

        // Live refresh fails while cached models exist: shows cached note + cached model table
        failModels = true;
        await commands.get("cheepinfra-status").execute({
          sessionID: "ses_md_1",
          prompt: {},
          delivery: "queue",
        });
        const cachedReceipt = synthetics[1].text as string;
        assert.ok(
          cachedReceipt.includes("(cached — live refresh failed)"),
          "Expected cached fallback note when discoverModels fails",
        );
        assert.match(cachedReceipt, /`m-receipt-test`/);

        // Swarm receipt: 0/0 cache -> —, pipe/newline escaped in title, multi-line error & escalation lines prefixed with >
        const swarmTool = tools.get("cheepinfra_swarm");
        const swarmOut = await swarmTool.execute(
          {
            tasks: [
              { id: "e1", title: "Esc | Task\nRow2", prompt: "produce escalation" },
              { id: "f1", title: "Fail | Worker", prompt: "TRIGGER_FAIL" },
            ],
          },
          { sessionID: "ses_md_1", signal: new AbortController().signal, progress: async () => {} },
        );
        const md = swarmOut.content as string;
        assert.equal(swarmOut.metadata.escalationNeeded, true);
        assert.match(md, /\*\*cache hit:\*\* —/);
        assert.ok(md.includes("#### [ok] Esc \\| Task Row2"));
        assert.ok(md.includes("#### [error] Fail \\| Worker"));
        const lines = md.split("\n");
        const escIdx = lines.findIndex((l) => l.includes("Pick schema migration") && l.includes("Line one reason"));
        assert.ok(escIdx >= 0, "Expected escalation first line");
        assert.ok(lines[escIdx].startsWith("> - **Esc \\| Task Row2"));
        assert.ok(lines[escIdx + 1]?.startsWith("> "), "Expected escalation second line to be blockquoted");
        assert.ok(lines[escIdx + 1]?.includes("Line two reason"));

        const errIdx = lines.findIndex((l) => l.includes("upstream line one"));
        assert.ok(errIdx >= 0, "Expected error first line");
        assert.ok(lines[errIdx].startsWith("> error: "));
        assert.ok(lines[errIdx + 1]?.startsWith("> "), "Expected error second line to be blockquoted");
        assert.ok(lines[errIdx + 1]?.includes("upstream line two"));
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      statusServer.closeAllConnections?.();
      await new Promise<void>((resolve) => statusServer.close(() => resolve()));
    }
  });

  it("renders workspace isolation summary in wave receipt header above per-worker sections", async () => {
    const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-wt-receipt-"));
    const wtServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "m-wt-wave",
                cheepinfra: {
                  status: "ready",
                  swarm: { max_parallel_agents: 4, optimal_batch_sizes: [1, 4] },
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "checked isolated worktree" } }],
            usage: { prompt_tokens: 120, completion_tokens: 12 },
          }),
        );
        return;
      }
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => wtServer.listen(0, "127.0.0.1", resolve));
    const wtUrl = `http://127.0.0.1:${(wtServer.address() as AddressInfo).port}/v1`;

    try {
      await execFileAsync("git", ["init"], { cwd: tmpRepo, windowsHide: true });
      await execFileAsync("git", ["config", "user.email", "test@example.com"], {
        cwd: tmpRepo,
        windowsHide: true,
      });
      await execFileAsync("git", ["config", "user.name", "Test User"], {
        cwd: tmpRepo,
        windowsHide: true,
      });
      await writeFile(path.join(tmpRepo, "README.md"), "# demo\n", "utf8");
      await execFileAsync("git", ["add", "README.md"], { cwd: tmpRepo, windowsHide: true });
      await execFileAsync("git", ["commit", "-m", "initial"], { cwd: tmpRepo, windowsHide: true });

      const tools = new Map<string, any>();
      const mockCtx = {
        location: { project: { id: "proj_wt_hdr" }, worktree: tmpRepo },
        options: { baseUrl: wtUrl, autoLoad: false },
        provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
        session: {
          hook: async () => ({ dispose: async () => {} }),
          synthetic: async () => ({}),
        },
        tool: {
          list: async () => [
            {
              id: "read",
              description: "Read file",
              input: { type: "object", properties: { path: { type: "string" } } },
              execute: async () => ({ content: "# demo" }),
            },
          ],
          transform: async (cb: (editor: any) => void) => {
            cb({ add: (t: any) => tools.set(t.name, t) });
            return { dispose: async () => {} };
          },
        },
        command: { transform: async () => ({ dispose: async () => {} }) },
      } as unknown as Plugin.Context;

      const plugin = createCheepInfraPlugin({ baseUrl: wtUrl, autoLoad: false });
      const cleanup = await plugin.setup(mockCtx);
      try {
        const swarmTool = tools.get("cheepinfra_swarm");
        const waveOut = await swarmTool.execute(
          {
            mode: "waves",
            tool_permissions: "edit_isolated",
            workspace_isolation: true,
            tasks: [{ id: "wt1", title: "Audit Worktree", prompt: "inspect readme" }],
          },
          { sessionID: "ses_wt_hdr", signal: new AbortController().signal, progress: async () => {} },
        );
        const content = waveOut.content as string;
        const isoIdx = content.indexOf("- **workspace isolation:**");
        const workerIdx = content.indexOf("#### [ok] Audit Worktree");
        assert.ok(isoIdx >= 0, "Expected workspace isolation summary bullet in wave receipt");
        assert.ok(workerIdx >= 0, "Expected per-worker section in wave receipt");
        assert.ok(
          isoIdx < workerIdx,
          "workspace isolation summary must appear in receipt header above per-worker sections",
        );
      } finally {
        await (cleanup as () => Promise<void>)();
      }
    } finally {
      wtServer.closeAllConnections?.();
      await new Promise<void>((resolve) => wtServer.close(() => resolve()));
      await rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it("CLI validates flags, rejects flag-as-value and invalid URLs/env names, warns on inapplicable flags & config conflicts, and prints per-subcommand --help", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-cli-val-"));
    const run = async (argv: string[], env: Record<string, string | undefined> = {}) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
        env,
      });
      return { code, stdout, stderr };
    };

    try {
      // 1. Missing value for trailing flag
      const missingVal = await run(["doctor", "--base-url"]);
      assert.equal(missingVal.code, 1);
      assert.match(missingVal.stderr, /Missing value for --base-url/);

      // 2. Flag-as-value rejection
      const flagAsVal = await run(["doctor", "--base-url", "--api-key", "secret"]);
      assert.equal(flagAsVal.code, 1);
      assert.match(flagAsVal.stderr, /Missing value for --base-url: got flag "--api-key"/);

      // 3. Empty flag=value rejection
      const emptyVal = await run(["doctor", "--base-url="]);
      assert.equal(emptyVal.code, 1);
      assert.match(emptyVal.stderr, /Empty value for --base-url/);

      // 4. Stderr warning for inapplicable subcommand flag
      const inapplicable = await run(["doctor", "--base-url", baseUrl, "--dry-run"]);
      assert.equal(inapplicable.code, 0);
      assert.match(
        inapplicable.stderr,
        /Warning: --dry-run is not applicable to "doctor" and will be ignored\./,
      );

      // 5. Stderr warning for --config + --global conflict
      const conflictPath = path.join(tmpDir, "conflict.json");
      const conflict = await run(["init", "--config", conflictPath, "--global", "--dry-run"]);
      assert.equal(conflict.code, 0);
      assert.match(
        conflict.stderr,
        /Warning: --config and --global were both specified; using --config/,
      );
      assert.ok(conflict.stdout.includes(path.resolve(conflictPath)));

      // 6. Per-subcommand --help
      const initHelp = await run(["init", "--help"]);
      assert.equal(initHelp.code, 0);
      assert.match(initHelp.stdout, /opencode-cheepinfra init —/);
      assert.match(initHelp.stdout, /--dry-run/);

      const doctorHelp = await run(["doctor", "--help"]);
      assert.equal(doctorHelp.code, 0);
      assert.match(doctorHelp.stdout, /opencode-cheepinfra doctor —/);
      assert.match(doctorHelp.stdout, /--api-key/);

      const expRunHelp = await run(["experiment", "run", "--help"]);
      assert.equal(expRunHelp.code, 0);
      assert.match(expRunHelp.stdout, /opencode-cheepinfra experiment run —/);
      assert.match(expRunHelp.stdout, /--out-dir/);

      const expHelp = await run(["experiment", "--help"]);
      assert.equal(expHelp.code, 0);
      assert.match(expHelp.stdout, /opencode-cheepinfra experiment —/);

      // 7. Invalid --base-url (non-http/https and malformed)
      const badProto = await run(["init", "--base-url", "ftp://example.com/v1", "--dry-run"]);
      assert.equal(badProto.code, 1);
      assert.match(badProto.stderr, /Invalid --base-url.*protocol must be http: or https:/);

      const badUrl = await run(["doctor", "--base-url", "not-a-valid-url"]);
      assert.equal(badUrl.code, 1);
      assert.match(badUrl.stderr, /Invalid --base-url.*expected a valid http:\/\/ or https:\/\/ URL/);

      // 8. Invalid --api-key-env
      const badEnv1 = await run(["init", "--api-key-env", "123BAD-ENV", "--dry-run"]);
      assert.equal(badEnv1.code, 1);
      assert.match(badEnv1.stderr, /Invalid --api-key-env/);

      const badEnv2 = await run(["doctor", "--api-key-env", "BAD ENV"]);
      assert.equal(badEnv2.code, 1);
      assert.match(badEnv2.stderr, /Invalid --api-key-env/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("CLI init strips UTF-8 BOM, includes path on malformed JSON, rejects malformed section types without overwriting, clears stale options, and prints Next guidance", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-cli-init-"));
    const run = async (argv: string[], env: Record<string, string | undefined> = {}) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
        env,
      });
      return { code, stdout, stderr };
    };

    try {
      // 1. UTF-8 BOM stripping + Next guidance (unset vs set env)
      const bomPath = path.join(tmpDir, "bom.json");
      await writeFile(bomPath, `\uFEFF${JSON.stringify({ preservedKey: "ok" })}`, "utf8");
      const bomUnset = await run(["init", "--config", bomPath, "--base-url", baseUrl], {});
      assert.equal(bomUnset.code, 0, bomUnset.stderr);
      const writtenRaw = await readFile(bomPath, "utf8");
      assert.notEqual(writtenRaw.charCodeAt(0), 0xfeff, "Written config must not contain UTF-8 BOM");
      const bomDoc = JSON.parse(writtenRaw) as Record<string, any>;
      assert.equal(bomDoc.preservedKey, "ok");
      assert.match(bomUnset.stdout, /Next: set CHEEPINFRA_API_KEY in your environment/);

      const bomSet = await run(["init", "--config", bomPath, "--base-url", baseUrl], {
        CHEEPINFRA_API_KEY: "test-token",
      });
      assert.equal(bomSet.code, 0, bomSet.stderr);
      assert.match(bomSet.stdout, /Next: CHEEPINFRA_API_KEY is set; run `opencode-cheepinfra doctor/);

      // 2. Malformed JSON includes file path in error
      const badJsonPath = path.join(tmpDir, "malformed.json");
      await writeFile(badJsonPath, "{ not valid json", "utf8");
      const badJson = await run(["init", "--config", badJsonPath, "--base-url", baseUrl]);
      assert.equal(badJson.code, 1);
      assert.ok(badJson.stderr.includes(path.resolve(badJsonPath)));
      assert.match(badJson.stderr, /not valid JSON/);

      // 3. Rejects malformed section types instead of silently overwriting
      const badPluginsPath = path.join(tmpDir, "bad-plugins.json");
      const badPluginsRaw = JSON.stringify({ plugins: "not-an-array" });
      await writeFile(badPluginsPath, badPluginsRaw, "utf8");
      const badPlugins = await run(["init", "--config", badPluginsPath]);
      assert.equal(badPlugins.code, 1);
      assert.ok(badPlugins.stderr.includes(path.resolve(badPluginsPath)));
      assert.match(badPlugins.stderr, /invalid "plugins" section: expected a JSON array/);
      assert.equal(await readFile(badPluginsPath, "utf8"), badPluginsRaw);

      const badProviderPath = path.join(tmpDir, "bad-provider.json");
      const badProviderRaw = JSON.stringify({ provider: ["not-an-object"] });
      await writeFile(badProviderPath, badProviderRaw, "utf8");
      const badProvider = await run(["init", "--config", badProviderPath]);
      assert.equal(badProvider.code, 1);
      assert.ok(badProvider.stderr.includes(path.resolve(badProviderPath)));
      assert.match(badProvider.stderr, /invalid "provider" section: expected a JSON object/);
      assert.equal(await readFile(badProviderPath, "utf8"), badProviderRaw);

      // 4. Clears stale options when reverting to defaults
      const revertPath = path.join(tmpDir, "revert.json");
      const customInit = await run([
        "init",
        "--config",
        revertPath,
        "--base-url",
        baseUrl,
        "--api-key-env",
        "CUSTOM_API_KEY",
        "--experimental-auto-batch-tps",
      ]);
      assert.equal(customInit.code, 0, customInit.stderr);
      const customDoc = JSON.parse(await readFile(revertPath, "utf8")) as Record<string, any>;
      assert.deepEqual(customDoc.plugins[0], {
        package: "opencode-cheepinfra",
        options: {
          baseUrl,
          apiKeyEnv: "CUSTOM_API_KEY",
          experimentalAutoBatchTps: true,
        },
      });

      const defaultInit = await run(["init", "--config", revertPath]);
      assert.equal(defaultInit.code, 0, defaultInit.stderr);
      const defaultDoc = JSON.parse(await readFile(revertPath, "utf8")) as Record<string, any>;
      assert.equal(defaultDoc.plugins[0], "opencode-cheepinfra");
      assert.deepEqual(defaultDoc.providers.cheepinfra.env, ["CHEEPINFRA_API_KEY"]);
      assert.equal(defaultDoc.providers.cheepinfra.settings.baseURL, "https://api.cheepinfra.com/v1");

      // 5. Re-running init clears only CLI-managed options while preserving unmanaged user options
      const preservePath = path.join(tmpDir, "preserve-unmanaged.json");
      await writeFile(
        preservePath,
        JSON.stringify(
          {
            plugins: [
              {
                package: "opencode-cheepinfra",
                options: {
                  baseUrl,
                  apiKeyEnv: "CUSTOM_API_KEY",
                  experimentalAutoBatchTps: true,
                  defaultEffort: "high",
                  requestTimeoutMs: 45_000,
                  experiment: { experimentId: "exp_keep" },
                },
              },
            ],
          },
          null,
          2,
        ),
        "utf8",
      );
      const preservedInit = await run(["init", "--config", preservePath]);
      assert.equal(preservedInit.code, 0, preservedInit.stderr);
      const preservedDoc = JSON.parse(await readFile(preservePath, "utf8")) as Record<string, any>;
      assert.deepEqual(preservedDoc.plugins[0], {
        package: "opencode-cheepinfra",
        options: {
          defaultEffort: "high",
          requestTimeoutMs: 45_000,
          experiment: { experimentId: "exp_keep" },
        },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("CLI doctor prints stderr progress and troubleshooting checklist on failure, experiment validate handles missing files & blank JSONL lines, and experiment run/multiplex handle export failures", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cheepinfra-cli-diag-"));
    const failServer = http.createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "service down" }));
    });
    await new Promise<void>((resolve) => failServer.listen(0, "127.0.0.1", resolve));
    const failUrl = `http://127.0.0.1:${(failServer.address() as AddressInfo).port}/v1`;

    const run = async (argv: string[], env: Record<string, string | undefined> = {}) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        stdout: (t) => {
          stdout += t;
        },
        stderr: (t) => {
          stderr += t;
        },
        env,
      });
      return { code, stdout, stderr };
    };

    try {
      // 1. doctor stderr progress + actionable checklist on failure
      const docOk = await run(["doctor", "--base-url", baseUrl]);
      assert.equal(docOk.code, 0);
      assert.match(docOk.stderr, new RegExp(`Checking cheepinfra endpoint ${baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\.\\.`));

      const docFail = await run(["doctor", "--base-url", failUrl]);
      assert.equal(docFail.code, 1);
      assert.match(docFail.stderr, /Checking cheepinfra endpoint/);
      assert.match(docFail.stderr, /cheepinfra doctor: failed/);
      assert.match(docFail.stderr, /Troubleshooting checklist:/);
      assert.match(docFail.stderr, /Set CHEEPINFRA_API_KEY in your environment/);
      assert.match(docFail.stderr, /Verify --base-url/);
      assert.match(docFail.stderr, /GET .*\/models responds/);

      const docBadEnvUrl = await run(["doctor"], { CHEEPINFRA_BASE_URL: "not-a-valid-url" });
      assert.equal(docBadEnvUrl.code, 1);
      assert.match(docBadEnvUrl.stderr, /Checking cheepinfra endpoint not-a-valid-url/);
      assert.match(docBadEnvUrl.stderr, /cheepinfra doctor: failed/);
      assert.match(docBadEnvUrl.stderr, /Invalid CHEEPINFRA_BASE_URL/);
      assert.match(docBadEnvUrl.stderr, /Troubleshooting checklist:/);

      // 2. experiment validate returns valid JSON on missing files
      const missingReceipt = path.join(tmpDir, "does-not-exist-receipt.json");
      const missingEvents = path.join(tmpDir, "does-not-exist-events.jsonl");
      const missingVal = await run([
        "experiment",
        "validate",
        "--receipt",
        missingReceipt,
        "--events",
        missingEvents,
      ]);
      assert.equal(missingVal.code, 1);
      const missingJson = JSON.parse(missingVal.stdout) as {
        valid: boolean;
        eventLinesChecked: number;
        errors: string[];
      };
      assert.equal(missingJson.valid, false);
      assert.equal(missingJson.eventLinesChecked, 0);
      assert.ok(missingJson.errors.some((e) => e.startsWith("receipt:")));
      assert.ok(missingJson.errors.some((e) => e.startsWith("events:")));

      // 3. experiment validate reports real 1-based line numbers past blank JSONL lines
      const dummyReceiptPath = path.join(tmpDir, "receipt.json");
      await writeFile(dummyReceiptPath, JSON.stringify({}), "utf8");
      const blankEventsPath = path.join(tmpDir, "events-with-blanks.jsonl");
      await writeFile(blankEventsPath, "\n   \n\n{not-json\n", "utf8");
      const lineNumVal = await run([
        "experiment",
        "validate",
        "--receipt",
        dummyReceiptPath,
        "--events",
        blankEventsPath,
      ]);
      assert.equal(lineNumVal.code, 1);
      const lineNumJson = JSON.parse(lineNumVal.stdout) as {
        valid: boolean;
        eventLinesChecked: number;
        errors: string[];
      };
      assert.equal(lineNumJson.valid, false);
      assert.equal(lineNumJson.eventLinesChecked, 1);
      assert.ok(
        lineNumJson.errors.some((e) => e.startsWith("events[4]:")),
        `Expected error referencing 1-based line 4, got: ${JSON.stringify(lineNumJson.errors)}`,
      );

      // 4. experiment run catches --out-dir export failure, prints JSON summary with exportError, exits non-zero
      const blockingOutDir = path.join(tmpDir, "not-a-directory");
      await writeFile(blockingOutDir, "file blocking mkdir", "utf8");

      const runSpecPath = path.join(tmpDir, "exp-run-spec.json");
      await writeFile(
        runSpecPath,
        JSON.stringify({
          experiment: {
            experimentId: "exp_cli_export_fail",
            assignedTreatment: "flat_swarm",
          },
          model: "gemma-4-26b-a4b",
          tasks: [{ id: "t1", title: "Task 1", prompt: "hello" }],
        }),
        "utf8",
      );
      const expRunRes = await run([
        "experiment",
        "run",
        "--config",
        runSpecPath,
        "--base-url",
        baseUrl,
        "--out-dir",
        blockingOutDir,
      ]);
      assert.equal(expRunRes.code, 1);
      assert.match(expRunRes.stderr, /Warning: failed to export results/);
      const expRunSummary = JSON.parse(expRunRes.stdout) as Record<string, any>;
      assert.equal(expRunSummary.experimentId, "exp_cli_export_fail");
      assert.equal(expRunSummary.completedCount, 1);
      assert.equal(typeof expRunSummary.exportError, "string");
      assert.ok(expRunSummary.exportError.length > 0);

      // 5. experiment multiplex catches --out-dir export failure, prints JSON summary with exportError, exits non-zero
      const mpxSpecPath = path.join(tmpDir, "exp-mpx-spec.json");
      await writeFile(
        mpxSpecPath,
        JSON.stringify({
          cohortId: "cohort_cli_export_fail",
          equalCapacityArm: "1x1",
          baseSpec: {
            experiment: {
              experimentId: "exp_mpx_export_fail",
              assignedTreatment: "single_agent",
            },
            model: "gemma-4-26b-a4b",
            tasks: [{ id: "m1", title: "Multiplex Task", prompt: "hello" }],
          },
        }),
        "utf8",
      );
      const expMpxRes = await run([
        "experiment",
        "multiplex",
        "--spec",
        mpxSpecPath,
        "--base-url",
        baseUrl,
        "--out-dir",
        blockingOutDir,
      ]);
      assert.equal(expMpxRes.code, 1);
      assert.match(expMpxRes.stderr, /Warning: failed to export multiplex results/);
      const expMpxSummary = JSON.parse(expMpxRes.stdout) as Record<string, any>;
      assert.equal(expMpxSummary.cohortId, "cohort_cli_export_fail");
      assert.equal(expMpxSummary.customers[0].completedCount, 1);
      assert.equal(typeof expMpxSummary.exportError, "string");
      assert.ok(expMpxSummary.exportError.length > 0);
    } finally {
      failServer.closeAllConnections?.();
      await new Promise<void>((resolve) => failServer.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-pushes models on first telemetry_update and bounds/deduplicates empty-cache getStatus discovery", async () => {
    let modelsRequests = 0;
    let hangModels = true;
    let failInitial = true;
    let startupReqs = 0;
    const hangingResponses: http.ServerResponse[] = [];
    const gatedServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/models") {
        if (failInitial) {
          startupReqs += 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "offline at startup" }));
          return;
        }
        modelsRequests += 1;
        if (hangModels) {
          hangingResponses.push(res);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "meta-models/demo-model",
                object: "model",
                name: "Demo Model",
                cheepinfra: {
                  status: "ready",
                  swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 8] },
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => gatedServer.listen(0, "127.0.0.1", resolve));
    const gatedBaseUrl = `http://127.0.0.1:${(gatedServer.address() as AddressInfo).port}/v1`;

    const emittedEvents: Array<{ event: string; data: Record<string, any> }> = [];
    const rpcHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
    const toolsMap: Record<string, any> = {};

    const mockCtx = {
      location: { project: { id: "proj_get_status_test" } },
      options: { baseUrl: gatedBaseUrl, autoLoad: false },
      provider: {
        transform: async () => ({ dispose: async () => {} }),
        reload: async () => {},
      },
      agent: {
        transform: async () => ({ dispose: async () => {} }),
        reload: async () => {},
      },
      tool: {
        transform: async (fn: (editor: any) => void) => {
          fn({ add: (t: any) => { toolsMap[t.name] = t; } });
          return { dispose: async () => {} };
        },
      },
      command: {
        transform: async () => ({ dispose: async () => {} }),
      },
      session: {
        get: async () => ({}),
        hook: async () => ({ dispose: async () => {} }),
        synthetic: async () => ({}),
      },
      rpc: {
        register: async (_def: any, handlers: any) => {
          Object.assign(rpcHandlers, handlers);
          return {
            events: {
              emit: async (event: string, data: Record<string, any>) => {
                emittedEvents.push({ event, data });
              },
            },
            dispose: async () => {},
          };
        },
      },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl: gatedBaseUrl, autoLoad: false });
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = (await plugin.setup(mockCtx)) as () => Promise<void>;
      assert.ok(startupReqs >= 1, "Expected startup discovery attempt");
      failInitial = false;
      hangModels = true;

      // 1. Concurrent empty-cache getStatus calls deduplicate into 1 shared fetch; caller abort returns promptly;
      //    non-aborted caller returns bounded by the 2.5s timeout (not 180s).
      const abortCtrl = new AbortController();
      const startMs = Date.now();
      const p1 = rpcHandlers.getStatus({}, { signal: new AbortController().signal, error: {} });
      const p2 = rpcHandlers.getStatus({}, { signal: new AbortController().signal, error: {} });
      const pAborted = rpcHandlers.getStatus({}, { signal: abortCtrl.signal, error: {} });

      abortCtrl.abort();
      const abortedRes = await pAborted;
      const abortedElapsedMs = Date.now() - startMs;
      assert.ok(abortedElapsedMs < 1500, `Aborted getStatus must return promptly, took ${abortedElapsedMs}ms`);
      assert.deepEqual(abortedRes.models, []);

      const [r1, r2] = await Promise.all([p1, p2]);
      const elapsedMs = Date.now() - startMs;
      assert.equal(modelsRequests, 1, "Concurrent empty-cache getStatus calls must share one /v1/models fetch");
      assert.ok(elapsedMs < 6000, `Expected bounded empty-cache getStatus timeout (~2.5s), took ${elapsedMs}ms`);
      assert.deepEqual(r1.models, []);
      assert.deepEqual(r2.models, []);

      // 2. Follow-up getStatus inside the 10s cooldown does not spawn another fetch
      await rpcHandlers.getStatus({}, { signal: new AbortController().signal, error: {} });
      assert.equal(modelsRequests, 1, "Cooldown must prevent repeated empty-cache fetches within 10s");

      // 3. Once models are discovered (via cheepinfra_models list), telemetry_update automatically includes models
      hangModels = false;
      emittedEvents.length = 0;
      await toolsMap.cheepinfra_models.execute(
        { action: "list" },
        { sessionID: "ses_1", signal: new AbortController().signal, progress: async () => {} },
      );
      const telWithModels = emittedEvents.find(
        (e) => e.event === "telemetry_update" && Array.isArray(e.data.models) && e.data.models.length === 1,
      );
      assert.ok(telWithModels, "Expected telemetry_update to include discovered models");
      assert.equal(telWithModels!.data.models[0].id, "meta-models/demo-model");
    } finally {
      for (const r of hangingResponses) {
        try {
          r.destroy();
        } catch {
          // ignore
        }
      }
      if (cleanup) {
        await cleanup();
      }
      gatedServer.closeAllConnections?.();
      await new Promise<void>((resolve) => gatedServer.close(() => resolve()));
    }
  });

  it("cheepinfra_swarm enforces single-implementer guardrail and read-only write blocking via workerPolicies", async () => {
    let writeExecuted = false;
    let seq = 0;
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "guard-model",
                cheepinfra: {
                  status: "ready",
                  swarm: { enabled: true, max_parallel_agents: 8, optimal_batch_sizes: [1, 4, 8] },
                },
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname.includes("/complete")) {
        req.resume();
        res.writeHead(204).end();
        return;
      }
      if (url.pathname === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role: string; content: string | null }>;
        };
        const text = JSON.stringify(body.messages ?? []);
        const hasTool = Boolean(body.messages?.some((m) => m.role === "tool"));
        const id = ++seq;
        res.writeHead(200, { "content-type": "application/json" });
        if (!hasTool && text.includes("TRY_WRITE")) {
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
                        function: { name: "write", arguments: JSON.stringify({ path: "src/secret.ts", content: "x" }) },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: `c_${id}`,
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
    const tools = new Map<string, any>();
    const mockCtx = {
      location: { directory: process.cwd(), project: { id: "proj_guard_plugin" } },
      options: { baseUrl: url, autoLoad: false },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      agent: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      tool: {
        list: async () => [
          {
            name: "read",
            description: "read file",
            input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            execute: async () => "file-content",
          },
          {
            name: "write",
            description: "write file",
            input: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
            execute: async () => {
              writeExecuted = true;
              return "wrote";
            },
          },
        ],
        transform: async (fn: (editor: any) => void) => {
          fn({ add: (t: any) => tools.set(t.name, t) });
          return { dispose: async () => {} };
        },
      },
      command: { transform: async () => ({ dispose: async () => {} }) },
      session: { get: async () => ({}), hook: async () => ({ dispose: async () => {} }), synthetic: async () => ({}) },
      rpc: { handle: async () => ({ dispose: async () => {} }), emit: async () => {} },
    } as unknown as Plugin.Context;

    const plugin = createCheepInfraPlugin({ baseUrl: url, autoLoad: false });
    const cleanup = await plugin.setup(mockCtx);
    try {
      const swarmTool = tools.get("cheepinfra_swarm");
      // 1. >1 scoped_source implementer MUST fail closed by default
      await assert.rejects(
        () =>
          swarmTool.execute(
            {
              mode: "waves",
              tool_permissions: "full",
              tools: ["read", "write"],
              tasks: [
                { id: "i1", title: "Impl 1", prompt: "edit a", role_type: "implementer_core", allowed_write_files: ["a.ts"] },
                { id: "i2", title: "Impl 2", prompt: "edit b", role_type: "implementer_integration", allowed_write_files: ["b.ts"] },
              ],
            },
            { sessionID: "ses_guard_1", signal: new AbortController().signal, progress: async () => {} },
          ),
        /Single-implementer guardrail violation/,
      );

      // 2. Explicit allow_multi_implementer: true permits legacy multi-implementer waves
      const allowedOut = await swarmTool.execute(
        {
          mode: "waves",
          tool_permissions: "full",
          allow_multi_implementer: true,
          tools: ["read", "write"],
          tasks: [
            { id: "i1", title: "Impl 1", prompt: "edit a", role_type: "implementer_core", allowed_write_files: ["a.ts"] },
            { id: "i2", title: "Impl 2", prompt: "edit b", role_type: "implementer_integration", allowed_write_files: ["b.ts"] },
          ],
        },
        { sessionID: "ses_guard_2", signal: new AbortController().signal, progress: async () => {} },
      );
      assert.match(allowedOut.content as string, /\[ok\] Impl 1/);
      assert.match(allowedOut.content as string, /\[ok\] Impl 2/);

      // 3. Read-only worker attempting write tool is blocked at dispatch (executor never called)
      await swarmTool.execute(
        {
          mode: "waves",
          tool_permissions: "full",
          tools: ["read", "write"],
          tasks: [
            { id: "ro1", title: "Read Only", prompt: "TRY_WRITE", role_type: "source_discovery" },
          ],
        },
        { sessionID: "ses_guard_3", signal: new AbortController().signal, progress: async () => {} },
      );
      assert.equal(writeExecuted, false, "Read-only worker must NOT execute write tool via cheepinfra_swarm");
    } finally {
      await (cleanup as () => Promise<void>)();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
