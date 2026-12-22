import { parseCheepInfraStreamMeta } from "./protocol.js";
import type { CheepInfraStreamMeta } from "./types.js";

export interface ParsedUsage {
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
}

export interface ChatToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ParsedSseEvent {
  id?: string;
  systemFingerprint?: string;
  firstToken: boolean;
  contentDelta: string;
  reasoningDelta: string;
  toolCallDeltas?: ChatToolCallDelta[];
  usage?: ParsedUsage;
  cheepinfra?: CheepInfraStreamMeta;
  done: boolean;
}

export interface ResponseTapResult {
  responseId?: string;
  systemFingerprint?: string;
  ttftMs: number | null;
  usage: ParsedUsage;
  hasUsage: boolean;
  cheepinfra?: CheepInfraStreamMeta;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asOptionalFinite(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === "string") {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

function hasNonEmptyToolCalls(toolCalls: unknown): boolean {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false;
  for (const item of toolCalls) {
    const tc = asRecord(item);
    if (typeof tc.id === "string" && tc.id.length > 0) return true;
    const fn = asRecord(tc.function);
    if (typeof fn.name === "string" && fn.name.length > 0) return true;
    if (typeof fn.arguments === "string" && fn.arguments.length > 0) return true;
    if (typeof tc.type === "string" && tc.type.length > 0) return true;
  }
  return false;
}

function extractReasoningText(obj: Record<string, unknown>): string {
  if (typeof obj.reasoning_content === "string" && obj.reasoning_content.length > 0) {
    return obj.reasoning_content;
  }
  if (typeof obj.reasoning === "string" && obj.reasoning.length > 0) {
    return obj.reasoning;
  }
  if (typeof obj.reasoning_text === "string" && obj.reasoning_text.length > 0) {
    return obj.reasoning_text;
  }
  return "";
}

function hasNonEmptyContent(content: unknown): boolean {
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string" && part.length > 0) return true;
      const rec = asRecord(part);
      if (typeof rec.text === "string" && rec.text.length > 0) return true;
    }
  }
  return false;
}

/**
 * Returns true when an OpenAI-compatible SSE `delta` or non-streaming `message`
 * carries the first meaningful output token across reasoning, tool calls, or content.
 */
export function hasFirstTokenPayload(payload: Record<string, unknown>): boolean {
  if (hasNonEmptyContent(payload.content)) return true;
  if (extractReasoningText(payload).length > 0) return true;
  if (hasNonEmptyToolCalls(payload.tool_calls)) return true;
  return false;
}

export function extractUsage(rawUsage: unknown): ParsedUsage | undefined {
  const usage = asRecord(rawUsage);
  if (Object.keys(usage).length === 0) return undefined;

  const p = asOptionalFinite(usage.prompt_tokens ?? usage.input_tokens);
  const c = asOptionalFinite(usage.completion_tokens ?? usage.output_tokens);
  const details = asRecord(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const cached = asOptionalFinite(
    details.cached_tokens ??
      usage.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens,
  );

  if (p === undefined && c === undefined && cached === undefined) {
    return undefined;
  }

  return {
    ...(p !== undefined ? { promptTokens: Math.floor(p) } : {}),
    ...(c !== undefined ? { completionTokens: Math.floor(c) } : {}),
    ...(cached !== undefined ? { cachedTokens: Math.floor(cached) } : {}),
  };
}

function parseToolCallDeltas(rawToolCalls: unknown): ChatToolCallDelta[] {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  const deltas: ChatToolCallDelta[] = [];
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const tc = asRecord(rawToolCalls[i]);
    if (Object.keys(tc).length === 0) continue;
    const rawIndex = tc.index;
    const index =
      typeof rawIndex === "number" && Number.isFinite(rawIndex) && rawIndex >= 0
        ? Math.floor(rawIndex)
        : i;
    const id = typeof tc.id === "string" && tc.id.length > 0 ? tc.id : undefined;
    const type = typeof tc.type === "string" && tc.type.length > 0 ? tc.type : undefined;
    const fnRec = asRecord(tc.function);
    const fnName = typeof fnRec.name === "string" && fnRec.name.length > 0 ? fnRec.name : undefined;
    const fnArgs = typeof fnRec.arguments === "string" ? fnRec.arguments : undefined;

    if (!id && !type && fnName === undefined && fnArgs === undefined) continue;

    const delta: ChatToolCallDelta = { index };
    if (id !== undefined) delta.id = id;
    if (type !== undefined) delta.type = type;
    if (fnName !== undefined || fnArgs !== undefined) {
      delta.function = {};
      if (fnName !== undefined) delta.function.name = fnName;
      if (fnArgs !== undefined) delta.function.arguments = fnArgs;
    }
    deltas.push(delta);
  }
  return deltas;
}

/**
 * Reconstructs complete OpenAI-compatible `tool_calls[]` objects across
 * chunked SSE `delta.tool_calls` frames keyed by tool call `index`.
 */
export class ToolCallAccumulator {
  private readonly entries = new Map<
    number,
    { id?: string; type: string; name: string; arguments: string }
  >();

  addDeltas(deltas: ChatToolCallDelta[]): void {
    for (const delta of deltas) {
      if (typeof delta.index !== "number" || !Number.isFinite(delta.index) || delta.index < 0) {
        continue;
      }
      const idx = Math.floor(delta.index);
      let entry = this.entries.get(idx);
      if (!entry) {
        entry = { type: "function", name: "", arguments: "" };
        this.entries.set(idx, entry);
      }
      if (typeof delta.id === "string" && delta.id.length > 0 && !entry.id) {
        entry.id = delta.id;
      }
      if (typeof delta.type === "string" && delta.type.length > 0) {
        entry.type = delta.type;
      }
      if (delta.function) {
        if (typeof delta.function.name === "string" && delta.function.name.length > 0) {
          const fnName = delta.function.name;
          if (!entry.name) {
            entry.name = fnName;
          } else if (fnName === entry.name) {
            // Repeat-full-name provider; keep existing name unchanged.
          } else if (fnName.startsWith(entry.name)) {
            // Cumulative-prefix provider; adopt the fuller name.
            entry.name = fnName;
          } else {
            entry.name += fnName;
          }
        }
        if (typeof delta.function.arguments === "string" && delta.function.arguments.length > 0) {
          entry.arguments += delta.function.arguments;
        }
      }
    }
  }

  finalize(): ChatToolCall[] {
    const indices = [...this.entries.keys()].sort((a, b) => a - b);
    const out: ChatToolCall[] = [];
    for (const idx of indices) {
      const entry = this.entries.get(idx)!;
      if (!entry.id && !entry.name && !entry.arguments) continue;
      out.push({
        id: entry.id || `call_${idx}`,
        type: "function",
        function: {
          name: entry.name,
          arguments: entry.arguments,
        },
      });
    }
    return out;
  }
}

/**
 * Extracts normalized `tool_calls[]` from a non-streaming OpenAI chat
 * completion `choices[0].message` object.
 */
export function extractMessageToolCalls(msg: Record<string, unknown>): ChatToolCall[] {
  const raw = msg.tool_calls;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ChatToolCall[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const tc = asRecord(raw[i]);
    const id = typeof tc.id === "string" && tc.id.trim().length > 0 ? tc.id.trim() : undefined;
    const fn = asRecord(tc.function);
    const name = typeof fn.name === "string" ? fn.name : "";
    let args = "";
    if (typeof fn.arguments === "string") {
      args = fn.arguments;
    } else if (fn.arguments !== undefined && fn.arguments !== null) {
      try {
        args = JSON.stringify(fn.arguments);
      } catch {
        args = "";
      }
    }
    if (!id && !name && !args) continue;
    out.push({
      id: id ?? `call_${i}`,
      type: "function",
      function: {
        name,
        arguments: args,
      },
    });
  }
  return out;
}

export function parseSseDataLine(rawLine: string): ParsedSseEvent | null {
  const line = rawLine.trim();
  if (!line.startsWith("data:")) return null;
  const dataStr = line.slice(5).trim();
  if (!dataStr) return null;
  if (dataStr === "[DONE]") {
    return { firstToken: false, contentDelta: "", reasoningDelta: "", done: true };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(dataStr));
  } catch {
    return null;
  }

  let firstToken = false;
  let contentDelta = "";
  let reasoningDelta = "";
  let toolCallDeltas: ChatToolCallDelta[] = [];

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  if (choices.length > 0) {
    const choice0 = asRecord(choices[0]);
    const delta = asRecord(choice0.delta);
    if (hasFirstTokenPayload(delta)) {
      firstToken = true;
    }
    reasoningDelta = extractReasoningText(delta);
    if (typeof delta.content === "string" && delta.content.length > 0) {
      contentDelta = delta.content;
    }
    toolCallDeltas = parseToolCallDeltas(delta.tool_calls);
  }

  const id = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined;
  const systemFingerprint =
    typeof parsed.system_fingerprint === "string" && parsed.system_fingerprint.trim()
      ? parsed.system_fingerprint.trim()
      : undefined;
  const messageRec = asRecord(parsed.message);
  const usage = extractUsage(parsed.usage) ?? extractUsage(messageRec.usage);
  const cheepinfra = parseCheepInfraStreamMeta(parsed.cheepinfra);
  return {
    ...(id ? { id } : {}),
    ...(systemFingerprint ? { systemFingerprint } : {}),
    firstToken,
    contentDelta,
    reasoningDelta,
    ...(toolCallDeltas.length > 0 ? { toolCallDeltas } : {}),
    ...(usage ? { usage } : {}),
    ...(cheepinfra ? { cheepinfra } : {}),
    done: false,
  };
}

export class SseStreamInspector {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private sawDone = false;

  feed(chunk: Uint8Array, onEvent: (evt: ParsedSseEvent) => void): boolean {
    if (this.sawDone) return true;
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const evt = parseSseDataLine(line);
      if (!evt) continue;
      onEvent(evt);
      if (evt.done) {
        this.sawDone = true;
        break;
      }
    }
    return this.sawDone;
  }

  finish(onEvent: (evt: ParsedSseEvent) => void): void {
    if (this.sawDone) return;
    this.buffer += this.decoder.decode();
    if (this.buffer.trim()) {
      for (const line of this.buffer.split(/\r?\n/)) {
        const evt = parseSseDataLine(line);
        if (!evt) continue;
        onEvent(evt);
        if (evt.done) {
          this.sawDone = true;
          break;
        }
      }
    }
    this.buffer = "";
  }
}

const MAX_JSON_INSPECT_BYTES = 4 * 1024 * 1024;

/**
 * Wraps a Fetch Response with a zero-buffering, pull-driven ReadableStream tap so
 * downstream SSE consumers receive every chunk immediately while usage and TTFT
 * are captured accurately on stream completion or cancellation.
 */
export function tapResponseStream(
  response: Response,
  opts: {
    startMs?: number;
    onChunk?: () => void;
    onComplete: (result: ResponseTapResult) => void;
  },
): Response {
  if (!response.body) return response;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const isSse = contentType.includes("text/event-stream");
  const isJson = contentType.includes("application/json");
  if (!isSse && !isJson) return response;

  const startMs = opts.startMs ?? Date.now();
  const upstreamReader = response.body.getReader();
  let finalized = false;
  let responseId: string | undefined;
  let systemFingerprint: string | undefined;
  let ttftMs: number | null = null;
  let usage: ParsedUsage = {};
  let hasUsage = false;
  let cheepinfra: CheepInfraStreamMeta | undefined;

  const emitOnce = () => {
    if (finalized) return;
    finalized = true;
    try {
      opts.onComplete({
        ...(responseId ? { responseId } : {}),
        ...(systemFingerprint ? { systemFingerprint } : {}),
        ttftMs,
        usage,
        hasUsage,
        ...(cheepinfra ? { cheepinfra } : {}),
      });
    } catch {
      // Telemetry callbacks must never break response streaming.
    }
  };

  if (isSse) {
    const inspector = new SseStreamInspector();
    const handleEvent = (evt: ParsedSseEvent) => {
      if (evt.id && !responseId) {
        responseId = evt.id;
      }
      if (evt.systemFingerprint && !systemFingerprint) {
        systemFingerprint = evt.systemFingerprint;
      }
      if (evt.firstToken && ttftMs === null) {
        ttftMs = Math.max(0, Date.now() - startMs);
      }
      if (evt.usage) {
        usage = { ...usage, ...evt.usage };
        hasUsage = true;
      }
      if (evt.cheepinfra) {
        cheepinfra = { ...cheepinfra, ...evt.cheepinfra };
      }
    };

    const tapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await upstreamReader.read();
          if (done) {
            try {
              inspector.finish(handleEvent);
            } catch {
              // Ignore malformed trailing bytes.
            }
            emitOnce();
            controller.close();
            return;
          }
          // Enqueue immediately before inspection so zero buffering is introduced.
          controller.enqueue(value);
          try {
            opts.onChunk?.();
          } catch {
            // Chunk callbacks must never disrupt response streaming.
          }
          try {
            inspector.feed(value, handleEvent);
          } catch {
            // Never disrupt downstream streaming on malformed SSE chunks.
          }
        } catch (err) {
          emitOnce();
          controller.error(err);
        }
      },
      async cancel(reason) {
        try {
          inspector.finish(handleEvent);
        } catch {
          // Ignore partial trailing bytes on cancel.
        }
        emitOnce();
        await upstreamReader.cancel(reason).catch(() => undefined);
      },
    });

    return new Response(tapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  // Non-streaming JSON response: pass chunks through without buffering downstream,
  // and inspect the completed JSON body for usage & TTFT.
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;

  const parseAccumulatedJson = () => {
    if (overflowed || totalBytes === 0) return;
    try {
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const ch of chunks) {
        merged.set(ch, offset);
        offset += ch.length;
      }
      const parsed = asRecord(JSON.parse(new TextDecoder().decode(merged)));
      if (typeof parsed.id === "string" && parsed.id.trim() && !responseId) {
        responseId = parsed.id.trim();
      }
      if (
        typeof parsed.system_fingerprint === "string" &&
        parsed.system_fingerprint.trim() &&
        !systemFingerprint
      ) {
        systemFingerprint = parsed.system_fingerprint.trim();
      }
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      if (choices.length > 0) {
        const msg = asRecord(asRecord(choices[0]).message);
        if (hasFirstTokenPayload(msg) && ttftMs === null) {
          ttftMs = Math.max(0, Date.now() - startMs);
        }
      }
      const parsedUsage = extractUsage(parsed.usage);
      if (parsedUsage) {
        usage = parsedUsage;
        hasUsage = true;
      }
      const parsedMeta = parseCheepInfraStreamMeta(parsed.cheepinfra);
      if (parsedMeta) {
        cheepinfra = { ...cheepinfra, ...parsedMeta };
      }
    } catch {
      // Ignore non-JSON bodies.
    }
  };

  const tapped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await upstreamReader.read();
        if (done) {
          parseAccumulatedJson();
          emitOnce();
          controller.close();
          return;
        }
        controller.enqueue(value);
        try {
          opts.onChunk?.();
        } catch {
          // Chunk callbacks must never disrupt response streaming.
        }
        if (!overflowed) {
          if (totalBytes + value.byteLength <= MAX_JSON_INSPECT_BYTES) {
            chunks.push(value);
            totalBytes += value.byteLength;
          } else {
            overflowed = true;
            chunks.length = 0;
          }
        }
      } catch (err) {
        emitOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      emitOnce();
      await upstreamReader.cancel(reason).catch(() => undefined);
    },
  });

  return new Response(tapped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
