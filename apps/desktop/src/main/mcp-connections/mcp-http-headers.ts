import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isValidMcpHttpHeaderName,
  MCP_HTTP_HEADER_LIMITS,
  type McpHttpHeaderEntry,
  type McpHttpHeaderInput,
} from "@pwragent/shared/contracts/mcp-connections";
import { resolveHostSpawnEnv } from "../host-spawn-env";
import { isMcpRoutingHeader } from "./mcp-http-routing";

const ENV_REF_PATTERN = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;
const HEADER_VALUE_CONTROL_PATTERN = /[\r\n\0]/;

export type PreparedRemoteHttpHeaders = {
  headers: McpHttpHeaderEntry[];
  secretValues: Record<string, string>;
};

/**
 * Validate and normalize HTTP headers for storage. Plain headers stay in
 * `config.toml`; secret headers store only their names in config and keep
 * values in `McpRemoteSecretVault`.
 */
export function prepareRemoteHttpHeaders(
  input: readonly McpHttpHeaderInput[] | undefined,
  existingSecrets: Readonly<Record<string, string>> = {},
): PreparedRemoteHttpHeaders {
  if (!input || input.length === 0) {
    return { headers: [], secretValues: Object.create(null) as Record<string, string> };
  }
  if (input.length > MCP_HTTP_HEADER_LIMITS.headers) {
    throw new Error(`A remote MCP server can have at most ${MCP_HTTP_HEADER_LIMITS.headers} HTTP headers.`);
  }
  const seen = new Set<string>();
  const plain: McpHttpHeaderEntry[] = [];
  const secret: McpHttpHeaderEntry[] = [];
  const secretValues = Object.create(null) as Record<string, string>;

  for (const raw of input) {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) throw new Error("Enter a name for every HTTP header.");
    if (!isValidMcpHttpHeaderName(name)) {
      throw new Error(`"${name}" is not an allowed HTTP header name.`);
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`HTTP header "${name}" is listed more than once.`);
    }
    seen.add(lower);

    if (raw.secret) {
      let value: string | undefined;
      if (raw.value === undefined) {
        value = findStoredSecretHeader(existingSecrets, name);
        if (value === undefined) {
          throw new Error(`Enter a value for secret header "${name}".`);
        }
      } else {
        if (raw.value.length === 0) {
          throw new Error(`Enter a value for secret header "${name}".`);
        }
        value = raw.value;
      }
      validateHeaderValue(name, value);
      secretValues[name] = value;
      secret.push({ name, secret: true });
    } else {
      const value = raw.value ?? "";
      validateHeaderValue(name, value);
      plain.push({ name, secret: false, value });
    }
  }

  return {
    headers: [...plain, ...secret],
    secretValues,
  };
}

/**
 * Expand `${NAME}`, `${NAME:-default}`, and `${env:NAME}` references inside a
 * plain HTTP header value using the host/login-shell environment. Throws with
 * the unset variable name if a required reference has no value.
 */
export function expandHttpHeaderTemplate(
  headerName: string,
  template: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (!template.includes("${")) return template;
  const expanded = template.replace(ENV_REF_PATTERN, (_match, varName: string, fallback?: string) => {
    const value = env[varName];
    if (value !== undefined) return value;
    if (fallback !== undefined) return fallback;
    throw new Error(
      `HTTP header "${headerName}" references environment variable ${varName}, which is not set.`,
    );
  });
  validateHeaderValue(headerName, expanded);
  return expanded;
}

/**
 * Resolve stored plain and secret headers into concrete key/value pairs for an
 * outbound request. Secret headers are never template-expanded so literal `$`
 * sequences in tokens or passwords are preserved verbatim.
 */
export async function resolveRemoteHttpHeaders(
  headers: readonly McpHttpHeaderEntry[] | undefined,
  secretValues: Readonly<Record<string, string>>,
  options: {
    skipAuthorization?: boolean;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<Record<string, string>> {
  if (!headers || headers.length === 0) return {};
  const needsEnv = headers.some((entry) => !entry.secret && (entry.value ?? "").includes("${"));
  const env = needsEnv ? (options.env ?? await resolveHostSpawnEnv()) : {};
  const resolved: Record<string, string> = {};
  for (const entry of headers) {
    if (options.skipAuthorization && entry.name.toLowerCase() === "authorization") {
      continue;
    }
    if (entry.secret) {
      const value = findStoredSecretHeader(secretValues, entry.name);
      if (value === undefined) {
        throw new Error(
          `Stored secret for HTTP header "${entry.name}" is unavailable. Edit the connection and enter it again.`,
        );
      }
      validateHeaderValue(entry.name, value);
      resolved[entry.name] = value;
    } else {
      resolved[entry.name] = expandHttpHeaderTemplate(entry.name, entry.value ?? "", env);
    }
  }
  return resolved;
}

/**
 * Wrap a per-hop `FetchLike` (passed inside `createMcpSafeFetch`) so configured
 * static/secret headers are attached ONLY to hops targeting the MCP server's
 * own origin. Wrapping the inner hop fetch ensures custom headers are never
 * stored in `createMcpSafeFetch`'s redirect state or leaked on cross-origin
 * GET/HEAD redirects.
 */
export function createRemoteHeadersFetch(
  fetchFn: FetchLike,
  serverOrigin: string,
  resolveHeaders: () => Promise<Record<string, string>>,
): FetchLike {
  return async (input, init) => {
    const targetUrl = new URL(input);
    if (targetUrl.origin !== serverOrigin) {
      return await fetchFn(input, init);
    }
    const configured = await resolveHeaders();
    const entries = Object.entries(configured);
    if (entries.length === 0) {
      return await fetchFn(input, init);
    }
    const headers = new Headers(init?.headers);
    const routed = headers.has("Mcp-Method") && headers.has("MCP-Protocol-Version");
    for (const [name, value] of entries) {
      if (routed && isMcpRoutingHeader(name)) continue;
      // Preserve an explicit Authorization already placed by OAuth fetch.
      if (name.toLowerCase() === "authorization" && headers.has("authorization")) {
        continue;
      }
      headers.set(name, value);
    }
    return await fetchFn(input, { ...init, headers });
  };
}

function validateHeaderValue(name: string, value: string): void {
  if (value.length > MCP_HTTP_HEADER_LIMITS.valueLength) {
    throw new Error(`HTTP header "${name}" exceeds ${MCP_HTTP_HEADER_LIMITS.valueLength} characters.`);
  }
  if (HEADER_VALUE_CONTROL_PATTERN.test(value)) {
    throw new Error(`HTTP header "${name}" cannot contain line breaks or control characters.`);
  }
}

function findStoredSecretHeader(
  secrets: Readonly<Record<string, string>>,
  name: string,
): string | undefined {
  if (Object.hasOwn(secrets, name) && secrets[name]!.length > 0) {
    return secrets[name];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(secrets)) {
    if (key.toLowerCase() === lower && value.length > 0) return value;
  }
  return undefined;
}
