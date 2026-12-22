import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeIsolatedCacheKey, createRunId, deduplicateTasks } from "./cache-key.js";
import { CheepInfraClient } from "./client.js";
import {
  applyExperimentControlsToConfig,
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
  WorkspaceIsolationManager,
  type WorkerPatch,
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
    const snapshot = createExperimentSnapshot(spec.experiment);
    const effectiveConfig = applyExperimentControlsToConfig(this.baseConfig, snapshot);

    // Create a clean run-scoped client backed by the frozen effective config so
    // parallel or sequential experiments never leak mutable config across runs.
    this.reset({ keepModels: true });
    const runClient = new CheepInfraClient(effectiveConfig, this.telemetry, this.fetchImpl);
    const runRecorder = new ResearchTelemetryRecorder({
      experimentId: snapshot.experimentId,
      pluginVersion: this.pluginVersion,
      configSnapshot: snapshot,
      budgetSnapshotProvider: () => runClient.getConcurrencyBudget().snapshot(),
    });
    runClient.setExperimentSnapshot(snapshot);
    runClient.attachResearchTelemetry(runRecorder);

    // Seed discovered model metadata if caller already called discoverModels on this runner.
    let targetModel = spec.model ?? snapshot.config.fixedModel;
    const discovered = await runClient.discoverModels({ signal: spec.signal }).catch(() => []);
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

    const taskResults: Array<SwarmTaskResult | SwarmWaveWorkerResult> = [];
    let verification: SwarmVerificationReport | undefined;
    let workspaceIntegration: WorkspaceIntegrationReport | undefined;
    let worktreeManager: WorkspaceIsolationManager | undefined;
    const patches: WorkerPatch[] = [];

    try {
      if (spec.worktreeIsolation?.enabled) {
        worktreeManager = new WorkspaceIsolationManager({
          repoDir: spec.worktreeIsolation.repoDir,
          worktreeRootDir: spec.worktreeIsolation.worktreeRootDir,
        });
        await worktreeManager.verifyGitRepo();
      }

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
            ...(expCacheSharing
              ? {}
              : {
                  cacheKey: computeIsolatedCacheKey({
                    experimentId: snapshot.experimentId,
                    runId: rootSessionId,
                    workerId: task.id,
                  }),
                }),
            signal: spec.signal,
          });
          taskResults.push(...singleRes.results);
        }
        // Correct observed treatment back to single_agent since every task ran solo.
        runRecorder.recordHierarchyDepth(0);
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
              throw new Error(branchLimit.reason ?? `Branch "${branch.id}" exceeded hierarchy limits.`);
            }
            runRecorder.recordHierarchyDepth(branchLimit.spawnDepth);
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
              const waveRes = await runClient.runSwarmWaves({
                model: branchModel,
                tasks: resolvedTasks,
                tools: branch.tools,
                executeTool: this.executeTool,
                sharedContext: inherited.sharedContext,
                maxTurns: branch.maxTurns ?? spec.maxTurns,
                toolTimeoutMs: spec.toolTimeoutMs,
                effort: branch.effort ?? spec.effort ?? snapshot.config.reasoningEffort,
                maxTokens: snapshot.config.maxOutputTokens,
                temperature: snapshot.config.temperature,
                seed: snapshot.config.seed,
                sessionId: branchSessionId,
                swarmId: rootSessionId,
                signal: spec.signal,
              });
              runRecorder.setAgentState(branchSessionId, "done");
              return waveRes.results;
            }
            const runRes = await runClient.runParallelSwarm({
              model: branchModel,
              tasks: resolvedTasks,
              sharedContext: inherited.sharedContext,
              effort: branch.effort ?? spec.effort ?? snapshot.config.reasoningEffort,
              maxTokens: snapshot.config.maxOutputTokens,
              temperature: snapshot.config.temperature,
              seed: snapshot.config.seed,
              sessionId: branchSessionId,
              swarmId: rootSessionId,
              signal: spec.signal,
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
          const waveRes = await runClient.runSwarmWaves({
            model: targetModel,
            tasks,
            tools: spec.tools,
            executeTool: this.executeTool,
            sharedContext: spec.sharedContext,
            maxTurns: spec.maxTurns,
            toolTimeoutMs: spec.toolTimeoutMs,
            effort: spec.effort ?? snapshot.config.reasoningEffort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            signal: spec.signal,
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
            signal: spec.signal,
          });
          taskResults.push(...runRes.results);
        }
      }

      if (worktreeManager) {
        workspaceIntegration = await worktreeManager.integratePatches(patches, {
          applyToTarget: spec.worktreeIsolation?.applyToTarget,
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
          signal: spec.signal,
        });
        runRecorder.recordVerification(verification);
        this.telemetry.recordVerification(verification);
      }

      // Sync any client-level unsupported/fallback records into recorder
      for (const notice of runClient.getUnsupportedControls()) {
        runRecorder.recordUnsupportedControl(notice);
      }
      runRecorder.endExperiment();
    } finally {
      if (worktreeManager) {
        await worktreeManager.cleanupAll().catch(() => undefined);
      }
      runClient.detachResearchTelemetry();
    }

    const receipt = runRecorder.buildReceipt({
      budgetSnapshot: runClient.getConcurrencyBudget().snapshot(),
    });
    // Ensure single_agent runs report observedTreatment="single_agent" faithfully.
    if (snapshot.config.assignedTreatment === "single_agent") {
      receipt.observedTreatment = "single_agent";
    }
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
