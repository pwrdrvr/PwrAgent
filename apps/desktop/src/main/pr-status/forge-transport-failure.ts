/** A forge request that failed in transit: no usable HTTP answer came back. */
export type ForgeTransportFailure = {
  /** Errno, undici or OpenSSL code from the failure's cause chain, when it has one. */
  code?: string;
  /** What happened, for the operator. Built here: raw transport text never leaves this module. */
  message: string;
  /** False when the same request would fail the same way, such as a rejected certificate. */
  retryable: boolean;
};

/** How messages name the storage GitHub redirects logs and artifacts to. Its real host adds nothing for the operator. */
export const FORGE_DOWNLOAD_SERVER = "GitHub's download server";

const MAX_CAUSE_DEPTH = 5;
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const NO_ROUTE_CODES = new Set(["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "EADDRNOTAVAIL"]);
const DROPPED_CODES = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "UND_ERR_SOCKET"]);
const CERTIFICATE_CODE = /CERT|^UNABLE_TO_|^ERR_TLS_|^ERR_SSL_/;

/**
 * The most specific code behind an error. `fetch` reports every connection
 * problem as "fetch failed" and keeps the reason in `cause`; a dual-stack
 * connect adds an AggregateError whose own code may be absent.
 */
export function transportErrorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === "object"; depth++) {
    const { code, cause, errors } = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === "string" && CODE_PATTERN.test(code)) return code;
    current = cause ?? (Array.isArray(errors) ? errors[0] : undefined);
  }
  return undefined;
}

/** Undefined when the error is not a transport failure, such as a bug or a refused request. */
export function describeForgeTransportFailure(error: unknown, host: string, timeoutMs = 30_000): ForgeTransportFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "TimeoutError") {
    return { message: `${host} did not finish answering within ${Math.round(timeoutMs / 1000)} seconds.`, retryable: true };
  }
  const code = transportErrorCode(error);
  const failure = (message: string, retryable = true): ForgeTransportFailure =>
    ({ ...(code ? { code } : {}), message: `${message}${code ? ` (${code})` : ""}.`, retryable });
  if (code) {
    if (TIMEOUT_CODES.has(code)) return failure(`The connection to ${host} timed out`);
    if (DNS_CODES.has(code)) return failure(`Could not look up the address of ${host}`);
    if (NO_ROUTE_CODES.has(code)) return failure(`There is no network route to ${host}`);
    if (DROPPED_CODES.has(code)) return failure(`The connection to ${host} dropped before it answered`);
    if (code === "ECONNREFUSED") return failure(`${host} refused the connection`);
    if (CERTIFICATE_CODE.test(code)) return failure(`The secure connection to ${host} could not be verified`, false);
  }
  // undici's own wording for a request, or a response body, that lost its connection.
  if (error instanceof TypeError && (error.message === "fetch failed" || error.message === "terminated")) {
    return failure(`The connection to ${host} failed`);
  }
  return undefined;
}
