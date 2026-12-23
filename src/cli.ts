#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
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

const API_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ValueFlagField =
  | "baseUrl"
  | "apiKey"
  | "apiKeyEnv"
  | "configPath"
  | "specPath"
  | "outDir"
  | "receiptPath"
  | "eventsPath";

const VALUE_FLAG_ENTRIES: ReadonlyArray<readonly [string, ValueFlagField]> = [
  ["--base-url", "baseUrl"],
  ["--api-key", "apiKey"],
  ["--api-key-env", "apiKeyEnv"],
  ["--config", "configPath"],
  ["--spec", "specPath"],
  ["--out-dir", "outDir"],
  ["--receipt", "receiptPath"],
  ["--events", "eventsPath"],
];

const VALUE_FLAGS = new Map<string, ValueFlagField>(VALUE_FLAG_ENTRIES);

const ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  init: new Set([
    "--base-url",
    "--api-key-env",
    "--experimental-auto-batch-tps",
    "--config",
    "--global",
    "--dry-run",
  ]),
  doctor: new Set(["--base-url", "--api-key", "--api-key-env"]),
  "experiment run": new Set([
    "--config",
    "--out-dir",
    "--base-url",
    "--api-key",
    "--api-key-env",
  ]),
  "experiment multiplex": new Set([
    "--spec",
    "--out-dir",
    "--base-url",
    "--api-key-env",
  ]),
  "experiment validate": new Set(["--receipt", "--events"]),
};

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
  providedFlags: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    experimentalAutoBatchTps: false,
    global: false,
    dryRun: false,
    help: false,
    version: false,
    providedFlags: new Set<string>(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--version" || arg === "-v") {
      out.version = true;
    } else if (arg === "--global" || arg === "-g") {
      out.global = true;
      out.providedFlags.add("--global");
    } else if (arg === "--dry-run") {
      out.dryRun = true;
      out.providedFlags.add("--dry-run");
    } else if (arg === "--experimental-auto-batch-tps") {
      out.experimentalAutoBatchTps = true;
      out.providedFlags.add("--experimental-auto-batch-tps");
    } else if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      const next = argv[i + 1];
      if (next.startsWith("-")) {
        throw new Error(
          `Missing value for ${arg}: got flag "${next}" instead of a value (use ${arg}=<value> if the value starts with "-").`,
        );
      }
      const field = VALUE_FLAGS.get(arg)!;
      out[field] = next;
      out.providedFlags.add(arg);
      i += 1;
    } else {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const field = VALUE_FLAGS.get(flag);
        if (field) {
          out[field] = arg.slice(eqIdx + 1);
          out.providedFlags.add(flag);
          continue;
        }
      }
      if (!arg.startsWith("-") && !out.command) {
        out.command = arg;
      } else if (!arg.startsWith("-") && out.command === "experiment" && !out.subcommand) {
        out.subcommand = arg;
      } else {
        throw new Error(`Unknown argument: ${arg}`);
      }
    }
  }
  for (const [flag, field] of VALUE_FLAG_ENTRIES) {
    const value = out[field];
    if (value !== undefined && value.trim() === "") {
      throw new Error(`Empty value for ${flag}: expected a non-empty value.`);
    }
  }
  return out;
}

function warnInapplicableFlags(commandKey: string, args: ParsedArgs, io: CliIo): void {
  const allowed = ALLOWED_FLAGS[commandKey];
  if (!allowed) return;
  for (const flag of args.providedFlags) {
    if (!allowed.has(flag)) {
      io.stderr(`Warning: ${flag} is not applicable to "${commandKey}" and will be ignored.\n`);
    }
  }
}

function validateBaseUrl(rawUrl: string, source = "--base-url"): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${source} "${rawUrl}": expected a valid http:// or https:// URL.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(`Invalid ${source} "${rawUrl}": protocol must be http: or https:.`);
  }
  return trimmed.replace(/\/+$/, "");
}

function validateApiKeyEnv(rawEnvName: string): string {
  if (!API_KEY_ENV_PATTERN.test(rawEnvName)) {
    throw new Error(
      `Invalid --api-key-env "${rawEnvName}": expected an environment variable name matching /^[A-Za-z_][A-Za-z0-9_]*$/.`,
    );
  }
  return rawEnvName;
}

function helpText(): string {
  return [
    "opencode-cheepinfra — opencode v2 plugin setup for cheepinfra parallel inference",
    "",
    "usage:",
    "  opencode-cheepinfra init [--base-url <url>] [--api-key-env <ENV>] [--experimental-auto-batch-tps] [--config <path> | --global] [--dry-run]",
    "  opencode-cheepinfra doctor [--base-url <url>] [--api-key <key>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment run --config <path> [--out-dir <dir>] [--base-url <url>] [--api-key <key>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment multiplex --spec <file> [--out-dir <dir>] [--base-url <url>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment validate --receipt <path> [--events <path>]",
    "  opencode-cheepinfra <command> --help",
    "  opencode-cheepinfra --help | --version",
    "",
    "defaults:",
    `  --base-url     ${DEFAULT_BASE_URL}`,
    `  --api-key-env  ${DEFAULT_API_KEY_ENV}`,
    "  --config       ./opencode.json (--global probes existing config or defaults to ~/.config/opencode/opencode.json)",
    "  --experimental-auto-batch-tps  Enable experimental Auto-TPS / tasks-per-hour batch shaping",
    "",
  ].join("\n");
}

function initHelpText(): string {
  return [
    "opencode-cheepinfra init — configure opencode.json for cheepinfra",
    "",
    "usage:",
    "  opencode-cheepinfra init [--base-url <url>] [--api-key-env <ENV>] [--experimental-auto-batch-tps] [--config <path> | --global] [--dry-run]",
    "",
    "options:",
    `  --base-url <url>               cheepinfra API base URL (default: ${DEFAULT_BASE_URL})`,
    `  --api-key-env <ENV>            Environment variable holding the API key (default: ${DEFAULT_API_KEY_ENV})`,
    "  --experimental-auto-batch-tps  Enable experimental Auto-TPS / tasks-per-hour batch shaping",
    "  --config <path>                Path to opencode.json to create or update (default: ./opencode.json)",
    "  --global, -g                   Target user global opencode.json (XDG_CONFIG_HOME on POSIX; probes ~/.config/opencode/opencode.json then %APPDATA%\\opencode\\opencode.json on Windows)",
    "  --dry-run                      Preview resulting JSON without writing to disk",
    "  --help, -h                     Show this help message",
    "",
  ].join("\n");
}

function doctorHelpText(): string {
  return [
    "opencode-cheepinfra doctor — verify connectivity and model discovery against cheepinfra",
    "",
    "usage:",
    "  opencode-cheepinfra doctor [--base-url <url>] [--api-key <key>] [--api-key-env <ENV>]",
    "",
    "options:",
    `  --base-url <url>     cheepinfra API base URL (default: CHEEPINFRA_BASE_URL or ${DEFAULT_BASE_URL})`,
    "  --api-key <key>      API key override (takes precedence over --api-key-env)",
    `  --api-key-env <ENV>  Environment variable holding the API key (default: ${DEFAULT_API_KEY_ENV})`,
    "  --help, -h           Show this help message",
    "",
  ].join("\n");
}

function experimentHelpText(): string {
  return [
    "opencode-cheepinfra experiment — run and validate headless cheepinfra experiments",
    "",
    "usage:",
    "  opencode-cheepinfra experiment run --config <path> [--out-dir <dir>] [--base-url <url>] [--api-key <key>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment multiplex --spec <file> [--out-dir <dir>] [--base-url <url>] [--api-key-env <ENV>]",
    "  opencode-cheepinfra experiment validate --receipt <path> [--events <path>]",
    "",
    "subcommands:",
    "  run        Execute a headless experiment config JSON",
    "  multiplex  Execute an equal-capacity multi-tenant cohort spec JSON",
    "  validate   Validate a research receipt JSON and optional events JSONL file",
    "",
    "Run `opencode-cheepinfra experiment <subcommand> --help` for subcommand details.",
    "",
  ].join("\n");
}

function experimentRunHelpText(): string {
  return [
    "opencode-cheepinfra experiment run — execute a headless experiment spec",
    "",
    "usage:",
    "  opencode-cheepinfra experiment run --config <path> [--out-dir <dir>] [--base-url <url>] [--api-key <key>] [--api-key-env <ENV>]",
    "",
    "options:",
    "  --config <path>      Path to headless experiment config JSON (required)",
    "  --out-dir <dir>      Directory to export config, events JSONL, and receipt JSON",
    `  --base-url <url>     cheepinfra API base URL (default: CHEEPINFRA_BASE_URL or ${DEFAULT_BASE_URL})`,
    "  --api-key <key>      API key override (takes precedence over --api-key-env)",
    `  --api-key-env <ENV>  Environment variable holding the API key (default: ${DEFAULT_API_KEY_ENV})`,
    "  --help, -h           Show this help message",
    "",
  ].join("\n");
}

function experimentMultiplexHelpText(): string {
  return [
    "opencode-cheepinfra experiment multiplex — execute an equal-capacity multiplex cohort spec",
    "",
    "usage:",
    "  opencode-cheepinfra experiment multiplex --spec <file> [--out-dir <dir>] [--base-url <url>] [--api-key-env <ENV>]",
    "",
    "options:",
    "  --spec <file>        Path to multiplex experiment spec JSON (required)",
    "  --out-dir <dir>      Directory to export cohort manifest and per-customer artifacts",
    `  --base-url <url>     cheepinfra API base URL override (default: spec baseConfig or ${DEFAULT_BASE_URL})`,
    `  --api-key-env <ENV>  Environment variable holding the API key (default: spec apiKeyEnv or ${DEFAULT_API_KEY_ENV})`,
    "  --help, -h           Show this help message",
    "",
  ].join("\n");
}

function experimentValidateHelpText(): string {
  return [
    "opencode-cheepinfra experiment validate — validate a receipt JSON and optional events JSONL",
    "",
    "usage:",
    "  opencode-cheepinfra experiment validate --receipt <path> [--events <path>]",
    "",
    "options:",
    "  --receipt <path>  Path to research receipt JSON file (required)",
    "  --events <path>   Optional path to research events JSONL file",
    "  --help, -h        Show this help message",
    "",
    "Outputs a JSON object { valid, eventLinesChecked, errors } to stdout.",
    "",
  ].join("\n");
}

function resolveHelpText(args: ParsedArgs): string {
  if (args.command === "init") return initHelpText();
  if (args.command === "doctor") return doctorHelpText();
  if (args.command === "experiment") {
    if (args.subcommand === "run") return experimentRunHelpText();
    if (args.subcommand === "multiplex") return experimentMultiplexHelpText();
    if (args.subcommand === "validate") return experimentValidateHelpText();
    return experimentHelpText();
  }
  return helpText();
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expectOptionalPlainObject(
  value: unknown,
  sectionName: string,
  targetPath: string,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw new Error(
      `Existing config at ${targetPath} has invalid "${sectionName}" section: expected a JSON object.`,
    );
  }
  return { ...value };
}

function expectOptionalArray(
  value: unknown,
  sectionName: string,
  targetPath: string,
): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      `Existing config at ${targetPath} has invalid "${sectionName}" section: expected a JSON array.`,
    );
  }
  return [...value];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveGlobalConfigPath(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (platform === "win32") {
    const homeDir = env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
    const homeConfig = path.join(homeDir, ".config", "opencode", "opencode.json");
    const appDataDir = env.APPDATA?.trim();
    const appDataConfig = appDataDir
      ? path.join(appDataDir, "opencode", "opencode.json")
      : undefined;
    if (await fileExists(homeConfig)) {
      return homeConfig;
    }
    if (appDataConfig && (await fileExists(appDataConfig))) {
      return appDataConfig;
    }
    return homeConfig;
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const homeDir = env.HOME?.trim() || os.homedir();
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, "opencode", "opencode.json");
  }
  return path.join(homeDir, ".config", "opencode", "opencode.json");
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

const MANAGED_PLUGIN_OPTION_KEYS = [
  "baseUrl",
  "apiKeyEnv",
  "experimentalAutoBatchTps",
] as const;

function mergePluginEntry(
  plugins: unknown[],
  options?: { baseUrl?: string; apiKeyEnv?: string; experimentalAutoBatchTps?: boolean },
): unknown[] {
  const list = [...plugins];
  const desiredOptions: Record<string, unknown> = {
    ...(options?.baseUrl && options.baseUrl !== DEFAULT_BASE_URL
      ? { baseUrl: options.baseUrl }
      : {}),
    ...(options?.apiKeyEnv && options.apiKeyEnv !== DEFAULT_API_KEY_ENV
      ? { apiKeyEnv: options.apiKeyEnv }
      : {}),
    ...(options?.experimentalAutoBatchTps ? { experimentalAutoBatchTps: true } : {}),
  };

  const existingIdx = list.findIndex((item) => {
    if (typeof item === "string") return item === PLUGIN_PACKAGE;
    if (item && typeof item === "object") {
      return (item as Record<string, unknown>).package === PLUGIN_PACKAGE;
    }
    return false;
  });

  if (existingIdx >= 0) {
    const prev = list[existingIdx];
    const prevObj = isPlainObject(prev) ? prev : undefined;
    const prevOpts = prevObj && isPlainObject(prevObj.options) ? prevObj.options : undefined;
    const mergedOptions: Record<string, unknown> = prevOpts ? { ...prevOpts } : {};
    for (const key of MANAGED_PLUGIN_OPTION_KEYS) {
      delete mergedOptions[key];
    }
    Object.assign(mergedOptions, desiredOptions);

    if (Object.keys(mergedOptions).length > 0) {
      list[existingIdx] = {
        ...(prevObj ?? {}),
        package: PLUGIN_PACKAGE,
        options: mergedOptions,
      };
    } else if (prevObj) {
      const rest: Record<string, unknown> = { ...prevObj };
      delete rest.options;
      const otherKeys = Object.keys(rest).filter((k) => k !== "package");
      list[existingIdx] = otherKeys.length > 0 ? { ...rest, package: PLUGIN_PACKAGE } : PLUGIN_PACKAGE;
    } else {
      list[existingIdx] = PLUGIN_PACKAGE;
    }
  } else {
    const desiredEntry =
      Object.keys(desiredOptions).length > 0
        ? {
            package: PLUGIN_PACKAGE,
            options: desiredOptions,
          }
        : PLUGIN_PACKAGE;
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
      return JSON.parse(stripBom(raw)) as T;
    } catch (err) {
      throw new Error(
        `${command} could not parse ${flag} ${filePath} as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();
}

async function runInit(args: ParsedArgs, io: CliIo): Promise<number> {
  warnInapplicableFlags("init", args, io);
  if (args.configPath && args.global) {
    io.stderr(
      `Warning: --config and --global were both specified; using --config (${path.resolve(args.configPath)}) and ignoring --global.\n`,
    );
  }

  const baseUrlSource = args.baseUrl !== undefined ? "--base-url" : "CHEEPINFRA_BASE_URL";
  const baseUrlRaw = args.baseUrl ?? io.env.CHEEPINFRA_BASE_URL ?? DEFAULT_BASE_URL;
  const baseUrl = validateBaseUrl(baseUrlRaw, baseUrlSource);
  const apiKeyEnv =
    args.apiKeyEnv !== undefined ? validateApiKeyEnv(args.apiKeyEnv) : DEFAULT_API_KEY_ENV;

  const targetPath = args.configPath
    ? path.resolve(args.configPath)
    : args.global
      ? await resolveGlobalConfigPath(io.env)
      : path.resolve("opencode.json");

  let existing: Record<string, unknown> = {};
  let existed = false;
  let rawExisting: string | undefined;
  try {
    rawExisting = await readFile(targetPath, "utf8");
    existed = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw new Error(
        `Could not read existing config at ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (rawExisting !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(rawExisting)) as unknown;
    } catch (err) {
      throw new Error(
        `Existing config at ${targetPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Existing config at ${targetPath} must be a JSON object.`);
    }
    existing = parsed;
  }

  if (existing.plugin !== undefined) {
    expectOptionalArray(existing.plugin, "plugin", targetPath);
  }
  if (existing.provider !== undefined) {
    expectOptionalPlainObject(existing.provider, "provider", targetPath);
  }
  if (existing.agent !== undefined) {
    expectOptionalPlainObject(existing.agent, "agent", targetPath);
  }

  const existingPlugins = expectOptionalArray(existing.plugins, "plugins", targetPath);
  const nextPlugins = mergePluginEntry(existingPlugins, {
    baseUrl,
    apiKeyEnv,
    experimentalAutoBatchTps: args.experimentalAutoBatchTps,
  });

  const prevProviders = expectOptionalPlainObject(existing.providers, "providers", targetPath);
  const prevCheep = expectOptionalPlainObject(
    prevProviders.cheepinfra,
    "providers.cheepinfra",
    targetPath,
  );
  const prevSettings = expectOptionalPlainObject(
    prevCheep.settings,
    "providers.cheepinfra.settings",
    targetPath,
  );
  const prevHeaders = expectOptionalPlainObject(
    prevCheep.headers,
    "providers.cheepinfra.headers",
    targetPath,
  );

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

  const prevAgents = expectOptionalPlainObject(existing.agents, "agents", targetPath);
  const prevCheepAgent = expectOptionalPlainObject(
    prevAgents.cheepinfra,
    "agents.cheepinfra",
    targetPath,
  );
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

  const prevExperimental = expectOptionalPlainObject(
    existing.experimental,
    "experimental",
    targetPath,
  );
  if (
    prevExperimental.subagent_depth !== undefined &&
    (typeof prevExperimental.subagent_depth !== "number" ||
      !Number.isFinite(prevExperimental.subagent_depth))
  ) {
    throw new Error(
      `Existing config at ${targetPath} has invalid "experimental.subagent_depth": expected a finite number.`,
    );
  }
  const existingDepth =
    typeof prevExperimental.subagent_depth === "number"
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

  const doctorCmd = [
    "opencode-cheepinfra doctor",
    ...(baseUrl !== DEFAULT_BASE_URL ? [`--base-url ${baseUrl}`] : []),
    ...(apiKeyEnv !== DEFAULT_API_KEY_ENV ? [`--api-key-env ${apiKeyEnv}`] : []),
  ].join(" ");

  if (args.dryRun) {
    io.stdout(`# dry-run: would ${existed ? "update" : "create"} ${targetPath}\n${serialized}`);
    io.stdout(
      `Next: re-run without --dry-run to write ${targetPath}, then run \`${doctorCmd}\` to verify connectivity.\n`,
    );
    return 0;
  }

  await writeFileAtomic(targetPath, serialized);
  io.stdout(`${existed ? "Updated" : "Created"} ${targetPath} for cheepinfra (${baseUrl}).\n`);
  const nextGuidance = io.env[apiKeyEnv]
    ? `${apiKeyEnv} is set; run \`${doctorCmd}\` to verify connectivity.`
    : `set ${apiKeyEnv} in your environment, then run \`${doctorCmd}\` to verify connectivity.`;
  io.stdout(`Next: ${nextGuidance}\n`);
  return 0;
}

async function runDoctor(args: ParsedArgs, io: CliIo): Promise<number> {
  warnInapplicableFlags("doctor", args, io);
  const apiKeyEnv =
    args.apiKeyEnv !== undefined ? validateApiKeyEnv(args.apiKeyEnv) : DEFAULT_API_KEY_ENV;
  const validatedBaseUrl =
    args.baseUrl !== undefined ? validateBaseUrl(args.baseUrl, "--base-url") : undefined;

  const cfg = resolveConfig(
    {
      ...(validatedBaseUrl ? { baseUrl: validatedBaseUrl } : {}),
      ...(args.apiKey ? { apiKey: args.apiKey } : {}),
      apiKeyEnv,
    },
    io.env,
  );

  io.stderr(`Checking cheepinfra endpoint ${cfg.baseUrl}...\n`);

  try {
    validateBaseUrl(cfg.baseUrl, validatedBaseUrl ? "--base-url" : "CHEEPINFRA_BASE_URL");
    const client = new CheepInfraClient(cfg);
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
    io.stderr(`cheepinfra doctor: failed (${cfg.baseUrl}): ${msg}\n`);
    io.stderr("Troubleshooting checklist:\n");
    io.stderr(
      cfg.apiKey
        ? `  - Verify the API key in ${cfg.apiKeyEnv} (or --api-key) is valid and active.\n`
        : `  - Set ${cfg.apiKeyEnv} in your environment or pass --api-key <key> (currently unset).\n`,
    );
    io.stderr(
      `  - Verify --base-url (${cfg.baseUrl}) is reachable and points to a valid cheepinfra /v1 endpoint (or set CHEEPINFRA_BASE_URL).\n`,
    );
    io.stderr(
      `  - Check network connectivity, proxy/TLS settings, and that GET ${cfg.baseUrl}/models responds.\n`,
    );
    return 1;
  }
}

async function runExperimentRun(args: ParsedArgs, io: CliIo): Promise<number> {
  warnInapplicableFlags("experiment run", args, io);
  const apiKeyEnv =
    args.apiKeyEnv !== undefined ? validateApiKeyEnv(args.apiKeyEnv) : DEFAULT_API_KEY_ENV;
  const validatedBaseUrl =
    args.baseUrl !== undefined ? validateBaseUrl(args.baseUrl, "--base-url") : undefined;

  if (!args.configPath) {
    io.stderr("Error: experiment run requires --config <path>\n");
    return 1;
  }
  const spec = await readJsonFile<HeadlessExperimentSpec>(
    "experiment run",
    "--config",
    path.resolve(args.configPath),
  );
  if (
    !spec ||
    typeof spec !== "object" ||
    !spec.experiment ||
    typeof spec.experiment !== "object" ||
    Array.isArray(spec.experiment)
  ) {
    io.stderr("Error: experiment config JSON must contain an `experiment` object.\n");
    return 1;
  }
  const cfg = resolveConfig(
    {
      ...(validatedBaseUrl ? { baseUrl: validatedBaseUrl } : {}),
      ...(args.apiKey ? { apiKey: args.apiKey } : {}),
      apiKeyEnv,
    },
    io.env,
  );
  validateBaseUrl(cfg.baseUrl, validatedBaseUrl ? "--base-url" : "CHEEPINFRA_BASE_URL");

  const runner = createHeadlessExperimentRunner({
    config: cfg,
    pluginVersion: VERSION,
  });
  const output = await runner.run(spec);
  let exported: { configPath: string; eventsPath: string; receiptPath: string } | undefined;
  let exportError: string | undefined;
  if (args.outDir) {
    try {
      exported = await runner.exportResults(output, args.outDir);
    } catch (err) {
      exportError = err instanceof Error ? err.message : String(err);
      io.stderr(`Warning: failed to export results to ${args.outDir}: ${exportError}\n`);
    }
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
        ...(exportError ? { exportError } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return exportError || output.failedCount > 0 || output.verification?.passed === false ? 1 : 0;
}

async function runExperimentMultiplex(args: ParsedArgs, io: CliIo): Promise<number> {
  warnInapplicableFlags("experiment multiplex", args, io);
  const validatedApiKeyEnv =
    args.apiKeyEnv !== undefined ? validateApiKeyEnv(args.apiKeyEnv) : undefined;
  const validatedBaseUrl =
    args.baseUrl !== undefined ? validateBaseUrl(args.baseUrl, "--base-url") : undefined;

  if (!args.specPath) {
    io.stderr("Error: experiment multiplex requires --spec <file>\n");
    return 1;
  }
  const spec = await readJsonFile<MultiplexExperimentSpec>(
    "experiment multiplex",
    "--spec",
    path.resolve(args.specPath),
  );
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
    ...(validatedBaseUrl ? { baseUrl: validatedBaseUrl } : {}),
    ...(validatedApiKeyEnv ? { apiKeyEnv: validatedApiKeyEnv } : {}),
  };
  if (typeof baseConfig.baseUrl === "string") {
    baseConfig.baseUrl = validateBaseUrl(
      baseConfig.baseUrl,
      validatedBaseUrl ? "--base-url" : "baseConfig.baseUrl",
    );
  } else if (io.env.CHEEPINFRA_BASE_URL) {
    validateBaseUrl(io.env.CHEEPINFRA_BASE_URL, "CHEEPINFRA_BASE_URL");
  }
  const output = await runEqualCapacityMultiplex({
    ...spec,
    ...(validatedApiKeyEnv ? { apiKeyEnv: validatedApiKeyEnv } : {}),
    baseConfig,
    env: io.env,
    pluginVersion: VERSION,
  });
  let exported: Awaited<ReturnType<typeof exportMultiplexResults>> | undefined;
  let exportError: string | undefined;
  if (args.outDir) {
    try {
      exported = await exportMultiplexResults(output, args.outDir);
    } catch (err) {
      exportError = err instanceof Error ? err.message : String(err);
      io.stderr(`Warning: failed to export multiplex results to ${args.outDir}: ${exportError}\n`);
    }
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
        ...(exportError ? { exportError } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return exportError || output.customers.some((c) => c.failedCount > 0) ? 1 : 0;
}

async function runExperimentValidate(args: ParsedArgs, io: CliIo): Promise<number> {
  warnInapplicableFlags("experiment validate", args, io);
  if (!args.receiptPath) {
    io.stderr("Error: experiment validate requires --receipt <path>\n");
    return 1;
  }
  const errors: string[] = [];
  let receiptObj: unknown;
  let receiptLoaded = false;
  try {
    receiptObj = await readJsonFile<unknown>(
      "experiment validate",
      "--receipt",
      path.resolve(args.receiptPath),
    );
    receiptLoaded = true;
  } catch (err) {
    errors.push(`receipt: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (receiptLoaded) {
    const receiptCheck = validateResearchReceipt(receiptObj);
    if (!receiptCheck.valid) {
      errors.push(...receiptCheck.errors.map((e) => `receipt: ${e}`));
    }
  }

  let eventLinesChecked = 0;
  if (args.eventsPath) {
    const resolvedEventsPath = path.resolve(args.eventsPath);
    let eventsRaw: string | undefined;
    try {
      eventsRaw = await readFile(resolvedEventsPath, "utf8");
    } catch (err) {
      errors.push(
        `events: experiment validate could not read --events ${resolvedEventsPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (eventsRaw !== undefined) {
      const rawLines = stripBom(eventsRaw).split(/\r?\n/);
      const receiptRec =
        receiptLoaded && isPlainObject(receiptObj)
          ? (receiptObj as Record<string, unknown>)
          : undefined;
      for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        if (line.trim().length === 0) continue;
        const lineNo = i + 1;
        eventLinesChecked += 1;
        const lineCheck = validateResearchEventLine(line);
        if (!lineCheck.valid) {
          errors.push(...lineCheck.errors.map((e) => `events[${lineNo}]: ${e}`));
        } else if (receiptRec) {
          const evt = JSON.parse(line) as {
            type?: string;
            experimentId?: string;
            data?: Record<string, unknown>;
          };
          if (
            evt.experimentId &&
            receiptRec.experimentId &&
            evt.experimentId !== receiptRec.experimentId
          ) {
            errors.push(
              `events[${lineNo}]: experimentId "${evt.experimentId}" does not match receipt "${String(receiptRec.experimentId)}"`,
            );
          }
          if (evt.type === "experiment.end" && evt.data?.observedTreatment !== undefined) {
            if (evt.data.observedTreatment !== receiptRec.observedTreatment) {
              errors.push(
                `events[${lineNo}]: experiment.end observedTreatment "${String(evt.data.observedTreatment)}" does not match receipt "${String(receiptRec.observedTreatment)}"`,
              );
            }
          }
        }
      }
    }
  }

  const valid = errors.length === 0;
  io.stdout(`${JSON.stringify({ valid, eventLinesChecked, errors }, null, 2)}\n`);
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
    io.stdout(resolveHelpText(args));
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
      io.stderr(
        `Unknown experiment subcommand: ${args.subcommand ?? "(missing)"}\n\n${experimentHelpText()}`,
      );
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
