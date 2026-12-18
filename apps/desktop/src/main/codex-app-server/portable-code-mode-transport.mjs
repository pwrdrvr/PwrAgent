// Experimental Responses transport. Codex owns discovery, execution and policy.
// This module only changes the representation of its existing Code Mode tool.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

const MAX_BYTES = 16 * 1024 * 1024;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const invalidCode = 'throw new Error("Invalid exec arguments: expected a JSON object with exactly one string field, code. Retry the call.");';
const portableErrors = new Set([
  "Portable discovery requires third-party tools to stay inside Codex Code Mode.",
  "Portable discovery requires Codex Code Mode.",
  "Portable discovery bootstrap exceeds 32 KiB including core tools.",
  "Portable title requests cannot contain tool history or tool calls.",
]);

/** Apply the transport's required harness mode on start, resume and fork alike. */
export function portableThreadRequest(message) {
  const request = JSON.parse(message);
  if (!["thread/start", "thread/resume", "thread/fork"].includes(request.method)) return message;
  const config = request.params?.config ?? {};
  const codeMode = config.features?.code_mode;
  request.params = { ...request.params, config: { ...config, features: {
    ...config.features, code_mode: codeMode && typeof codeMode === "object" ? { ...codeMode, enabled: true } : true,
    code_mode_only: true, code_mode_tool_search: true,
  } } };
  return JSON.stringify(request);
}

function identity(namespace, name) {
  return `codex_${createHash("sha256").update(JSON.stringify([namespace ?? null, name])).digest("hex").slice(0, 48)}`;
}

function decodeCode(argumentsValue) {
  try {
    const value = JSON.parse(argumentsValue);
    if (value && typeof value.code === "string" && Object.keys(value).length === 1) return value.code;
  } catch { /* Return executable error feedback through Codex's own executor. */ }
  return invalidCode;
}

function isTitleTurn(headers) {
  const threadId = headers["thread-id"];
  const raw = headers["x-codex-turn-metadata"];
  if (typeof threadId !== "string" || typeof raw !== "string") return false;
  try {
    const turn = JSON.parse(raw);
    return turn?.thread_id === threadId && turn.thread_source === "thread_title" && turn.request_kind === "turn";
  } catch { return false; }
}

function toolFreeTitleRequest(request) {
  const rejectTools = () => { throw new Error("Portable title requests cannot contain tool history or tool calls."); };
  if (request.previous_response_id) rejectTools();
  // Responses Lite carries tool declarations in the input alongside the prompt.
  const input = Array.isArray(request.input) ? request.input.filter((item) => {
    if (item.type === "additional_tools") return false;
    if (item.type !== "message") rejectTools();
    return true;
  }) : request.input;
  const checkItem = (item) => {
    if (item.type !== "message" && item.type !== "reasoning") rejectTools();
  };
  const translateResponse = (response) => {
    for (const item of response.output ?? []) checkItem(item);
    return response;
  };
  return {
    body: { ...request, input, tools: [], tool_choice: "none", parallel_tool_calls: false },
    translateResponse,
    translateEvent: (event) => {
      if (event.item) checkItem(event.item);
      if (event.response) translateResponse(event.response);
      return event;
    },
  };
}

/** Per-request identities; no catalog, credential or thread cache. */
export function translateCodeModeRequest(request) {
  const items = typeof request.input === "string" ? [{ role: "user", content: request.input }] : request.input ?? [];
  const names = new Map();
  const tools = new Map();
  const register = (spec, namespace) => {
    if (spec.type === "namespace") {
      for (const tool of spec.tools) register(tool, spec.name);
      return;
    }
    const name = identity(namespace, spec.name);
    const custom = spec.type === "custom" && spec.name === "exec"
      && spec.format?.type === "grammar" && spec.format?.syntax === "lark";
    if (spec.type !== "function" && !custom) {
      throw new Error(`Portable Code Mode does not support tool type ${spec.type}`);
    }
    const { defer_loading: deferred, ...definition } = spec;
    if (deferred) throw new Error("Portable Code Mode requires Codex-owned nested discovery");
    names.set(name, { name: spec.name, ...(namespace ? { namespace } : {}), custom });
    tools.set(name, custom ? {
      type: "function", name,
      description: `${spec.description}\nSend the JavaScript source unchanged in the code field.`,
      parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
    } : { ...definition, name });
  };
  for (const tool of request.tools ?? []) register(tool);
  const input = [];
  for (const item of items) {
    if (item.type === "additional_tools") {
      for (const tool of item.tools ?? []) register(tool);
    } else if (item.type === "custom_tool_call") {
      input.push({ type: "function_call", id: item.id, call_id: item.call_id,
        name: identity(item.namespace, item.name), arguments: JSON.stringify({ code: item.input }) });
    } else if (item.type === "custom_tool_call_output") {
      // Preserve text, images, and other Responses content without stringifying.
      input.push({ ...item, type: "function_call_output" });
    } else if (item.type === "function_call") {
      const { namespace, ...call } = item;
      input.push({ ...call, name: identity(namespace, item.name) });
    } else if (item.type === "item_reference") {
      throw new Error("Portable Code Mode requires explicit Responses history");
    } else if (["tool_search_call", "tool_search_output"].includes(item.type)) {
      throw new Error("Portable Code Mode requires nested search, not native search history");
    } else {
      input.push(item);
    }
  }
  const body = { ...request, tools: [...tools.values()], input };
  if (body.tool_choice && typeof body.tool_choice === "object") {
    const choice = body.tool_choice;
    if (!["function", "custom"].includes(choice.type)) throw new Error("Unsupported portable tool choice");
    body.tool_choice = { type: "function", name: identity(choice.namespace, choice.name) };
  }
  // The upstream cannot resolve Codex's unmodified native history by reference.
  if (body.previous_response_id) throw new Error("Portable Code Mode requires explicit Responses history");
  const customIndexes = new Set();
  const translate = (value) => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(translate);
    if (value.type === "function_call" && names.has(value.name)) {
      const { custom, ...original } = names.get(value.name);
      if (!custom) return { ...value, ...original };
      const { arguments: args, ...call } = value;
      return { ...call, ...original, type: "custom_tool_call", input: decodeCode(args || "{}") };
    }
    const result = { ...value };
    for (const key of ["item", "response", "output"]) if (key in result) result[key] = translate(result[key]);
    return result;
  };
  const translateEvent = (event) => {
    if (event.type === "response.output_item.added" && names.get(event.item?.name)?.custom) {
      customIndexes.add(event.output_index);
      return { ...event, item: { ...translate(event.item), input: "" } };
    }
    // JSON string escaping cannot be decoded safely a fragment at a time.
    // Codex receives the complete source in output_item.done before dispatch.
    if (customIndexes.has(event.output_index) && event.type.startsWith("response.function_call_arguments.")) return null;
    return translate(event);
  };
  return { body, translateResponse: translate, translateEvent };
}

async function readBounded(stream, onProgress) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    if (chunk.length) onProgress?.();
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error("Portable response exceeds 16 MiB");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Incremental O(n) SSE frame parser: normalizes CRLF and lone CR per chunk
 * without rescanning accumulated frame bytes, and enforces a per-frame cap.
 */
export function createPortableSseFrameParser(maxBytes = MAX_BYTES) {
  const decoder = new TextDecoder();
  let parts = [];
  let pendingBytes = 0;
  let carryCr = false;
  let endedWithLf = false;
  let scannedChars = 0;

  const feed = (decoded, flush) => {
    let raw = decoded;
    if (carryCr) {
      if (raw.length > 0 && raw[0] === "\n") {
        carryCr = false;
        raw = `\n${raw.slice(1)}`;
      } else if (raw.length > 0 || flush) {
        carryCr = false;
        raw = `\n${raw}`;
      }
    }
    if (!flush && raw.endsWith("\r")) {
      carryCr = true;
      raw = raw.slice(0, -1);
    }
    if (raw.includes("\r")) raw = raw.replace(/\r\n|\r/g, "\n");
    scannedChars += raw.length;
    const frames = [];
    if (!raw.length) return frames;

    let cursor = 0;
    if (endedWithLf && raw[0] === "\n") {
      frames.push(parts.join("").slice(0, -1));
      parts = [];
      pendingBytes = 0;
      endedWithLf = false;
      cursor = 1;
    }
    let boundary;
    while ((boundary = raw.indexOf("\n\n", cursor)) >= 0) {
      const piece = raw.slice(cursor, boundary);
      const pieceBytes = Buffer.byteLength(piece);
      if (pendingBytes + pieceBytes > maxBytes) throw new Error("Portable SSE frame exceeds 16 MiB");
      frames.push(parts.length ? `${parts.join("")}${piece}` : piece);
      parts = [];
      pendingBytes = 0;
      endedWithLf = false;
      cursor = boundary + 2;
    }
    const tail = cursor === 0 ? raw : raw.slice(cursor);
    if (tail.length) {
      pendingBytes += Buffer.byteLength(tail);
      // A final LF may be the first half of the blank-line delimiter.
      // Charge it as payload only when the next character rules that out.
      endedWithLf = tail.endsWith("\n");
      if (pendingBytes > maxBytes + Number(endedWithLf)) throw new Error("Portable SSE frame exceeds 16 MiB");
      parts.push(tail);
    }
    return frames;
  };

  return {
    push(chunk) {
      const decoded = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      return feed(decoded, false);
    },
    finish() {
      const frames = feed(decoder.decode(), true);
      if (parts.length) {
        if (pendingBytes > maxBytes) throw new Error("Portable SSE frame exceeds 16 MiB");
        const last = parts.join("");
        parts = [];
        pendingBytes = 0;
        endedWithLf = false;
        if (last.trim()) frames.push(last);
      }
      return frames;
    },
    get scannedChars() {
      return scannedChars;
    },
  };
}

/** Opt-in only. The owner supplies an authenticated upstream request closure. */
export async function startPortableCodeModeTransport({ send, onDiagnostic, clientApiKey, requireNestedDiscovery = false,
  idleTimeoutMs, scheduleTimeout = (callback, delay) => {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return () => clearTimeout(timer);
  } }) {
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    let cancelIdle;
    let timedOut = false;
    const progress = () => {
      cancelIdle?.();
      if (idleTimeoutMs !== undefined && !abort.signal.aborted) cancelIdle = scheduleTimeout(() => {
        timedOut = true;
        abort.abort(new Error("Portable upstream idle timeout"));
      }, idleTimeoutMs);
    };
    res.on("close", () => { cancelIdle?.(); abort.abort(); });
    const diagnose = (value) => {
      if (!onDiagnostic) return;
      try { onDiagnostic(typeof value === "function" ? value() : value); } catch { /* Diagnostics cannot change delivery. */ }
    };
    let phase = "request_parse";
    try {
      if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
      if (clientApiKey && req.headers.authorization !== `Bearer ${clientApiKey}`) { res.writeHead(401).end(); return; }
      const raw = await readBounded(req);
      const request = JSON.parse(raw);
      phase = "request_translation";
      // The model catalog forces Code Mode even with thread feature switches off.
      // Codex marks its temporary title thread in the turn metadata header.
      const title = isTitleTurn(req.headers);
      const { body, translateResponse, translateEvent } = title
        ? toolFreeTitleRequest(request)
        : translateCodeModeRequest(request);
      if (requireNestedDiscovery && !title) {
        const specs = [...request.tools ?? [], ...(Array.isArray(request.input) ? request.input : []).filter(item => item.type === "additional_tools").flatMap(item => item.tools ?? [])];
        if (specs.some(spec => spec.type === "namespace" && !["functions", "clock", "collaboration"].includes(spec.name)
          || spec.name?.startsWith("mcp__"))) throw new Error("Portable discovery requires third-party tools to stay inside Codex Code Mode.");
        const exec = body.tools.find(tool => tool.parameters?.properties?.code);
        if (!exec) throw new Error("Portable discovery requires Codex Code Mode.");
        if (bytes(exec) > 32 * 1024) throw new Error("Portable discovery bootstrap exceeds 32 KiB including core tools.");
      }
      diagnose(() => ({ stage: "request", inputBytes: Buffer.byteLength(raw), outputBytes: bytes(body), toolBytes: bytes(body.tools), toolCount: body.tools.length }));
      // Exactly one send. No retries of possibly accepted invocations.
      phase = "upstream_request";
      progress();
      const response = await send(body, abort.signal, req.headers);
      progress();
      if (!response.ok) {
        diagnose({ stage: "upstream_error", status: response.status });
        await response.body?.cancel();
        res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: `Portable upstream HTTP ${response.status}` } }));
        return;
      }
      const streaming = response.headers.get("content-type")?.includes("text/event-stream");
      phase = "response_translation";
      res.writeHead(200, { "Content-Type": request.stream ? "text/event-stream" : "application/json", "Cache-Control": "no-cache" });
      const emit = async (event) => {
        if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) await once(res, "drain", { signal: abort.signal });
      };
      if (!streaming) {
        const value = translateResponse(JSON.parse(await readBounded(response.body, progress)));
        if (request.stream) {
          await emit({ type: "response.created", response: { ...value, status: "in_progress", output: [] } });
          for (const [output_index, item] of (value.output ?? []).entries()) {
            await emit({ type: "response.output_item.added", output_index, item });
            await emit({ type: "response.output_item.done", output_index, item });
          }
          await emit({ type: "response.completed", response: value });
        } else res.write(JSON.stringify(value));
      } else {
        if (!request.stream) throw new Error("Buffered client requires a buffered upstream response");
        const parser = createPortableSseFrameParser(MAX_BYTES);
        const processFrame = async (frame) => {
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") return;
          const event = translateEvent(JSON.parse(data));
          if (event) await emit(event);
        };
        for await (const chunk of response.body) {
          if (chunk.length) progress();
          for (const frame of parser.push(chunk)) await processFrame(frame);
        }
        for (const frame of parser.finish()) await processFrame(frame);
      }
      res.end();
      diagnose({ stage: "completed" });
    } catch (error) {
      diagnose({ stage: "transport_error", phase, canceled: abort.signal.aborted });
      if (abort.signal.aborted && !timedOut) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(timedOut ? 504 : 400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: {
        message: timedOut ? "Portable upstream idle timeout" : error instanceof Error && portableErrors.has(error.message) ? error.message : "Portable Code Mode translation failed",
      } }));
    } finally { cancelIdle?.(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}
