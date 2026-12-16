/**
 * Extra request settings an enterprise gateway needs on every request to a
 * model provider: HTTP headers and URL query parameters.
 *
 * Codex reads both from a `model_providers.<id>` table (`http_headers`,
 * `env_http_headers`, `query_params`). PwrAgent never puts a header value on
 * Codex's command line, where every local user can read it: each header
 * reaches Codex as an `env_http_headers` entry naming an environment
 * variable, and the value travels in the App Server's environment only.
 *
 * A header value comes from one of three places:
 * - `value`: a plain value saved in PwrAgent's `config.toml`, for headers
 *   that are not secret (an org or team id).
 * - `env`: a variable in PwrAgent's own environment, which Codex reads
 *   itself. PwrAgent stores only the variable's name.
 * - `apiKey`: a key from the API key vault, with an optional prefix such as
 *   `Bearer `. The key stays in the main process.
 *
 * Query parameters have no environment form in Codex, so they are plain
 * values and Settings says not to put secrets in them.
 *
 * Error messages from this module name a field's position, never its value.
 */

import { isValidApiKeyId } from "./api-keys";

export type CodexProviderHeader =
  | { name: string; source: "value"; value: string }
  | { name: string; source: "env"; env: string }
  | { name: string; source: "apiKey"; apiKeyId?: string; prefix?: string };

export type CodexProviderHeaderSource = CodexProviderHeader["source"];

export type CodexProviderQueryParam = { name: string; value: string };

export const CODEX_PROVIDER_HEADER_LIMIT = 32;
export const CODEX_PROVIDER_QUERY_PARAM_LIMIT = 32;
export const CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH = 4096;
export const CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH = 64;
export const CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH = 2048;
const MAX_NAME_LENGTH = 128;

/** RFC 9110 `token`: the characters a header field name may hold. */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;
const QUERY_PARAM_NAME = /^[A-Za-z0-9._~-]+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const SINGLE_LINE = /^[^\0\r\n]*$/u;

/**
 * Headers Codex or the HTTP stack set themselves, and hop-by-hop headers the
 * portable-discovery bridge never forwards (`providerRequestHeaders`). A
 * gateway header with one of these names would be sent twice, break the
 * request framing, or silently never reach the provider.
 */
const RESERVED_HEADER_NAMES: ReadonlySet<string> = new Set([
  "content-length",
  "content-type",
  "host",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
  "content-encoding",
  "accept-encoding",
  "expect",
]);

export function isValidCodexProviderHeaderName(name: string): boolean {
  return name.length > 0
    && name.length <= MAX_NAME_LENGTH
    && HEADER_NAME.test(name)
    && !RESERVED_HEADER_NAMES.has(name.toLowerCase());
}

export function isValidCodexProviderQueryParamName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_NAME_LENGTH && QUERY_PARAM_NAME.test(name);
}

export function isValidCodexProviderHeaderEnvName(name: string): boolean {
  return ENV_NAME.test(name);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Throws on anything Codex could misread. Messages never include a value. */
export function validateCodexProviderHeaders(value: unknown, label: string): CodexProviderHeader[] {
  if (!Array.isArray(value) || value.length > CODEX_PROVIDER_HEADER_LIMIT) {
    throw new Error(`${label}.headers must be a list of at most ${CODEX_PROVIDER_HEADER_LIMIT} headers.`);
  }
  const seen = new Set<string>();
  return value.map((raw, index): CodexProviderHeader => {
    const field = `${label}.headers[${index}]`;
    const entry = record(raw);
    if (!entry) throw new Error(`${field} must be a table.`);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!isValidCodexProviderHeaderName(name)) {
      throw new Error(`${field}.name must be an HTTP header name that Codex does not set itself.`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`${field}.name is used twice.`);
    seen.add(key);
    switch (entry.source) {
      case "value": {
        const headerValue = typeof entry.value === "string" ? entry.value.trim() : undefined;
        if (headerValue === undefined || !headerValue || headerValue.length > CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH
          || !SINGLE_LINE.test(headerValue)) {
          throw new Error(`${field}.value must be a nonempty single line of at most ${CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH} characters.`);
        }
        return { name, source: "value", value: headerValue };
      }
      case "env": {
        const env = typeof entry.env === "string" ? entry.env.trim() : "";
        if (!isValidCodexProviderHeaderEnvName(env)) {
          throw new Error(`${field}.env must be an environment variable name.`);
        }
        return { name, source: "env", env };
      }
      case "apiKey": {
        const apiKeyId = typeof entry.apiKeyId === "string" ? entry.apiKeyId.trim() : "";
        if (apiKeyId && !isValidApiKeyId(apiKeyId)) {
          throw new Error(`${field}.apiKeyId must be a valid API key id.`);
        }
        const prefix = typeof entry.prefix === "string" ? entry.prefix : "";
        if (prefix.length > CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH || !SINGLE_LINE.test(prefix)) {
          throw new Error(`${field}.prefix must be a single line of at most ${CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH} characters.`);
        }
        return {
          name,
          source: "apiKey",
          ...(apiKeyId ? { apiKeyId } : {}),
          ...(prefix ? { prefix } : {}),
        };
      }
      default:
        throw new Error(`${field}.source must be value, env, or apiKey.`);
    }
  });
}

/**
 * Whether a gateway header is `Authorization`. A provider's own API key also
 * goes out as `Authorization`, so the two never combine.
 */
export function isCodexProviderAuthorizationHeader(header: Pick<CodexProviderHeader, "name">): boolean {
  return header.name.trim().toLowerCase() === "authorization";
}

/** A provider's `Authorization` gateway header, if it has one. */
export function findCodexProviderAuthorizationHeader(
  headers: readonly CodexProviderHeader[] | undefined,
): CodexProviderHeader | undefined {
  return headers?.find(isCodexProviderAuthorizationHeader);
}

/** Shown when a provider has both its own API key and an `Authorization` header. */
export const CODEX_PROVIDER_AUTHORIZATION_CLASH_MESSAGE =
  "has its own API key, which is sent as the Authorization header, so it cannot also have an Authorization gateway header. Remove the header or the key.";

export function validateCodexProviderQueryParams(value: unknown, label: string): CodexProviderQueryParam[] {
  if (!Array.isArray(value) || value.length > CODEX_PROVIDER_QUERY_PARAM_LIMIT) {
    throw new Error(`${label}.queryParams must be a list of at most ${CODEX_PROVIDER_QUERY_PARAM_LIMIT} parameters.`);
  }
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const field = `${label}.queryParams[${index}]`;
    const entry = record(raw);
    if (!entry) throw new Error(`${field} must be a table.`);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!isValidCodexProviderQueryParamName(name)) {
      throw new Error(`${field}.name must use letters, digits, ., _, ~ or -.`);
    }
    if (seen.has(name)) throw new Error(`${field}.name is used twice.`);
    seen.add(name);
    const paramValue = typeof entry.value === "string" ? entry.value.trim() : undefined;
    if (paramValue === undefined || paramValue.length > CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH || !SINGLE_LINE.test(paramValue)) {
      throw new Error(`${field}.value must be a single line of at most ${CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH} characters.`);
    }
    return { name, value: paramValue };
  });
}

/**
 * The environment variable that carries one header's value to the Codex App
 * Server. Positional, so renaming a header never leaves a stale variable.
 */
export function codexProviderHeaderEnv(providerId: string, index: number): string {
  // Ids may differ only by - and _, which both become _ here, so a hash of
  // the exact id keeps one provider's header out of another's variable.
  const readable = providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `PWRAGENT_CODEX_PROVIDER_${readable}_${providerIdHash(providerId)}_HEADER_${index}`;
}

/** FNV-1a over the id's UTF-16 code units, as 7 base-36 characters. */
function providerIdHash(providerId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < providerId.length; index += 1) {
    hash ^= providerId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).toUpperCase().padStart(7, "0");
}

/**
 * Variable names for the headers whose value PwrAgent supplies (`value` and
 * `apiKey`), keyed by header index. `env` headers name the operator's own
 * variable and are absent here.
 */
export function codexProviderHeaderEnvNames(
  providerId: string,
  headers: readonly CodexProviderHeader[],
): Map<number, string> {
  const names = new Map<number, string>();
  headers.forEach((header, index) => {
    if (header.source !== "env") names.set(index, codexProviderHeaderEnv(providerId, index));
  });
  return names;
}

/**
 * The `env_http_headers` table for one provider. A PwrAgent-supplied header
 * is named only when its variable is in this spawn's environment, so a
 * missing key leaves the header out instead of sending it empty.
 */
export function codexProviderEnvHttpHeaders(
  providerId: string,
  headers: readonly CodexProviderHeader[],
  hasEnv: (name: string) => boolean,
): Array<[header: string, env: string]> {
  const entries: Array<[string, string]> = [];
  headers.forEach((header, index) => {
    if (header.source === "env") {
      entries.push([header.name, header.env]);
      return;
    }
    const env = codexProviderHeaderEnv(providerId, index);
    if (hasEnv(env)) entries.push([header.name, env]);
  });
  return entries;
}

/** A TOML inline table of string values with quoted keys. */
export function tomlInlineStringTable(entries: ReadonlyArray<readonly [string, string]>): string {
  return `{ ${entries.map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(", ")} }`;
}

/**
 * The value PwrAgent hands Codex for a header it supplies, or undefined when
 * it has none. `apiKeySecret` is the decrypted vault key for an `apiKey`
 * header and is ignored otherwise.
 */
export function codexProviderHeaderEnvValue(
  header: CodexProviderHeader,
  apiKeySecret?: string,
): string | undefined {
  if (header.source === "value") return header.value;
  if (header.source === "apiKey") {
    return apiKeySecret ? `${header.prefix ?? ""}${apiKeySecret}` : undefined;
  }
  return undefined;
}

const CREDENTIAL_NAME = /(?:^|[-_.])(?:auth|authorization|api[-_]?key|key|token|secret|cookie|session|signature|sig|password|passwd|pwd|credential|credentials|bearer|jwt|code)(?:$|[-_.])|apikey|token|secret|password|cookie|signature|credential/iu;
const CREDENTIAL_VALUE = /^(?:bearer|basic|token|digest|negotiate)\s+\S/iu;
const AUTH_SCHEME = /^(?:bearer|basic|token|digest|negotiate)[ \t]+(?=\S)/iu;

/**
 * The auth scheme that opens a header value, such as `Bearer `, exactly as
 * written, or undefined. It is not secret: an imported credential header
 * keeps it as its prefix, so the vault key holds the credential alone and
 * the header goes out as the file sent it.
 */
export function codexProviderHeaderAuthScheme(value: string): string | undefined {
  return AUTH_SCHEME.exec(value.trim())?.[0];
}
const LONG_UNBROKEN = /^[A-Za-z0-9+/=_.:-]{24,}$/u;

/**
 * Whether a header or query parameter found in a Codex config file may hold
 * a credential. Import copies only values this calls safe; the rest come
 * across by name. Conservative on purpose: a false positive asks the
 * operator for a value they already have, a false negative copies a secret.
 */
export function looksLikeCredential(name: string, value: string): boolean {
  if (CREDENTIAL_NAME.test(name)) return true;
  const trimmed = value.trim();
  if (CREDENTIAL_VALUE.test(trimmed)) return true;
  // Long runs of token alphabet with no spaces and a digit look like keys;
  // a date or version such as `2025-04-01-preview` stays short enough.
  return LONG_UNBROKEN.test(trimmed) && /\d/u.test(trimmed) && /[A-Za-z]/u.test(trimmed);
}

/**
 * The headers and query parameters PwrAgent itself sends to a provider (model
 * discovery and Test connection), with every header value resolved. Main
 * process only: it holds secrets.
 */
export type CodexProviderGatewayRequest = {
  headers: Record<string, string>;
  query: Array<[name: string, value: string]>;
};

/** Add a provider's query parameters to a request URL, keeping existing ones. */
export function withCodexProviderQueryParams(
  url: string,
  query: ReadonlyArray<readonly [string, string]>,
): string {
  if (!query.length) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${query.map(([name, value]) =>
    `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join("&")}`;
}
