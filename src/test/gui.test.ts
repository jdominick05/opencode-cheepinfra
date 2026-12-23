import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Host } from "@opencode/plugin/host";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

interface UiNode {
  type: string;
  props?: any;
  children?: any;
}

interface MockSignal {
  Connect: (cb: (...args: any[]) => void) => { Connected: boolean; Disconnect: () => void };
  Once: (cb: (...args: any[]) => void) => { Connected: boolean; Disconnect: () => void };
  Wait: () => Promise<undefined>;
  Fire: (...args: any[]) => void;
  Version: () => number;
  listenerCount: () => number;
  disconnectCount: () => number;
}

interface ToastEvent {
  kind: "success" | "info" | "error" | "show";
  title: string;
  description?: string;
  variant?: string;
}

interface RpcCallRecord {
  rpcId: string;
  method: string;
  input: any;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

interface SetupGuiOptions {
  initialStatus?: Record<string, any>;
  getStatusHandler?: (input: any, callIndex: number) => Promise<any>;
  setAutoBatchHandler?: (input: any, callIndex: number) => Promise<any>;
  routedSessionId?: string | null;
  includePopover?: boolean;
  toastMethods?: {
    success?: boolean;
    info?: boolean;
    error?: boolean;
    show?: boolean;
  };
  initialNowMs?: number;
  autoFlushHydrate?: boolean;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync(ticks = 3): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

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

function createSignal(): MockSignal {
  let version = 0;
  let disconnects = 0;
  const listeners = new Set<(...args: any[]) => void>();
  return {
    Connect: (cb: (...args: any[]) => void) => {
      listeners.add(cb);
      const conn = {
        Connected: true,
        Disconnect: () => {
          if (!conn.Connected) return;
          conn.Connected = false;
          disconnects += 1;
          listeners.delete(cb);
        },
      };
      return conn;
    },
    Once: (cb: (...args: any[]) => void) => {
      const wrapped = (...args: any[]) => {
        conn.Disconnect();
        cb(...args);
      };
      listeners.add(wrapped);
      const conn = {
        Connected: true,
        Disconnect: () => {
          if (!conn.Connected) return;
          conn.Connected = false;
          disconnects += 1;
          listeners.delete(wrapped);
        },
      };
      return conn;
    },
    Wait: async () => undefined,
    Fire: (...args: any[]) => {
      version += 1;
      for (const cb of Array.from(listeners)) {
        cb(...args);
      }
    },
    Version: () => version,
    listenerCount: () => listeners.size,
    disconnectCount: () => disconnects,
  };
}

function walkNodes(node: any, visit: (n: UiNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") {
    visit(node as UiNode);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkNodes(child, visit);
    }
  }
}

function findNode(root: any, predicate: (n: UiNode) => boolean): UiNode | null {
  let found: UiNode | null = null;
  walkNodes(root, (n) => {
    if (!found && predicate(n)) found = n;
  });
  return found;
}

function findAllNodes(root: any, predicate: (n: UiNode) => boolean): UiNode[] {
  const out: UiNode[] = [];
  walkNodes(root, (n) => {
    if (predicate(n)) out.push(n);
  });
  return out;
}

function findSwitch(root: any): UiNode | null {
  return findNode(root, (n) => n.type === "switch");
}

function findButton(root: any, text: string): UiNode | null {
  return findNode(root, (n) => n.type === "button" && n.props?.text === text);
}

function findBadge(root: any, text: string): UiNode | null {
  return findNode(root, (n) => n.type === "badge" && n.props?.text === text);
}

function findMetricValue(root: any, label: string): string | null {
  const row = findNode(
    root,
    (n) =>
      n.type === "row" &&
      Array.isArray(n.children) &&
      n.children.length === 2 &&
      n.children[0]?.type === "text" &&
      n.children[0]?.props === label,
  );
  if (!row || !Array.isArray(row.children)) return null;
  return typeof row.children[1]?.props === "string" ? row.children[1].props : null;
}

function findStatCardValue(root: any, title: string): string | null {
  const col = findNode(
    root,
    (n) =>
      n.type === "col" &&
      Array.isArray(n.children) &&
      n.children.length === 2 &&
      n.children[0]?.type === "text" &&
      n.children[0]?.props === title,
  );
  if (!col || !Array.isArray(col.children)) return null;
  return typeof col.children[1]?.props === "string" ? col.children[1].props : null;
}

function makeModel(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: "model-alpha",
    displayName: "Model Alpha",
    status: "ready",
    maxParallelAgents: 16,
    optimalBatchSizes: [1, 4, 8, 16],
    inputPer1M: 1.0,
    cacheReadPer1M: 0.14,
    outputPer1M: 3.0,
    ...overrides,
  };
}

function makeTelemetry(overrides: Record<string, any> = {}): Record<string, any> {
  return {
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
    ...overrides,
  };
}

function makeStatus(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    providerId: "cheepinfra",
    baseUrl: "https://api.cheepinfra.com/v1",
    experimentalAutoBatchTps: false,
    experimentalAutoBatchObjective: "tasks_per_hour",
    models: [makeModel()],
    autoBatch: {
      targetBatchSize: 8,
      reason: "default",
      objective: "tasks_per_hour",
      optimalBuckets: [1, 4, 8, 16],
    },
    telemetry: makeTelemetry(),
    activeSwarms: [],
    recentSwarms: [],
    ...overrides,
  };
}

function makeWorker(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: "w1",
    title: "Auth audit",
    state: "streaming",
    elapsedMs: 1200,
    estimatedTokens: 300,
    tokPerSec: 310,
    isEstimatedTokPerSec: true,
    ...overrides,
  };
}

function makeSnapshot(overrides: Record<string, any> = {}, nowMs = Date.now()): Record<string, any> {
  return {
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
      makeWorker({ id: "w1", title: "Auth audit", state: "streaming", tokPerSec: 310 }),
      makeWorker({
        id: "w2",
        title: "Test review",
        state: "tool",
        activeTool: "read",
        elapsedMs: 900,
        estimatedTokens: 120,
        tokPerSec: 133,
      }),
    ],
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

let cachedInitSource: string | null = null;
async function loadInitSource(): Promise<string> {
  if (cachedInitSource === null) {
    cachedInitSource = await readFile(path.join(repoRoot, "gui", "init.js"), "utf8");
  }
  return cachedInitSource;
}

async function setupGui(overrides: SetupGuiOptions = {}) {
  const initSource = await loadInitSource();

  let currentNowMs = overrides.initialNowMs ?? Date.now();
  class MockDate extends Date {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super(currentNowMs);
      } else {
        super(...(args as [any]));
      }
    }
    static override now(): number {
      return currentNowMs;
    }
  }

  const slots = new Map<string, any>();
  const pills = new Map<string, any>();
  const panels = new Map<string, any>();
  const commands = new Map<string, any>();
  const badgesHistory: any[][] = [];
  const rpcCalls: RpcCallRecord[] = [];
  const toasts: ToastEvent[] = [];
  const openedPanels: Array<{ action: "open" | "toggle"; id: string }> = [];
  const actionLog: string[] = [];

  let popoverCloseCount = 0;
  let routedSessionId: string | null =
    overrides.routedSessionId !== undefined ? overrides.routedSessionId : "ses_1";

  const baseStatus = makeStatus(overrides.initialStatus);
  let serverAutoBatch = Boolean(baseStatus.experimentalAutoBatchTps);
  let getStatusCount = 0;
  let setAutoBatchCount = 0;

  const signals = {
    serverEvent: createSignal(),
    serverConnected: createSignal(),
    modelsChanged: createSignal(),
    routedChanged: createSignal(),
    disposing: createSignal(),
  };

  const makeUiNode = (type: string, props?: any, children?: any): UiNode => ({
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

  // Load gui/init.js inside a clean CommonJS sandbox with zero Node globals.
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
    Date: MockDate,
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

  const toastOpts = {
    success: true,
    info: true,
    error: true,
    show: true,
    ...(overrides.toastMethods ?? {}),
  };
  const toastService: Record<string, any> = {};
  if (toastOpts.success) {
    toastService.Success = (title: string, description?: string) =>
      toasts.push({ kind: "success", title, description });
  }
  if (toastOpts.info) {
    toastService.Info = (title: string, description?: string) =>
      toasts.push({ kind: "info", title, description });
  }
  if (toastOpts.error) {
    toastService.Error = (title: string, description?: string) =>
      toasts.push({ kind: "error", title, description });
  }
  if (toastOpts.show) {
    toastService.Show = (opts: { title: string; description?: string; variant?: string }) =>
      toasts.push({
        kind: "show",
        title: opts.title,
        description: opts.description,
        variant: opts.variant,
      });
  }

  const mockCtx = {
    CreateSignal: createSignal,
    Disposing: signals.disposing,
    GetService: (name: string) => {
      if (name === "Server") {
        return {
          Connected: signals.serverConnected,
          OnEvent: () => signals.serverEvent,
          RpcAsync: async (rpcId: string, method: string, input: any) => {
            rpcCalls.push({ rpcId, method, input });
            if (method === "getStatus") {
              getStatusCount += 1;
              if (overrides.getStatusHandler) {
                return overrides.getStatusHandler(input, getStatusCount);
              }
              return {
                ok: true,
                status: 200,
                json: {
                  ...baseStatus,
                  experimentalAutoBatchTps: serverAutoBatch,
                },
              };
            }
            if (method === "setExperimentalAutoBatchTps") {
              setAutoBatchCount += 1;
              if (overrides.setAutoBatchHandler) {
                return overrides.setAutoBatchHandler(input, setAutoBatchCount);
              }
              serverAutoBatch = Boolean(input?.enabled);
              return {
                ok: true,
                status: 200,
                json: {
                  enabled: serverAutoBatch,
                  autoBatch: baseStatus.autoBatch,
                },
              };
            }
            return { ok: false, status: 404 };
          },
        };
      }
      if (name === "Models") {
        return {
          Changed: signals.modelsChanged,
          SetBadges: (b: any[]) => badgesHistory.push(JSON.parse(JSON.stringify(b))),
        };
      }
      if (name === "Layout") {
        return {
          OpenPanel: (id: string) => {
            openedPanels.push({ action: "open", id });
            actionLog.push(`Layout.OpenPanel:${id}`);
          },
          TogglePanel: (id: string) => {
            openedPanels.push({ action: "toggle", id });
            actionLog.push(`Layout.TogglePanel:${id}`);
          },
        };
      }
      if (name === "Toast") {
        return toastService;
      }
      if (name === "Sessions") {
        return {
          Routed: () => (routedSessionId ? { id: routedSessionId } : null),
          RoutedChanged: signals.routedChanged,
        };
      }
      if (name === "Popover") {
        if (overrides.includePopover === false) {
          throw new Error("Popover service unavailable");
        }
        return {
          Close: () => {
            popoverCloseCount += 1;
            actionLog.push("Popover.Close");
          },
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
  if (overrides.autoFlushHydrate !== false) {
    await flushAsync();
  }

  const createViewMock = () => {
    const memoCalls: Array<{ key: string; version: any }> = [];
    return {
      dark: true,
      reducedMotion: false,
      memoCalls,
      Memo: (key: string, version: any, build: () => any) => {
        memoCalls.push({ key, version });
        return build();
      },
      Handler: (cb: any) => cb,
    };
  };

  const viewMock = createViewMock();

  return {
    slots,
    pills,
    panels,
    commands,
    banner: slots.get("swarm-banner"),
    footer: slots.get("turn-footer"),
    pill: pills.get("cheepinfra-pill"),
    inspector: panels.get("swarm-inspector"),
    command: commands.get("swarm-inspector"),
    viewMock,
    createViewMock,
    rpcCalls,
    badgesHistory,
    toasts,
    openedPanels,
    actionLog,
    getPopoverCloseCount: () => popoverCloseCount,
    signals,
    setRoutedSession: (id: string | null, fire = true) => {
      routedSessionId = id;
      if (fire) signals.routedChanged.Fire();
    },
    nowMs: () => currentNowMs,
    setNowMs: (ms: number) => {
      currentNowMs = ms;
    },
    advanceTime: (deltaMs: number) => {
      currentNowMs += deltaMs;
    },
    emitSwarmUpdate: (snapshot: Record<string, any>) => {
      signals.serverEvent.Fire({
        type: "rpc.cheepinfra.swarm_update",
        data: { snapshot },
      });
    },
    emitSwarmComplete: (snapshot: Record<string, any>, telemetry?: Record<string, any>) => {
      signals.serverEvent.Fire({
        type: "rpc.cheepinfra.swarm_complete",
        data: telemetry !== undefined ? { snapshot, telemetry } : { snapshot },
      });
    },
    emitTelemetryUpdate: (data: Record<string, any>) => {
      signals.serverEvent.Fire({
        type: "rpc.cheepinfra.telemetry_update",
        data,
      });
    },
  };
}

describe("Desktop GUI plugin manifest, SVG, and static hygiene", () => {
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
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      version: string;
    };

    for (const req of schema.required) {
      assert.ok(manifest[req] !== undefined, `Missing required field ${req} in gui/plugin.toml`);
    }
    for (const key of Object.keys(manifest)) {
      assert.ok(key in schema.properties, `Unexpected field ${key} in gui/plugin.toml`);
    }
    assert.equal(manifest.id, "cheepinfra");
    assert.equal(manifest.contract, "1.22");
    assert.equal(manifest.version, pkg.version);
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

  it("matches gui/plugin.toml version with package.json version", async () => {
    const manifest = parseSimpleToml(
      await readFile(path.join(repoRoot, "gui", "plugin.toml"), "utf8"),
    );
    const pkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      version: string;
    };
    assert.equal(manifest.version, pkg.version);
  });

  it("validates gui/icons/swarm.svg is clean geometric SVG using currentColor and zero SMIL animate tags", async () => {
    const svg = await readFile(path.join(repoRoot, "gui", "icons", "swarm.svg"), "utf8");
    assert.match(svg, /viewBox="0 0 16 16"/);
    assert.match(svg, /currentColor/);
    assert.equal(/<script/i.test(svg), false);
    assert.equal(/foreignObject/i.test(svg), false);
    assert.equal(/<image/i.test(svg), false);
    assert.equal(/<animate/i.test(svg), false, "SVG must not contain SMIL <animate*> tags");
    const withoutNamespace = svg.split("http://www.w3.org/2000/svg").join("");
    assert.equal(/http:\/\//.test(withoutNamespace), false);
    assert.equal(/https:\/\//.test(withoutNamespace), false);
    assert.equal(/\bhref\s*=/.test(withoutNamespace), false);
    assert.equal(/\son\w+\s*=/i.test(withoutNamespace), false);
    assert.match(svg, /<title>Swarm<\/title>/);
  });

  it("ensures gui/init.js imports only @opencode/plugin and @opencode/ui", async () => {
    const source = await loadInitSource();
    const requires = Array.from(source.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)).map(
      (m) => m[1],
    );
    assert.deepEqual(requires.sort(), ["@opencode/plugin", "@opencode/ui"]);
    assert.equal(/^\s*import\s+/m.test(source), false, "gui/init.js must not use ESM import syntax");
  });

  it("ensures gui/init.js, gui/plugin.toml, and gui/icons/swarm.svg have no UTF-8 BOM", async () => {
    const files = [
      path.join(repoRoot, "gui", "init.js"),
      path.join(repoRoot, "gui", "plugin.toml"),
      path.join(repoRoot, "gui", "icons", "swarm.svg"),
    ];
    for (const filePath of files) {
      const bytes = await readFile(filePath);
      const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      assert.equal(hasBom, false, `${path.relative(repoRoot, filePath)} must not have a UTF-8 BOM`);
    }
  });
});

describe("Desktop GUI plugin core slots, pill, inspector, and footer (Contract 1.22)", () => {
  it("hydrates initial status, syncs model badges, and renders idle pill and empty banner", async () => {
    const gui = await setupGui();

    assert.ok(gui.rpcCalls.some((c) => c.rpcId === "cheepinfra" && c.method === "getStatus"));
    const latestBadges = gui.badgesHistory[gui.badgesHistory.length - 1];
    assert.deepEqual(latestBadges, [
      { providerId: "cheepinfra", modelId: "model-alpha", label: "B=16 · -86% cache" },
    ]);

    const idlePillView = gui.pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.match(idlePillView.label, /89% cache/);
    assert.match(idlePillView.label, /\$0\.14 saved/);

    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);
  });

  it("renders live swarm_update in banner and composer pill", async () => {
    const gui = await setupGui();
    gui.emitSwarmUpdate(makeSnapshot({}, gui.nowMs()));

    const activePillView = gui.pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.match(activePillView.label, /Swarming 4\/8/);
    assert.match(activePillView.label, /~1,480 tok\/s/);

    const bannerTree = gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false });
    const bannerJson = JSON.stringify(bannerTree);
    assert.match(bannerJson, /Swarming Wave 2\/6/);
    assert.match(bannerJson, /~1,480 tok\/s/);
    assert.match(bannerJson, /running read/);
  });

  it("renders separated concurrency/batch metrics and hierarchical telemetry in Inspector", async () => {
    const gui = await setupGui();
    gui.emitSwarmUpdate(makeSnapshot({}, gui.nowMs()));

    const panelTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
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
  });

  it("renders message footer cache chip for cheepinfra turns and null for other providers", async () => {
    const gui = await setupGui();

    const chip = gui.footer.render(gui.viewMock, {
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

    const nonCheepinfra = gui.footer.render(gui.viewMock, {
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
    });
    assert.equal(nonCheepinfra, null);
  });

  it("toggles swarm-inspector panel via command and isolates other-session swarms", async () => {
    const gui = await setupGui();

    gui.command.run();
    assert.deepEqual(gui.openedPanels, [{ action: "toggle", id: "swarm-inspector" }]);

    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          runId: "run_other",
          swarmId: "swm_other",
          sessionId: "ses_other",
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
          cacheHitPct: 50,
          workers: [],
        },
        gui.nowMs(),
      ),
    );

    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);
    assert.doesNotMatch(
      gui.pill.show({ sessionId: "ses_1", directory: "/repo" }).label,
      /Swarming 1\/4/,
    );
    const scopedPanelJson = JSON.stringify(gui.inspector.render(gui.viewMock, { sessionId: "ses_1" }));
    assert.match(scopedPanelJson, /Other active sessions \(1\)/);
  });
});

describe("Session routing, rootSessionId promotion, draft isolation, and disposal", () => {
  it("promotes child-session active and recent swarms onto rootSessionId with delegated badge", async () => {
    const gui = await setupGui({ routedSessionId: "root-1" });

    // Active delegated swarm on child-1 -> promoted to root-1
    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          runId: "run_child",
          swarmId: "swm_child",
          sessionId: "child-1",
          rootSessionId: "root-1",
          completed: 2,
          total: 6,
        },
        gui.nowMs(),
      ),
    );

    const bannerTree = gui.banner.render(gui.viewMock, { sessionId: "root-1", draft: false });
    assert.ok(bannerTree, "Expected active child swarm banner on rootSessionId");
    assert.ok(findBadge(bannerTree, "delegated"), "Banner must display delegated badge");

    const inspectorActiveTree = gui.inspector.render(gui.viewMock, { sessionId: "root-1" });
    assert.ok(findBadge(inspectorActiveTree, "delegated"), "Inspector must display delegated badge for active child swarm");
    assert.match(JSON.stringify(inspectorActiveTree), /Workers \(2\/6\)/);

    // Viewing directly on child-1 should NOT show delegated badge
    const directChildBanner = gui.banner.render(gui.viewMock, { sessionId: "child-1", draft: false });
    assert.equal(findBadge(directChildBanner, "delegated"), null);

    // Recent (completed) delegated swarm still shows up on root-1 Inspector with delegated badge
    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_child",
          swarmId: "swm_child",
          sessionId: "child-1",
          rootSessionId: "root-1",
          phase: "done",
          completed: 6,
          total: 6,
          activeWorkers: 0,
          workers: [],
        },
        gui.nowMs() + 1000,
      ),
      makeTelemetry(),
    );

    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "root-1", draft: false }), null);
    const inspectorRecentTree = gui.inspector.render(gui.viewMock, { sessionId: "root-1" });
    assert.ok(findBadge(inspectorRecentTree, "delegated"), "Inspector must display delegated badge for recent child swarm");
    assert.ok(findBadge(inspectorRecentTree, "completed"));
  });

  it("prefers direct sessionId match over rootSessionId match without delegated badge", async () => {
    const gui = await setupGui({ routedSessionId: "root-1" });

    // Direct swarm on root-1 (older timestamp)
    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          runId: "run_direct",
          swarmId: "swm_direct",
          sessionId: "root-1",
          completed: 1,
          total: 5,
          liveAggTokPerSec: 1111,
        },
        gui.nowMs(),
      ),
    );
    // Child swarm with rootSessionId === root-1 (newer timestamp)
    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          runId: "run_child_newer",
          swarmId: "swm_child_newer",
          sessionId: "child-1",
          rootSessionId: "root-1",
          completed: 3,
          total: 4,
          liveAggTokPerSec: 2222,
        },
        gui.nowMs() + 5000,
      ),
    );

    const bannerTree = gui.banner.render(gui.viewMock, { sessionId: "root-1", draft: false });
    const bannerJson = JSON.stringify(bannerTree);
    assert.match(bannerJson, /1\/5 done/);
    assert.doesNotMatch(bannerJson, /3\/4 done/);
    assert.equal(findBadge(bannerTree, "delegated"), null, "Direct sessionId match must not show delegated badge");

    const inspectorTree = gui.inspector.render(gui.viewMock, { sessionId: "root-1" });
    const inspectorJson = JSON.stringify(inspectorTree);
    assert.match(inspectorJson, /Workers \(1\/5\)/);
    assert.equal(findBadge(inspectorTree, "delegated"), null, "Direct sessionId match must not show delegated badge");
  });

  it("uses props.sessionId when provided, falls back to Sessions.Routed(), and updates on Sessions.RoutedChanged", async () => {
    const gui = await setupGui({ routedSessionId: "ses_1" });

    gui.emitSwarmUpdate(
      makeSnapshot({ runId: "run_s1", sessionId: "ses_1", completed: 1, total: 3 }, gui.nowMs()),
    );
    gui.emitSwarmUpdate(
      makeSnapshot({ runId: "run_s2", sessionId: "ses_2", completed: 5, total: 6 }, gui.nowMs()),
    );

    const view = gui.createViewMock();

    // Explicit props.sessionId overrides Sessions.Routed()
    const explicitTree = gui.inspector.render(view, { sessionId: "ses_2" });
    assert.match(JSON.stringify(explicitTree), /Workers \(5\/6\)/);
    const explicitMemo = view.memoCalls[view.memoCalls.length - 1];
    assert.equal(explicitMemo.key, "swarm-inspector");
    assert.ok(String(explicitMemo.version).startsWith("ses_2:"));

    // Omitting props.sessionId falls back to Sessions.Routed() -> ses_1
    const routedTree1 = gui.inspector.render(view, {});
    assert.match(JSON.stringify(routedTree1), /Workers \(1\/3\)/);
    const routedMemo1 = view.memoCalls[view.memoCalls.length - 1];
    assert.ok(String(routedMemo1.version).startsWith("ses_1:"));

    // Switching routed session via Sessions.RoutedChanged updates memo key and rendered session
    gui.setRoutedSession("ses_2", true);
    const routedTree2 = gui.inspector.render(view, {});
    assert.match(JSON.stringify(routedTree2), /Workers \(5\/6\)/);
    const routedMemo2 = view.memoCalls[view.memoCalls.length - 1];
    assert.ok(String(routedMemo2.version).startsWith("ses_2:"));
    assert.notEqual(routedMemo2.version, routedMemo1.version);
  });

  it("returns null for Swarm Banner when props.draft is true and encodes sessionId + draft in memo key", async () => {
    const gui = await setupGui({ routedSessionId: "ses_1" });
    gui.emitSwarmUpdate(makeSnapshot({ sessionId: "ses_1" }, gui.nowMs()));

    const view = gui.createViewMock();

    const draftTree = gui.banner.render(view, { sessionId: "ses_1", draft: true });
    assert.equal(draftTree, null, "Draft composer must not render Swarm Banner");
    const draftMemo = view.memoCalls[view.memoCalls.length - 1];
    assert.equal(draftMemo.key, "swarm-banner");
    assert.match(String(draftMemo.version), /^ses_1:true:\d+$/);

    const liveTree = gui.banner.render(view, { sessionId: "ses_1", draft: false });
    assert.ok(liveTree, "Non-draft composer must render Swarm Banner");
    const liveMemo = view.memoCalls[view.memoCalls.length - 1];
    assert.match(String(liveMemo.version), /^ses_1:false:\d+$/);
    assert.notEqual(draftMemo.version, liveMemo.version);
  });

  it("disconnects all signal listeners cleanly when Disposing fires", async () => {
    const gui = await setupGui();

    assert.equal(gui.signals.serverEvent.listenerCount(), 1);
    assert.equal(gui.signals.serverConnected.listenerCount(), 1);
    assert.equal(gui.signals.modelsChanged.listenerCount(), 1);
    assert.equal(gui.signals.routedChanged.listenerCount(), 1);

    const rpcBefore = gui.rpcCalls.length;
    const badgesBefore = gui.badgesHistory.length;

    gui.signals.disposing.Fire();

    assert.equal(gui.signals.serverEvent.listenerCount(), 0);
    assert.equal(gui.signals.serverConnected.listenerCount(), 0);
    assert.equal(gui.signals.modelsChanged.listenerCount(), 0);
    assert.equal(gui.signals.routedChanged.listenerCount(), 0);
    assert.equal(gui.signals.serverEvent.disconnectCount(), 1);
    assert.equal(gui.signals.serverConnected.disconnectCount(), 1);
    assert.equal(gui.signals.modelsChanged.disconnectCount(), 1);
    assert.equal(gui.signals.routedChanged.disconnectCount(), 1);

    // Firing signals after disposal must be no-ops
    gui.signals.serverConnected.Fire(true);
    gui.signals.modelsChanged.Fire();
    gui.emitSwarmUpdate(makeSnapshot({ runId: "run_after_dispose", sessionId: "ses_1" }, gui.nowMs()));
    await flushAsync();

    assert.equal(gui.rpcCalls.length, rpcBefore);
    assert.equal(gui.badgesHistory.length, badgesBefore);
    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);
  });
});

describe("State freshness: hydrate() race, completed runId guard, and stale pruning", () => {
  it("prevents slower earlier getStatus() resolution from overwriting newer state (hydrateSeq)", async () => {
    const firstHydrate = createDeferred<any>();
    const secondHydrate = createDeferred<any>();

    const gui = await setupGui({
      autoFlushHydrate: false,
      getStatusHandler: (_input, callIndex) => {
        if (callIndex === 1) return firstHydrate.promise;
        return secondHydrate.promise;
      },
    });

    // Trigger a second hydrate() while the first is still in flight
    gui.signals.serverConnected.Fire(true);

    // Resolve the NEWER second call first
    secondHydrate.resolve({
      ok: true,
      status: 200,
      json: makeStatus({
        models: [makeModel({ id: "model-new", displayName: "Model New", maxParallelAgents: 32 })],
        telemetry: makeTelemetry({ totalRequests: 10, cacheHitPct: 95, estimatedInputSavingsUsd: 0.5 }),
      }),
    });
    await flushAsync();

    // Now resolve the STALE earlier first call
    firstHydrate.resolve({
      ok: true,
      status: 200,
      json: makeStatus({
        models: [makeModel({ id: "model-old", displayName: "Model Old", maxParallelAgents: 4 })],
        telemetry: makeTelemetry({ totalRequests: 1, cacheHitPct: 12, estimatedInputSavingsUsd: 0.01 }),
      }),
    });
    await flushAsync();

    const pillView = gui.pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.match(pillView.label, /95% cache/);
    assert.match(pillView.label, /\$0\.50 saved/);

    const latestBadges = gui.badgesHistory[gui.badgesHistory.length - 1];
    assert.equal(latestBadges.length, 1);
    assert.equal(latestBadges[0].modelId, "model-new");
  });

  it("does not resurrect a completed runId from late swarm_update or subsequent getStatus()", async () => {
    let statusActiveSwarms: Record<string, any>[] = [];
    const gui = await setupGui({
      getStatusHandler: async () => ({
        ok: true,
        status: 200,
        json: makeStatus({ activeSwarms: statusActiveSwarms }),
      }),
    });

    const t0 = gui.nowMs();
    gui.emitSwarmUpdate(makeSnapshot({ runId: "run_done", sessionId: "ses_1", completed: 2, total: 4 }, t0));
    assert.ok(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }));

    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_done",
          sessionId: "ses_1",
          phase: "done",
          completed: 4,
          total: 4,
          activeWorkers: 0,
          workers: [],
        },
        t0 + 1000,
      ),
      makeTelemetry(),
    );
    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);

    // Late out-of-order swarm_update for the same runId (even with a newer timestamp)
    gui.emitSwarmUpdate(
      makeSnapshot({ runId: "run_done", sessionId: "ses_1", phase: "wave", completed: 3, total: 4 }, t0 + 2000),
    );
    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);

    // Even a stale getStatus returning run_done as active must not resurrect it
    statusActiveSwarms = [
      makeSnapshot({ runId: "run_done", sessionId: "ses_1", phase: "wave", completed: 3, total: 4 }, t0 + 3000),
    ];
    gui.signals.serverConnected.Fire(true);
    await flushAsync();

    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);
    const inspectorTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    assert.ok(findBadge(inspectorTree, "completed"), "Inspector must remain on completed recent snapshot");
  });

  it("prunes activeSwarms entries older than 5 minutes", async () => {
    const startMs = Date.parse("2026-12-22T12:00:00.000Z");
    const staleSnapshot = makeSnapshot(
      {
        runId: "run_stale_from_status",
        sessionId: "ses_1",
        updatedAt: new Date(startMs - 6 * 60_000).toISOString(),
      },
      startMs,
    );

    const gui = await setupGui({
      initialNowMs: startMs,
      initialStatus: { activeSwarms: [staleSnapshot] },
    });

    // Stale entry returned by getStatus (> 5 min old) is immediately pruned
    assert.equal(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }), null);

    // Fresh active swarm renders while < 5 min old, then gets pruned once > 5 min elapse
    gui.emitSwarmUpdate(makeSnapshot({ runId: "run_fresh", sessionId: "ses_1" }, gui.nowMs()));
    assert.ok(gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }));

    gui.advanceTime(5 * 60_000 + 1000);
    // Trigger another update or check directly via render (getActiveList filters stale entries too)
    assert.equal(
      gui.banner.render(gui.viewMock, { sessionId: "ses_1", draft: false }),
      null,
      "Active swarm older than 5 minutes must be pruned",
    );
  });
});

describe("Hook Audit, models sync, and swarm_complete re-hydration", () => {
  it("renders pluginHookAudit from getStatus and updates live via telemetry_update", async () => {
    const gui = await setupGui({
      initialStatus: {
        pluginHookAudit: {
          providerIdMatched: true,
          systemGuidanceInjected: true,
          registeredTools: ["cheepinfra_swarm", "cheepinfra_models"],
          delegationToolsStripped: true,
          firstTurnPromptTokens: 2400,
          reasoningEffortSent: "high",
        },
      },
    });

    const initialTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    assert.match(JSON.stringify(initialTree), /Hook Audit/);
    assert.equal(findMetricValue(initialTree, "Provider"), "matched");
    assert.equal(findMetricValue(initialTree, "Guidance"), "injected");
    assert.equal(findMetricValue(initialTree, "Tools"), "cheepinfra_swarm, cheepinfra_models");
    assert.equal(findMetricValue(initialTree, "Delegation Stripped"), "yes");
    assert.equal(findMetricValue(initialTree, "Turn-1 Prompt"), "2,400 tok");
    assert.equal(findMetricValue(initialTree, "Reasoning Effort"), "high");

    gui.emitTelemetryUpdate({
      pluginHookAudit: {
        providerIdMatched: false,
        systemGuidanceInjected: false,
        registeredTools: [],
        delegationToolsStripped: false,
        firstTurnPromptTokens: null,
        reasoningEffortSent: "medium",
      },
    });

    const updatedTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    assert.equal(findMetricValue(updatedTree, "Provider"), "unmatched");
    assert.equal(findMetricValue(updatedTree, "Guidance"), "not injected");
    assert.equal(findMetricValue(updatedTree, "Tools"), "none");
    assert.equal(findMetricValue(updatedTree, "Delegation Stripped"), "no");
    assert.equal(findMetricValue(updatedTree, "Turn-1 Prompt"), "—");
    assert.equal(findMetricValue(updatedTree, "Reasoning Effort"), "medium");
  });

  it("shows ready pill for 0 models and updates models, badges, and pill label via telemetry_update", async () => {
    const gui = await setupGui({
      initialStatus: {
        models: [],
        telemetry: makeTelemetry({ totalRequests: 0, cacheHitPct: 0, estimatedInputSavingsUsd: 0 }),
      },
    });

    const emptyPill = gui.pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.equal(emptyPill.label, "cheepinfra · ready");
    assert.doesNotMatch(emptyPill.label, /0 models/);

    gui.emitTelemetryUpdate({
      models: [
        makeModel({ id: "model-one", displayName: "Model One", maxParallelAgents: 8 }),
        makeModel({ id: "model-two", displayName: "Model Two", maxParallelAgents: 16 }),
      ],
    });

    const twoModelsPill = gui.pill.show({ sessionId: "ses_1", directory: "/repo" });
    assert.equal(twoModelsPill.label, "cheepinfra · 2 models");

    const latestBadges = gui.badgesHistory[gui.badgesHistory.length - 1];
    assert.deepEqual(
      latestBadges.map((b: any) => b.modelId),
      ["model-one", "model-two"],
    );

    const inspectorJson = JSON.stringify(gui.inspector.render(gui.viewMock, { sessionId: "ses_1" }));
    assert.match(inspectorJson, /Discovered Models \(2\)/);
    assert.match(inspectorJson, /Model One/);
    assert.match(inspectorJson, /Model Two/);
  });

  it("re-hydrates when swarm_complete omits telemetry and avoids redundant hydrate when telemetry is included", async () => {
    const gui = await setupGui();
    const initialGetStatusCalls = gui.rpcCalls.filter((c) => c.method === "getStatus").length;

    // swarm_complete WITH telemetry -> updates directly without calling getStatus
    gui.emitSwarmComplete(
      makeSnapshot({ runId: "run_with_tel", phase: "done", completed: 4, total: 4, workers: [] }, gui.nowMs()),
      makeTelemetry({ totalRequests: 12, cacheHitPct: 91, estimatedInputSavingsUsd: 0.33 }),
    );
    await flushAsync();
    assert.equal(
      gui.rpcCalls.filter((c) => c.method === "getStatus").length,
      initialGetStatusCalls,
      "swarm_complete carrying telemetry must not trigger redundant getStatus",
    );

    // swarm_complete WITHOUT telemetry -> triggers hydrate()
    gui.emitSwarmComplete(
      makeSnapshot({ runId: "run_no_tel", phase: "done", completed: 4, total: 4, workers: [] }, gui.nowMs() + 1000),
    );
    await flushAsync();
    assert.equal(
      gui.rpcCalls.filter((c) => c.method === "getStatus").length,
      initialGetStatusCalls + 1,
      "swarm_complete omitting telemetry must trigger re-hydrate",
    );
  });
});

describe("Auto-Batch pending lock, rollback, and error toast", () => {
  it("disables switches while setExperimentalAutoBatchTps is pending and ignores duplicate toggles", async () => {
    const pendingToggle = createDeferred<any>();
    const gui = await setupGui({
      setAutoBatchHandler: () => pendingToggle.promise,
    });

    const menuBefore = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swBefore = findSwitch(menuBefore);
    assert.ok(swBefore);
    assert.equal(swBefore.props.checked, false);
    assert.equal(swBefore.props.disabled, false);

    // Trigger toggle while RPC stays pending
    swBefore.props.onChange({ checked: true });

    const menuPending = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swMenuPending = findSwitch(menuPending);
    assert.equal(swMenuPending?.props.checked, true);
    assert.equal(swMenuPending?.props.disabled, true, "Pill switch must be disabled while pending");

    const panelPending = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    const swPanelPending = findSwitch(panelPending);
    assert.equal(swPanelPending?.props.disabled, true, "Inspector switch must be disabled while pending");

    // Second onChange while pending must not issue a duplicate RPC
    swMenuPending?.props.onChange({ checked: false });
    const toggleCalls = gui.rpcCalls.filter((c) => c.method === "setExperimentalAutoBatchTps");
    assert.equal(toggleCalls.length, 1);

    pendingToggle.resolve({
      ok: true,
      status: 200,
      json: {
        enabled: true,
        autoBatch: {
          targetBatchSize: 8,
          reason: "default",
          objective: "tasks_per_hour",
          optimalBuckets: [1, 4, 8, 16],
        },
      },
    });
    await flushAsync();

    const menuResolved = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swResolved = findSwitch(menuResolved);
    assert.equal(swResolved?.props.checked, true);
    assert.equal(swResolved?.props.disabled, false);
  });

  it("emits Toast.Error, rolls back state, and clears pending lock when RPC rejects", async () => {
    const pendingReject = createDeferred<any>();
    const gui = await setupGui({
      setAutoBatchHandler: () => pendingReject.promise,
    });

    const menu = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const sw = findSwitch(menu);
    assert.ok(sw);
    sw.props.onChange({ checked: true });

    // Confirm disabled while pending
    const pendingSw = findSwitch(
      gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" }),
    );
    assert.equal(pendingSw?.props.disabled, true);

    pendingReject.reject(new Error("RPC transport unavailable"));
    await flushAsync();

    const afterSw = findSwitch(
      gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" }),
    );
    assert.equal(afterSw?.props.checked, false, "Rejected RPC must roll back checked state");
    assert.equal(afterSw?.props.disabled, false, "Rejected RPC must clear pending lock");

    const errorToast = gui.toasts.find((t) => t.kind === "error");
    assert.ok(errorToast, "Expected Toast.Error on rejected Auto-Batch RPC");
    assert.equal(errorToast.title, "Could not update Auto-Batch");
    assert.match(errorToast.description ?? "", /RPC transport unavailable/);
  });

  it("emits Toast.Error, rolls back state, and clears pending lock when RPC returns ok: false", async () => {
    const gui = await setupGui({
      initialStatus: { experimentalAutoBatchTps: true },
      setAutoBatchHandler: async () => ({ ok: false, status: 500, error: "Auto-batch locked by policy" }),
    });

    const menuBefore = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swBefore = findSwitch(menuBefore);
    assert.equal(swBefore?.props.checked, true);

    swBefore?.props.onChange({ checked: false });
    await flushAsync();

    const menuAfter = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    const swAfter = findSwitch(menuAfter);
    assert.equal(swAfter?.props.checked, true, "Failed RPC must roll back to previous value");
    assert.equal(swAfter?.props.disabled, false);

    const errorToast = gui.toasts.find((t) => t.kind === "error");
    assert.ok(errorToast, "Expected Toast.Error on ok: false response");
    assert.equal(errorToast.title, "Could not update Auto-Batch");
    assert.match(errorToast.description ?? "", /Auto-batch locked by policy/);
  });
});

describe("Live Inspector telemetry clarity, composer pill menu, and worker cap", () => {
  it("hydrates Requested, Actual Simultaneous, and Cache Hit from active swarm when telemetry.totalRequests is 0", async () => {
    const gui = await setupGui({
      initialStatus: {
        telemetry: {
          totalRequests: 0,
          cacheHitPct: 0,
          estimatedInputSavingsUsd: 0,
          requestedConcurrency: { peak: 0, last: 0 },
          actualSimultaneousExecution: { peak: 0, last: 0 },
          globalBudget: {
            maxActiveSequences: 8,
            currentActive: 0,
            currentQueued: 0,
            peakActive: 0,
            totalAcquires: 0,
            slotReclamations: 0,
          },
        },
      },
    });

    const idleTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    assert.equal(findMetricValue(idleTree, "Global Budget"), "idle (0/8)");

    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          sessionId: "ses_1",
          requestedConcurrency: 6,
          simultaneousWorkers: 5,
          cacheHitPct: 74.5,
        },
        gui.nowMs(),
      ),
    );

    const tree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    assert.equal(findMetricValue(tree, "Requested"), "6");
    assert.equal(findMetricValue(tree, "Actual Simultaneous"), "5");
    assert.equal(findStatCardValue(tree, "Cache Hit"), "74.5%");
    assert.equal(findMetricValue(tree, "Global Budget"), "5/8 · peak 5 · reclaimed 0");
  });

  it("composer pill menu closes popover before opening Inspector, caps model list at 6, and shows idle badge when totalRequests is 0", async () => {
    const eightModels = Array.from({ length: 8 }, (_, idx) =>
      makeModel({
        id: `model-${idx + 1}`,
        displayName: `Model ${idx + 1}`,
        maxParallelAgents: 8,
      }),
    );

    const gui = await setupGui({
      initialStatus: {
        models: eightModels,
        telemetry: makeTelemetry({ totalRequests: 0, cacheHitPct: 0, estimatedInputSavingsUsd: 0 }),
      },
    });

    const menuTree = gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" });
    assert.ok(findBadge(menuTree, "idle"), "Pill menu header badge must show idle when totalRequests === 0");

    const modelRows = findAllNodes(
      menuTree,
      (n) => n.type === "row" && typeof n.props?.key === "string" && n.props.key.startsWith("pm-"),
    );
    assert.equal(modelRows.length, 6, "Pill menu should cap visible model rows at 6");
    assert.match(JSON.stringify(menuTree), /\+2 more in Inspector/);

    const openBtn = findButton(menuTree, "Open Swarm Inspector");
    assert.ok(openBtn, "Expected Open Swarm Inspector button in pill menu");
    openBtn.props.onPress();

    assert.equal(gui.getPopoverCloseCount(), 1, "Opening Inspector from pill menu must call Popover.Close()");
    assert.deepEqual(gui.openedPanels, [{ action: "open", id: "swarm-inspector" }]);
    assert.deepEqual(gui.actionLog, ["Popover.Close", "Layout.OpenPanel:swarm-inspector"]);
  });

  it("caps Inspector worker cards at 16 with +N more workers footer", async () => {
    const gui = await setupGui();
    const twentyWorkers = Array.from({ length: 20 }, (_, idx) =>
      makeWorker({
        id: `w${idx + 1}`,
        title: `Worker ${idx + 1}`,
        state: idx < 10 ? "done" : "streaming",
      }),
    );

    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          sessionId: "ses_1",
          completed: 10,
          total: 20,
          activeWorkers: 10,
          workers: twentyWorkers,
        },
        gui.nowMs(),
      ),
    );

    const inspectorTree = gui.inspector.render(gui.viewMock, { sessionId: "ses_1" });
    const workerCards = findAllNodes(
      inspectorTree,
      (n) => n.type === "col" && typeof n.props?.key === "string" && n.props.key.startsWith("ic-"),
    );
    assert.equal(workerCards.length, 16, "Inspector must cap rendered worker cards at 16");
    assert.match(JSON.stringify(inspectorTree), /\+4 more workers/);
  });

  it("hydrates live Global Budget active slots from active swarms and self-heals empty models on telemetry_update", async () => {
    let statusCalls = 0;
    const gui = await setupGui({
      getStatusHandler: async () => {
        statusCalls += 1;
        return {
          ok: true,
          json: {
            providerId: "cheepinfra",
            baseUrl: "https://api.cheepinfra.com/v1",
            experimentalAutoBatchTps: false,
            experimentalAutoBatchObjective: "tasks_per_hour",
            models: statusCalls >= 2 ? [makeModel({ id: "m1", displayName: "Model One" })] : [],
            telemetry: makeTelemetry({
              totalRequests: 10,
              globalBudget: {
                maxActiveSequences: 8,
                currentActive: 0,
                peakActive: 8,
                slotReclamations: 1,
                totalAcquires: 10,
              },
            }),
            activeSwarms: [],
            recentSwarms: [],
          },
        };
      },
    });

    assert.equal(statusCalls, 1);

    // Live swarm with 2 simultaneous workers should show 2/8 in Global Budget even if telemetry.currentActive is 0
    gui.emitSwarmUpdate(
      makeSnapshot(
        {
          sessionId: "ses_1",
          phase: "swarm",
          simultaneousWorkers: 2,
          activeWorkers: 2,
          completed: 6,
          total: 8,
        },
        gui.nowMs(),
      ),
    );
    const liveInspector = JSON.stringify(gui.inspector.render(gui.viewMock, { sessionId: "ses_1" }));
    assert.match(liveInspector, /2\/8 · peak 8 · reclaimed 1/);

    // telemetry_update without payload.models while state.models is empty triggers one self-healing hydrate
    gui.emitTelemetryUpdate({
      telemetry: makeTelemetry({ totalRequests: 11 }),
    });
    await flushAsync();
    assert.equal(statusCalls, 2, "Expected one self-healing hydrate when models are empty");

    const hydratedMenu = JSON.stringify(
      gui.pill.renderMenu(gui.viewMock, { sessionId: "ses_1", directory: "/repo" }),
    );
    assert.match(hydratedMenu, /Model One/);
  });
});

describe("Completion toasts", () => {
  it("emits Toast.Error when completed === 0 and total > 0 (all failed)", async () => {
    const gui = await setupGui();

    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_all_failed",
          sessionId: "ses_1",
          phase: "done",
          completed: 0,
          total: 4,
          activeWorkers: 0,
          liveAggTokPerSec: 0,
          cacheHitPct: 25,
          workers: [
            makeWorker({ id: "w1", state: "error", error: "timeout" }),
            makeWorker({ id: "w2", state: "error", error: "timeout" }),
          ],
        },
        gui.nowMs(),
      ),
      makeTelemetry(),
    );

    assert.equal(gui.toasts.length, 1);
    assert.equal(gui.toasts[0].kind, "error");
    assert.match(gui.toasts[0].title, /Swarm failed \(0\/4\)/);
  });

  it("emits Toast.Info (or Toast.Show fallback) for partial completions and errored workers", async () => {
    const gui = await setupGui();

    // Case 1: completed < total
    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_partial_count",
          sessionId: "ses_1",
          phase: "done",
          completed: 3,
          total: 4,
          activeWorkers: 0,
          workers: [],
        },
        gui.nowMs(),
      ),
      makeTelemetry(),
    );

    // Case 2: completed === total but includes an errored worker
    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_partial_err_worker",
          sessionId: "ses_1",
          phase: "done",
          completed: 2,
          total: 2,
          activeWorkers: 0,
          workers: [
            makeWorker({ id: "w1", state: "done" }),
            makeWorker({ id: "w2", state: "error", error: "rate limit" }),
          ],
        },
        gui.nowMs() + 1000,
      ),
      makeTelemetry(),
    );

    assert.equal(gui.toasts.length, 2);
    assert.equal(gui.toasts[0].kind, "info");
    assert.match(gui.toasts[0].title, /Swarm finished \(3\/4\) \(partial\)/);
    assert.equal(gui.toasts[1].kind, "info");
    assert.match(gui.toasts[1].title, /Swarm finished \(2\/2\) \(partial\)/);

    // Fallback to Toast.Show when Toast.Info is not provided by the host
    const guiShowFallback = await setupGui({ toastMethods: { info: false } });
    guiShowFallback.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_partial_fallback",
          sessionId: "ses_1",
          phase: "done",
          completed: 1,
          total: 3,
          activeWorkers: 0,
          workers: [],
        },
        guiShowFallback.nowMs(),
      ),
      makeTelemetry(),
    );

    assert.equal(guiShowFallback.toasts.length, 1);
    assert.equal(guiShowFallback.toasts[0].kind, "show");
    assert.equal(guiShowFallback.toasts[0].variant, "default");
    assert.match(guiShowFallback.toasts[0].title, /Swarm finished \(1\/3\) \(partial\)/);
  });

  it("emits Toast.Success only for clean completions", async () => {
    const gui = await setupGui();

    gui.emitSwarmComplete(
      makeSnapshot(
        {
          runId: "run_clean",
          sessionId: "ses_1",
          phase: "done",
          completed: 8,
          total: 8,
          activeWorkers: 0,
          liveAggTokPerSec: 1640,
          isEstimatedTokPerSec: false,
          cacheHitPct: 88,
          estimatedInputSavingsUsd: 0.052,
          workers: [makeWorker({ id: "w1", state: "done" })],
        },
        gui.nowMs(),
      ),
      makeTelemetry(),
    );

    assert.equal(gui.toasts.length, 1);
    assert.equal(gui.toasts[0].kind, "success");
    assert.match(gui.toasts[0].title, /Swarm finished \(8\/8\)/);
    assert.match(gui.toasts[0].description ?? "", /1,640 tok\/s/);
    assert.match(gui.toasts[0].description ?? "", /88% cached/);
  });
});
