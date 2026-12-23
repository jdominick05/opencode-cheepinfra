#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CheepInfraClient,
  SWARM_PROTOCOL_VERSION,
  createHeadlessExperimentRunner,
  exportMultiplexResults,
  resolveConfig,
  runEqualCapacityMultiplex,
  validateResearchEventLine,
  validateResearchReceipt,
  type HeadlessExperimentSpec,
  type MultiplexExperimentSpec,
} from "./core/index.js";

const PLUGIN_PACKAGE = "opencode-cheepinfra";
const DEFAULT_BASE_URL = "https://api.cheepinfra.com/v1";
const DEFAULT_API_KEY_ENV = "CHEEPINFRA_API_KEY";
const VERSION = "0.6.1";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
}

interface ParsedArgs {
  command?: string;
  subcommand?: string;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  configPath?: string;
  specPath?: string;
  outDir?: string;
  receiptPath?: string;
  eventsPath?: string;
  experimentalAutoBatchTps: boolean;
  global: boolean;
  dryRun: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    experimentalAutoBatchTps: false,
    global: false,
    dryRun: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--version" || arg === "-v") {
      out.version = true;
    } else if (arg === "--global" || arg === "-g") {
      out.global = true;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--experimental-auto-batch-tps") {
      out.experimentalAutoBatchTps = true;
    } else if (arg === "--base-url" && i + 1 < argv.length) {
      out.baseUrl = argv[++i];
    } else if (arg.startsWith("--base-url=")) {
      out.baseUrl = arg.slice("--base-url=".length);
    } else if (arg === "--api-key" && i + 1 < argv.length) {
      out.apiKey = argv[++i];
    } else if (arg.startsWith("--api-key=")) {
      out.apiKey = arg.slice("--api-key=".length);
    } else if (arg === "--api-key-env" && i + 1 < argv.length) {
      out.apiKeyEnv = argv[++i];
    } else if (arg.startsWith("--api-key-env=")) {
      out.apiKeyEnv = arg.slice("--api-key-env=".length);
    } else if (arg === "--config" && i + 1 < argv.length) {
      out.configPath = argv[++i];
    } else if (arg.startsWith("--config=")) {
      out.configPath = arg.slice("--config=".length);
    } else if (arg === "--spec" && i + 1 < argv.length) {
      out.specPath = argv[++i];
    } else if (arg.startsWith("--spec=")) {
      out.specPath = arg.slice("--spec=".length);
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      out.outDir = argv[++i];
    } else if (arg.startsWith("--out-dir=")) {
      out.outDir = arg.slice("--out-dir=".length);
    } else if (arg === "--receipt" && i + 1 < argv.length) {
      out.receiptPath = argv[++i];
    } else if (arg.startsWith("--receipt=")) {
      out.receiptPath = arg.slice("--receipt=".length);
    } else if (arg === "--events" && i + 1 < argv.length) {
      out.eventsPath = argv[++i];
    } else if (arg.startsWith("--events=")) {
      out.eventsPath = arg.slice("--events=".length);
    } else if (!arg.startsWith("-") && !out.command) {
      out.command = arg;
    } else if (!arg.startsWith("-") && out.command === "experiment" && !out.subcommand) {
      out.subcommand = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  for (const [field, flag] of [
    ["baseUrl", "--base-url"],
    ["apiKey", "--api-key"],
    ["apiKeyEnv", "--api-key-env"],
    ["configPath", "--config"],
    ["specPath", "--spec"],
    ["outDir", "--out-dir"],
    ["receiptPath", "--receipt"],
    ["eventsPath", "--events"],
  ] as const) {
    const value = out[field];
    if (value !== undefined && value.trim() === "") {
      throw new Error(`Empty value for ${flag}: expected a non-empty value.`);
    }
  }
  return out;
}

function helpText(): string {
  return [
    "opencode-cheepinfra — opencode v2 plugin setup for cheepinfra parallel inference",
    "",
    "usage:",
    "  opencode-cheepinfra init [--base-url <url>] [--api-key-env <ENV>] [--experimental-auto-batch-tps] [--config <path> | --global] [--dry-run]",
    "  opencode-cheepinfra doctor [--base-url <url>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment run --config <path> [--out-dir <dir>] [--base-url <url>] [--api-key <key>]",
    "  opencode-cheepinfra experiment multiplex --spec <file> [--out-dir <dir>] [--base-url <url>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment validate --receipt <path> [--events <path>]",
    "  opencode-cheepinfra --help | --version",
    "",
    "defaults:",
    `  --base-url     ${DEFAULT_BASE_URL}`,
    `  --api-key-env  ${DEFAULT_API_KEY_ENV}`,
    "  --config       ./opencode.json (--global uses ~/.config/opencode/opencode.json)",
    "  --experimental-auto-batch-tps  Enable experimental Auto-TPS / tasks-per-hour batch shaping",
    "",
  ].join("\n");
}

function mergePluginEntry(
  plugins: unknown,
  options?: { baseUrl?: string; apiKeyEnv?: string; experimentalAutoBatchTps?: boolean },
): unknown[] {
  const list = Array.isArray(plugins) ? [...plugins] : [];
  const hasCustomOpts =
    (options?.baseUrl && options.baseUrl !== DEFAULT_BASE_URL) ||
    (options?.apiKeyEnv && options.apiKeyEnv !== DEFAULT_API_KEY_ENV) ||
    Boolean(options?.experimentalAutoBatchTps);
  const desiredOptions: Record<string, unknown> = {
    ...(options?.baseUrl && options.baseUrl !== DEFAULT_BASE_URL
      ? { baseUrl: options.baseUrl }
      : {}),
    ...(options?.apiKeyEnv && options.apiKeyEnv !== DEFAULT_API_KEY_ENV
      ? { apiKeyEnv: options.apiKeyEnv }
      : {}),
    ...(options?.experimentalAutoBatchTps ? { experimentalAutoBatchTps: true } : {}),
  };
  const desiredEntry = hasCustomOpts
    ? {
        package: PLUGIN_PACKAGE,
        options: desiredOptions,
      }
    : PLUGIN_PACKAGE;

  const existingIdx = list.findIndex((item) => {
    if (typeof item === "string") return item === PLUGIN_PACKAGE;
    if (item && typeof item === "object") {
      return (item as Record<string, unknown>).package === PLUGIN_PACKAGE;
    }
    return false;
  });

  if (existingIdx >= 0) {
    if (hasCustomOpts) {
      const prev = list[existingIdx];
      const prevOpts =
        prev && typeof prev === "object" && typeof (prev as Record<string, unknown>).options === "object"
          ? ((prev as Record<string, unknown>).options as Record<string, unknown>)
          : {};
      list[existingIdx] = {
        package: PLUGIN_PACKAGE,
        options: {
          ...prevOpts,
          ...desiredOptions,
        },
      };
    }
  } else {
    list.push(desiredEntry);
  }
  return list;
}

function readJsonFile<T>(command: string, flag: string, filePath: string): Promise<T> {
  return (async () => {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      throw new Error(
        `${command} could not read ${flag} ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      return JSON.parse(raw) as T;
    } catch (err) {
      throw new Error(
        `${command} could not parse ${flag} ${filePath} as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();
}

async function runInit(args: ParsedArgs, io: CliIo): Promise<number> {
  const baseUrlRaw = (args.baseUrl ?? io.env.CHEEPINFRA_BASE_URL ?? DEFAULT_BASE_URL).trim();
  const baseUrl = baseUrlRaw.replace(/\/+$/, "") || DEFAULT_BASE_URL;
  if (!/^https?:\/\//.test(baseUrl)) {
    throw new Error(`Invalid --base-url "${baseUrlRaw}": expected an http(s):// URL.`);
  }
  const apiKeyEnv = (args.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim() || DEFAULT_API_KEY_ENV;
  const targetPath = args.configPath
    ? path.resolve(args.configPath)
    : args.global
      ? path.join(os.homedir(), ".config", "opencode", "opencode.json")
      : path.resolve("opencode.json");

  let existing: Record<string, unknown> = {};
  let existed = false;
  try {
    const raw = await readFile(targetPath, "utf8");
    existed = true;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Existing config at ${targetPath} must be a JSON object.`);
    }
    existing = parsed as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const nextPlugins = mergePluginEntry(existing.plugins, {
    baseUrl,
    apiKeyEnv,
    experimentalAutoBatchTps: args.experimentalAutoBatchTps,
  });
  const prevProviders =
    existing.providers && typeof existing.providers === "object" && !Array.isArray(existing.providers)
      ? ({ ...(existing.providers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const prevCheep =
    prevProviders.cheepinfra &&
    typeof prevProviders.cheepinfra === "object" &&
    !Array.isArray(prevProviders.cheepinfra)
      ? (prevProviders.cheepinfra as Record<string, unknown>)
      : {};
  const prevSettings =
    prevCheep.settings && typeof prevCheep.settings === "object" && !Array.isArray(prevCheep.settings)
      ? (prevCheep.settings as Record<string, unknown>)
      : {};
  const prevHeaders =
    prevCheep.headers && typeof prevCheep.headers === "object" && !Array.isArray(prevCheep.headers)
      ? (prevCheep.headers as Record<string, unknown>)
      : {};

  prevProviders.cheepinfra = {
    ...prevCheep,
    name: "cheepinfra",
    package: "@opencode/ai/providers/openai-compatible",
    env: [apiKeyEnv],
    settings: {
      ...prevSettings,
      baseURL: baseUrl,
    },
    headers: {
      ...prevHeaders,
      "x-cheepinfra-client": "opencode-plugin",
      "x-cheepinfra-protocol": SWARM_PROTOCOL_VERSION,
    },
  };

  const prevAgents =
    existing.agents && typeof existing.agents === "object" && !Array.isArray(existing.agents)
      ? ({ ...(existing.agents as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const prevCheepAgent =
    prevAgents.cheepinfra &&
    typeof prevAgents.cheepinfra === "object" &&
    !Array.isArray(prevAgents.cheepinfra)
      ? (prevAgents.cheepinfra as Record<string, unknown>)
      : {};
  prevAgents.cheepinfra = {
    mode: "subagent",
    description:
      "Delegate parallel codebase exploration, multi-file audits, architecture reviews, and bulk research to cheepinfra. Automatically fans out nested parallel swarm waves with shared prefix caching.",
    permissions: [
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "list", resource: "*", effect: "allow" },
      { action: "websearch", resource: "*", effect: "allow" },
      { action: "cheepinfra_swarm", resource: "*", effect: "allow" },
      { action: "cheepinfra_models", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "bash", resource: "*", effect: "ask" },
    ],
    ...prevCheepAgent,
  };

  const prevExperimental =
    existing.experimental &&
    typeof existing.experimental === "object" &&
    !Array.isArray(existing.experimental)
      ? ({ ...(existing.experimental as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const existingDepth =
    typeof prevExperimental.subagent_depth === "number" &&
    Number.isFinite(prevExperimental.subagent_depth)
      ? Math.floor(prevExperimental.subagent_depth)
      : 0;
  prevExperimental.subagent_depth = Math.max(existingDepth, 2);

  const merged: Record<string, unknown> = {
    ...existing,
    plugins: nextPlugins,
    providers: prevProviders,
    agents: prevAgents,
    experimental: prevExperimental,
  };
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;

  if (args.dryRun) {
    io.stdout(`# dry-run: would ${existed ? "update" : "create"} ${targetPath}\n${serialized}`);
    return 0;
  }

  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, serialized, "utf8");
  io.stdout(`${existed ? "Updated" : "Created"} ${targetPath} for cheepinfra (${baseUrl}).\n`);
  return 0;
}

async function runDoctor(args: ParsedArgs, io: CliIo): Promise<number> {
  const apiKeyEnv = (args.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim() || DEFAULT_API_KEY_ENV;
  let cfg: ReturnType<typeof resolveConfig> | undefined;
  let client: CheepInfraClient | undefined;
  try {
    cfg = resolveConfig(
      {
        ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
        ...(args.apiKey ? { apiKey: args.apiKey } : {}),
        apiKeyEnv,
      },
      io.env,
    );
    client = new CheepInfraClient(cfg);
    const models = await client.discoverModels({ force: true });
    io.stdout(`cheepinfra doctor: ok\n`);
    io.stdout(`endpoint: ${cfg.baseUrl}\n`);
    io.stdout(`api key env: ${cfg.apiKeyEnv} (${cfg.apiKey ? "set" : "unset"})\n`);
    io.stdout(`models discovered: ${models.length}\n`);
    if (models.length > 0) {
      io.stdout("\n");
      io.stdout(
        "model\tprotocol\tstatus\tmodalities\tefforts\tmax_parallel\toptimal_batches\tcontext\tmax_out\tcapabilities\n",
      );
      for (const m of models) {
        const flags: string[] = [];
        if (m.prefixCache?.supportsSingleFlight) flags.push("single_flight");
        if (m.prefixCache?.supportsPrefixWarm) flags.push("warm");
        if (m.prefixCache?.supportsBoundaryMarker) flags.push("boundary");
        if (m.swarm.supportsStragglerBoost) flags.push("straggler");
        if (m.swarm.supportsSwarmRelease) flags.push("release");
        const caps = flags.length > 0 ? flags.join(",") : "-";
        io.stdout(
          `${m.id}\t${m.protocolVersion ?? "openai"}\t${m.status}\t${m.inputModalities.join(",")}\t${m.effortLevels.join(",")}\t${m.swarm.maxParallelAgents}\t[${m.swarm.optimalBatchSizes.join(",")}]\t${m.contextWindow}\t${m.maxOutputTokens}\t${caps}\n`,
        );
      }
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`cheepinfra doctor: failed (${cfg?.baseUrl ?? args.baseUrl ?? DEFAULT_BASE_URL}): ${msg}\n`);
    return 1;
  }
}

async function runExperimentRun(args: ParsedArgs, io: CliIo): Promise<number> {
  if (!args.configPath) {
    io.stderr("Error: experiment run requires --config <path>\n");
    return 1;
  }
  const spec = await readJsonFile<HeadlessExperimentSpec>("experiment run", "--config", path.resolve(args.configPath));
  if (!spec || typeof spec !== "object" || !spec.experiment || typeof spec.experiment !== "object" || Array.isArray(spec.experiment)) {
    io.stderr("Error: experiment config JSON must contain an `experiment` object.\n");
    return 1;
  }
  const apiKeyEnv = (args.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim() || DEFAULT_API_KEY_ENV;
  const cfg = resolveConfig(
    {
      ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
      ...(args.apiKey ? { apiKey: args.apiKey } : {}),
      apiKeyEnv,
    },
    io.env,
  );
  const runner = createHeadlessExperimentRunner({
    config: cfg,
    pluginVersion: VERSION,
  });
  const output = await runner.run(spec);
  let exported: { configPath: string; eventsPath: string; receiptPath: string } | undefined;
  if (args.outDir) {
    exported = await runner.exportResults(output, args.outDir);
  }
  io.stdout(
    `${JSON.stringify(
      {
        experimentId: output.experimentId,
        configHash: output.configHash,
        assignedTreatment: output.receipt.assignedTreatment,
        observedTreatment: output.receipt.observedTreatment,
        completedCount: output.completedCount,
        failedCount: output.failedCount,
        cancelledCount: output.cancelledCount,
        totalRequests: output.receipt.measured.totalRequests,
        ...(exported ? { exported } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return output.failedCount > 0 || output.verification?.passed === false ? 1 : 0;
}

async function runExperimentMultiplex(args: ParsedArgs, io: CliIo): Promise<number> {
  if (!args.specPath) {
    io.stderr("Error: experiment multiplex requires --spec <file>\n");
    return 1;
  }
  const spec = await readJsonFile<MultiplexExperimentSpec>("experiment multiplex", "--spec", path.resolve(args.specPath));
  if (!spec || typeof spec !== "object" || !spec.equalCapacityArm) {
    io.stderr("Error: multiplex spec JSON must contain an `equalCapacityArm` field.\n");
    return 1;
  }
  const hasBaseExp =
    spec.baseSpec &&
    typeof spec.baseSpec === "object" &&
    spec.baseSpec.experiment &&
    typeof spec.baseSpec.experiment === "object" &&
    !Array.isArray(spec.baseSpec.experiment);
  const allCustomersHaveExp =
    Array.isArray(spec.customers) &&
    spec.customers.length > 0 &&
    spec.customers.every(
      (c) =>
        (c.spec &&
          typeof c.spec === "object" &&
          c.spec.experiment &&
          typeof c.spec.experiment === "object" &&
          !Array.isArray(c.spec.experiment)) ||
        hasBaseExp,
    );
  if (!hasBaseExp && !allCustomersHaveExp) {
    io.stderr(
      "Error: multiplex spec JSON must provide an `experiment` object in `baseSpec` or every customer spec.\n",
    );
    return 1;
  }
  const baseConfig: Record<string, unknown> = {
    ...(spec.baseConfig ?? {}),
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    ...(args.apiKeyEnv ? { apiKeyEnv: args.apiKeyEnv } : {}),
  };
  const output = await runEqualCapacityMultiplex({
    ...spec,
    ...(args.apiKeyEnv ? { apiKeyEnv: args.apiKeyEnv } : {}),
    baseConfig,
    env: io.env,
    pluginVersion: VERSION,
  });
  let exported: Awaited<ReturnType<typeof exportMultiplexResults>> | undefined;
  if (args.outDir) {
    exported = await exportMultiplexResults(output, args.outDir);
  }
  io.stdout(
    `${JSON.stringify(
      {
        cohortId: output.cohortId,
        equalCapacityArm: output.equalCapacityArm,
        customerCount: output.customerCount,
        agentsPerCustomer: output.agentsPerCustomer,
        wallClockDurationMs: output.wallClockDurationMs,
        concurrencyBudgetScope: "plugin_instance_only",
        customers: output.customers.map((c, idx) => ({
          customerIndex: idx + 1,
          tenantId: c.configSnapshot.config.tenantId ?? null,
          experimentId: c.experimentId,
          configHash: c.configHash,
          submittedWorkloadHash: c.receipt.submittedWorkloadHash,
          completedCount: c.completedCount,
          failedCount: c.failedCount,
          cancelledCount: c.cancelledCount,
        })),
        ...(exported ? { exported } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return output.customers.some((c) => c.failedCount > 0) ? 1 : 0;
}

async function runExperimentValidate(args: ParsedArgs, io: CliIo): Promise<number> {
  if (!args.receiptPath) {
    io.stderr("Error: experiment validate requires --receipt <path>\n");
    return 1;
  }
  const errors: string[] = [];
  const receiptObj = await readJsonFile<unknown>("experiment validate", "--receipt", path.resolve(args.receiptPath));
  const receiptCheck = validateResearchReceipt(receiptObj);
  if (!receiptCheck.valid) {
    errors.push(...receiptCheck.errors.map((e) => `receipt: ${e}`));
  }

  let eventLinesChecked = 0;
  if (args.eventsPath) {
    let eventsRaw: string;
    try {
      eventsRaw = await readFile(path.resolve(args.eventsPath), "utf8");
    } catch (err) {
      io.stderr(
        `Error: experiment validate could not read --events ${path.resolve(args.eventsPath)}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
    const lines = eventsRaw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const receiptRec =
      receiptObj && typeof receiptObj === "object" && !Array.isArray(receiptObj)
        ? (receiptObj as Record<string, unknown>)
        : undefined;
    for (let i = 0; i < lines.length; i += 1) {
      eventLinesChecked += 1;
      const lineCheck = validateResearchEventLine(lines[i]);
      if (!lineCheck.valid) {
        errors.push(...lineCheck.errors.map((e) => `events[${i + 1}]: ${e}`));
      } else if (receiptRec) {
        const evt = JSON.parse(lines[i]) as {
          type?: string;
          experimentId?: string;
          data?: Record<string, unknown>;
        };
        if (evt.experimentId && receiptRec.experimentId && evt.experimentId !== receiptRec.experimentId) {
          errors.push(
            `events[${i + 1}]: experimentId "${evt.experimentId}" does not match receipt "${String(receiptRec.experimentId)}"`,
          );
        }
        if (evt.type === "experiment.end" && evt.data?.observedTreatment !== undefined) {
          if (evt.data.observedTreatment !== receiptRec.observedTreatment) {
            errors.push(
              `events[${i + 1}]: experiment.end observedTreatment "${String(evt.data.observedTreatment)}" does not match receipt "${String(receiptRec.observedTreatment)}"`,
            );
          }
        }
      }
    }
  }

  const valid = errors.length === 0;
  io.stdout(
    `${JSON.stringify({ valid, eventLinesChecked, errors }, null, 2)}\n`,
  );
  return valid ? 0 : 1;
}

export async function runCli(
  argv: string[],
  customIo?: Partial<CliIo>,
): Promise<number> {
  const io: CliIo = {
    stdout: customIo?.stdout ?? ((text) => process.stdout.write(text)),
    stderr: customIo?.stderr ?? ((text) => process.stderr.write(text)),
    env: customIo?.env ?? process.env,
  };

  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n\n${helpText()}`);
    return 1;
  }

  if (args.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (args.help || !args.command) {
    io.stdout(helpText());
    return 0;
  }

  try {
    if (args.command === "init") {
      return await runInit(args, io);
    }
    if (args.command === "doctor") {
      return await runDoctor(args, io);
    }
    if (args.command === "experiment") {
      if (args.subcommand === "run") {
        return await runExperimentRun(args, io);
      }
      if (args.subcommand === "multiplex") {
        return await runExperimentMultiplex(args, io);
      }
      if (args.subcommand === "validate") {
        return await runExperimentValidate(args, io);
      }
      io.stderr(`Unknown experiment subcommand: ${args.subcommand ?? "(missing)"}\n\n${helpText()}`);
      return 1;
    }
    io.stderr(`Unknown command: ${args.command}\n\n${helpText()}`);
    return 1;
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function resolveRealPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolveRealPath(process.argv[1]) === resolveRealPath(fileURLToPath(import.meta.url));

if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
