import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Host } from "@opencode/plugin/host";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function parseSimpleToml(toml: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    assert.ok(eq > 0, `Invalid TOML line: ${line}`);
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (val.startsWith("[") && val.endsWith("]")) {
      out[key] = JSON.parse(val) as string[];
    } else if (val.startsWith('"') && val.endsWith('"')) {
      out[key] = JSON.parse(val) as string;
    } else {
      out[key] = val;
    }
  }
  return out;
}

describe("Desktop GUI plugin (./gui-experimental, Contract 1.22)", () => {
  it("validates gui/plugin.toml against plugin.schema.json and resolves via Host.resolve", async () => {
    const schemaPath = path.join(
      repoRoot,
      "node_modules",
      "@opencode",
      "plugin",
      "gui-experimental",
      "plugin.schema.json",
    );
    const schema = JSON.parse(await readFile(schemaPath, "utf8")) as {
      required: string[];
      properties: Record<string, { pattern?: string; items?: { enum?: string[] } }>;
    };
    const manifestPath = path.join(repoRoot, "gui", "plugin.toml");
    const manifest = parseSimpleToml(await readFile(manifestPath, "utf8"));

    for (const req of schema.required) {
      assert.ok(manifest[req] !== undefined, `Missing required field ${req} in gui/plugin.toml`);
    }
    for (const key of Object.keys(manifest)) {
      assert.ok(key in schema.properties, `Unexpected field ${key} in gui/plugin.toml`);
    }
    assert.equal(manifest.id, "cheepinfra");
    assert.equal(manifest.contract, "1.22");
    assert.equal(manifest.version, "0.6.1");
    assert.equal(manifest.entry, "init.js");
    assert.deepEqual(manifest.capabilities, ["server-rpc"]);

    const idPattern = new RegExp(schema.properties.id.pattern!);
    assert.match(String(manifest.id), idPattern);
    const verPattern = new RegExp(schema.properties.version.pattern!);
    assert.match(String(manifest.version), verPattern);
    const contractPattern = new RegExp(schema.properties.contract.pattern!);
    assert.match(String(manifest.contract), contractPattern);

    const allowedCaps = new Set(schema.properties.capabilities.items?.enum ?? []);
    for (const cap of manifest.capabilities as string[]) {
      assert.ok(allowedCaps.has(cap), `Disallowed capability: ${cap}`);
    }

    const resolved = Host.resolve({ directory: repoRoot });
    assert.equal(resolved.guiError, undefined);
    assert.equal(resolved.gui?.format, "psychoscript");
    assert.ok(resolved.gui?.manifest.endsWith("/gui/plugin.toml"));
  });

  it("validates gui/icons/swarm.svg is clean geometric SVG using currentColor", async () => {
    const svg = await readFile(path.join(repoRoot, "gui", "icons", "swarm.svg"), "utf8");
    assert.match(svg, /viewBox="0 0 16 16"/);
    assert.match(svg, /currentColor/);
    assert.equal(/<script/i.test(svg), false);
    assert.equal(/foreignObject/i.test(svg), false);
    assert.equal(/<image/i.test(svg), false);
    const withoutNamespace = svg.split("http://www.w3.org/2000/svg").join("");
    assert.equal(/http:\/\//.test(withoutNamespace), false);
    assert.equal(/https:\/\//.test(withoutNamespace), false);
    assert.equal(/\bhref\s*=/.test(withoutNamespace), false);
    assert.equal(/\son\w+\s*=/i.test(withoutNamespace), false);
    assert.match(svg, /<title>Swarm<\/title>/);
  });

  it("executes gui/init.js against a Contract 1.22 mock host cleanly", async () => {
    const createSignal = () => {
      let version = 0;
      const listeners: Array<(...args: any[]) => void> = [];
      return {
        Connect: (cb: (...args: any[]) => void) => {
          listeners.push(cb);
          return { Connected: true, Disconnect: () => {} };
        },
        Once: (cb: (...args: any[]) => void) => {
          listeners.push(cb);
          return { Connected: true, Disconnect: () => {} };
        },
        Wait: async () => undefined,
        Fire: (...args: any[]) => {
          version += 1;
          for (const cb of listeners) cb(...args);
        },
        Version: () => version,
      };
    };

    const slots = new Map<string, any>();
    const pills = new Map<string, any>();
    const panels = new Map<string, any>();
    const commands = new Map<string, any>();
    const badgesHistory: any[][] = [];
    const rpcCalls: Array<{ rpcId: string; method: string; input: any }> = [];
    let serverAutoBatch = false;
    let failNextToggle = false;
    const toasts: Array<{ title: string; description?: string }> = [];
    const openedPanels: string[] = [];
    const serverEventSig = createSignal();

    const makeUiNode = (type: string, props?: any, children?: any) => ({
      type,
      props,
      children,
    });
    const uiMock: Record<string, any> = new Proxy(
      {},
      {
        get: (_target, prop: string) => (...args: any[]) => makeUiNode(prop, args[0], args[1]),
      },
    );
    const pluginMock = {
      defineWindow: (setup: (ctx: any) => void) => ({ __kind: "window", setup }),
    };

    // Load gui/init.js inside a clean Psychoscript-like CommonJS sandbox (zero Node globals!)
    const initPath = path.join(repoRoot, "gui", "init.js");
    const initSource = await readFile(initPath, "utf8");
    const sandboxModule: { exports: unknown } = { exports: {} };
    const sandboxRequire = (id: string) => {
      if (id === "@opencode/plugin") return pluginMock;
      if (id === "@opencode/ui") return uiMock;
      throw new Error(`Unexpected require inside gui/init.js: ${id}`);
    };
    const sandbox = {
      require: sandboxRequire,
      module: sandboxModule,
      exports: sandboxModule.exports,
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
    };
    vm.runInNewContext(initSource, sandbox, { filename: "gui/init.js" });
    const windowDef = sandboxModule.exports as { setup: (ctx: any) => void };

    const mockCtx = {
      CreateSignal: createSignal,
      GetService: (name: string) => {
        if (name === "Server") {
          return {
            Connected: createSignal(),
            OnEvent: () => serverEventSig,
            RpcAsync: async (rpcId: string, method: string, input: any) => {
              rpcCalls.push({ rpcId, method, input });
              if (method === "getStatus") {
                return {
                  ok: true,
                  status: 200,
                  json: {
                    providerId: "cheepinfra",
                    baseUrl: "https://api.cheepinfra.com/v1",
                    experimentalAutoBatchTps: serverAutoBatch,
                    experimentalAutoBatchObjective: "tasks_per_hour",
                    models: [
                      {
                        id: "model-alpha",
                        displayName: "Model Alpha",
                        status: "ready",
                        maxParallelAgents: 16,
                        optimalBatchSizes: [1, 4, 8, 16],
                        inputPer1M: 1.0,
                        cacheReadPer1M: 0.14,
                        outputPer1M: 3.0,
                      },
                    ],
                    autoBatch: {
                      targetBatchSize: 8,
                      reason: "default",
                      objective: "tasks_per_hour",
                      optimalBuckets: [1, 4, 8, 16],
                    },
                    telemetry: {
                      totalRequests: 4,
                      cacheHitPct: 89,
                      estimatedInputSavingsUsd: 0.14,
                      requestedConcurrency: { peak: 8, last: 8 },
                      actualSimultaneousExecution: { peak: 8, last: 8 },
                      serverReportedBatchSize: { peak: 8, last: 8 },
                      physicalBatchOccupancy: { peak: 1.0, avg: 0.875, last: 1.0, samples: 4 },
                      topologyTreatment: "hierarchical_delegation",
                      maxHierarchyDepthObserved: 2,
                      globalBudget: {
                        maxActiveSequences: 8,
                        currentActive: 3,
                        currentQueued: 1,
                        peakActive: 8,
                        totalAcquires: 12,
                        slotReclamations: 4,
                        avgQueueWaitMs: 12.5,
                        maxQueueWaitMs: 25,
                      },
                      escalations: 1,
                      verification: { runs: 2, accepted: 2, rejected: 0, passRate: 100 },
                      delegatedTokenSharePct: 76.5,
                      prefixAmortization: {
                        lastEffectivePromptTokPerSec: 12400,
                        peakEffectivePromptTokPerSec: 14000,
                        lastFirstWaveCacheHitPct: 87.38,
                        lastFirstWaveTheoreticalMaxCachePct: 87.5,
                        lastFirstWaveCacheEfficiencyPct: 99.86,
                        peakFirstWaveCacheEfficiencyPct: 99.86,
                      },
                    },
                    activeSwarms: [],
                    recentSwarms: [],
                  },
                };
              }
              if (method === "setExperimentalAutoBatchTps") {
                if (failNextToggle) {
                  return { ok: false, status: 500, error: "boom" };
                }
                serverAutoBatch = Boolean(input.enabled);
                return {
                  ok: true,
                  status: 200,
                  json: {
                    enabled: input.enabled,
                    autoBatch: {
                      targetBatchSize: 8,
                      reason: "default",
                      objective: "tasks_per_hour",
                      optimalBuckets: [1, 4, 8, 16],
                    },
                  },
                };
              }
              return { ok: false, status: 404 };
            },
          };
        }
        if (name === "Models") {
          return {
            Changed: createSignal(),
            SetBadges: (b: any[]) => badgesHistory.push(b),
          };
        }
        if (name === "Layout") {
          return {
            OpenPanel: (id: string) => openedPanels.push(id),
            TogglePanel: (id: string) => openedPanels.push(id),
          };
        }
        if (name === "Toast") {
          return {
            Success: (title: string, description?: string) => toasts.push({ title, description }),
          };
        }
        if (name === "Sessions") {
          return {
            Routed: () => ({ id: "ses_1" }),
          };
        }
        throw new Error(`Unexpected service: ${name}`);
      },
      AddCommand: (spec: any) => commands.set(spec.id, spec),
      AddSlot: (spec: any) => slots.set(spec.id, spec),
      AddComposerPill: (spec: any) => pills.set(spec.id, spec),
      AddPanel: (spec: any) => panels.set(spec.id, spec),
    };

    windowDef.setup(mockCtx);
    await new Promise((r) => setTimeout(r, 20));

    // Verify initial RPC hydration + model badges
    assert.ok(rpcCalls.some((c) => c.rpcId === "cheepinfra" && c.method === "getStatus"));
    const latestBadges = JSON.parse(JSON.stringify(badgesHistory[badgesHistory.length - 1]));
    assert.deepEqual(latestBadges, [
      { providerId: "cheepinfra", modelId: "model-alpha", label: "B=16 · -86% cache" },
    ]);

    const viewMock = {
      dark: true,
      reducedMotion: false,
      Memo: (_k: string, _v: any, build: () => any) => build(),
      Handler: (cb: any) => cb,
    };

    // Idle pill shows cache hit & savings
    const pill = pills.get("cheepinfra-pill");
    const idlePillView = pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.match(idlePillView.label, /89% cache/);
    assert.match(idlePillView.label, /\$0\.14 saved/);

    // No banner when idle
    const banner = slots.get("swarm-banner");
    assert.equal(banner.render(viewMock, { sessionId: "ses_1", draft: false }), null);

    // Emit live swarm_update
    serverEventSig.Fire({
      type: "rpc.cheepinfra.swarm_update",
      data: {
        snapshot: {
          runId: "run_1",
          swarmId: "swm_1",
          sessionId: "ses_1",
          model: "model-alpha",
          mode: "waves",
          executionPath: "runSwarmWaves",
          phase: "wave",
          turn: 2,
          maxTurns: 6,
          completed: 4,
          total: 8,
          activeWorkers: 4,
          requestedConcurrency: 8,
          simultaneousWorkers: 4,
          elapsedMs: 2500,
          liveAggTokPerSec: 1480,
          isEstimatedTokPerSec: true,
          cacheHitPct: 88,
          estimatedInputSavingsUsd: 0.052,
          workers: [
            {
              id: "w1",
              title: "Auth audit",
              state: "streaming",
              elapsedMs: 1200,
              estimatedTokens: 300,
              tokPerSec: 310,
              isEstimatedTokPerSec: true,
            },
            {
              id: "w2",
              title: "Test review",
              state: "tool",
              activeTool: "read",
              elapsedMs: 900,
              estimatedTokens: 120,
              tokPerSec: 133,
              isEstimatedTokPerSec: true,
            },
          ],
          updatedAt: new Date().toISOString(),
        },
      },
    });

    // Active pill & banner render live tok/s & worker strip
    const activePillView = pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.match(activePillView.label, /Swarming 4\/8/);
    assert.match(activePillView.label, /~1,480 tok\/s/);

    const bannerTree = banner.render(viewMock, { sessionId: "ses_1", draft: false });
    const bannerJson = JSON.stringify(bannerTree);
    assert.match(bannerJson, /Swarming Wave 2\/6/);
    assert.match(bannerJson, /~1,480 tok\/s/);
    assert.match(bannerJson, /running read/);

    // Pill menu Auto-TPS switch invokes RPC
    const menuTree = pill.renderMenu(viewMock, { sessionId: "ses_1", directory: "/repo" });
    const findSwitch = (node: any): any => {
      if (!node || typeof node !== "object") return null;
      if (node.type === "switch") return node;
      if (Array.isArray(node.children)) {
        for (const ch of node.children) {
          const found = findSwitch(ch);
          if (found) return found;
        }
      }
      return null;
    };
    const sw = findSwitch(menuTree);
    assert.ok(sw, "Expected ui.switch in pill menu");
    sw.props.onChange({ checked: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      rpcCalls.some(
        (c) =>
          c.rpcId === "cheepinfra" &&
          c.method === "setExperimentalAutoBatchTps" &&
          c.input?.enabled === true,
      ),
    );

    // Panel renders all 4 separated concurrency/batch metrics + hierarchical telemetry
    const panelTree = panels.get("swarm-inspector").render(viewMock, { sessionId: "ses_1" });
    const panelJson = JSON.stringify(panelTree);
    assert.match(panelJson, /Requested/);
    assert.match(panelJson, /Actual Simultaneous/);
    assert.match(panelJson, /Server Batch/);
    assert.match(panelJson, /Physical Occupancy/);
    assert.match(panelJson, /Global Budget/);
    assert.match(panelJson, /reclaimed 4/);
    assert.match(panelJson, /hierarchical_delegation/);
    assert.match(panelJson, /12,400 tok\/s/);
    assert.match(panelJson, /99\.9%/);
    assert.match(panelJson, /76\.5% delegated/);
    assert.match(panelJson, /2\/2 accepted \(100\.0%\)/);
    assert.match(panelJson, /tasks_per_hour/);

    // Message footer cache chip renders for cheepinfra turns with cache reads
    const footer = slots.get("turn-footer");
    const chip = footer.render(viewMock, {
      sessionId: "ses_1",
      messageId: "msg_1",
      provider: "cheepinfra",
      model: "model-alpha",
      inputTokens: 100000,
      outputTokens: 500,
      reasoningTokens: 0,
      cacheReadTokens: 80000,
      cacheWriteTokens: 0,
      cost: 0,
      steps: 1,
      completed: true,
    });
    assert.match(JSON.stringify(chip), /80% cached/);
    // Non-cheepinfra turn renders null
    assert.equal(
      footer.render(viewMock, {
        sessionId: "ses_1",
        messageId: "msg_2",
        provider: "openai",
        model: "gpt-4o",
        inputTokens: 1000,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
        cost: 0,
        steps: 1,
        completed: true,
      }),
      null,
    );

    // Completion event clears banner and fires success toast
    serverEventSig.Fire({
      type: "rpc.cheepinfra.swarm_complete",
      data: {
        snapshot: {
          runId: "run_1",
          swarmId: "swm_1",
          sessionId: "ses_1",
          model: "model-alpha",
          mode: "waves",
          executionPath: "runSwarmWaves",
          phase: "done",
          completed: 8,
          total: 8,
          activeWorkers: 0,
          requestedConcurrency: 8,
          simultaneousWorkers: 0,
          elapsedMs: 4200,
          liveAggTokPerSec: 1640,
          isEstimatedTokPerSec: false,
          cacheHitPct: 88,
          estimatedInputSavingsUsd: 0.052,
          workers: [],
          updatedAt: new Date().toISOString(),
        },
      },
    });
    assert.equal(banner.render(viewMock, { sessionId: "ses_1", draft: false }), null);
    assert.equal(toasts.length, 1);
    assert.match(toasts[0].title, /Swarm finished \(8\/8\)/);
    assert.match(toasts[0].description ?? "", /1,640 tok\/s/);
    assert.match(toasts[0].description ?? "", /88% cached/);

    // Command toggles panel
    commands.get("swarm-inspector").run();
    assert.deepEqual(openedPanels, ["swarm-inspector"]);

    // Session scoping: swarm on ses_other does NOT leak into ses_1 banner or pill
    serverEventSig.Fire({
      type: "rpc.cheepinfra.swarm_update",
      data: {
        snapshot: {
          runId: "run_other",
          swarmId: "swm_other",
          sessionId: "ses_other",
          model: "model-alpha",
          mode: "single_shot",
          executionPath: "runParallelSwarm",
          phase: "swarm",
          completed: 1,
          total: 4,
          activeWorkers: 3,
          requestedConcurrency: 4,
          simultaneousWorkers: 3,
          elapsedMs: 1000,
          liveAggTokPerSec: 900,
          isEstimatedTokPerSec: true,
          cacheHitPct: 50,
          workers: [],
          updatedAt: new Date().toISOString(),
        },
      },
    });
    assert.equal(banner.render(viewMock, { sessionId: "ses_1", draft: false }), null);
    assert.doesNotMatch(pill.show({ sessionId: "ses_1", directory: "/repo" }).label, /Swarming 1\/4/);
    const scopedPanelJson = JSON.stringify(
      panels.get("swarm-inspector").render(viewMock, { sessionId: "ses_1" }),
    );
    assert.match(scopedPanelJson, /Other active sessions \(1\)/);

    // Failed Auto-TPS toggle RPC rolls switch state back cleanly
    failNextToggle = true;
    const menuBeforeFail = pill.renderMenu(viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swBeforeFail = findSwitch(menuBeforeFail);
    assert.equal(swBeforeFail.props.checked, true);
    swBeforeFail.props.onChange({ checked: false });
    await new Promise((r) => setTimeout(r, 20));
    const menuAfterFail = pill.renderMenu(viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swAfterFail = findSwitch(menuAfterFail);
    assert.equal(swAfterFail.props.checked, true, "failed toggle must roll back to previous value");
  });
});
