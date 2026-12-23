import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { computeIsolatedCacheKey, createRunId, deduplicateTasks } from "./cache-key.js";
import { CheepInfraClient } from "./client.js";
import { runContextAcquisitionPipeline } from "./context-acquisition.js";
import {
  applyExperimentControlsToConfig,
  computeSubmittedWorkloadHash,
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
  type MultiplexCohortTags,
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
  buildDefaultReadOnlyPolicy,
  buildResearchGatherPlan,
  buildWorkerPoliciesFromTasks,
  type WorkerOwnershipPolicy,
} from "./worker-roles.js";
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
  lcpTokens?: number;
  pageSizeTokens?: number;
  slidingWindowTokens?: number;
  multiplexTags?: MultiplexCohortTags;
  researchTasks?: SwarmTaskInput[];
  researchTools?: ChatToolDefinition[];
  researchMaxTurns?: number;
  mainSystemPrompt?: string;
  mainImplTriggerPrompt?: string;
  srcFiles?: string[];
  checkDirtyFiles?: (workerId: string, worktreePath?: string) => Promise<string[]>;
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
    this.pluginVersion = opts.pluginVersion ?? "0.6.2";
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

      // Fail-closed compatibility check between orchestrationMode and assignedTreatment.
      const declaredMode = snapshot.config.orchestrationMode;
      const declaredTreatment = snapshot.config.assignedTreatment;
      if (declaredMode === "solo" && declaredTreatment !== "single_agent") {
        throw new Error(
          `Incompatible config: orchestrationMode="solo" requires assignedTreatment="single_agent" (received "${declaredTreatment}").`,
        );
      }
      if (
        declaredMode === "research_gather" ||
        declaredMode === "research_gather_prefill"
      ) {
        if (declaredTreatment === "single_agent") {
          throw new Error(
            `Incompatible config: orchestrationMode="${declaredMode}" cannot be combined with assignedTreatment="single_agent".`,
          );
        }
        if (spec.branches && spec.branches.length > 0) {
          throw new Error(
            `Incompatible config: orchestrationMode="${declaredMode}" rejects non-empty \`branches\` (submit exactly one task in \`tasks\`).`,
          );
        }
        if (!Array.isArray(spec.tasks) || spec.tasks.length !== 1) {
          throw new Error(
            `Incompatible config: orchestrationMode="${declaredMode}" requires spec.tasks.length === 1 (received ${Array.isArray(spec.tasks) ? spec.tasks.length : 0}).`,
          );
        }
      }
      if (declaredMode === "impl_swarm" && declaredTreatment === "single_agent") {
        throw new Error(
          `Incompatible config: orchestrationMode="impl_swarm" cannot be combined with assignedTreatment="single_agent".`,
        );
      }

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

      const submittedWorkloadHash = computeSubmittedWorkloadHash({
        sharedContext: spec.sharedContext,
        tasks: spec.tasks,
        branches: spec.branches,
      });

      runRecorder.startExperiment(snapshot, {
        requestedConcurrency:
          snapshot.config.fixedGlobalConcurrencyCap ??
          (snapshot.config.assignedTreatment === "single_agent" ? 1 : totalSubmitted),
        submittedWorkloadHash,
        multiplexTags: spec.multiplexTags ?? null,
        parentSuspensionMode: "headless_zero_lease",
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
        opts?: { integratePatches?: boolean },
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
          if (opts?.integratePatches !== false) {
            allocatedWorkspaces.push(ws);
          }
          workspaceMapByWorkerId.set(task.id, ws.worktreePath);
          localMap.set(task.id, ws.worktreePath);
        }
        return localMap;
      };

      const taskResults: Array<SwarmTaskResult | SwarmWaveWorkerResult> = [];
      let verification: SwarmVerificationReport | undefined;
      let workspaceIntegration: WorkspaceIntegrationReport | undefined;
      const treatment = snapshot.config.assignedTreatment;
      const orchestrationMode = snapshot.config.orchestrationMode;
      const effectiveLcpTokens = spec.lcpTokens ?? snapshot.config.lcpTokens;
      const effectivePageSizeTokens = spec.pageSizeTokens ?? snapshot.config.pageSizeTokens;
      const effectiveSlidingWindowTokens =
        spec.slidingWindowTokens ?? snapshot.config.slidingWindowTokens;
      const prefixOpts = {
        ...(effectiveLcpTokens !== undefined ? { lcpTokens: effectiveLcpTokens } : {}),
        ...(effectivePageSizeTokens !== undefined
          ? { pageSizeTokens: effectivePageSizeTokens }
          : {}),
        ...(effectiveSlidingWindowTokens !== undefined
          ? { slidingWindowTokens: effectiveSlidingWindowTokens }
          : {}),
      };
      const bridgedToolNames = [
        ...new Set([
          ...(spec.tools ?? []).map((t) => t.function.name),
          ...(spec.branches ?? []).flatMap((b) => (b.tools ?? []).map((t) => t.function.name)),
        ]),
      ].filter((name) => name && !/^cheepinfra_/i.test(name));
      const delegationStripped =
        treatment === "single_agent" || snapshot.config.delegationEnabled === false;
      runRecorder.recordPluginHookAudit({
        providerIdMatched: false,
        systemGuidanceInjected: false,
        registeredTools: bridgedToolNames,
        delegationToolsStripped: delegationStripped,
      });

      if (
        orchestrationMode === "research_gather" ||
        orchestrationMode === "research_gather_prefill"
      ) {
        const primaryTask = spec.tasks![0];
        const taskId = (primaryTask.id ?? "ctx").trim() || "ctx";
        const taskTitle = primaryTask.title ?? snapshot.experimentId;
        const taskPrompt =
          primaryTask.prompt ?? spec.sharedContext ?? `Complete task: ${taskTitle}`;
        const mainWorkerId = `${taskId}_main_impl`;
        const maxBriefChars = Math.max(
          128,
          Math.floor(snapshot.config.maxBriefChars ?? 4_000),
        );
        const researchWorkerCount = Math.max(
          2,
          Math.min(8, Math.floor(snapshot.config.researchGatherWorkers ?? 4)),
        );
        const researchPlan =
          spec.researchTasks && spec.researchTasks.length > 0
            ? (() => {
                const deduped = deduplicateTasks(spec.researchTasks);
                const policies = new Map<string, WorkerOwnershipPolicy>();
                for (const t of deduped) {
                  policies.set(
                    t.id,
                    buildDefaultReadOnlyPolicy(t.id, t.roleType ?? "research_read_only"),
                  );
                }
                return { tasks: deduped, policies };
              })()
            : buildResearchGatherPlan({
                taskId,
                taskTitle,
                taskPrompt,
                sharedContext: spec.sharedContext,
                srcFiles: spec.srcFiles,
                workerCount: researchWorkerCount,
                maxBriefChars,
              });

        const researchWorkerWorkspaces =
          worktreeManager && spec.researchTools && spec.researchTools.length > 0 && this.executeTool
            ? await allocateWorkspaces(
                researchPlan.tasks.map((t, i) => ({
                  id: (t.id ?? "").trim() || `r${i + 1}`,
                  title: t.title,
                })),
                0,
                { integratePatches: false },
              )
            : undefined;
        const mainWorkerWorkspaces =
          spec.tools && spec.tools.length > 0 && this.executeTool
            ? await allocateWorkspaces(
                [{ id: mainWorkerId, title: taskTitle }],
                researchPlan.tasks.length,
              )
            : new Map<string, string>();
        const wrappedResearchTool =
          spec.researchTools && spec.researchTools.length > 0 && this.executeTool
            ? wrapToolExecutor(this.executeTool, spec.researchTools)
            : undefined;
        const pipeRes = await runContextAcquisitionPipeline({
          client: runClient,
          model: targetModel,
          mode: orchestrationMode,
          taskId,
          taskTitle,
          taskPrompt,
          mainSystemPrompt: spec.mainSystemPrompt ?? spec.sharedContext,
          mainImplTriggerPrompt: spec.mainImplTriggerPrompt,
          sharedContext: spec.sharedContext,
          srcFiles: spec.srcFiles,
          researchWorkerCount: snapshot.config.researchGatherWorkers,
          researchTasks: [...researchPlan.tasks],
          researchPolicies: researchPlan.policies,
          researchTools: spec.researchTools,
          executeResearchTool: wrappedResearchTool,
          researchMaxTurns: spec.researchMaxTurns,
          researchWorkerWorkspaces,
          requireDirtyCheck: Boolean(worktreeManager),
          mainTools: spec.tools,
          executeMainTool:
            spec.tools && spec.tools.length > 0 && this.executeTool
              ? wrapToolExecutor(this.executeTool, spec.tools)
              : undefined,
          mainMaxTurns: spec.maxTurns,
          mainWorkerWorkspaces,
          toolTimeoutMs: spec.toolTimeoutMs,
          maxBriefChars: snapshot.config.maxBriefChars,
          gatherDeadlineMs: snapshot.config.gatherDeadlineMs,
          prefillMinNewTokens: snapshot.config.prefillMinNewTokens,
          effort: snapshot.config.reasoningEffort ?? spec.effort,
          maxTokens: snapshot.config.maxOutputTokens,
          temperature: snapshot.config.temperature,
          seed: snapshot.config.seed,
          sessionId: rootSessionId,
          rootSessionId,
          runState,
          researchTelemetry: runRecorder,
          checkDirtyFiles: spec.checkDirtyFiles,
          signal: runController.signal,
        });
        taskResults.push(...pipeRes.researchResults, pipeRes.mainResult);
      } else if (treatment === "single_agent" || orchestrationMode === "solo") {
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
        for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
          const task = tasks[taskIndex];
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
          const cacheKeyOpts = expCacheSharing
            ? {}
            : {
                cacheKey: computeIsolatedCacheKey({
                  experimentId: snapshot.experimentId,
                  runId: rootSessionId,
                  workerId: task.id,
                }),
              };
          if (spec.tools && spec.tools.length > 0 && this.executeTool) {
            const workerWorkspaces = await allocateWorkspaces([task], taskIndex);
            const waveRes = await runClient.runSwarmWaves({
              model: targetModel,
              tasks: [task],
              tools: spec.tools,
              executeTool: wrapToolExecutor(this.executeTool, spec.tools),
              workerWorkspaces,
              sharedContext: spec.sharedContext,
              maxTurns: spec.maxTurns,
              toolTimeoutMs: spec.toolTimeoutMs,
              effort: snapshot.config.reasoningEffort ?? spec.effort,
              maxTokens: snapshot.config.maxOutputTokens,
              temperature: snapshot.config.temperature,
              seed: snapshot.config.seed,
              sessionId: rootSessionId,
              parentAgentId: rootSessionId,
              rootSessionId,
              role: "solo",
              hierarchyDepth: 0,
              ...prefixOpts,
              runState,
              ...cacheKeyOpts,
              signal: runController.signal,
            });
            taskResults.push(...waveRes.results);
          } else {
            const singleRes = await runClient.runParallelSwarm({
              model: targetModel,
              tasks: [task],
              sharedContext: spec.sharedContext,
              effort: snapshot.config.reasoningEffort ?? spec.effort,
              maxTokens: snapshot.config.maxOutputTokens,
              temperature: snapshot.config.temperature,
              seed: snapshot.config.seed,
              sessionId: rootSessionId,
              parentAgentId: rootSessionId,
              rootSessionId,
              role: "solo",
              hierarchyDepth: 0,
              ...prefixOpts,
              runState,
              ...cacheKeyOpts,
              signal: runController.signal,
            });
            taskResults.push(...singleRes.results);
          }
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
              const branchHasOwnership = resolvedTasks.some(
                (t) =>
                  t.roleType !== undefined ||
                  (Array.isArray(t.allowedWriteFiles) && t.allowedWriteFiles.length > 0),
              );
              const branchPolicies =
                branchHasOwnership || snapshot.config.toolPermissions === "read_only"
                  ? buildWorkerPoliciesFromTasks(resolvedTasks, { readOnlyByDefault: true })
                  : undefined;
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
                ...(branchPolicies ? { workerPolicies: branchPolicies } : {}),
                singleImplementerOnly: snapshot.config.singleImplementerOnly,
                allowMultiImplementer:
                  orchestrationMode === "impl_swarm"
                    ? true
                    : snapshot.config.allowMultiImplementer,
                requireDirtyCheck: Boolean(worktreeManager),
                checkDirtyFiles: spec.checkDirtyFiles,
                sharedContext: inherited.sharedContext,
                maxTurns: branch.maxTurns ?? spec.maxTurns,
                toolTimeoutMs: spec.toolTimeoutMs,
                effort: snapshot.config.reasoningEffort ?? branch.effort ?? spec.effort,
                maxTokens: snapshot.config.maxOutputTokens,
                temperature: snapshot.config.temperature,
                seed: snapshot.config.seed,
                sessionId: branchSessionId,
                swarmId: rootSessionId,
                parentAgentId: branchSessionId,
                rootSessionId,
                hierarchyDepth: 2,
                ...prefixOpts,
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
              effort: snapshot.config.reasoningEffort ?? branch.effort ?? spec.effort,
              maxTokens: snapshot.config.maxOutputTokens,
              temperature: snapshot.config.temperature,
              seed: snapshot.config.seed,
              sessionId: branchSessionId,
              swarmId: rootSessionId,
              parentAgentId: branchSessionId,
              rootSessionId,
              hierarchyDepth: 2,
              ...prefixOpts,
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
          const hasOwnership = tasks.some(
            (t) =>
              t.roleType !== undefined ||
              (Array.isArray(t.allowedWriteFiles) && t.allowedWriteFiles.length > 0),
          );
          const workerPolicies =
            hasOwnership || snapshot.config.toolPermissions === "read_only"
              ? buildWorkerPoliciesFromTasks(tasks, { readOnlyByDefault: true })
              : undefined;
          const workerWorkspaces = await allocateWorkspaces(tasks, 0);
          const waveRes = await runClient.runSwarmWaves({
            model: targetModel,
            tasks,
            tools: spec.tools,
            executeTool: wrapToolExecutor(this.executeTool, spec.tools),
            workerWorkspaces,
            ...(workerPolicies ? { workerPolicies } : {}),
            singleImplementerOnly: snapshot.config.singleImplementerOnly,
            allowMultiImplementer:
              orchestrationMode === "impl_swarm"
                ? true
                : snapshot.config.allowMultiImplementer,
            requireDirtyCheck: Boolean(worktreeManager),
            checkDirtyFiles: spec.checkDirtyFiles,
            sharedContext: spec.sharedContext,
            maxTurns: spec.maxTurns,
            toolTimeoutMs: spec.toolTimeoutMs,
            effort: snapshot.config.reasoningEffort ?? spec.effort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            parentAgentId: rootSessionId,
            rootSessionId,
            hierarchyDepth: 1,
            ...prefixOpts,
            runState,
            signal: runController.signal,
          });
          taskResults.push(...waveRes.results);
        } else {
          const runRes = await runClient.runParallelSwarm({
            model: targetModel,
            tasks,
            sharedContext: spec.sharedContext,
            effort: snapshot.config.reasoningEffort ?? spec.effort,
            maxTokens: snapshot.config.maxOutputTokens,
            temperature: snapshot.config.temperature,
            seed: snapshot.config.seed,
            sessionId: rootSessionId,
            parentAgentId: rootSessionId,
            rootSessionId,
            hierarchyDepth: 1,
            ...prefixOpts,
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

export type EqualCapacityArm = "1x1" | "1x8" | "2x4" | "4x2" | "8x1";

const EQUAL_CAPACITY_ARMS: Readonly<
  Record<EqualCapacityArm, { customerCount: number; agentsPerCustomer: number }>
> = Object.freeze({
  "1x1": { customerCount: 1, agentsPerCustomer: 1 },
  "1x8": { customerCount: 1, agentsPerCustomer: 8 },
  "2x4": { customerCount: 2, agentsPerCustomer: 4 },
  "4x2": { customerCount: 4, agentsPerCustomer: 2 },
  "8x1": { customerCount: 8, agentsPerCustomer: 1 },
});

export function parseEqualCapacityArm(arm: string): {
  customerCount: number;
  agentsPerCustomer: number;
} {
  const normalized = (arm ?? "").trim().toLowerCase() as EqualCapacityArm;
  const spec = EQUAL_CAPACITY_ARMS[normalized];
  if (!spec) {
    throw new Error(
      `Invalid equalCapacityArm "${String(arm)}": expected one of ${Object.keys(EQUAL_CAPACITY_ARMS).join(", ")}.`,
    );
  }
  return { ...spec };
}

export interface MultiplexCustomerSpec {
  tenantId?: string;
  apiKeyEnv?: string;
  spec?: HeadlessExperimentSpec;
  experiment?: Partial<ResearchExperimentConfig>;
}

export interface MultiplexExperimentSpec {
  cohortId?: string;
  equalCapacityArm: EqualCapacityArm;
  baseSpec?: HeadlessExperimentSpec;
  customers?: MultiplexCustomerSpec[];
  baseConfig?: Partial<CheepInfraPluginConfig>;
  apiKeyEnv?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  executeTool?: SwarmToolExecutor;
  executeVerificationCommand?: VerificationCommandExecutor;
  pluginVersion?: string;
}

export interface MultiplexExperimentOutput {
  cohortId: string;
  equalCapacityArm: EqualCapacityArm;
  customerCount: number;
  agentsPerCustomer: number;
  customers: HeadlessExperimentOutput[];
  wallClockDurationMs: number;
}

/**
 * Executes an equal-capacity multi-customer experiment (`N = C × A`) across
 * `C` completely isolated `HeadlessExperimentRunner` instances running
 * concurrently, each pinned to `fixedGlobalConcurrencyCap: A` and
 * `adaptiveBatching: false` with distinct `tenantId`s and env-only API keys.
 */
export async function runEqualCapacityMultiplex(
  spec: MultiplexExperimentSpec,
): Promise<MultiplexExperimentOutput> {
  const { customerCount, agentsPerCustomer } = parseEqualCapacityArm(spec.equalCapacityArm);
  const cohortId =
    spec.cohortId && spec.cohortId.trim() ? spec.cohortId.trim() : `cohort_${createRunId()}`;

  if (spec.customers && spec.customers.length !== customerCount) {
    throw new Error(
      `equalCapacityArm "${spec.equalCapacityArm}" requires exactly ${customerCount} customer specs (received ${spec.customers.length}).`,
    );
  }
  const customerList: MultiplexCustomerSpec[] =
    spec.customers ?? Array.from({ length: customerCount }, () => ({}));

  const seenTenants = new Set<string>();
  const resolvedSpecs = customerList.map((customer, i) => {
    const baseSpec = customer.spec ?? spec.baseSpec;
    if (!baseSpec) {
      throw new Error(
        `Multiplex customer ${i + 1} is missing a run spec (provide customer.spec or baseSpec).`,
      );
    }
    if (!baseSpec.experiment || typeof baseSpec.experiment !== "object" || Array.isArray(baseSpec.experiment)) {
      throw new Error(
        `Multiplex customer ${i + 1} is missing a valid \`experiment\` object in its run spec.`,
      );
    }
    const tenantId = (customer.tenantId ?? `${cohortId}_c${i + 1}`).trim();
    if (!tenantId) {
      throw new Error(`Multiplex customer ${i + 1} resolved to an empty tenantId.`);
    }
    if (seenTenants.has(tenantId)) {
      throw new Error(
        `Duplicate tenantId "${tenantId}" detected in multiplex cohort "${cohortId}"; every customer must have a distinct tenantId.`,
      );
    }
    seenTenants.add(tenantId);

    const envName = (
      customer.apiKeyEnv ??
      spec.apiKeyEnv ??
      spec.baseConfig?.apiKeyEnv ??
      "CHEEPINFRA_API_KEY"
    ).trim();
    const envSource = spec.env ?? process.env;
    const apiKey = envSource[envName];

    const customerWorktreeIsolation = baseSpec.worktreeIsolation?.enabled
      ? {
          ...baseSpec.worktreeIsolation,
          worktreeRootDir: path.join(
            baseSpec.worktreeIsolation.worktreeRootDir ??
              path.join(baseSpec.worktreeIsolation.repoDir, ".cheepinfra-worktrees", cohortId),
            `c${i + 1}`,
          ),
        }
      : baseSpec.worktreeIsolation;

    const mergedExperiment: ResearchExperimentConfig = {
      ...baseSpec.experiment,
      ...customer.experiment,
      experimentId:
        customer.experiment?.experimentId ??
        `${cohortId}_c${i + 1}_${baseSpec.experiment.experimentId ?? "exp"}`,
      tenantId,
      fixedGlobalConcurrencyCap: agentsPerCustomer,
      adaptiveBatching: false,
    };

    // Pre-validate every customer's experiment config before launching any runner.
    createExperimentSnapshot(mergedExperiment);

    const runner = new HeadlessExperimentRunner({
      config: {
        ...spec.baseConfig,
        apiKeyEnv: envName,
        ...(apiKey ? { apiKey } : {}),
        globalMaxActiveSequences: agentsPerCustomer,
      },
      fetchImpl: spec.fetchImpl,
      executeTool: spec.executeTool,
      executeVerificationCommand: spec.executeVerificationCommand,
      pluginVersion: spec.pluginVersion ?? "0.6.2",
    });

    const multiplexTags: MultiplexCohortTags = {
      cohortId,
      equalCapacityArm: spec.equalCapacityArm,
      customerCount,
      agentsPerCustomer,
      customerIndex: i + 1,
    };

    const runSpec: HeadlessExperimentSpec = {
      ...baseSpec,
      experiment: mergedExperiment,
      ...(customerWorktreeIsolation ? { worktreeIsolation: customerWorktreeIsolation } : {}),
      multiplexTags,
    };

    return { runner, runSpec };
  });

  const startedAtMs = Date.now();
  const customers = await Promise.all(
    resolvedSpecs.map(({ runner, runSpec }) => runner.run(runSpec)),
  );
  const wallClockDurationMs = Math.max(1, Date.now() - startedAtMs);

  return {
    cohortId,
    equalCapacityArm: spec.equalCapacityArm,
    customerCount,
    agentsPerCustomer,
    customers,
    wallClockDurationMs,
  };
}

/**
 * Exports all customer configs, JSONL event streams, receipts, and a secret-free
 * cohort manifest JSON for an equal-capacity multiplex experiment.
 */
export async function exportMultiplexResults(
  output: MultiplexExperimentOutput,
  outDir: string,
): Promise<{
  manifestPath: string;
  customers: Array<{
    customerIndex: number;
    tenantId: string | null;
    experimentId: string;
    configPath: string;
    eventsPath: string;
    receiptPath: string;
  }>;
}> {
  const resolvedDir = path.resolve(outDir);
  await mkdir(resolvedDir, { recursive: true });
  const helperRunner = new HeadlessExperimentRunner();
  const customerExports: Array<{
    customerIndex: number;
    tenantId: string | null;
    experimentId: string;
    configPath: string;
    eventsPath: string;
    receiptPath: string;
  }> = [];

  for (let i = 0; i < output.customers.length; i += 1) {
    const cust = output.customers[i];
    const paths = await helperRunner.exportResults(cust, resolvedDir, `c${i + 1}`);
    customerExports.push({
      customerIndex: i + 1,
      tenantId: cust.configSnapshot.config.tenantId ?? null,
      experimentId: cust.experimentId,
      ...paths,
    });
  }

  const manifestPath = path.join(resolvedDir, "cohort-manifest.json");
  const manifest = {
    cohortId: output.cohortId,
    equalCapacityArm: output.equalCapacityArm,
    customerCount: output.customerCount,
    agentsPerCustomer: output.agentsPerCustomer,
    wallClockDurationMs: output.wallClockDurationMs,
    concurrencyBudgetScope: "plugin_instance_only",
    customers: customerExports.map((c, idx) => ({
      customerIndex: c.customerIndex,
      tenantId: c.tenantId,
      experimentId: c.experimentId,
      configHash: output.customers[idx].configHash,
      submittedWorkloadHash: output.customers[idx].receipt.submittedWorkloadHash,
      assignedTreatment: output.customers[idx].receipt.assignedTreatment,
      observedTreatment: output.customers[idx].receipt.observedTreatment,
      completedCount: output.customers[idx].completedCount,
      failedCount: output.customers[idx].failedCount,
      cancelledCount: output.customers[idx].cancelledCount,
    })),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return { manifestPath, customers: customerExports };
}
