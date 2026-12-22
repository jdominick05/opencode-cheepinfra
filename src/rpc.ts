import { Rpc } from "@opencode/plugin/rpc";

const liveWorkerSnapshotSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    state: {
      type: "string",
      enum: ["queued", "warming", "streaming", "tool", "done", "error", "cancelled"],
    },
    activeTool: { type: "string" },
    elapsedMs: { type: "number" },
    estimatedTokens: { type: "number" },
    exactTokens: { type: "number" },
    tokPerSec: { type: ["number", "null"] },
    isEstimatedTokPerSec: { type: "boolean" },
    turn: { type: "number" },
    ttftMs: { type: ["number", "null"] },
    error: { type: "string" },
  },
  required: [
    "id",
    "title",
    "state",
    "elapsedMs",
    "estimatedTokens",
    "tokPerSec",
    "isEstimatedTokPerSec",
  ],
} as const;

const liveSwarmSnapshotSchema = {
  type: "object",
  properties: {
    runId: { type: "string" },
    swarmId: { type: "string" },
    sessionId: { type: "string" },
    model: { type: "string" },
    mode: { type: "string", enum: ["single_shot", "waves"] },
    executionPath: { type: "string", enum: ["runParallelSwarm", "runSwarmWaves"] },
    phase: {
      type: "string",
      enum: ["loading", "warming", "swarm", "wave", "tools", "done"],
    },
    turn: { type: "number" },
    maxTurns: { type: "number" },
    waveId: { type: "string" },
    completed: { type: "number" },
    total: { type: "number" },
    activeWorkers: { type: "number" },
    requestedConcurrency: { type: "number" },
    simultaneousWorkers: { type: "number" },
    elapsedMs: { type: "number" },
    liveAggTokPerSec: { type: ["number", "null"] },
    isEstimatedTokPerSec: { type: "boolean" },
    cacheHitPct: { type: "number" },
    estimatedInputSavingsUsd: { type: "number" },
    autoBatchTarget: { type: "number" },
    autoBatchReason: { type: "string" },
    autoBatchObjective: { type: "string" },
    autoBatchTasksPerHour: { type: "number" },
    workers: {
      type: "array",
      items: liveWorkerSnapshotSchema,
    },
    updatedAt: { type: "string" },
  },
  required: [
    "runId",
    "swarmId",
    "model",
    "mode",
    "executionPath",
    "phase",
    "completed",
    "total",
    "activeWorkers",
    "requestedConcurrency",
    "simultaneousWorkers",
    "elapsedMs",
    "liveAggTokPerSec",
    "isEstimatedTokPerSec",
    "cacheHitPct",
    "workers",
    "updatedAt",
  ],
} as const;

export const cheepinfraRpc = Rpc.define({
  id: "cheepinfra",
  methods: {
    getStatus: {
      input: {
        type: "object",
        properties: {},
      },
      output: {
        type: "object",
        properties: {
          providerId: { type: "string" },
          baseUrl: { type: "string" },
          experimentalAutoBatchTps: { type: "boolean" },
          experimentalAutoBatchObjective: { type: "string" },
          models: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                displayName: { type: "string" },
                status: { type: "string" },
                maxParallelAgents: { type: "number" },
                optimalBatchSizes: { type: "array", items: { type: "number" } },
                recommendedBatchSize: { type: "number" },
                inputPer1M: { type: "number" },
                cacheReadPer1M: { type: "number" },
                outputPer1M: { type: "number" },
              },
              required: ["id", "displayName", "status", "maxParallelAgents", "optimalBatchSizes"],
            },
          },
          autoBatch: {
            type: "object",
            properties: {
              targetBatchSize: { type: "number" },
              reason: { type: "string" },
              objective: { type: "string" },
              bestObservedTasksPerHour: { type: "number" },
              bestObservedTokPerSec: { type: "number" },
              optimalBuckets: { type: "array", items: { type: "number" } },
            },
          },
          telemetry: {
            type: "object",
            additionalProperties: true,
          },
          pluginHookAudit: {
            type: "object",
            properties: {
              providerIdMatched: { type: "boolean" },
              systemGuidanceInjected: { type: "boolean" },
              registeredTools: { type: "array", items: { type: "string" } },
              delegationToolsStripped: { type: "boolean" },
              firstTurnPromptTokens: { type: ["number", "null"] },
              reasoningEffortSent: { type: ["string", "null"] },
            },
            required: [
              "providerIdMatched",
              "systemGuidanceInjected",
              "registeredTools",
              "delegationToolsStripped",
              "firstTurnPromptTokens",
              "reasoningEffortSent",
            ],
          },
          activeSwarms: {
            type: "array",
            items: liveSwarmSnapshotSchema,
          },
          recentSwarms: {
            type: "array",
            items: liveSwarmSnapshotSchema,
          },
        },
        required: [
          "providerId",
          "baseUrl",
          "experimentalAutoBatchTps",
          "experimentalAutoBatchObjective",
          "models",
          "telemetry",
          "activeSwarms",
          "recentSwarms",
        ],
      },
    },
    listActiveSwarms: {
      input: {
        type: "object",
        properties: {},
      },
      output: {
        type: "object",
        properties: {
          activeSwarms: {
            type: "array",
            items: liveSwarmSnapshotSchema,
          },
          recentSwarms: {
            type: "array",
            items: liveSwarmSnapshotSchema,
          },
        },
        required: ["activeSwarms", "recentSwarms"],
      },
    },
    setExperimentalAutoBatchTps: {
      input: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
        },
        required: ["enabled"],
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          autoBatch: {
            type: "object",
            properties: {
              targetBatchSize: { type: "number" },
              reason: { type: "string" },
              objective: { type: "string" },
              bestObservedTasksPerHour: { type: "number" },
              bestObservedTokPerSec: { type: "number" },
              optimalBuckets: { type: "array", items: { type: "number" } },
            },
          },
        },
        required: ["enabled"],
      },
    },
  },
  events: {
    swarm_update: {
      schema: {
        type: "object",
        properties: {
          snapshot: liveSwarmSnapshotSchema,
        },
        required: ["snapshot"],
      },
    },
    swarm_complete: {
      schema: {
        type: "object",
        properties: {
          snapshot: liveSwarmSnapshotSchema,
          telemetry: {
            type: "object",
            additionalProperties: true,
          },
        },
        required: ["snapshot"],
      },
    },
    telemetry_update: {
      schema: {
        type: "object",
        properties: {
          telemetry: {
            type: "object",
            additionalProperties: true,
          },
          experimentalAutoBatchTps: { type: "boolean" },
          autoBatch: {
            type: "object",
            properties: {
              targetBatchSize: { type: "number" },
              reason: { type: "string" },
              objective: { type: "string" },
              bestObservedTasksPerHour: { type: "number" },
              bestObservedTokPerSec: { type: "number" },
              optimalBuckets: { type: "array", items: { type: "number" } },
            },
          },
        },
        required: ["telemetry"],
      },
    },
  },
});

export type CheepInfraRpcDefinition = typeof cheepinfraRpc;
