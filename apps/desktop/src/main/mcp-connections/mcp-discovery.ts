import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { McpError } from "@modelcontextprotocol/sdk/types.js";
import { getMainLogger } from "../log";
import { lazyModule } from "../lazy-module";
import { isMcpError, isStreamableHttpError, mcpTypes } from "./mcp-sdk";
import type { McpContextMethod } from "./mcp-gateway-context";

const log = getMainLogger("pwragent:mcp-connections");

// Slow responses and phases stay visible at the default info level.
export const MCP_SLOW_DIAGNOSTIC_MS = 5_000;

export type McpDiscoveryPhase = "registration" | "initialize" | "tools/list" | "auth/refresh" | McpContextMethod;
export const mcpDiscoveryContext = new AsyncLocalStorage<McpDiscovery>();
export const mcpDiscoveryPhaseContext = new AsyncLocalStorage<{ phase: McpDiscoveryPhase; page?: number }>();
export const mcpRequestSignalContext = new AsyncLocalStorage<AbortSignal>();

// The SDK carries error.data through the in-process response handler.
// Require the local class so server-supplied data cannot claim an HTTP 401.
export class McpTransportFailure {
  constructor(readonly status?: number, readonly networkCode?: string) {}
}

// Never retain upstream text: HTTP errors may embed response bodies, URLs,
// headers, or credentials. These allowlisted fields still identify the failure.
export function discoveryFailure(error: unknown, signal?: AbortSignal) {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const causes: Record<string, unknown>[] = [value];
  for (let depth = 0; depth < 3; depth += 1) {
    const cause = causes[depth]?.cause;
    if (!cause || typeof cause !== "object") break;
    causes.push(cause as Record<string, unknown>);
  }
  const code = isMcpError(error) || isStreamableHttpError(error) ? error.code : undefined;
  const transport = isMcpError(error) && error.data instanceof McpTransportFailure ? error.data : undefined;
  const networkCode = transport?.networkCode ?? causes.map((entry) => entry.code).find((entry) =>
    typeof entry === "string" && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(entry));
  const status = transport?.status ?? (typeof value.status === "number" ? value.status
    : isStreamableHttpError(error) && code && code >= 400 && code <= 599 ? code : undefined);
  const kind = signal?.aborted
    ? signal.reason?.name === "TimeoutError" ? "deadline" : "cancelled"
    : code === -32001 ? "sdk_timeout"
    : value.name === "McpReauthorizationRequiredError" ? "authorization"
    : status ? "upstream_http"
    : networkCode ? "upstream_network" : "upstream_error";
  return {
    kind,
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(networkCode ? { networkCode } : {}),
    errorName: isStreamableHttpError(error) ? "StreamableHTTPError" : isMcpError(error) ? "McpError"
      : value.name === "McpReauthorizationRequiredError" ? "McpReauthorizationRequiredError"
      : error instanceof TypeError ? "TypeError" : error instanceof Error ? "Error" : "Unknown",
  };
}

// An attributed discovery failure. The class extends the SDK's McpError, so
// it is defined once the SDK has loaded.
const discoveryErrorClass = lazyModule(async () => {
  const { McpError } = await mcpTypes.load();
  return class McpDiscoveryError extends McpError {};
});

export function isMcpDiscoveryError(error: unknown): error is McpError {
  const McpDiscoveryError = discoveryErrorClass.loaded();
  return McpDiscoveryError !== undefined && error instanceof McpDiscoveryError;
}

export class McpDiscovery {
  readonly id = randomUUID();
  /** Set when any page of this catalog requires the same OAuth context. */
  catalogCredentialGeneration?: number;
  readonly startedAt = Date.now();
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(readonly connectionId: string, readonly deadlineAt: number, signal?: AbortSignal, private readonly context?: { threadId?: string; operation?: string; parentDiscoveryId?: string }) {
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.timer = setTimeout(() => this.controller.abort(new DOMException("MCP discovery deadline expired.", "TimeoutError")), Math.max(0, deadlineAt - Date.now()));
    this.timer.unref();
  }

  /** Native bridge pages are separate RPCs with a common parent. Owner
   * listings use one discovery throughout. Older bridges omit the parent. */
  get catalogReadId(): string | undefined {
    return this.context?.operation === "tools/list" ? this.context.parentDiscoveryId : this.id;
  }

  remaining(): number {
    if (Date.now() >= this.deadlineAt) {
      this.controller.abort(new DOMException("MCP discovery deadline expired.", "TimeoutError"));
    }
    this.signal.throwIfAborted();
    return Math.max(1, this.deadlineAt - Date.now());
  }

  async phase<T>(
    phase: McpDiscoveryPhase,
    operation: () => Promise<T>,
    page?: number | (() => number | undefined),
    preserveError = false,
  ): Promise<T> {
    const startedAt = Date.now();
    const resolvePage = (): number | undefined => (typeof page === "function" ? page() : page);
    const initialPage = resolvePage();
    const fields = { connectionId: this.connectionId, discoveryId: this.id, ...this.context, phase, ...(initialPage === undefined ? {} : { page: initialPage }) };
    log.debug("MCP discovery phase started", fields);
    try {
      this.remaining();
      const result = await waitForMcp(mcpDiscoveryContext.run(this, async () =>
        await mcpDiscoveryPhaseContext.run({ phase, page: initialPage }, operation)), this.signal);
      this.remaining();
      const elapsedMs = Date.now() - startedAt;
      const level = elapsedMs >= MCP_SLOW_DIAGNOSTIC_MS ? "info" : "debug";
      const completedPage = resolvePage();
      log[level]("MCP discovery phase completed", {
        ...fields,
        ...(completedPage === undefined ? {} : { page: completedPage }),
        elapsedMs,
      });
      return result;
    } catch (error) {
      // A nested phase already has the useful attribution.
      if (isMcpDiscoveryError(error)) throw error;
      const failedPage = resolvePage();
      const diagnostic = {
        ...fields,
        ...(failedPage === undefined ? {} : { page: failedPage }),
        ...discoveryFailure(error, this.signal),
        elapsedMs: Date.now() - this.startedAt,
      };
      log.warn("MCP discovery phase failed", diagnostic);
      if (preserveError && !this.signal.aborted) throw error;
      // These messages originate locally and contain no upstream content.
      // A local command's launch failure is composed by PwrAgent from the
      // exit status alone; its stderr travels separately, to Settings only.
      const localMessage = error instanceof Error && (
        error.message === "The MCP connection changed while its session was opening. Retry discovery."
        || error.name === "McpStdioLaunchError"
      ) ? error.message : undefined;
      const detail = diagnostic.kind === "deadline" ? "discovery deadline expired"
        : diagnostic.kind === "cancelled" ? "request cancelled"
        : diagnostic.kind === "sdk_timeout" ? "upstream MCP request timed out"
        : diagnostic.kind === "authorization" ? "reauthorization required in Settings → Plugins & MCPs"
        : diagnostic.status ? `upstream HTTP ${diagnostic.status}`
        : diagnostic.networkCode ? `upstream connection failed (${diagnostic.networkCode})` : "upstream request failed";
      const McpDiscoveryError = await discoveryErrorClass.load();
      throw new McpDiscoveryError(isMcpError(error) ? error.code : -32000, localMessage ?? `${this.connectionId}: ${phase}${failedPage === undefined ? "" : ` page ${failedPage}`} — ${detail} (discovery ${this.id}).`, diagnostic);
    }
  }

  close(): void { clearTimeout(this.timer); }
}

/** Detach a waiter without cancelling work owned by another request. */
export async function waitForMcp<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", abort);
    const abort = (): void => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}
