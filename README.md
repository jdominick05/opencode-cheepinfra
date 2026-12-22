# opencode-cheepinfra

Official OpenCode v2 plugin optimizing agentic coding workflows for **cheepinfra** parallel batching and shared prefix KV-caching.

## requirements

- OpenCode v2.6.4 or newer (`@opencode/plugin@^2.6.4`)
- Node.js 22+
- A cheepinfra-compatible OpenAI endpoint (hosted gateway or custom cluster endpoint)

## quickstart

Initialize `opencode.json` in the current project:

```bash
npx opencode-cheepinfra init
```

Or target a custom endpoint:

```bash
npx opencode-cheepinfra init --base-url http://your-cheepinfra-host:8000/v1 --api-key-env CHEEPINFRA_API_KEY
```

Use `--global` to write `~/.config/opencode/opencode.json`, or `--dry-run` to preview without writing.

Verify backend connectivity and discovered capabilities:

```bash
npx opencode-cheepinfra doctor --base-url http://your-cheepinfra-host:8000/v1
```

## example `opencode.json`

```json
{
  "plugins": [
    {
      "package": "opencode-cheepinfra",
      "options": {
        "baseUrl": "https://api.cheepinfra.com/v1",
        "apiKeyEnv": "CHEEPINFRA_API_KEY"
      }
    }
  ],
  "providers": {
    "cheepinfra": {
      "name": "cheepinfra",
      "package": "@opencode/ai/providers/openai-compatible",
      "env": ["CHEEPINFRA_API_KEY"],
      "settings": {
        "baseURL": "https://api.cheepinfra.com/v1"
      },
      "headers": {
        "x-cheepinfra-client": "opencode-plugin",
        "x-cheepinfra-protocol": "swarm/1"
      }
    }
  }
}
```

## capabilities (v0.6.0)

### research readiness & headless experiment suite
- **Unified global + per-model concurrency budget:** Enforces one shared active sequence cap (`globalMaxActiveSequences`) across all `cheepinfra` models, subject to stricter `perModelMaxActiveSequences` caps via a single unified priority waiter queue (no slot-holding deadlocks or cross-model head-of-line blocking), plus transition subscriptions and between-run `reset()`.
- **Workload equivalence:** `deduplicateTasks()` preserves 100% of valid submitted tasks by default (throwing explicitly only when `strictLimit: true` is configured) — concurrency caps and physical batch sizes never silently discard tasks.
- **Experimental controls & immutable snapshots (`src/core/experiment.ts`):** Freeze `ResearchExperimentConfig` into a SHA-256 hashed `ExperimentConfigSnapshot` covering `assignedTreatment` (recorded separately from `observedTreatment`), hard `single_agent` delegation block, fixed concurrency caps, `adaptiveBatching: false`, granular cache controls (`cacheSharing`, `cachePinning`, `prefixInheritance`, `prefixBarrier`), tenant isolation (`tenantId`), `seed` forwarding with unconfirmed/rejected control logging, token budgets, `deadlineMs`, and explicit `fallbackEvents` / `unsupportedControls`.
- **Git worktree isolation (`src/core/workspace-isolation.ts`):** Opt-in detached worktree isolation (`tool_permissions: "edit_isolated"`, `workspace_isolation: true`) captures binary-safe worker diffs (including new files), validates patch integration in a staging worktree without dirtying the repo, reports exact conflicts, and cleans up all worktrees.
- **JSONL + JSON research telemetry (`src/core/research-telemetry.ts`):** Schema-validated `cheepinfra.research.v1` event stream and receipts partitioned into `measured`, `derived`, and `unavailable`, with backend request IDs (`x-request-id` / `x-cheepinfra-request-id` / response `id`), exact piecewise-constant time-weighted concurrency & occupancy integrators, generalized prefix-cache ceiling (`computeGeneralizedPrefixCeiling`), zero prompt-text leakage, and `validateResearchEventLine` / `validateResearchReceipt`.
- **Headless experiment runner SDK & CLI (`src/core/headless-runner.ts`, `src/cli.ts`):** Run controlled `single_agent`, `flat_swarm`, and `hierarchical_delegation` workloads without OpenCode Desktop GUI via `createHeadlessExperimentRunner()` or:
  - `opencode-cheepinfra experiment run --config <path> [--out-dir <dir>] [--base-url <url>] [--api-key <key>]`
  - `opencode-cheepinfra experiment validate --receipt <path> [--events <path>]`

### hierarchical multi-agent execution engine
- **Global concurrency budget (`GlobalConcurrencyBudget`):** Enforces a configurable global active sequence cap (`globalMaxActiveSequences`, default `8`, env `CHEEPINFRA_GLOBAL_MAX_ACTIVE_SEQUENCES`) across `runParallelSwarm`, `runSwarmWaves`, and native OpenCode primary inference streams with priority admission (`verifier` > near-barrier straggler > `coordinator` > `worker` / `solo`), abort-safe queue cancellation, idempotent `lease.release()`, and unref'd safety lease timeouts.
- **Dynamic slot reclamation:** Acquires slots strictly around active inference requests and releases them immediately on stream/JSON completion, error, abort, or before retry backoff sleeps — never while blocked inside `executeToolBarrier` — handing freed capacity to waiting siblings, grandchildren, or verifiers while preserving paused KV prefixes via `x-cheepinfra-cache-pin-ttl-s`.
- **Hard hierarchy limits & byte-identical context inheritance:** Tracks cycle-safe session depth (`maxHierarchyDepth`, default `2`, env `CHEEPINFRA_MAX_HIERARCHY_DEPTH`) and per-root cumulative delegated task budgets (`maxHierarchyTasks`, default `32`, env `CHEEPINFRA_MAX_HIERARCHY_TASKS`) inside `SwarmTopologyTracker`. Nested `cheepinfra_swarm` calls inherit ancestor canonical `shared_context` verbatim (enabled by default via `inherit_shared_context: true`) and anchor `prompt_cache_key` and `swarmId` on `rootSessionId`.
- **Structured frontier escalation contract:** Deterministic parser extracts fenced ```` ```cheepinfra-escalation ```` blocks (or explicit JSON escalation envelopes) without false positives on prose/code, surfacing `escalations` / `escalationNeeded` in swarm results, receipts, metadata, and session telemetry.
- **Independent verification gate (fail-closed):** Opt-in via `require_verification: true` (or `CHEEPINFRA_REQUIRE_VERIFICATION=1`), `verification_commands`, or `verification_prompt`. Executes commands through the host OpenCode shell tool (`toolCtx.tool.call`) and runs an independent verifier pass (`x-cheepinfra-role: verifier`, highest budget priority), failing closed (`status: "rejected"`) on any failed check, missing executor, or malformed verdict.
- **3-way research telemetry:** Tracks `topologyTreatment` (`single_agent` | `flat_swarm` | `hierarchical_delegation`), `maxHierarchyDepthObserved`, live `globalBudget` (active/max/peak/slot reclamations/queue wait), read-only cross-provider frontier-vs-delegated token share (`frontierTokens`, `delegatedTokens`, `delegatedTokenSharePct`), prefix amortization (`effectivePromptTokPerSec`, `firstWaveCacheHitPct`, `firstWaveTheoreticalMaxCachePct`, `firstWaveCacheEfficiencyPct`), `escalations`, and `verification` pass rates across `/cheepinfra-status`, `./rpc`, and Desktop GUI `swarm-inspector`.

### live Swarming UX & native Desktop GUI plugin (`./gui-experimental`)
- Real-time streaming snapshots track per-worker lifecycle (`queued` -> `warming` -> `streaming` -> `tool` -> `done` / `error` / `cancelled`), active tool name, streamed token estimates reconciled to exact `usage.completion_tokens`, and live aggregate `tok/s`.
- Portable server <-> desktop RPC channel (`opencode-cheepinfra/rpc`) exposes `getStatus`, `listActiveSwarms`, and `setExperimentalAutoBatchTps`, plus live `swarm_update`, `swarm_complete`, and `telemetry_update` events.
- Contract 1.22 Psychoscript GUI bundle (`gui/plugin.toml`, `gui/init.js`, `gui/icons/swarm.svg`) adds:
  - Live `composer.before` Swarm Banner with animated `swarm` icon, aggregate `tok/s`, progress bar, and compact worker strip.
  - Always-on Composer Pill showing live swarm progress or idle cache savings, with a popover menu and **Experimental Auto-TPS Batching** toggle.
  - Toggleable `swarm-inspector` side panel displaying worker cards, all 4 separated concurrency/batch metrics, Auto-Batch target `B*` (`tasks/hr` and `agg tok/s`), and discovered model table.
  - Dynamic model-picker badges (`B=<max> · -<pct>% cache` from live `/v1/models` list pricing).
  - Message footer cache savings chip on completed `cheepinfra` turns and completion toast notifications.

### cross-model `@cheepinfra` delegation & nested subagents
- `opencode-cheepinfra init` idempotently provisions `agents.cheepinfra` (read-only exploration + `cheepinfra_swarm` default; preserves user overrides) and sets `experimental.subagent_depth` to at least `2`.
- Dynamically binds `@cheepinfra` to the first ready discovered model (or `defaultSubagentModel`) without clobbering explicit user pins.
- Non-invasive cross-provider `context` hook appends a concise, cache-stable delegation hint for other providers so frontier models can delegate parallel codebase exploration and audits to `@cheepinfra` without altering their tools or `prompt_cache_key`.

### experimental Auto-TPS / tasks-per-hour batch shaping
- Opt-in via `experimentalAutoBatchTps: true` (or `opencode-cheepinfra init --experimental-auto-batch-tps`, `CHEEPINFRA_EXPERIMENTAL_AUTO_BATCH_TPS=1`, or the Desktop GUI toggle).
- Defaults to `objective: "tasks_per_hour"` (with `"agg_tps"` selectable) and a cold-start sweet spot of `B=8` when the replica omits an explicit `recommended_batch_size`, avoiding unnecessary tail-latency spillover while probing optimal buckets when headroom is clean.
- Tracks EMA (`alpha = 0.35`) of both completed `tasks/hr` and aggregate `tok/s` per `(model, bucket)`, steps down cleanly on backpressure (`429`/`503` or lower live replica hint), and snaps wave sizes onto compiled optimal buckets.

### OpenRouter Schema v2.4 multimodal discovery & public pricing
- Parses `/v1/models` entries following OpenRouter Schema v2.4 alongside optional `cheepinfra` extension metadata.
- Normalizes `input_modalities` (`text`, `image`, `video`), `input_modalities_details`, `output_modalities`, `context_length`, `max_output_tokens`, `effort_levels`, and public list pricing (`prompt`, `completion`, `input_cache_read`, `input_cache_write`).
- Auto-warms unloaded models via `/v1/load` (deduplicated per model) and gracefully skips when an endpoint does not expose `/v1/load`.
- Maps discovered `effort_levels` to reasoning depth (`reasoning_effort`) only — effort never alters swarm fan-out.

### `swarm/1` wire protocol & graceful OpenAI fallback
- **Header-gated discovery & capability negotiation:** Sends `x-cheepinfra-protocol: swarm/1` alongside `x-cheepinfra-client: opencode-plugin` across `/v1/models`, provider registration, and `opencode-cheepinfra init` whenever `sendExtensionHeaders: true`. `opencode-cheepinfra doctor` reports discovered protocol versions and active flags (`single_flight`, `warm`, `boundary`, `straggler`, `release`).
- **3-tier anti-thundering-herd warmup:** Chooses the strongest available shared-prefix barrier for multi-worker cohorts:
  1. Single-flight coalescing (`supports_single_flight` with `x-cheepinfra-prefix-hash` + `x-cheepinfra-prefix-bytes`)
  2. Explicit prefix warmup (`POST /v1/prefix/warm` when prefix bytes exceed `warmThresholdBytes`, sending exact leading stabilized `messages[]` for native subagent cohorts and recording billed 1x uncached warm prefill tokens)
  3. Leader-stagger fallback (dispatches one leader request first, releasing followers on first token or `leaderStaggerCapMs`)
- **Native multi-session subagent co-scheduling:** `SwarmTopologyTracker` groups parent/child OpenCode sessions into cohorts with shared `x-cheepinfra-swarm-id`, hierarchical `prompt_cache_key` (`ci_v1_<root>_<prefix>`), monotonic wave IDs (`w_1`, `w_2`, …), and per-session `x-cheepinfra-branch-key`.
- **Canonical prompt stabilization:** `stabilizeChatCompletionsPayload` deterministically sorts `tools[]` definitions and nested JSON schema object keys while keeping array order intact, and computes leading prefix fingerprints across `system`/`developer` messages plus `tools[]`.
- **Adaptive wave splitting & retries:** Handles `429`, `502`, and `503` responses using `Retry-After` or jittered exponential backoff while stepping wave sizes down to `x-cheepinfra-recommended-batch` or the next optimal batch bucket.
- **Cross-tool-loop KV pinning & release:** Pins shared KV prefixes across tool execution gaps using adaptive `x-cheepinfra-cache-pin-ttl-s` (clamped to `max_pin_ttl_s`), refreshes rotated `x-cheepinfra-affinity-token` values immediately mid-swarm, and releases ephemeral swarms via `POST /v1/swarms/{swarmId}/complete`.
- **Graceful OpenAI/OpenRouter fallback:** Set `sendExtensionHeaders: false` to omit all `x-cheepinfra-*` headers and skip `/v1/prefix/warm` and `/v1/swarms/*/complete` while preserving standard `prompt_cache_key` and leader-stagger execution.

### `/cheepinfra-status` 4-tier batch telemetry & stream metadata
- Zero-buffering SSE and JSON stream tap captures exact TTFT (reasoning, tool calls, or content), token usage (`prompt_tokens`, `cached_tokens`, `completion_tokens`), and final-chunk sibling `"cheepinfra"` metadata with zero double-counting against TTFT response headers.
- Strictly separates four concurrency/batch measurements across `SessionTelemetrySnapshot`, swarm receipts, and `/cheepinfra-status`:
  1. **Requested concurrency:** logical parallelism before wave splitting (`tasks.length` or cohort size).
  2. **Actual simultaneous execution:** live wall-clock peak in-flight worker requests.
  3. **Server inference batch size:** strictly from backend `x-cheepinfra-batch-size` / `cheepinfra.batch_size` (stays `unreported` when omitted).
  4. **Physical batch occupancy:** strictly from backend ratio in `[0, 1]` plus optional compiled batch bucket (stays `unreported` when omitted).
- Tracks prefix alignment tokens (`aligned` / `unaligned`), straggler boost count, queue depth, `x-cheepinfra-recommended-batch`, `x-cheepinfra-cache-status` (`hit` / `partial` / `miss` / `coalesced`), coalesce wait time, granted pin TTL, wave barrier p95 latency, average straggler ratio, and public list-price cache savings.

## tools & commands

| name | kind | purpose |
| --- | --- | --- |
| `cheepinfra_swarm` | tool | Run `N` independent subtasks with explicit `mode: "single_shot"` (`runParallelSwarm`) or `mode: "waves"` (`runSwarmWaves`, bridging registered read-only workspace tools with `cheepinfra_*` recursion blocking). |
| `cheepinfra_models` | tool | Refresh/list discovered models (`action: "list"`) or explicitly warm a model (`action: "load"`). |
| `/cheepinfra-status` | command | Print a session receipt with requests, all four separated concurrency/batch metrics, prefix alignment/queue/straggler telemetry, cache hit rate, estimated savings, barrier p95/straggler ratio, and model table. |

## standalone `opencode-cheepinfra/core` SDK

`src/core/` is strictly harness-agnostic with zero `@opencode/*` imports, so external agent frameworks can import `opencode-cheepinfra/core` directly:

```ts
import {
  CheepInfraClient,
  SwarmTopologyTracker,
  resolveConfig,
  stabilizeChatCompletionsPayload,
} from "opencode-cheepinfra/core";

const client = new CheepInfraClient(resolveConfig({ baseUrl: "https://api.cheepinfra.com/v1" }));
await client.discoverModels();

// 1. Single-turn parallel swarm
const single = await client.runParallelSwarm({
  model: "your-model-id",
  sharedContext: "Repository architecture summary…",
  tasks: [
    { id: "auth", title: "Auth audit", prompt: "Inspect auth middleware." },
    { id: "tests", title: "Test gaps", prompt: "List untested edge cases." },
  ],
});

// 2. Multi-turn tool-capable swarm waves
const multi = await client.runSwarmWaves({
  model: "your-model-id",
  sharedContext: "Repository architecture summary…",
  maxTurns: 6,
  toolTimeoutMs: 30_000,
  tools: [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a repository file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ],
  tasks: [
    { id: "a", title: "Inspect A", prompt: "Read src/a.ts and summarize." },
    { id: "b", title: "Inspect B", prompt: "Read src/b.ts and summarize." },
  ],
  executeTool: async ({ toolCall, args }) => ({
    tool: toolCall.function.name,
    args,
    content: "file contents…",
  }),
});

// 3. Session topology & payload stabilization for custom routers
const topology = new SwarmTopologyTracker();
const stabilized = stabilizeChatCompletionsPayload({
  model: "your-model-id",
  messages: [{ role: "system", content: "Shared instructions" }],
  tools: [],
});
```

## development

```bash
npm run typecheck
npm run build
npm test
```
