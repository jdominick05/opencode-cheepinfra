import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeIsolatedCacheKey, createRunId, deduplicateTasks } from "./cache-key.js";
import { CheepInfraClient } from "./client.js";
import {
  applyExperimentControlsToConfig,
  createExperimentRunState,
  createExperimentSnapshot,
  type ExperimentConfigSnapshot,
  type ResearchExperimentConfig,
} from "./experiment.js";
import {
  runIndependentVerification,
  type VerificationCommandExecutor,
} from "./hierarchy.js";
import {
  ResearchTelemetryRecorder,
  type ResearchEvent,
  type ResearchExperimentReceipt,
} from "./research-telemetry.js";
import { TelemetryTracker } from "./telemetry.js";
import { SwarmTopologyTracker } from "./topology.js";
import {
  resolveConfig,
  type ChatToolDefinition,
  type CheepInfraPluginConfig,
  type SwarmTaskInput,
  type SwarmTaskResult,
  type SwarmToolExecutor,
  type SwarmVerificationReport,
  type SwarmWaveWorkerResult,
} from "./types.js";
import {
  PATCH_TOOL_NAMES,
  SHELL_TOOL_NAMES,
  WorkspaceIsolationManager,
  detectWorkingDirParam,
  rewriteToolArgsForWorktree,
  type WorkerPatch,
  type WorkerWorkspace,
  type WorkspaceIntegrationReport,
} from "./workspace-isolation.js";

export interface HeadlessExperimentBranch {
  id: string;
  title: string;
  sharedContext?: string;
  tasks: SwarmTaskInput[];
  tools?: ChatToolDefinition[];
  maxTurns?: number;
  model?: string;
  effort?: string;
  verificationCommands?: string[];
  verificationPrompt?: string;
}

export interface HeadlessExperimentSpec {
  experiment: ResearchExperimentConfig;
  model?: string;
  effort?: string;
  sharedContext?: string;
  tasks?: SwarmTaskInput[];
  tools?: ChatToolDefinition[];
  maxTurns?: number;
  toolTimeoutMs?: number;
  branches?: HeadlessExperimentBranch[];
  verification?: {
    commands?: string[];
    prompt?: string;
    model?: string;
  };
  worktreeIsolation?: {
    enabled: boolean;
    repoDir: string;
    worktreeRootDir?: string;
    applyToTarget?: boolean;
  };
  signal?: AbortSignal;
}

export interface HeadlessExperimentOutput {
  experimentId: string;
  configSnapshot: ExperimentConfigSnapshot;
  configHash: string;
  receipt: ResearchExperimentReceipt;
  events: ResearchEvent[];
  eventsJsonl: string;
  taskResults: Array<SwarmTaskResult | SwarmWaveWorkerResult>;
  verification?: SwarmVerificationReport;
  workspaceIntegration?: WorkspaceIntegrationReport;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
}

export interface HeadlessExperimentRunnerOptions {
  config?: Partial<CheepInfraPluginConfig>;
  fetchImpl?: typeof fetch;
  executeTool?: SwarmToolExecutor;
  executeVerificationCommand?: VerificationCommandExecutor;
  pluginVersion?: string;
}

/**
 * Harness-agnostic headless experiment runner for executing controlled
 * `single_agent`, `flat_swarm`, and `hierarchical_delegation` runs without
 * requiring desktop UI or host plugin runtime dependencies.
 */
export class HeadlessExperimentRunner {
  private readonly baseConfig: CheepInfraPluginConfig;
  private readonly fetchImpl?: typeof fetch;
  private readonly executeTool?: SwarmToolExecutor;
  private readonly executeVerificationCommand?: VerificationCommandExecutor;
  private readonly pluginVersion: string;
  private isRunning = false;
  readonly telemetry: TelemetryTracker;
  readonly topology: SwarmTopologyTracker;
  readonly researchTelemetry: ResearchTelemetryRecorder;
  readonly client: CheepInfraClient;

  constructor(opts: HeadlessExperimentRunnerOptions = {}) {
    this.baseConfig = resolveConfig(opts.config as Record<string, unknown>);
    this.fetchImpl = opts.fetchImpl;
    this.executeTool = opts.executeTool;
    this.executeVerificationCommand = opts.executeVerificationCommand;
    this.pluginVersion = opts.pluginVersion ?? "0.6.0";
    this.telemetry = new TelemetryTracker();
    this.topology = new SwarmTopologyTracker();
    this.client = new CheepInfraClient(this.baseConfig, this.telemetry, this.fetchImpl);
    this.researchTelemetry = new ResearchTelemetryRecorder({
      pluginVersion: this.pluginVersion,
      budgetSnapshotProvider: () => this.client.getConcurrencyBudget().snapshot(),
    });
    this.client.attachResearchTelemetry(this.researchTelemetry);
  }

  /**
   * Completely resets all runtime state (budget, caches, affinity, auto-batch,
   * topology, telemetry, and research event logs) for zero cross-run or
   * cross-tenant contamination.
   */
  reset(opts?: { keepModels?: boolean }): void {
    this.topology.reset();
    this.client.reset(opts);
    this.client.attachResearchTelemetry(this.researchTelemetry);
  }

  async run(spec: HeadlessExperimentSpec): Promise<HeadlessExperimentOutput> {
    if (this.isRunning) {
      throw new Error(
        "HeadlessExperimentRunner.run() does not support concurrent overlapping runs on the same instance; await the active run or construct separate runner instances.",
      );
    }
    this.isRunning = true;

    let runDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let onSpecAbort: (() => void) | undefined;
    let worktreeManager: WorkspaceIsolationManager | undefined;
    let runClient: CheepInfraClient | undefined;

    try {
      const snapshot = createExperimentSnapshot(spec.experiment);
      const effectiveConfig = applyExperimentControlsToConfig(this.baseConfig, snapshot);

      this.reset({ keepModels: true });
      runClient = new CheepInfraClient(effectiveConfig, this.telemetry, this.fetchImpl);
      const activeClient = runClient;
      const runRecorder = new ResearchTelemetryRecorder({
        experimentId: snapshot.experimentId,
        pluginVersion: this.pluginVersion,
        configSnapshot: snapshot,
        budgetSnapshotProvider: () => activeClient.getConcurrencyBudget().snapshot(),
      });
      activeClient.setExperimentSnapshot(snapshot);
      activeClient.attachResearchTelemetry(runRecorder);

      const runController = new AbortController();
      onSpecAbort = () => runController.abort(spec.signal?.reason);
      if (spec.signal) {
        if (spec.signal.aborted) {
          runController.abort(spec.signal.reason);
        } else {
          spec.signal.addEventListener("abort", onSpecAbort, { once: true });
        }
      }
      const runState = createExperimentRunState(snapshot, runController.signal);
      if (snapshot.config.deadlineMs && snapshot.config.deadlineMs > 0) {
        runDeadlineTimer = setTimeout(() => {
          if (!runController.signal.aborted) {
            runRecorder.recordFallback({
              kind: "experiment_deadline_exceeded",
              detail: `Experiment deadline of ${snapshot.config.deadlineMs}ms elapsed.`,
            });
            runController.abort(new DOMException("experiment_deadline_exceeded", "TimeoutError"));
          }
        }, snapshot.config.deadlineMs);
        runDeadlineTimer.unref?.();
      }

      const allocatedWorkspaces: WorkerWorkspace[] = [];
      const workspaceMapByWorkerId = new Map<string, string>();
      const repoDir = spec.worktreeIsolation?.repoDir;
      const wantsWorktreeIsolation =
        spec.worktreeIsolation?.enabled === true ||
        snapshot.config.toolPermissions === "edit_isolated";
      let targetModel = spec.model ?? snapshot.config.fixedModel;
      const discovered = await runClient.discoverModels({ signal: runController.signal }).catch(() => []);
      if (!targetModel) {
        targetModel = discovered.find((m) => m.status === "ready")?.id ?? discovered[0]?.id;
      }
      if (!targetModel) {
        throw new Error(
          `No model specified and no models discovered from ${effectiveConfig.baseUrl}.`,
        );
      }

      const totalSubmitted =
        spec.branches && spec.branches.length > 0
          ? spec.branches.reduce((acc, b) => acc + b.tasks.length, 0)
          : spec.tasks?.length ?? 0;

      if (totalSubmitted === 0) {
        throw new Error("Headless experiment requires at least one task or branch with tasks.");
      }

      if (wantsWorktreeIsolation) {
        if (!repoDir || !repoDir.trim()) {
          throw new Error(
            "Worktree isolation requires `worktreeIsolation.repoDir` pointing to a valid git repository (fail-closed).",
          );
        }
        worktreeManager = new WorkspaceIsolationManager({
          repoDir,
          worktreeRootDir: spec.worktreeIsolation?.worktreeRootDir,
        });
        // Fail closed before any modifying worker starts.
        await worktreeManager.verifyGitRepo();
      }

      runRecorder.startExperiment(snapshot, {
        requestedConcurrency:
          snapshot.config.fixedGlobalConcurrencyCap ??
          (snapshot.config.assignedTreatment === "single_agent" ? 1 : totalSubmitted),
      });

      const rootSessionId = `root_${createRunId()}`;
      this.topology.registerSession(rootSessionId);
      if (spec.sharedContext?.trim()) {
        this.topology.setSessionSharedContext(rootSessionId, spec.sharedContext.trim());
      }

      const wrapToolExecutor = (
        baseExec: SwarmToolExecutor,
        toolDefs: ChatToolDefinition[],
      ): SwarmToolExecutor => {
        if (!worktreeManager || !repoDir) return baseExec;
        const toolMetaByName = new Map<
          string,
          { isShellTool: boolean; isPatchTool: boolean; workingDirKey?: "workdir" | "cwd" }
        >();
        for (const def of toolDefs) {
          const name = def.function?.name?.trim().toLowerCase();
          if (!name) continue;
          const isShellTool = SHELL_TOOL_NAMES.has(name);
          const isPatchTool = PATCH_TOOL_NAMES.has(name);
          const workingDirKey = detectWorkingDirParam(def.function?.parameters);
          toolMetaByName.set(name, { isShellTool, isPatchTool, workingDirKey });
        }
        return async (ctx) => {
          const wtPath = ctx.worktreePath ?? workspaceMapByWorkerId.get(ctx.workerId);
          if (!wtPath) {
            throw new Error(
              `Missing isolated worktree mapping for worker "${ctx.workerId}" under active worktree isolation (fail-closed).`,
            );
          }
          const toolName = ctx.toolCall.function.name.trim().toLowerCase();
          const meta = toolMetaByName.get(toolName) ?? {
            isShellTool: SHELL_TOOL_NAMES.has(toolName),
            isPatchTool: PATCH_TOOL_NAMES.has(toolName),
          };
          if ((meta.isShellTool || meta.isPatchTool) && !meta.workingDirKey) {
            throw new Error(
              `Tool "${ctx.toolCall.function.name}" is refused under worktree isolation because its schema declares neither "workdir" nor "cwd" (fail-closed).`,
            );
          }
          const rewrittenArgs = rewriteToolArgsForWorktree(ctx.args, repoDir, wtPath, {
            ...(meta.workingDirKey ? { workingDirKey: meta.workingDirKey } : {}),
            isShellTool: meta.isShellTool,
            isPatchTool: meta.isPatchTool,
          });
          return baseExec({
            ...ctx,
            args: rewrittenArgs,
            worktreePath: wtPath,
          });
        };
      };

      const allocateWorkspaces = async (
        tasks: Array<{ id: string; title: string }>,
        indexOffset = 0,
      ): Promise<Map<string, string>> => {
        const localMap = new Map<string, string>();
        if (!worktreeManager) return localMap;
        for (let i = 0; i < tasks.length; i += 1) {
          const task = tasks[i];
          const ws = await worktreeManager.createWorkerWorkspace({
            workerId: task.id,
            taskIndex: indexOffset + i,
            taskTitle: task.title,
          });
          allocatedWorkspaces.push(ws);
          workspaceMapByWorkerId.set(task.id, ws.worktreePath);
          localMap.set(task.id, ws.worktreePath);
        }
        return localMap;
      };

      const taskResults: Array<SwarmTaskResult | SwarmWaveWorkerResult> = [];
      let verification: SwarmVerificationReport | undefined;
      let workspaceIntegration: WorkspaceIntegrationReport | undefined;
      const treatment = snapshot.config.assignedTreatment;

      if (treatment === "single_agent") {
        // Hard-enforce single-sequence sequential execution without delegation fan-out.
        const rawTasks =
          spec.tasks && spec.tasks.length > 0
            ? spec.tasks
            : (spec.branches ?? []).flatMap((b) => b.tasks);
        const tasks = deduplicateTasks(rawTasks);
        const limitCheck = this.topology.checkAndReserveHierarchyTasks(rootSessionId, tasks.length, {
          maxHierarchyDepth: effectiveConfig.maxHierarchyDepth,
          maxHierarchyTasks: effectiveConfig.maxHierarchyTasks,
        });
        if (!limitCheck.allowed) {
          throw new Error(limitCheck.reason ?? "Hierarchy task limit exceeded.");
        }

        runClient.getConcurrencyBudget().setMaxActiveSequences(1);
        const expCacheSharing = snapshot.config.cacheControls.cacheSharing;
        for (const task of tasks) {
          if (runController.signal.aborted || runState.budgetExceededReason) {
            taskResults.push({
              id: task.id,
              title: task.title,
              status: "cancelled",
              content: "",
              reasoning: "",
              error: runState.budgetExceededReason ?? "experiment_deadline_exceeded",
              ttftMs: null,
              durationMs: 0,
              promptTokens: 0,
              cachedTokens: 0,
              completionTokens: 0,
              tokPerSec: null,
            });
            continue;
          }
          const singleRes = await runClient.runParallelSwarm({
            model: targetModel,
            tasks: [task],
            sharedContext: spec.sharedContext,
            effort: spec.effort ?? snapshot.config.reasoningEffort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            role: "solo",
            hierarchyDepth: 0,
            runState,
            ...(expCacheSharing
              ? {}
              : {
                  cacheKey: computeIsolatedCacheKey({
                    experimentId: snapshot.experimentId,
                    runId: rootSessionId,
                    workerId: task.id,
                  }),
                }),
            signal: runController.signal,
          });
          taskResults.push(...singleRes.results);
        }
      } else if (
        treatment === "hierarchical_delegation" &&
        spec.branches &&
        spec.branches.length > 0
      ) {
        const inheritPrefix = snapshot.config.cacheControls.prefixInheritance;
        runRecorder.spawnAgent({
          agentId: rootSessionId,
          rootSessionId,
          depth: 0,
          role: "coordinator",
        });
        runRecorder.setAgentState(rootSessionId, "waiting_children");

        const totalBranchTasks = spec.branches.reduce((acc, b) => acc + b.tasks.length, 0);
        const rootCheck = this.topology.checkHierarchyLimits(rootSessionId, totalBranchTasks, {
          maxHierarchyDepth: effectiveConfig.maxHierarchyDepth,
          maxHierarchyTasks: effectiveConfig.maxHierarchyTasks,
        });
        if (!rootCheck.allowed) {
          throw new Error(rootCheck.reason ?? "Hierarchy task budget exceeded.");
        }

        let offset = 0;
        const branchOffsets = spec.branches.map((b) => {
          const cur = offset;
          offset += b.tasks.length;
          return cur;
        });

        const branchOutcomes = await Promise.all(
          spec.branches.map(async (branch, branchIdx) => {
            const branchSessionId = `${rootSessionId}_${branch.id || `b${branchIdx + 1}`}`;
            this.topology.registerSession(branchSessionId, { parentId: rootSessionId });
            const resolvedTasks = deduplicateTasks(branch.tasks);
            const branchLimit = this.topology.checkAndReserveHierarchyTasks(
              branchSessionId,
              resolvedTasks.length,
              {
                maxHierarchyDepth: effectiveConfig.maxHierarchyDepth,
                maxHierarchyTasks: effectiveConfig.maxHierarchyTasks,
              },
            );
            if (!branchLimit.allowed) {
              throw new Error(
                branchLimit.reason ?? `Branch "${branch.id}" exceeded hierarchy limits.`,
              );
            }
            // Genuine coordinator -> child branch delegation is depth 2.
            runRecorder.recordHierarchicalDelegationObserved();
            runRecorder.spawnAgent({
              agentId: branchSessionId,
              parentAgentId: rootSessionId,
              rootSessionId,
              depth: 1,
              role: "coordinator",
            });
            runRecorder.setAgentState(branchSessionId, "waiting_children");

            const inherited = this.topology.resolveInheritedSharedContext(
              branchSessionId,
              branch.sharedContext ?? spec.sharedContext,
              inheritPrefix,
            );
            const branchModel = branch.model ?? targetModel!;
            if (branch.tools && branch.tools.length > 0 && this.executeTool) {
              const branchWorkspaces = await allocateWorkspaces(
                resolvedTasks,
                branchOffsets[branchIdx],
              );
              const waveRes = await activeClient.runSwarmWaves({
                model: branchModel,
                tasks: resolvedTasks,
                tools: branch.tools,
                executeTool: wrapToolExecutor(this.executeTool, branch.tools),
                workerWorkspaces: branchWorkspaces,
                sharedContext: inherited.sharedContext,
                maxTurns: branch.maxTurns ?? spec.maxTurns,
                toolTimeoutMs: spec.toolTimeoutMs,
                effort: branch.effort ?? spec.effort ?? snapshot.config.reasoningEffort,
                maxTokens: snapshot.config.maxOutputTokens,
                temperature: snapshot.config.temperature,
                seed: snapshot.config.seed,
                sessionId: branchSessionId,
                swarmId: rootSessionId,
                hierarchyDepth: 2,
                runState,
                signal: runController.signal,
              });
              runRecorder.setAgentState(branchSessionId, "done");
              return waveRes.results;
            }
            const runRes = await activeClient.runParallelSwarm({
              model: branchModel,
              tasks: resolvedTasks,
              sharedContext: inherited.sharedContext,
              effort: branch.effort ?? spec.effort ?? snapshot.config.reasoningEffort,
              maxTokens: snapshot.config.maxOutputTokens,
              temperature: snapshot.config.temperature,
              seed: snapshot.config.seed,
              sessionId: branchSessionId,
              swarmId: rootSessionId,
              hierarchyDepth: 2,
              runState,
              signal: runController.signal,
            });
            runRecorder.setAgentState(branchSessionId, "done");
            return runRes.results;
          }),
        );

        for (const list of branchOutcomes) {
          taskResults.push(...list);
        }
        runRecorder.setAgentState(rootSessionId, "done");
      } else {
        // flat_swarm (or hierarchical_delegation without explicit sub-branches)
        const rawTasks =
          spec.tasks && spec.tasks.length > 0
            ? spec.tasks
            : (spec.branches ?? []).flatMap((b) => b.tasks);
        const tasks = deduplicateTasks(rawTasks);
        const limitCheck = this.topology.checkAndReserveHierarchyTasks(rootSessionId, tasks.length, {
          maxHierarchyDepth: effectiveConfig.maxHierarchyDepth,
          maxHierarchyTasks: effectiveConfig.maxHierarchyTasks,
        });
        if (!limitCheck.allowed) {
          throw new Error(limitCheck.reason ?? "Hierarchy task limit exceeded.");
        }

        if (spec.tools && spec.tools.length > 0 && this.executeTool) {
          const workerWorkspaces = await allocateWorkspaces(tasks, 0);
          const waveRes = await runClient.runSwarmWaves({
            model: targetModel,
            tasks,
            tools: spec.tools,
            executeTool: wrapToolExecutor(this.executeTool, spec.tools),
            workerWorkspaces,
            sharedContext: spec.sharedContext,
            maxTurns: spec.maxTurns,
            toolTimeoutMs: spec.toolTimeoutMs,
            effort: spec.effort ?? snapshot.config.reasoningEffort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            hierarchyDepth: 1,
            runState,
            signal: runController.signal,
          });
          taskResults.push(...waveRes.results);
        } else {
          const runRes = await runClient.runParallelSwarm({
            model: targetModel,
            tasks,
            sharedContext: spec.sharedContext,
            effort: spec.effort ?? snapshot.config.reasoningEffort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            hierarchyDepth: 1,
            runState,
            signal: runController.signal,
          });
          taskResults.push(...runRes.results);
        }
      }

      if (worktreeManager && allocatedWorkspaces.length > 0) {
        const capturedPatches: WorkerPatch[] = [];
        for (const ws of allocatedWorkspaces) {
          capturedPatches.push(await worktreeManager.captureWorkerPatch(ws));
        }
        workspaceIntegration = await worktreeManager.integratePatches(capturedPatches, {
          applyToTarget: spec.worktreeIsolation?.applyToTarget,
          expectedWorkerCount: allocatedWorkspaces.length,
        });
        runRecorder.recordWorkspaceIntegration(workspaceIntegration);
      }

      const shouldVerify =
        snapshot.config.requireVerification === true ||
        (spec.verification?.commands && spec.verification.commands.length > 0) ||
        Boolean(spec.verification?.prompt);
      if (shouldVerify) {
        const workerSummary = taskResults
          .map((r) => `[${r.status}] ${r.title} (${r.id}):\n${r.content.slice(0, 1200)}`)
          .join("\n\n");
        verification = await runIndependentVerification({
          client: runClient,
          model: spec.verification?.model ?? targetModel,
          sharedContext: spec.sharedContext,
          swarmId: rootSessionId,
          sessionId: rootSessionId,
          workerSummary,
          verificationCommands: spec.verification?.commands,
          verificationPrompt: spec.verification?.prompt,
          executeCommand: this.executeVerificationCommand,
          hierarchyDepth: treatment === "hierarchical_delegation" ? 2 : 1,
          runState,
          signal: runController.signal,
        });
        runRecorder.recordVerification(verification);
        this.telemetry.recordVerification(verification);
      }

      for (const notice of runClient.getUnsupportedControls()) {
        runRecorder.recordUnsupportedControl(notice);
      }
      runRecorder.endExperiment();

      const receipt = runRecorder.buildReceipt({
        budgetSnapshot: runClient.getConcurrencyBudget().snapshot(),
      });
      const events = runRecorder.getEvents();
      const eventsJsonl = runRecorder.toJsonl();

      const completedCount = taskResults.filter((r) => r.status === "ok").length;
      const failedCount = taskResults.filter(
        (r) => r.status === "error" || r.status === "max_turns",
      ).length;
      const cancelledCount = taskResults.filter((r) => r.status === "cancelled").length;

      return {
        experimentId: snapshot.experimentId,
        configSnapshot: snapshot,
        configHash: snapshot.configHash,
        receipt,
        events,
        eventsJsonl,
        taskResults,
        ...(verification ? { verification } : {}),
        ...(workspaceIntegration ? { workspaceIntegration } : {}),
        completedCount,
        failedCount,
        cancelledCount,
      };
    } finally {
      if (runDeadlineTimer !== undefined) {
        clearTimeout(runDeadlineTimer);
      }
      if (onSpecAbort) {
        spec.signal?.removeEventListener("abort", onSpecAbort);
      }
      if (worktreeManager) {
        await worktreeManager.cleanupAll().catch(() => undefined);
      }
      runClient?.detachResearchTelemetry();
      this.isRunning = false;
    }
  }

  async exportResults(
    output: HeadlessExperimentOutput,
    outDir: string,
    prefix?: string,
  ): Promise<{ configPath: string; eventsPath: string; receiptPath: string }> {
    const resolvedDir = path.resolve(outDir);
    await mkdir(resolvedDir, { recursive: true });
    const base = (prefix ?? output.experimentId).replace(/[^a-zA-Z0-9_-]/g, "_") || "experiment";
    const configPath = path.join(resolvedDir, `${base}-config.json`);
    const eventsPath = path.join(resolvedDir, `${base}-events.jsonl`);
    const receiptPath = path.join(resolvedDir, `${base}-receipt.json`);

    await writeFile(configPath, `${JSON.stringify(output.configSnapshot, null, 2)}\n`, "utf8");
    await writeFile(eventsPath, output.eventsJsonl, "utf8");
    await writeFile(receiptPath, `${JSON.stringify(output.receipt, null, 2)}\n`, "utf8");

    return { configPath, eventsPath, receiptPath };
  }
}

export function createHeadlessExperimentRunner(
  opts?: HeadlessExperimentRunnerOptions,
): HeadlessExperimentRunner {
  return new HeadlessExperimentRunner(opts);
}
