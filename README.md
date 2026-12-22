# opencode-cheepinfra

Official OpenCode v2 plugin optimizing agentic coding workflows for **cheepinfra** Cloud TPU parallel batching and shared prefix KV-caching.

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
npx opencode-cheepinfra init --base-url http://your-tpu-host:8000/v1 --api-key-env CHEEPINFRA_API_KEY
```

Use `--global` to write `~/.config/opencode/opencode.json`, or `--dry-run` to preview without writing.

Verify backend connectivity and discovered capabilities:

```bash
npx opencode-cheepinfra doctor --base-url http://your-tpu-host:8000/v1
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

## capabilities (v0.3.0)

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
