function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sorts plain object keys lexicographically while preserving
 * array element ordering (`enum`, `required`, `anyOf`, `oneOf`, etc.).
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(value).sort(compareLex);
  for (const key of keys) {
    sorted[key] = canonicalizeJsonValue(value[key]);
  }
  return sorted;
}

function extractToolName(tool: unknown): string {
  if (!isPlainObject(tool)) return "";
  if (isPlainObject(tool.function) && typeof tool.function.name === "string") {
    return tool.function.name;
  }
  if (typeof tool.name === "string") {
    return tool.name;
  }
  return "";
}

/**
 * Clones and canonicalizes each tool definition's nested JSON schemas
 * (`function.parameters`, `parameters`, `input_schema`, etc.) and sorts the
 * `tools[]` array deterministically by tool name.
 */
export function canonicalizeToolDefinitions(tools: unknown[]): unknown[] {
  const canonicalized = tools.map((tool) => canonicalizeJsonValue(tool));
  return canonicalized.sort((a, b) => compareLex(extractToolName(a), extractToolName(b)));
}

/**
 * Returns a new tool map object with keys sorted lexicographically and each
 * tool's `input` schema (plus `parameters` / `input_schema` if present)
 * recursively key-sorted while preserving array element order.
 */
export function canonicalizeToolMap<T extends Record<string, unknown>>(tools: T): T {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(tools).sort(compareLex);
  for (const key of keys) {
    const entry = tools[key];
    if (isPlainObject(entry)) {
      const clone: Record<string, unknown> = { ...entry };
      if ("input" in clone && clone.input !== undefined) {
        clone.input = canonicalizeJsonValue(clone.input);
      }
      if ("parameters" in clone && clone.parameters !== undefined) {
        clone.parameters = canonicalizeJsonValue(clone.parameters);
      }
      if ("input_schema" in clone && clone.input_schema !== undefined) {
        clone.input_schema = canonicalizeJsonValue(clone.input_schema);
      }
      out[key] = clone;
    } else {
      out[key] = entry;
    }
  }
  return out as T;
}

/**
 * Stable-partitions system parts so non-volatile parts
 * (`metadata?.volatile !== true`) precede volatile parts
 * (`metadata?.volatile === true`), preserving relative order within each
 * partition and never mutating part text content.
 */
export function partitionSystemParts<T extends { metadata?: Record<string, unknown> }>(
  parts: T[],
): { ordered: T[]; staticCount: number } {
  const staticParts: T[] = [];
  const volatileParts: T[] = [];
  for (const part of parts) {
    if (part?.metadata?.volatile === true) {
      volatileParts.push(part);
    } else {
      staticParts.push(part);
    }
  }
  return {
    ordered: [...staticParts, ...volatileParts],
    staticCount: staticParts.length,
  };
}

function normalizeMessageContentForPrefix(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  return JSON.stringify(canonicalizeJsonValue(content));
}

export interface StabilizedChatPayload {
  body: Record<string, unknown>;
  mutated: boolean;
  prefixText: string;
  prefixBoundaryMsg?: number;
}

/**
 * Canonicalizes `tools[]` in an OpenAI-compatible `/chat/completions` body
 * (when enabled) and computes a deterministic prefix string covering leading
 * `system`/`developer` messages plus `tools[]`.
 */
export function stabilizeChatCompletionsPayload(
  body: Record<string, unknown>,
  opts?: { stabilizePrompt?: boolean },
): StabilizedChatPayload {
  const stabilize = opts?.stabilizePrompt !== false;
  let nextBody = body;
  let mutated = false;

  if (stabilize && Array.isArray(body.tools) && body.tools.length > 0) {
    const beforeJson = JSON.stringify(body.tools);
    const canonTools = canonicalizeToolDefinitions(body.tools);
    const afterJson = JSON.stringify(canonTools);
    if (beforeJson !== afterJson) {
      nextBody = { ...body, tools: canonTools };
      mutated = true;
    }
  }

  const prefixParts: string[] = [];
  let prefixBoundaryMsg: number | undefined;

  if (Array.isArray(nextBody.messages)) {
    for (let i = 0; i < nextBody.messages.length; i += 1) {
      const msg = nextBody.messages[i];
      if (!isPlainObject(msg)) break;
      const role = typeof msg.role === "string" ? msg.role.toLowerCase() : "";
      if (role !== "system" && role !== "developer") break;
      prefixParts.push(`${role}:${normalizeMessageContentForPrefix(msg.content)}`);
      prefixBoundaryMsg = i;
    }
  }

  if (Array.isArray(nextBody.tools) && nextBody.tools.length > 0) {
    prefixParts.push(`tools:${JSON.stringify(nextBody.tools)}`);
  }

  return {
    body: nextBody,
    mutated,
    prefixText: prefixParts.join("\n\0\n"),
    ...(prefixBoundaryMsg !== undefined ? { prefixBoundaryMsg } : {}),
  };
}
