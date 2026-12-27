import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  BOAT_API_URL,
  boatStartBlockForCode,
  redactBoatApiKeys,
  type BoatStartBlock,
} from "@pwragent/shared/contracts/mcp-connections";

/**
 * The one place a Boat API key is attached to a request.
 *
 * The key is read for each request, so a disconnect or a new key applies to
 * the next call. Every request goes to Boat's fixed API address and refuses
 * redirects, so the bearer header cannot follow one to another host. Every
 * error this throws has had anything shaped like a Boat key removed, because
 * its message can reach an agent.
 *
 * `redact` removes the exact keys this process has sent. Tool results carry
 * file contents and command output, where a pattern would also rewrite
 * ordinary text such as `box_shadow_radius`.
 */

const KEY_REMOVED = "[Boat key removed]";

const REQUEST_TIMEOUT_MS = 60_000;
const ERROR_TEXT_LIMIT = 400;
/** A retry never waits longer than this; a longer Retry-After is reported. */
const MAX_RETRY_WAIT_MS = 10_000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSPORT_TIMEOUT_CODES = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

export type BoatHttpFetchOptions = {
  httpRequest?: typeof httpRequest;
  httpsRequest?: typeof httpsRequest;
};

/**
 * HTTP/HTTPS `FetchLike` built on Node's `node:http` / `node:https` client.
 *
 * Undici's default `globalThis.fetch` dispatcher enforces a 300 s
 * `headersTimeout`, which aborts blocking `boat/exec` commands (`timeoutSeconds`
 * up to 600 s) and workspace scripts with `UND_ERR_HEADERS_TIMEOUT` before
 * `BoatApi`'s own `AbortSignal.timeout` fires. Node's HTTP client imposes no
 * response-headers deadline when `timeout: 0`, so `init.signal` is the sole
 * deadline.
 */
export function createBoatHttpFetch(options: BoatHttpFetchOptions = {}): FetchLike {
  const sendHttp = options.httpRequest ?? httpRequest;
  const sendHttps = options.httpsRequest ?? httpsRequest;
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new TypeError(`Unsupported Boat HTTP protocol: ${url.protocol}`);
    }
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const payload = serializeRequestBody(init?.body);
    if (payload !== undefined && !headers.has("content-length")) {
      headers.set("content-length", String(payload.byteLength));
    }
    const requestFn = url.protocol === "https:" ? sendHttps : sendHttp;
    return await new Promise<Response>((resolveResponse, reject) => {
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const req = requestFn(url, {
        method,
        headers: Object.fromEntries(headers.entries()),
        timeout: 0,
        ...(signal ? { signal } : {}),
      }, (res) => {
        if (settled) {
          res.resume();
          return;
        }
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.resume();
          fail(new RangeError(`Unsupported Boat HTTP response status: ${status}`));
          return;
        }
        if (REDIRECT_STATUSES.has(status) && init?.redirect === "error") {
          res.resume();
          fail(new TypeError("Redirect is not allowed."));
          return;
        }
        let response: Response;
        try {
          const responseHeaders = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            responseHeaders.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          }
          if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
            res.resume();
            response = new Response(null, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            });
          } else {
            response = new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            });
          }
        } catch (error) {
          res.resume();
          fail(error);
          return;
        }
        settled = true;
        resolveResponse(response);
      });
      req.once("error", fail);
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  };
}

function serializeRequestBody(body: RequestInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new TypeError("Unsupported Boat HTTP request body type.");
}

function isTransportTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= 3 && current && typeof current === "object"; depth += 1) {
    const entry = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (entry.name === "TimeoutError") return true;
    if (typeof entry.code === "string" && TRANSPORT_TIMEOUT_CODES.has(entry.code)) return true;
    current = entry.cause;
  }
  return false;
}

export type BoatApiErrorKind = "not_connected" | "rejected" | "not_found" | "limited" | "unavailable" | "failed";

export class BoatApiError extends Error {
  constructor(
    message: string,
    readonly kind: BoatApiErrorKind,
    readonly status?: number,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(redactBoatApiKeys(message));
    this.name = "BoatApiError";
  }
}

export type BoatApiRequest = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Path segments under the API root. Each is percent-encoded here. */
  path: readonly string[];
  query?: Record<string, string | number | undefined>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Longer than the default for a waiting command. */
  timeoutMs?: number;
};

/**
 * What a request with the stored key taught PwrAgent about whether the
 * account can start another sandbox.
 *
 * - `limits`: Boat answered `GET /limits`. `since` is the account generation
 *   read when the request was sent, so an answer that a sandbox change
 *   overtook is not taken as current.
 * - `sandboxes_changed`: a create, resume, fork, stop or delete settled, so
 *   the account's running count may differ from the last one read. Settled
 *   includes a failure: a timed-out request may still have taken effect.
 * - `start_refused`: Boat refused a create, resume or fork for the account's
 *   limits or billing. It changed nothing at Boat. `since` is as for
 *   `limits`: a refusal Boat decided before a sandbox change settled says
 *   nothing about the account after it.
 */
export type BoatAccountEvent =
  | { kind: "limits"; limits: Record<string, unknown>; since: number }
  | { kind: "sandboxes_changed" }
  | { kind: "start_refused"; block: BoatStartBlock; code?: string; since: number };

/** What a request does to the account's running sandboxes. */
function boatLifecycleRequest(request: Pick<BoatApiRequest, "method" | "path">): "start" | "end" | undefined {
  const [root, , action, ...rest] = request.path;
  if (root !== "sandboxes" || rest.length > 0) return undefined;
  if (request.method === "POST" && request.path.length === 1) return "start";
  if (request.method === "DELETE" && request.path.length === 2) return "end";
  if (request.method !== "POST" || request.path.length !== 3) return undefined;
  if (action === "resume" || action === "fork") return "start";
  if (action === "stop") return "end";
  return undefined;
}

export type BoatApiOptions = {
  /** The stored key, or undefined when none is stored. */
  readKey: () => Promise<string | undefined>;
  fetchFn: FetchLike;
  /** Boat answered 401 or an expired-key 403 for the key just used. */
  onRejected?: () => void;
  /** Boat refused to create a sandbox because the stored key may not. */
  onCannotCreate?: () => void;
  /** What a stored-key request showed about the account's capacity. */
  onAccountEvent?: (event: BoatAccountEvent) => void;
  /** The account generation `limits` events carry as `since`. */
  accountGeneration?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export class BoatApi {
  /** Every key sent since launch, in memory only, for `redact`. */
  private readonly sentKeys = new Set<string>();

  constructor(private readonly options: BoatApiOptions) {}

  /** `text` without any key this process has sent to Boat. */
  redact(text: string): string {
    let redacted = text;
    for (const key of this.sentKeys) redacted = redacted.replaceAll(key, KEY_REMOVED);
    return redacted;
  }

  /** Uses the stored key. */
  async request(request: BoatApiRequest): Promise<Record<string, unknown>> {
    const key = await this.options.readKey();
    if (!key) {
      throw new BoatApiError(
        "Boat is not connected. The operator connects it in Settings → Plugins & MCPs.",
        "not_connected",
      );
    }
    return await this.requestWithKey(key, request, true);
  }

  /** Checks a key that is not stored yet. Never reports a rejection. */
  async requestWithKey(
    key: string,
    request: BoatApiRequest,
    stored = false,
  ): Promise<Record<string, unknown>> {
    this.sentKeys.add(key);
    if (!stored) return await this.attempts(key, request, false);
    const lifecycle = boatLifecycleRequest(request);
    const isLimits = request.method === "GET" && request.path.length === 1 && request.path[0] === "limits";
    const since = this.options.accountGeneration?.() ?? 0;
    let refused = false;
    try {
      const body = await this.attempts(key, request, true);
      if (isLimits) this.options.onAccountEvent?.({ kind: "limits", limits: body, since });
      return body;
    } catch (error) {
      const block = lifecycle === "start" && error instanceof BoatApiError && (error.status === 402 || error.status === 429)
        ? boatStartBlockForCode(error.code)
        : undefined;
      if (block) {
        refused = true;
        this.options.onAccountEvent?.({
          kind: "start_refused", block, since,
          ...(error instanceof BoatApiError && error.code ? { code: error.code } : {}),
        });
      }
      throw error;
    } finally {
      if (lifecycle && !refused) this.options.onAccountEvent?.({ kind: "sandboxes_changed" });
    }
  }

  private async attempts(
    key: string,
    request: BoatApiRequest,
    stored: boolean,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await this.send(key, request);
      if (answer.ok) return answer.body;
      const error = answer.error;
      if (error.kind === "rejected" && stored) this.options.onRejected?.();
      if (
        stored
        && error.code === "api_key_action_forbidden"
        && request.method === "POST"
        && request.path.length === 1
        && request.path[0] === "sandboxes"
      ) {
        this.options.onCannotCreate?.();
      }
      const waitMs = retryWaitMs(error);
      if (attempt > 0 || waitMs === undefined) throw error;
      await (this.options.sleep ?? sleep)(waitMs, request.signal);
    }
  }

  private async send(
    key: string,
    request: BoatApiRequest,
  ): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: BoatApiError }> {
    const url = new URL(`${BOAT_API_URL}/${request.path.map(encodeURIComponent).join("/")}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const timeout = AbortSignal.timeout(request.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.options.fetchFn(url, {
        method: request.method,
        headers: {
          accept: "application/json",
          ...(request.body ? { "content-type": "application/json" } : {}),
          ...request.headers,
          authorization: `Bearer ${key}`,
        },
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        redirect: "error",
        signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      });
    } catch (cause) {
      if (request.signal?.aborted) throw cause;
      return {
        ok: false,
        error: new BoatApiError(
          timeout.aborted || isTransportTimeoutError(cause)
            ? "Boat did not answer in time."
            : "Could not reach Boat.",
          "unavailable",
        ),
      };
    }
    const text = await response.text().catch(() => "");
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // A non-JSON answer is described by its status alone.
    }
    if (response.ok && body.ok !== false) return { ok: true, body };
    return { ok: false, error: describeFailure(response, body) };
  }
}

function describeFailure(response: Response, body: Record<string, unknown>): BoatApiError {
  const status = response.status;
  const code = typeof body.code === "string" ? body.code.slice(0, 80) : undefined;
  const detail = body.error && typeof body.error === "object"
    ? (body.error as { message?: unknown }).message
    : body.error ?? body.message;
  const said = typeof detail === "string" && detail.trim()
    ? redactBoatApiKeys(detail.trim()).slice(0, ERROR_TEXT_LIMIT)
    : undefined;
  const retryAfter = Number(response.headers.get("retry-after"));
  const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined;
  if (status === 401 || code === "api_key_expired") {
    return new BoatApiError(
      "Boat rejected the stored API key. The operator reconnects Boat in Settings → Plugins & MCPs.",
      "rejected", status, code,
    );
  }
  if (code === "api_key_action_forbidden" || code === "api_key_sandbox_forbidden") {
    return new BoatApiError(
      `The stored Boat API key is not allowed to do this (${code}). The operator replaces it by signing in to Boat again in Settings → Plugins & MCPs.`,
      "failed", status, code,
    );
  }
  if (status === 404) {
    return new BoatApiError(said ?? "Boat reports that this does not exist (404).", "not_found", status, code);
  }
  if (status === 402 || status === 429) {
    return new BoatApiError(
      `${said ?? "Boat refused this for the account's plan or limits"} (${code ?? status}).${
        retryAfterSeconds ? ` Retry after ${Math.ceil(retryAfterSeconds)} s.` : ""
      }`,
      "limited", status, code, retryAfterSeconds,
    );
  }
  if (status === 503) {
    return new BoatApiError(
      `${said ?? "Boat is temporarily unavailable"} (${code ?? status}).`,
      "unavailable", status, code, retryAfterSeconds,
    );
  }
  return new BoatApiError(`${said ?? "Boat reported an error"} (${code ?? status}).`, "failed", status, code);
}

/**
 * One retry, and only where Boat says a retry is the answer: no machine was
 * ready, or a start-rate limit that clears within seconds. A full plan or an
 * unpaid account is reported at once.
 */
function retryWaitMs(error: BoatApiError): number | undefined {
  if (error.code === "no_ready_machine") return 5_000;
  if (error.code === "rate_limited" && error.retryAfterSeconds !== undefined) {
    const waitMs = error.retryAfterSeconds * 1_000;
    return waitMs <= MAX_RETRY_WAIT_MS ? waitMs : undefined;
  }
  return undefined;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort(): void {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Cancelled."));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}
