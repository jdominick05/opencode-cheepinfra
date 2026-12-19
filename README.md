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
        "x-cheepinfra-client": "opencode-plugin"
      }
    }
  }
}
```

## how it optimizes Cloud TPU serving

- **parallel swarm batching (`cheepinfra_swarm`):** Dispatches independent exploration, test, and review subtasks simultaneously so the cheepinfra TPU scheduler runs them together at batch `B=N` instead of serial `B=1` calls.
- **shared prefix KV-caching:** Deterministically computes a `prompt_cache_key` (`ci_pfx_<hash>`) and stamps `x-cheepinfra-cache-key` + `x-cheepinfra-session-id` across turns and parallel workers. Pass `shared_context` to `cheepinfra_swarm` so every worker reuses the same prompt prefix without redundant prefill.
- **thinking effort = reasoning depth only:** Discovered `effort_levels` map to OpenCode model variants (`reasoning_effort`). Effort controls thinking depth and never changes swarm fan-out.
- **auto-load & graceful discovery:** Discovers `/v1/models` on startup without blocking OpenCode when offline. Automatically warms unloaded models before requests via `/v1/load` (deduplicated per model) and gracefully skips loading when an endpoint does not expose `/v1/load`.
- **live telemetry & `/cheepinfra-status`:** Captures `x-cheepinfra-batch-size`, `x-cheepinfra-ttft-ms`, and streamed `usage.prompt_tokens_details.cached_tokens`. Run `/cheepinfra-status` inside any session to print a compact receipt with peak batch size, cache hit rate, average TTFT, and model table.

## tools & commands

| name | kind | purpose |
| --- | --- | --- |
| `cheepinfra_swarm` | tool | Run `N` independent subtasks in parallel (`B=N`) with shared prefix KV-caching and progress updates. |
| `cheepinfra_models` | tool | Refresh/list discovered models (`action: "list"`) or explicitly warm a model (`action: "load"`). |
| `/cheepinfra-status` | command | Print a session receipt with requests, peak/last batch size, prefix cache hit rate, and model capabilities. |

## development

```bash
npm run build
npm run typecheck
npm test
```
