import {
  isCodexTomlTable,
  parseCodexConfigToml,
  type CodexTomlTable,
} from "./codex-config-toml";
import {
  isMcpHeaderEnvReference,
  MCP_STDIO_ENV_NAME_PATTERN,
  splitMcpCommandLine,
  type McpOAuthClientInput,
} from "./contracts/mcp-connections";
import { GITHUB_MCP_PUBLIC_HOST, githubMcpServerUrlHost } from "./github-mcp";
import { isMcpIpcUrl, parseMcpIpcUrl } from "./mcp-ipc-url";

export type McpPasteSourceFormat =
  | "remote_url"
  | "stdio_command"
  | "json_single"
  | "json_multi"
  | "toml_single"
  | "toml_multi"
  | "cli_claude"
  | "cli_codex"
  | "cli_gemini";

export type ParsedMcpSecretReason = "name" | "value";

export type ParsedMcpEnvEntry = {
  name: string;
  value: string;
  secret: boolean;
  secretReason?: ParsedMcpSecretReason;
  placeholder: boolean;
};

export type ParsedMcpHeaderEntry = {
  name: string;
  value: string;
  secret: boolean;
  secretReason?: ParsedMcpSecretReason;
  placeholder: boolean;
};

export type ParsedMcpRemoteDraft = {
  kind: "remote";
  suggestedName: string;
  /** True when the paste named this server (a config key or name field), so the name outranks the server's own serverInfo name. */
  nameFromConfig?: boolean;
  serverUrl: string;
  transport?: "http" | "sse" | "ipc";
  headers: ParsedMcpHeaderEntry[];
  /** Optional pre-registered OAuth client from a pasted config. */
  oauthClient?: McpOAuthClientInput;
  /** Extracted from Authorization: Bearer on unix:// or pipe:// local IPC URLs. */
  ipcBearerToken?: string;
  disabled?: boolean;
  warnings: string[];
};

export type ParsedMcpStdioDraft = {
  kind: "stdio";
  suggestedName: string;
  /** True when the paste named this server (a config key or name field), so the name outranks the server's own serverInfo name. */
  nameFromConfig?: boolean;
  command: string;
  args: string[];
  cwd?: string;
  env: ParsedMcpEnvEntry[];
  disabled?: boolean;
  warnings: string[];
};

export type ParsedMcpConnectionDraft = ParsedMcpRemoteDraft | ParsedMcpStdioDraft;

export type McpPasteParseResult =
  | {
      ok: true;
      format: McpPasteSourceFormat;
      drafts: ParsedMcpConnectionDraft[];
      warnings: string[];
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Env var names that typically hold credentials and must route to
 * `McpStdioSecretVault` rather than plaintext `config.toml`.
 */
const SECRET_ENV_NAME_PATTERN =
  /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|CREDENTIAL|BEARER|COOKIE|_KEY$|^KEY$|(?:^|_)(?:PWD|PAT|AUTH)(?:$|_)/i;

const SECRET_HEADER_NAME_PATTERN =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-secret-key|x-token|cookie|set-cookie)$|(?:token|secret|key|auth|password|credential|bearer)/i;

/** Well-known credential prefixes across common developer platforms. */
const KNOWN_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /^sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}$/,
  /^sk_(?:live|test)_[A-Za-z0-9]{12,}$/,
  /^rk_(?:live|test)_[A-Za-z0-9]{12,}$/,
  /^gh[pousr]_[A-Za-z0-9_]{16,}$/,
  /^github_pat_[A-Za-z0-9_]{16,}$/,
  /^glpat-[A-Za-z0-9_-]{16,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^xapp-[A-Za-z0-9-]{10,}$/,
  /^lin_api_[A-Za-z0-9_-]{16,}$/,
  /^(?:boat|box)_[A-Za-z0-9_-]{8,}$/,
  /^(?:AKIA|ASIA)[0-9A-Z]{16}$/,
  /^AIza[0-9A-Za-z_-]{20,}$/,
  /^npm_[A-Za-z0-9]{16,}$/,
  /^pypi-[A-Za-z0-9_-]{16,}$/,
  /^hf_[A-Za-z0-9]{16,}$/,
  /^re_[A-Za-z0-9_]{16,}$/,
  /^sbp_[A-Za-z0-9]{16,}$/,
  /^ntn_[A-Za-z0-9]{16,}$/,
  /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/,
  /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/,
];

const PLACEHOLDER_EXACT_PATTERN =
  /^(?:your[_ -]?(?:api[_ -]?key|token|secret|password|pat|key|credentials?|auth[_ -]?token|bearer[_ -]?token)(?:[_ -]?here)?|change[_ -]?me|replace[_ -]?me|insert[_ -]?(?:your[_ -]?)?(?:api[_ -]?key|token|secret|key)(?:[_ -]?here)?|put[_ -]?your[_ -]?.+|todo|placeholder|example[_ -]?(?:api[_ -]?key|token|secret|key)|my[_ -]?(?:api[_ -]?key|token|secret)|dummy[_ -]?(?:key|token|secret)|test[_ -]?(?:key|token|secret)|x{3,}|\*{3,}|•{3,}|\.{3,})$/i;

const PLACEHOLDER_WRAPPED_PATTERN =
  /^(?:<[^<>]{1,64}>|\[[^[\]]{1,64}\]|\{\{[^{}]{1,64}\}\}|\$\{[A-Za-z0-9_.:-]+\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;

const URL_WITH_USERINFO_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;

const GENERIC_SERVER_INFO_NAMES = new Set([
  "default",
  "fastmcp",
  "mcp",
  "mcp server",
  "mcp-server",
  "mcp_server",
  "modelcontextprotocol",
  "rmcp",
  "server",
  "unknown",
  "unnamed",
]);

/**
 * True when an MCP `initialize` `serverInfo.name` is a generic SDK default
 * (for example Rust `rmcp`'s `Implementation::default().name === "rmcp"`)
 * rather than a meaningful server display name.
 */
export function isGenericMcpServerInfoName(name: string | undefined): boolean {
  const normalized = name?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";
  return normalized.length === 0 || GENERIC_SERVER_INFO_NAMES.has(normalized);
}

/** Return `name` trimmed when it is a meaningful `serverInfo.name`, otherwise `undefined`. */
export function usableMcpServerInfoName(name: string | undefined): string | undefined {
  const trimmed = name?.trim();
  if (!trimmed || isGenericMcpServerInfoName(trimmed)) return undefined;
  return trimmed;
}

const GENERIC_PACKAGE_SEGMENTS = new Set([
  "index",
  "main",
  "server",
  "cli",
  "bin",
  "dist",
  "build",
  "src",
  "lib",
  "app",
  "mcp",
  "mcp-server",
  "server-mcp",
]);

const RUNNER_COMMANDS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "uv",
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "pipx",
  "docker",
  "podman",
  "cargo",
  "go",
  "ruby",
  "java",
  "dotnet",
  "sh",
  "bash",
  "zsh",
  "cmd",
  "pwsh",
  "powershell",
]);

const NON_SECRET_PATH_PREFIX = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:\\|https?:\/\/)/;

/** True when a value looks like an unreplaced documentation placeholder or env interpolation. */
export function isPlaceholderSecretValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  // Unwrap `Bearer <placeholder>` or `Token <placeholder>` so header placeholders are detected too.
  const schemeMatch = /^(?:Bearer|Token|Basic|ApiKey)\s+(.+)$/i.exec(trimmed);
  const candidate = schemeMatch ? schemeMatch[1]!.trim() : trimmed;
  if (!candidate) return false;
  if (PLACEHOLDER_WRAPPED_PATTERN.test(candidate)) return true;
  if (PLACEHOLDER_EXACT_PATTERN.test(candidate)) return true;
  // Catch embedded `${ENV_VAR}` references or `<YOUR_TOKEN>` / `<password>` inside composite values.
  if (/\$\{[A-Za-z0-9_.:-]+\}/.test(candidate)) return true;
  if (/<(?:your|my|insert|replace|api|token|secret|key|pass(?:word)?|pwd|cred(?:ential)?s?)[^<>]*>/i.test(candidate)) {
    return true;
  }
  return false;
}

/** True when an env variable name suggests it carries a secret. */
export function looksLikeSecretEnvName(name: string): boolean {
  return SECRET_ENV_NAME_PATTERN.test(name.trim());
}

/** True when an HTTP header name suggests it carries a secret. */
export function looksLikeSecretHeaderName(name: string): boolean {
  return SECRET_HEADER_NAME_PATTERN.test(name.trim());
}

function shannonEntropy(text: string): number {
  if (text.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of text) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * True when a value itself looks like a live credential (known token prefix,
 * Bearer/Basic header, credential-bearing URL, or high-entropy opaque token).
 */
export function looksLikeSecretValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed || isPlaceholderSecretValue(trimmed)) return false;

  const bearerMatch = /^(?:Bearer|Basic)\s+(\S+)$/i.exec(trimmed);
  if (bearerMatch) {
    const token = bearerMatch[1]!;
    return !isPlaceholderSecretValue(token) && token.length >= 6;
  }

  if (URL_WITH_USERINFO_PATTERN.test(trimmed)) return true;

  for (const pattern of KNOWN_SECRET_VALUE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  // High-entropy opaque strings: no whitespace, not a filesystem path or plain URL.
  if (
    trimmed.length >= 20
    && !/\s/.test(trimmed)
    && !NON_SECRET_PATH_PREFIX.test(trimmed)
    && !/^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(trimmed)
  ) {
    // Pure hex token >= 32 chars (e.g., 128-bit+ API keys)
    if (/^[0-9a-f]{32,}$/i.test(trimmed) && shannonEntropy(trimmed) >= 3.0) {
      return true;
    }
    const hasLower = /[a-z]/.test(trimmed);
    const hasUpper = /[A-Z]/.test(trimmed);
    const hasDigit = /[0-9]/.test(trimmed);
    const classCount = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0);
    if (classCount >= 2 && shannonEntropy(trimmed) >= 3.6) {
      return true;
    }
  }

  return false;
}

/** Classify a stdio environment variable for secret routing and placeholder warnings. */
export function classifyMcpEnvEntry(name: string, value: string): ParsedMcpEnvEntry {
  const trimmedName = name.trim();
  const placeholder = isPlaceholderSecretValue(value);
  if (looksLikeSecretEnvName(trimmedName)) {
    return {
      name: trimmedName,
      value,
      secret: true,
      secretReason: "name",
      placeholder,
    };
  }
  if (looksLikeSecretValue(value)) {
    return {
      name: trimmedName,
      value,
      secret: true,
      secretReason: "value",
      placeholder: false,
    };
  }
  return {
    name: trimmedName,
    value,
    secret: false,
    placeholder,
  };
}

/** Classify an HTTP header for secret routing and placeholder warnings. */
export function classifyMcpHeaderEntry(name: string, value: string): ParsedMcpHeaderEntry {
  const trimmedName = name.trim();
  // Pure `${ENV_VAR}` / `${env:ENV_VAR}` header references are expanded at
  // request time on the owning host and carry no literal secret value.
  if (isMcpHeaderEnvReference(value)) {
    return {
      name: trimmedName,
      value: value.trim(),
      secret: false,
      placeholder: false,
    };
  }
  const placeholder = isPlaceholderSecretValue(value);
  if (looksLikeSecretHeaderName(trimmedName)) {
    return {
      name: trimmedName,
      value,
      secret: true,
      secretReason: "name",
      placeholder,
    };
  }
  if (looksLikeSecretValue(value)) {
    return {
      name: trimmedName,
      value,
      secret: true,
      secretReason: "value",
      placeholder: false,
    };
  }
  return {
    name: trimmedName,
    value,
    secret: false,
    placeholder,
  };
}

/**
 * Strip JSONC `//` line comments, `/* ... *\/` block comments, and trailing
 * commas before `}` or `]` without disturbing string contents.
 */
export function stripJsoncCommentsAndTrailingCommas(input: string): string {
  // Pass 1: remove comments outside string literals, preserving newlines.
  let withoutComments = "";
  let inString = false;
  let index = 0;
  while (index < input.length) {
    const ch = input[index]!;
    const next = input[index + 1];
    if (inString) {
      withoutComments += ch;
      if (ch === "\\" && next !== undefined) {
        withoutComments += next;
        index += 2;
        continue;
      }
      if (ch === "\"") inString = false;
      index += 1;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      withoutComments += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      index += 2;
      while (index < input.length && input[index] !== "\n" && input[index] !== "\r") {
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      index += 2;
      while (index < input.length) {
        if (input[index] === "*" && input[index + 1] === "/") {
          index += 2;
          break;
        }
        if (input[index] === "\n") withoutComments += "\n";
        index += 1;
      }
      continue;
    }
    withoutComments += ch;
    index += 1;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside string literals.
  let result = "";
  inString = false;
  index = 0;
  while (index < withoutComments.length) {
    const ch = withoutComments[index]!;
    const next = withoutComments[index + 1];
    if (inString) {
      result += ch;
      if (ch === "\\" && next !== undefined) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === "\"") inString = false;
      index += 1;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      result += ch;
      index += 1;
      continue;
    }
    if (ch === ",") {
      let lookahead = index + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) {
        lookahead += 1;
      }
      const closing = withoutComments[lookahead];
      if (closing === "}" || closing === "]") {
        index += 1;
        continue;
      }
    }
    result += ch;
    index += 1;
  }
  return result;
}

function humanizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^@[^/]+\//, "")
    .replace(/@[^@]+$/, "")
    .replace(/^(?:mcp[-_]?server[-_]?|server[-_]?|mcp[-_]?)/i, "")
    .replace(/(?:[-_]?mcp[-_]?server|[-_]?mcp|[-_]?server)$/i, "")
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  const source = cleaned || raw.trim();
  const words = source
    .split(/[-_./\s]+/)
    .filter(Boolean)
    .map((word) => {
      if (word.toLowerCase() === "1password") return "1Password";
      if (word.toLowerCase() === "github") return "GitHub";
      if (word.toLowerCase() === "gitlab") return "GitLab";
      if (word.toLowerCase() === "openai") return "OpenAI";
      if (word.toLowerCase() === "mcp") return "MCP";
      if (word.toLowerCase() === "aws") return "AWS";
      if (word.toLowerCase() === "sql" || word.toLowerCase() === "sqlite") {
        return word.toLowerCase() === "sqlite" ? "SQLite" : "SQL";
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    });
  return words.join(" ") || "MCP server";
}

type ParsedHttpUrl = {
  protocol: "http:" | "https:";
  hasUserInfo: boolean;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
  hrefWithoutCredentialsAndHash: string;
};

const MAX_SUGGESTED_NAME_LENGTH = 80;

/** Remote metadata is untrusted. Only offer a single, visible line that fits the Name field. */
export function usableRemoteMcpDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  if (name.length > MAX_SUGGESTED_NAME_LENGTH
    || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
    || !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(name)) return undefined;
  return usableMcpServerInfoName(name);
}

function clampSuggestedName(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return "MCP server";
  if (collapsed.length <= MAX_SUGGESTED_NAME_LENGTH) return collapsed;
  return collapsed.slice(0, MAX_SUGGESTED_NAME_LENGTH).trimEnd() || "MCP server";
}

// WHATWG URL forbidden host code points (plus non-empty non-consecutive dot labels).
const VALID_HOSTNAME_PATTERN =
  /^[a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63})*\.?$/i;

function isValidIpv4Address(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function isValidIpv6Literal(inner: string): boolean {
  if (!inner.includes(":") || !/^[0-9a-f:.]+$/i.test(inner)) return false;
  const halves = inner.split("::");
  if (halves.length > 2) return false;
  const parseSide = (side: string, allowIpv4Tail: boolean): number | undefined => {
    if (!side) return 0;
    const parts = side.split(":");
    let groups = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        if (!isValidIpv4Address(part)) return undefined;
        groups += 2;
      } else if (/^[0-9a-f]{1,4}$/i.test(part)) {
        groups += 1;
      } else {
        return undefined;
      }
    }
    return groups;
  };
  const left = parseSide(halves[0]!, halves.length === 1);
  if (left === undefined) return false;
  if (halves.length === 1) return left === 8;
  const right = parseSide(halves[1]!, true);
  if (right === undefined) return false;
  return left + right < 8;
}

/** Hand-parsed HTTP(S) URL: `@pwragent/shared` runs without DOM or Node globals. */
function parseHttpUrlParts(raw: string): ParsedHttpUrl | undefined {
  const trimmed = raw.trim();
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  const match = /^(https?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(trimmed);
  if (!match) return undefined;
  const protocol = `${match[1]!.toLowerCase()}:` as "http:" | "https:";
  const authority = match[2] ?? "";
  if (!authority) return undefined;

  const atIndex = authority.lastIndexOf("@");
  const hasUserInfo = atIndex >= 0;
  const hostPort = hasUserInfo ? authority.slice(atIndex + 1) : authority;
  if (!hostPort) return undefined;

  let hostname: string;
  let port = "";
  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    if (closeBracket <= 1) return undefined;
    const inner = hostPort.slice(1, closeBracket);
    if (!isValidIpv6Literal(inner)) return undefined;
    hostname = hostPort.slice(0, closeBracket + 1).toLowerCase();
    const rest = hostPort.slice(closeBracket + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return undefined;
      port = rest.slice(1);
    }
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon >= 0) {
      hostname = hostPort.slice(0, colon).toLowerCase();
      port = hostPort.slice(colon + 1);
      if (!/^\d{1,5}$/.test(port)) return undefined;
    } else {
      hostname = hostPort.toLowerCase();
    }
    if (!hostname || hostname.length > 253 || !VALID_HOSTNAME_PATTERN.test(hostname)) {
      return undefined;
    }
    const bareHost = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
    const lastLabel = bareHost.split(".").pop() ?? "";
    // WHATWG URL treats a host whose final label is numeric (including bare `0x`) as an IPv4 address.
    if (/^(?:\d+|0x[0-9a-f]*)$/i.test(lastLabel) && !isValidIpv4Address(bareHost)) {
      return undefined;
    }
  }

  if (port) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) return undefined;
  }

  const rawPath = match[3] ?? "";
  const pathname = rawPath || "/";
  const search = match[4] ?? "";
  const hash = match[5] ?? "";
  const defaultPort = (protocol === "https:" && port === "443") || (protocol === "http:" && port === "80");
  const normalizedPort = port && !defaultPort ? `:${port}` : "";
  const hrefWithoutCredentialsAndHash = `${protocol}//${hostname}${normalizedPort}${pathname}${search}`;

  return {
    protocol,
    hasUserInfo,
    hostname,
    port: defaultPort ? "" : port,
    pathname,
    search,
    hash,
    hrefWithoutCredentialsAndHash,
  };
}

/** Infer a clean display name from a remote or local IPC MCP URL. */
export function suggestMcpConnectionNameFromUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (isMcpIpcUrl(trimmed)) {
    const base = trimmed
      .replace(/^(?:unix|pipe):\/\//i, "")
      .split(/[/?\\]/)
      .filter(Boolean)
      .pop();
    return base ? humanizeSlug(base.replace(/\.sock$/i, "")) : "Local IPC";
  }
  const parsed = parseHttpUrlParts(trimmed);
  if (!parsed) return "MCP server";
  const host = parsed.hostname;
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
    return parsed.port ? `Local MCP (${parsed.port})` : "Local MCP";
  }
  const githubHost = githubMcpServerUrlHost(trimmed);
  if (githubHost) {
    return githubHost === GITHUB_MCP_PUBLIC_HOST ? "GitHub" : `GitHub · ${githubHost}`;
  }
  const labels = host.split(".").filter(Boolean);
  const stripped = labels.filter(
    (label, index) => !(index === 0 && (label === "mcp" || label === "api" || label === "www")),
  );
  const primary = stripped.length >= 2 ? stripped[0]! : labels[0] ?? host;
  return humanizeSlug(primary);
}

/** Infer a clean display name from a stdio command and its arguments. */
export function suggestMcpConnectionNameFromCommand(
  command: string,
  args: readonly string[],
): string {
  const baseCommand = command.trim().split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (RUNNER_COMMANDS.has(baseCommand)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!.trim();
      if (!arg) continue;
      if (arg === "-e" || arg === "--env" || arg === "-v" || arg === "--volume" || arg === "-p" || arg === "--port") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (baseCommand === "uv" && (arg === "run" || arg === "tool")) continue;
      if ((baseCommand === "docker" || baseCommand === "podman") && arg === "run") continue;
      if (arg === "exec" || arg === "run") continue;
      const parts = arg.split(/[/\\]/).filter(Boolean);
      for (let j = parts.length - 1; j >= 0; j -= 1) {
        const segment = parts[j]!.replace(/\.[a-z0-9]{1,5}$/i, "");
        if (!GENERIC_PACKAGE_SEGMENTS.has(segment.toLowerCase())) {
          return humanizeSlug(parts[j]!);
        }
      }
      return humanizeSlug(arg);
    }
  }
  const trimmedBase = command.trim().split(/[/\\]/).pop() ?? command.trim();
  return humanizeSlug(trimmedBase);
}

const EXECUTABLE_OR_SCRIPT_EXTENSIONS = new Set([
  "app",
  "bash",
  "bat",
  "bin",
  "cjs",
  "cmd",
  "dll",
  "dylib",
  "exe",
  "jar",
  "js",
  "mjs",
  "mts",
  "out",
  "pl",
  "ps1",
  "py",
  "rb",
  "sh",
  "so",
  "ts",
  "zsh",
]);

function normalizeUrlCandidate(raw: string): { url: string; transport: "http" | "sse" | "ipc" } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  if (isMcpIpcUrl(trimmed)) {
    return { url: trimmed, transport: "ipc" };
  }
  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    // Allow bare loopback host[:port][/path] like `localhost:3000/sse`,
    // or bare domain with explicit :port or /path like `mcp.linear.app/mcp`.
    // Requiring `:port` or `/path` prevents local executables/scripts with
    // extensions (`mcp-server.exe`, `server.py`, `run.sh`) from being misparsed as URLs.
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(candidate)) {
      candidate = `http://${candidate}`;
    } else if (/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d+(?:\/.*)?|\/.*)$/i.test(candidate)) {
      const hostPart = candidate.split(/[/:]/, 1)[0] ?? "";
      const lastLabel = hostPart.split(".").pop()?.toLowerCase() ?? "";
      if (EXECUTABLE_OR_SCRIPT_EXTENSIONS.has(lastLabel)) return undefined;
      candidate = `https://${candidate}`;
    } else {
      return undefined;
    }
  }
  const parsed = parseHttpUrlParts(candidate);
  if (!parsed) return undefined;
  const transport = /\/sse(?:\/|$)/i.test(parsed.pathname) ? "sse" : "http";
  return { url: candidate, transport };
}

function buildRemoteDraft(input: {
  name?: string;
  serverUrl: string;
  transport?: "http" | "sse" | "ipc";
  headers: ParsedMcpHeaderEntry[];
  oauthClient?: McpOAuthClientInput;
  disabled?: boolean;
  extraWarnings?: string[];
}): ParsedMcpRemoteDraft {
  const warnings: string[] = [...(input.extraWarnings ?? [])];
  let cleanUrl = input.serverUrl;
  let transport = input.transport ?? (isMcpIpcUrl(cleanUrl) ? "ipc" : "http");
  let ipcBearerToken: string | undefined;

  if (!isMcpIpcUrl(cleanUrl)) {
    const parsed = parseHttpUrlParts(cleanUrl);
    if (parsed) {
      if (parsed.hasUserInfo) {
        warnings.push("Removed embedded credentials from the URL. Enter credentials through OAuth or a secret field instead.");
      }
      cleanUrl = parsed.hrefWithoutCredentialsAndHash;
      const isLoopback =
        parsed.hostname === "127.0.0.1"
        || parsed.hostname === "localhost"
        || parsed.hostname === "[::1]";
      if (parsed.protocol === "http:" && !isLoopback) {
        warnings.push("PwrAgent requires HTTPS for non-local remote MCP servers.");
      }
    }
  } else {
    transport = "ipc";
    try {
      cleanUrl = parseMcpIpcUrl(cleanUrl.trim()).url;
    } catch (error) {
      warnings.push(
        error instanceof Error
          ? error.message
          : "Use unix:///absolute/path/server.sock#/mcp or pipe:///pipe/name#/mcp.",
      );
    }
    for (const header of input.headers) {
      if (header.name.toLowerCase() === "authorization" && !header.placeholder) {
        const bearer = /^Bearer\s+(.+)$/i.exec(header.value.trim());
        if (bearer?.[1]?.trim()) {
          ipcBearerToken = bearer[1].trim();
          break;
        }
      }
    }
  }

  const githubHost = githubMcpServerUrlHost(cleanUrl);
  if (githubHost) {
    warnings.push(
      githubHost === GITHUB_MCP_PUBLIC_HOST
        ? "GitHub's hosted MCP server is built into PwrAgent. Use Set up GitHub for CLI or token sign-in."
        : `GitHub's hosted MCP server for ${githubHost} is built into PwrAgent. Use Set up GitHub Enterprise for CLI or token sign-in.`,
    );
  }

  const placeholderHeaders = input.headers.filter((header) => header.placeholder);
  if (placeholderHeaders.length > 0) {
    warnings.push(
      `Placeholder header values detected (${placeholderHeaders.map((h) => h.name).join(", ")}). Replace before connecting.`,
    );
  }

  return {
    kind: "remote",
    suggestedName: clampSuggestedName(input.name?.trim() || suggestMcpConnectionNameFromUrl(cleanUrl)),
    ...(input.name?.trim() ? { nameFromConfig: true } : {}),
    serverUrl: cleanUrl,
    transport,
    headers: input.headers,
    ...(input.oauthClient ? { oauthClient: input.oauthClient } : {}),
    ...(ipcBearerToken ? { ipcBearerToken } : {}),
    ...(input.disabled ? { disabled: true } : {}),
    warnings,
  };
}

const DOCKER_RUN_VALUE_FLAGS = new Set([
  "-v", "--volume", "-p", "--publish", "--name", "--network", "--net", "--mount",
  "-w", "--workdir", "-u", "--user", "--env-file", "--entrypoint", "--platform",
  "--add-host", "--pull", "-l", "--label", "--label-file", "-h", "--hostname",
  "-m", "--memory", "--cpus", "--restart", "--cap-add", "--cap-drop",
  "--security-opt", "--device", "--dns", "--group-add", "--ipc", "--pid",
  "--uts", "--shm-size", "--ulimit", "--log-driver", "--log-opt", "--tmpfs",
  "--volumes-from", "--cidfile", "--stop-signal", "--stop-timeout",
]);

/**
 * Extract secret `-e KEY=VAL` / `--env KEY=VAL` / `-e=KEY=VAL` / `-eKEY=VAL`
 * arguments from `docker run` or `podman run` into vaulted `env` entries,
 * rewriting each flag to pass-through form (`-e KEY` / `--env=KEY`) so the
 * container inherits the secret from PwrAgent's encrypted vault instead of
 * storing credentials in plaintext command arguments.
 */
function extractContainerRunSecretEnvArgs(
  command: string,
  args: readonly string[],
  env: ParsedMcpEnvEntry[],
): string[] {
  const baseCommand = command.trim().split(/[/\\]/).pop()?.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "") ?? "";
  if ((baseCommand !== "docker" && baseCommand !== "podman") || args[0] !== "run") {
    return [...args];
  }
  const extractSecretKeyFromPair = (pair: string): string | undefined => {
    const eq = pair.indexOf("=");
    if (eq <= 0) return undefined;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1);
    if (!MCP_STDIO_ENV_NAME_PATTERN.test(key)) return undefined;
    const classified = classifyMcpEnvEntry(key, value);
    if (!classified.secret) return undefined;
    upsertEnvEntry(env, classified);
    return key;
  };

  const rewritten: string[] = [args[0]!];
  let pastOptions = false;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (pastOptions) {
      rewritten.push(token);
      continue;
    }
    if (token === "--") {
      pastOptions = true;
      rewritten.push(token);
      continue;
    }
    if ((token === "-e" || token === "--env") && i + 1 < args.length) {
      const pair = args[i + 1]!;
      const secretKey = extractSecretKeyFromPair(pair);
      rewritten.push(token, secretKey ?? pair);
      i += 1;
      continue;
    }
    if (token.startsWith("--env=")) {
      const secretKey = extractSecretKeyFromPair(token.slice("--env=".length));
      rewritten.push(secretKey ? `--env=${secretKey}` : token);
      continue;
    }
    if (token.startsWith("-e") && token.length > 2) {
      const rest = token.slice(2);
      const pair = rest.startsWith("=") ? rest.slice(1) : rest;
      const secretKey = extractSecretKeyFromPair(pair);
      if (secretKey) {
        rewritten.push("-e", secretKey);
        continue;
      }
      rewritten.push(token);
      continue;
    }
    // Flags known to consume a separate value token so we don't mistake their value for the image name.
    if (DOCKER_RUN_VALUE_FLAGS.has(token) && i + 1 < args.length) {
      rewritten.push(token, args[i + 1]!);
      i += 1;
      continue;
    }
    if (!token.startsWith("-")) {
      pastOptions = true;
    }
    rewritten.push(token);
  }
  return rewritten;
}

function buildStdioDraft(input: {
  name?: string;
  command: string;
  args: string[];
  cwd?: string;
  env: ParsedMcpEnvEntry[];
  disabled?: boolean;
  extraWarnings?: string[];
}): ParsedMcpStdioDraft {
  const env = [...input.env];
  const args = extractContainerRunSecretEnvArgs(input.command, input.args, env);
  const warnings: string[] = [...(input.extraWarnings ?? [])];
  const placeholders = env.filter((entry) => entry.placeholder);
  if (placeholders.length > 0) {
    warnings.push(
      `Replace placeholder values before starting: ${placeholders.map((entry) => entry.name).join(", ")}.`,
    );
  }
  const emptySecrets = env.filter((entry) => entry.secret && entry.value.trim() === "");
  if (emptySecrets.length > 0) {
    warnings.push(
      `Enter secret values for: ${emptySecrets.map((entry) => entry.name).join(", ")}.`,
    );
  }
  return {
    kind: "stdio",
    suggestedName: clampSuggestedName(
      input.name?.trim() || suggestMcpConnectionNameFromCommand(input.command, args),
    ),
    ...(input.name?.trim() ? { nameFromConfig: true } : {}),
    command: input.command.trim(),
    args,
    ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    env,
    ...(input.disabled ? { disabled: true } : {}),
    warnings,
  };
}

function parseEnvObject(rawEnv: unknown, warnings: string[]): ParsedMcpEnvEntry[] {
  if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) return [];
  const entries: ParsedMcpEnvEntry[] = [];
  const seen = new Set<string>();
  for (const [key, rawValue] of Object.entries(rawEnv as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!MCP_STDIO_ENV_NAME_PATTERN.test(trimmedKey)) {
      warnings.push(`Skipped invalid environment variable name "${key}".`);
      continue;
    }
    if (seen.has(trimmedKey)) continue;
    seen.add(trimmedKey);
    const value =
      typeof rawValue === "string"
        ? rawValue
        : typeof rawValue === "number" || typeof rawValue === "boolean"
          ? String(rawValue)
          : "";
    entries.push(classifyMcpEnvEntry(trimmedKey, value));
  }
  return entries;
}

function parseHeadersObject(rawHeaders: unknown): ParsedMcpHeaderEntry[] {
  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) return [];
  const entries: ParsedMcpHeaderEntry[] = [];
  for (const [key, rawValue] of Object.entries(rawHeaders as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const value =
      typeof rawValue === "string"
        ? rawValue
        : typeof rawValue === "number" || typeof rawValue === "boolean"
          ? String(rawValue)
          : "";
    entries.push(classifyMcpHeaderEntry(trimmedKey, value));
  }
  return entries;
}

/**
 * Parse a single JSON/TOML server definition object into a normalized draft.
 * Returns undefined if the object has neither a `command` nor a valid URL.
 */
export function parseMcpServerRecord(
  name: string | undefined,
  raw: Record<string, unknown>,
): ParsedMcpConnectionDraft | undefined {
  const disabled = raw.disabled === true || raw.enabled === false;
  const warnings: string[] = [];

  const rawUrl =
    typeof raw.url === "string"
      ? raw.url
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl
        : typeof raw.httpUrl === "string"
          ? raw.httpUrl
          : typeof raw.sseUrl === "string"
            ? raw.sseUrl
            : undefined;

  const rawCommand = typeof raw.command === "string" ? raw.command.trim() : "";

  if (rawCommand) {
    let command = rawCommand;
    let args: string[] = [];
    if (Array.isArray(raw.args)) {
      args = raw.args.filter((item): item is string => typeof item === "string");
    } else if (raw.args === undefined && /\s/.test(rawCommand)) {
      // Only split inline command strings when the leading token is a bare
      // executable name (no path separators), preserving paths with spaces
      // such as `C:\Program Files\...\server.exe` or `/Applications/My App/mcp`.
      const firstSpace = rawCommand.search(/\s/);
      const firstToken = firstSpace >= 0 ? rawCommand.slice(0, firstSpace) : rawCommand;
      if (firstToken && !firstToken.includes("/") && !firstToken.includes("\\")) {
        const split = splitMcpCommandLine(rawCommand);
        if (split && split.length > 0) {
          command = split[0]!;
          args = split.slice(1);
        }
      }
    }
    const env = parseEnvObject(raw.env, warnings);
    if (Array.isArray(raw.env_vars)) {
      const inherited = raw.env_vars.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      if (inherited.length > 0) {
        warnings.push(
          `Source uses env_vars (${inherited.join(", ")}) to inherit host environment variables. PwrAgent isolates local command environments; add needed variables explicitly.`,
        );
      }
    }
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
    return buildStdioDraft({
      name,
      command,
      args,
      cwd,
      env,
      disabled,
      extraWarnings: warnings,
    });
  }

  if (rawUrl && rawUrl.trim()) {
    const normalized = normalizeUrlCandidate(rawUrl);
    if (!normalized) return undefined;
    const headers = [
      ...parseHeadersObject(raw.headers),
      ...parseHeadersObject(raw.http_headers),
    ];
    const seenHeaderNames = new Set(headers.map((header) => header.name.toLowerCase()));
    if (typeof raw.bearer_token_env_var === "string" && raw.bearer_token_env_var.trim()) {
      const envName = raw.bearer_token_env_var.trim();
      if (MCP_STDIO_ENV_NAME_PATTERN.test(envName) && !seenHeaderNames.has("authorization")) {
        seenHeaderNames.add("authorization");
        headers.push({
          name: "Authorization",
          value: `Bearer \${${envName}}`,
          secret: false,
          placeholder: false,
        });
      }
    }
    if (isPlainRecord(raw.env_http_headers)) {
      for (const [headerName, envVar] of Object.entries(raw.env_http_headers)) {
        const trimmedHeader = headerName.trim();
        const trimmedVar = typeof envVar === "string" ? envVar.trim() : "";
        if (!trimmedHeader || !MCP_STDIO_ENV_NAME_PATTERN.test(trimmedVar)) continue;
        if (seenHeaderNames.has(trimmedHeader.toLowerCase())) continue;
        seenHeaderNames.add(trimmedHeader.toLowerCase());
        headers.push({
          name: trimmedHeader,
          value: `\${${trimmedVar}}`,
          secret: false,
          placeholder: false,
        });
      }
    }
    const oauthClient = parseOAuthClientObject(raw.oauth);
    const explicitType = typeof raw.type === "string"
      ? raw.type.toLowerCase()
      : typeof raw.transport === "string"
        ? raw.transport.toLowerCase()
        : undefined;
    const transport: "http" | "sse" | "ipc" =
      normalized.transport === "ipc"
        ? "ipc"
        : explicitType === "sse"
          ? "sse"
          : explicitType === "http" || explicitType === "streamable-http" || explicitType === "streamablehttp"
            ? "http"
            : normalized.transport;
    return buildRemoteDraft({
      name,
      serverUrl: normalized.url,
      transport,
      headers,
      ...(oauthClient ? { oauthClient } : {}),
      disabled,
      extraWarnings: warnings,
    });
  }

  return undefined;
}

function parseOAuthClientObject(raw: unknown): McpOAuthClientInput | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const clientId = typeof raw.clientId === "string"
    ? raw.clientId.trim()
    : typeof raw.client_id === "string"
      ? raw.client_id.trim()
      : "";
  if (!clientId) return undefined;
  const rawSecret = typeof raw.clientSecret === "string"
    ? raw.clientSecret.trim()
    : typeof raw.client_secret === "string"
      ? raw.client_secret.trim()
      : undefined;
  const clientSecret = rawSecret && !isPlaceholderSecretValue(rawSecret) ? rawSecret : undefined;
  const issuer = typeof raw.issuer === "string" && raw.issuer.trim() ? raw.issuer.trim() : undefined;
  const tokenEndpoint = typeof raw.tokenEndpoint === "string" && raw.tokenEndpoint.trim()
    ? raw.tokenEndpoint.trim()
    : typeof raw.token_endpoint === "string" && raw.token_endpoint.trim()
      ? raw.token_endpoint.trim()
      : undefined;
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(issuer ? { issuer } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function looksLikeServerDefinition(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.command === "string"
    || typeof value.url === "string"
    || typeof value.serverUrl === "string"
    || typeof value.httpUrl === "string"
    || typeof value.sseUrl === "string"
  );
}

function extractDraftsFromJsonObject(
  parsed: unknown,
): { drafts: ParsedMcpConnectionDraft[]; warnings: string[]; isContainer: boolean } | undefined {
  if (!isPlainRecord(parsed)) return undefined;
  const warnings: string[] = [];

  // 1. Standard containers: mcpServers, servers, mcp_servers, or mcp.servers
  const nestedMcp = isPlainRecord(parsed.mcp) ? parsed.mcp : undefined;
  const container =
    (isPlainRecord(parsed.mcpServers) ? parsed.mcpServers : undefined)
    ?? (isPlainRecord(parsed.servers) ? parsed.servers : undefined)
    ?? (isPlainRecord(parsed.mcp_servers) ? parsed.mcp_servers : undefined)
    ?? (nestedMcp && isPlainRecord(nestedMcp.servers) ? nestedMcp.servers : undefined);

  if (container) {
    const drafts: ParsedMcpConnectionDraft[] = [];
    for (const [serverName, entry] of Object.entries(container)) {
      if (!isPlainRecord(entry)) {
        warnings.push(`Skipped "${serverName}": expected an object.`);
        continue;
      }
      const draft = parseMcpServerRecord(serverName, entry);
      if (draft) {
        drafts.push(draft);
      } else {
        warnings.push(`Skipped "${serverName}": missing a valid command or URL.`);
      }
    }
    return { drafts, warnings, isContainer: true };
  }

  // 2. Single server definition object
  if (looksLikeServerDefinition(parsed)) {
    const explicitName = typeof parsed.name === "string" ? parsed.name : undefined;
    const draft = parseMcpServerRecord(explicitName, parsed);
    return draft ? { drafts: [draft], warnings, isContainer: false } : undefined;
  }

  // 3. Direct map of named server definitions: `{ "github": { "command": ... } }`
  const entries = Object.entries(parsed);
  if (entries.length > 0 && entries.some(([, value]) => looksLikeServerDefinition(value))) {
    const drafts: ParsedMcpConnectionDraft[] = [];
    for (const [serverName, entry] of entries) {
      if (!isPlainRecord(entry)) continue;
      const draft = parseMcpServerRecord(serverName, entry);
      if (draft) drafts.push(draft);
    }
    if (drafts.length > 0) {
      return { drafts, warnings, isContainer: true };
    }
  }

  return undefined;
}

function mergeTomlServerTables(
  target: Record<string, Record<string, unknown>>,
  incoming: CodexTomlTable,
): void {
  for (const [serverName, rawServer] of Object.entries(incoming)) {
    if (serverName === "__proto__" || !isCodexTomlTable(rawServer)) continue;
    const dest = target[serverName] ?? (Object.create(null) as Record<string, unknown>);
    for (const [key, value] of Object.entries(rawServer)) {
      if (key === "__proto__") continue;
      if (
        (key === "env" || key === "http_headers" || key === "env_http_headers")
        && isCodexTomlTable(value)
        && isPlainRecord(dest[key])
      ) {
        const mergedSub = dest[key] as Record<string, unknown>;
        for (const [subKey, subVal] of Object.entries(value)) {
          if (subKey !== "__proto__") mergedSub[subKey] = subVal;
        }
      } else {
        dest[key] = value;
      }
    }
    target[serverName] = dest;
  }
}

/**
 * Extract only `[mcp_servers.*]` tables from a Codex-style TOML document using
 * PwrAgent's full TOML 1.0 parser. If unrelated sections elsewhere in the file
 * contain syntax errors, recovers valid `[mcp_servers.*]` sections individually
 * so one malformed block never hides or corrupts other MCP servers.
 */
export function extractMcpServersFromToml(source: string): Record<string, Record<string, unknown>> {
  const servers = Object.create(null) as Record<string, Record<string, unknown>>;
  try {
    const parsed = parseCodexConfigToml(source);
    if (isCodexTomlTable(parsed.mcp_servers)) {
      mergeTomlServerTables(servers, parsed.mcp_servers);
    }
    return servers;
  } catch {
    // Fall back to section-scoped parsing when an unrelated or partial section has syntax errors.
  }

  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/);
  const sections: string[] = [];
  let currentSection: string[] | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      if (currentSection) {
        sections.push(currentSection.join("\n"));
        currentSection = undefined;
      }
      if (!trimmed.startsWith("[[") && /^\[mcp_servers(?:\s*\]|\s*\.)/.test(trimmed)) {
        currentSection = [line];
      }
      continue;
    }
    if (currentSection) {
      currentSection.push(line);
    }
  }
  if (currentSection) {
    sections.push(currentSection.join("\n"));
  }

  for (const sectionText of sections) {
    try {
      const parsed = parseCodexConfigToml(sectionText);
      if (isCodexTomlTable(parsed.mcp_servers)) {
        mergeTomlServerTables(servers, parsed.mcp_servers);
      }
    } catch {
      // Ignore individual malformed sections during recovery.
    }
  }

  return servers;
}

function tryParseTomlPaste(text: string): McpPasteParseResult | undefined {
  const lines = text.split(/\r?\n/);
  const firstMeaningful = lines
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  if (!firstMeaningful || !/^\[mcp_servers(?:\s*\]|\s*\.)/.test(firstMeaningful)) {
    return undefined;
  }

  const servers = extractMcpServersFromToml(text);
  const drafts: ParsedMcpConnectionDraft[] = [];
  const warnings: string[] = [];
  for (const [serverName, rawDef] of Object.entries(servers)) {
    const draft = parseMcpServerRecord(serverName, rawDef);
    if (draft) {
      drafts.push(draft);
    } else {
      warnings.push(`Skipped "${serverName}": missing a valid command or URL.`);
    }
  }

  if (drafts.length === 0) {
    return {
      ok: false,
      error: "Could not parse the pasted TOML MCP configuration. Check [mcp_servers.<name>] syntax.",
    };
  }

  return {
    ok: true,
    format: drafts.length > 1 ? "toml_multi" : "toml_single",
    drafts,
    warnings,
  };
}

function tryParseJsonPaste(text: string): McpPasteParseResult | undefined {
  const trimmed = text.trim();
  const cleaned = stripJsoncCommentsAndTrailingCommas(trimmed).trim();
  const startsLikeJson =
    cleaned.startsWith("{")
    || /^"[^"]+"\s*:\s*\{/.test(cleaned);
  if (!startsLikeJson) {
    if (!cleaned && (trimmed.startsWith("//") || trimmed.startsWith("/*"))) {
      return {
        ok: false,
        error: "Paste a server URL, command, JSON config, or CLI add snippet.",
      };
    }
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Allow pasting a single `"serverName": { ... }` property fragment from inside mcpServers.
    if (/^"[^"]+"\s*:\s*\{/.test(cleaned)) {
      try {
        parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(`{${cleaned}}`));
      } catch {
        return {
          ok: false,
          error: "Could not parse the pasted JSON. Check for missing braces, quotes, or commas.",
        };
      }
    } else {
      return {
        ok: false,
        error: "Could not parse the pasted JSON. Check for missing braces, quotes, or commas.",
      };
    }
  }

  const extracted = extractDraftsFromJsonObject(parsed);
  if (!extracted || extracted.drafts.length === 0) {
    return {
      ok: false,
      error: "No MCP servers found in the pasted JSON. Expected mcpServers, servers, or a server object with command or url.",
    };
  }

  return {
    ok: true,
    format: extracted.drafts.length > 1 ? "json_multi" : "json_single",
    drafts: extracted.drafts,
    warnings: extracted.warnings,
  };
}

function parseHeaderLine(raw: string): ParsedMcpHeaderEntry | undefined {
  const colon = raw.indexOf(":");
  if (colon <= 0) return undefined;
  const name = raw.slice(0, colon).trim();
  const value = raw.slice(colon + 1).trim();
  if (!/^[A-Za-z0-9-]+$/.test(name)) return undefined;
  return classifyMcpHeaderEntry(name, value);
}

function parseEnvAssignmentToken(raw: string, warnings: string[]): ParsedMcpEnvEntry | undefined {
  const equals = raw.indexOf("=");
  const name = (equals >= 0 ? raw.slice(0, equals) : raw).trim();
  const value = equals >= 0 ? raw.slice(equals + 1) : "";
  if (!MCP_STDIO_ENV_NAME_PATTERN.test(name)) {
    warnings.push(`Skipped invalid environment variable name "${name || raw}".`);
    return undefined;
  }
  return classifyMcpEnvEntry(name, value);
}

function upsertEnvEntry(list: ParsedMcpEnvEntry[], entry: ParsedMcpEnvEntry): void {
  const existing = list.findIndex((item) => item.name === entry.name);
  if (existing >= 0) {
    list[existing] = {
      ...entry,
      secret: entry.secret || list[existing]!.secret,
    };
  } else {
    list.push(entry);
  }
}

function isEnvWrapperToken(token: string): boolean {
  const base = token.trim().split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return base === "env" || base === "env.exe";
}

/**
 * Peel optional `env [flags]` (including `/usr/bin/env` and `-S`/`--split-string`)
 * wrappers and leading `KEY=VALUE` assignments in any order from an argv list,
 * returning the remaining `[command, ...args]` or an error when no executable
 * follows the assignments.
 */
function peelEnvWrapperAndAssignments(
  tokens: readonly string[],
  env: ParsedMcpEnvEntry[],
): { ok: true; command: string; args: string[]; cwd?: string } | { ok: false; error: string } {
  const queue = [...tokens];
  let index = 0;
  let envCwd: string | undefined;
  let consumedAssignment = false;

  while (index < queue.length) {
    const word = queue[index]!;
    const equals = word.indexOf("=");
    const envName = equals > 0 ? word.slice(0, equals) : "";
    if (MCP_STDIO_ENV_NAME_PATTERN.test(envName)) {
      upsertEnvEntry(env, classifyMcpEnvEntry(envName, word.slice(equals + 1)));
      consumedAssignment = true;
      index += 1;
      continue;
    }

    if (!isEnvWrapperToken(word)) {
      break;
    }

    index += 1;
    while (index < queue.length) {
      const flag = queue[index]!;
      if (flag === "--") {
        index += 1;
        break;
      }
      if (flag === "-i" || flag === "--ignore-environment" || flag === "-0" || flag === "--null") {
        index += 1;
        continue;
      }
      if ((flag === "-u" || flag === "--unset") && index + 1 < queue.length) {
        index += 2;
        continue;
      }
      if (flag.startsWith("--unset=")) {
        index += 1;
        continue;
      }
      if ((flag === "-C" || flag === "--chdir") && index + 1 < queue.length) {
        envCwd = queue[index + 1]!;
        index += 2;
        continue;
      }
      if (flag.startsWith("--chdir=")) {
        envCwd = flag.slice("--chdir=".length);
        index += 1;
        continue;
      }
      if ((flag === "-S" || flag === "--split-string") && index + 1 < queue.length) {
        const split = splitMcpCommandLine(queue[index + 1]!);
        if (!split) {
          return { ok: false, error: "A quote in the pasted command is not closed." };
        }
        queue.splice(index, 2, ...split);
        continue;
      }
      if (flag.startsWith("--split-string=")) {
        const split = splitMcpCommandLine(flag.slice("--split-string=".length));
        if (!split) {
          return { ok: false, error: "A quote in the pasted command is not closed." };
        }
        queue.splice(index, 1, ...split);
        continue;
      }
      break;
    }
  }

  if (index >= queue.length) {
    return {
      ok: false,
      error: consumedAssignment
        ? "Add the command to run after the environment variable."
        : "No command found after environment assignments.",
    };
  }

  return {
    ok: true,
    command: queue[index]!,
    args: queue.slice(index + 1),
    ...(envCwd?.trim() ? { cwd: envCwd.trim() } : {}),
  };
}

function tryParseCliAddCommand(text: string): McpPasteParseResult | undefined {
  const joined = text.replace(/\\\r?\n/g, " ").trim();
  const withoutPrompt = joined.replace(/^(?:\$|%|>)\s+/, "");
  const headMatch = /^(claude|codex|gemini)\s+mcp\s+(add-json|add)(?:\s|$)/i.exec(withoutPrompt);
  if (!headMatch) return undefined;

  const cli = headMatch[1]!.toLowerCase() as "claude" | "codex" | "gemini";
  const subcommand = headMatch[2]!.toLowerCase();
  const format: McpPasteSourceFormat =
    cli === "claude" ? "cli_claude" : cli === "codex" ? "cli_codex" : "cli_gemini";

  const argv = splitMcpCommandLine(withoutPrompt);
  if (!argv) {
    return { ok: false, error: "A quote in the pasted command is not closed." };
  }

  // argv[0] = claude|codex|gemini, argv[1] = mcp, argv[2] = add|add-json
  const rest = argv.slice(3);

  if (subcommand === "add-json") {
    let name: string | undefined;
    let jsonPayload: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!;
      if (token === "-s" || token === "--scope") {
        i += 1;
        continue;
      }
      if (token.startsWith("--scope=") || token.startsWith("-s=")) continue;
      if (!name) name = token;
      else if (!jsonPayload) jsonPayload = token;
    }
    if (!name || !jsonPayload) {
      return { ok: false, error: `Expected "${cli} mcp add-json <name> '<json>'".` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(jsonPayload));
    } catch {
      return { ok: false, error: "Could not parse the JSON payload in the add-json command." };
    }
    if (!isPlainRecord(parsed)) {
      return { ok: false, error: "Expected a JSON server object in the add-json command." };
    }
    const draft = parseMcpServerRecord(name, parsed);
    if (!draft) {
      return { ok: false, error: "The add-json payload is missing a valid command or URL." };
    }
    return { ok: true, format, drafts: [draft], warnings: [] };
  }

  let transportFlag: "stdio" | "http" | "sse" | undefined;
  let explicitUrl: string | undefined;
  let cwd: string | undefined;
  const env: ParsedMcpEnvEntry[] = [];
  const headers: ParsedMcpHeaderEntry[] = [];
  const warnings: string[] = [];

  let name: string | undefined;
  let target: string | undefined;
  const commandArgs: string[] = [];
  let afterDoubleDash = false;

  const consumeFlag = (index: number): number | undefined => {
    const token = rest[index]!;
    const readValue = (flagPrefix: string): { value: string; nextIndex: number } | undefined => {
      if (token === flagPrefix) {
        const next = rest[index + 1];
        return next === undefined ? undefined : { value: next, nextIndex: index + 1 };
      }
      if (token.startsWith(`${flagPrefix}=`)) {
        return { value: token.slice(flagPrefix.length + 1), nextIndex: index };
      }
      return undefined;
    };

    for (const flag of ["-t", "--transport"]) {
      const match = readValue(flag);
      if (match) {
        const normalized = match.value.toLowerCase();
        if (normalized === "stdio") transportFlag = "stdio";
        else if (normalized === "sse") transportFlag = "sse";
        else if (normalized === "http" || normalized === "streamable-http" || normalized === "streamablehttp") {
          transportFlag = "http";
        }
        return match.nextIndex;
      }
    }
    for (const flag of ["-s", "--scope", "--timeout", "--client-id", "--client-secret"]) {
      const match = readValue(flag);
      if (match) return match.nextIndex;
    }
    if (token === "--trust" || token === "--disabled") {
      return index;
    }
    for (const flag of ["-e", "--env"]) {
      const match = readValue(flag);
      if (match) {
        const parsedEnv = parseEnvAssignmentToken(match.value, warnings);
        if (parsedEnv) upsertEnvEntry(env, parsedEnv);
        return match.nextIndex;
      }
    }
    for (const flag of ["-H", "--header"]) {
      const match = readValue(flag);
      if (match) {
        const parsedHeader = parseHeaderLine(match.value);
        if (parsedHeader) headers.push(parsedHeader);
        else warnings.push(`Skipped malformed header "${match.value}".`);
        return match.nextIndex;
      }
    }
    for (const flag of ["--url"]) {
      const match = readValue(flag);
      if (match) {
        explicitUrl = match.value;
        return match.nextIndex;
      }
    }
    for (const flag of ["--cwd"]) {
      const match = readValue(flag);
      if (match) {
        cwd = match.value;
        return match.nextIndex;
      }
    }
    for (const flag of ["--bearer-token-env-var"]) {
      const match = readValue(flag);
      if (match) {
        warnings.push(
          `Command references bearer token env var "${match.value}". PwrAgent network MCP connections sign in with OAuth instead.`,
        );
        return match.nextIndex;
      }
    }
    return undefined;
  };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    // Once we have a stdio command (not remote), every remaining token is an arg for that server.
    if (target !== undefined && transportFlag !== "http" && transportFlag !== "sse" && !explicitUrl) {
      const looksRemoteTarget =
        /^(?:https?|unix|pipe):\/\//i.test(target);
      if (!looksRemoteTarget) {
        commandArgs.push(token);
        continue;
      }
    }

    if (!afterDoubleDash && token.startsWith("-")) {
      const consumed = consumeFlag(i);
      if (consumed !== undefined) {
        i = consumed;
        continue;
      }
    }

    if (!name) {
      name = token;
      continue;
    }
    if (!target) {
      target = token;
      continue;
    }
    commandArgs.push(token);
  }

  const remoteUrlRaw = explicitUrl
    ?? (target && (transportFlag === "http" || transportFlag === "sse" || /^(?:https?|unix|pipe):\/\//i.test(target))
      ? target
      : undefined);

  if (remoteUrlRaw) {
    const normalized = normalizeUrlCandidate(remoteUrlRaw);
    if (!normalized) {
      return { ok: false, error: `Could not parse server URL "${remoteUrlRaw}" from ${cli} mcp add.` };
    }
    const resolvedTransport: "http" | "sse" | "ipc" =
      normalized.transport === "ipc"
        ? "ipc"
        : transportFlag === "sse"
          ? "sse"
          : transportFlag === "http"
            ? "http"
            : normalized.transport;
    return {
      ok: true,
      format,
      drafts: [
        buildRemoteDraft({
          name,
          serverUrl: normalized.url,
          transport: resolvedTransport,
          headers,
          extraWarnings: warnings,
        }),
      ],
      warnings: [],
    };
  }

  if (!target) {
    return {
      ok: false,
      error: `The pasted "${cli} mcp add" command is missing a server command or URL.`,
    };
  }

  // Handle leading `env` wrapper and `KEY=VAL` inside the target/args portion too.
  const allTokens = [target, ...commandArgs];
  const peeled = peelEnvWrapperAndAssignments(allTokens, env);
  if (!peeled.ok) {
    return peeled;
  }

  return {
    ok: true,
    format,
    drafts: [
      buildStdioDraft({
        name,
        command: peeled.command,
        args: peeled.args,
        cwd: cwd ?? peeled.cwd,
        env,
        extraWarnings: warnings,
      }),
    ],
    warnings: [],
  };
}

function tryParseRemoteUrlPaste(text: string): McpPasteParseResult | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;

  // Support single-line URL with `-H "Header: Value"` flags (e.g. `https://... -H "Authorization: Bearer ..."`)
  if (lines.length === 1 && /\s(?:-H|--header)\s/.test(lines[0]!)) {
    const tokens = splitMcpCommandLine(lines[0]!);
    if (!tokens || tokens.length === 0) return undefined;
    let urlCandidate: { url: string; transport: "http" | "sse" | "ipc" } | undefined;
    const headers: ParsedMcpHeaderEntry[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if ((token === "-H" || token === "--header") && tokens[i + 1] !== undefined) {
        const parsedHeader = parseHeaderLine(tokens[i + 1]!);
        if (parsedHeader) headers.push(parsedHeader);
        else warnings.push(`Skipped malformed header "${tokens[i + 1]}".`);
        i += 1;
        continue;
      }
      if (!urlCandidate) {
        const normalized = normalizeUrlCandidate(token);
        if (normalized) {
          urlCandidate = normalized;
          continue;
        }
      }
      return undefined;
    }
    if (!urlCandidate) return undefined;
    return {
      ok: true,
      format: "remote_url",
      drafts: [
        buildRemoteDraft({
          serverUrl: urlCandidate.url,
          transport: urlCandidate.transport,
          headers,
          extraWarnings: warnings,
        }),
      ],
      warnings: [],
    };
  }

  const first = normalizeUrlCandidate(lines[0]!);
  if (!first) return undefined;

  const headers: ParsedMcpHeaderEntry[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const parsedHeader = parseHeaderLine(lines[i]!);
    if (!parsedHeader) return undefined;
    headers.push(parsedHeader);
  }

  return {
    ok: true,
    format: "remote_url",
    drafts: [
      buildRemoteDraft({
        serverUrl: first.url,
        transport: first.transport,
        headers,
      }),
    ],
    warnings: [],
  };
}

/** Find the first unquoted `&&` or `;` shell separator in a command line. */
function findUnquotedChainSeparator(line: string): { index: number; length: number } | undefined {
  let quote: "'" | "\"" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === "\"") {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === "\"") quote = undefined;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === ";") return { index: i, length: 1 };
    if (ch === "&" && line[i + 1] === "&") return { index: i, length: 2 };
  }
  return undefined;
}

function tryParseStdioCommandPaste(text: string): McpPasteParseResult {
  const joined = text.replace(/\\\r?\n/g, " ");
  const rawLines = joined
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^(?:\$|%|>)\s+/, ""))
    .filter((line) => line.length > 0 && !line.startsWith("#"));

  if (rawLines.length === 0) {
    return { ok: false, error: "Paste a server URL, command, JSON config, or CLI add snippet." };
  }

  const env: ParsedMcpEnvEntry[] = [];
  const warnings: string[] = [];
  let commandLine = "";

  const consumeExportExpression = (expr: string): boolean => {
    const tokens = splitMcpCommandLine(expr);
    if (!tokens) return false;
    for (const token of tokens) {
      const parsed = parseEnvAssignmentToken(token, warnings);
      if (parsed) upsertEnvEntry(env, parsed);
    }
    return true;
  };

  const isPureAssignmentLine = (line: string): string[] | undefined => {
    const tokens = splitMcpCommandLine(line);
    if (!tokens || tokens.length === 0) return undefined;
    const allAssignments = tokens.every((token) => {
      const eq = token.indexOf("=");
      return eq > 0 && MCP_STDIO_ENV_NAME_PATTERN.test(token.slice(0, eq));
    });
    return allAssignments ? tokens : undefined;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    let segment = rawLines[i]!;

    // Peel chained `export ... && ...` / `export ...; ...` segments on this line.
    while (segment) {
      const exportPrefix = /^export\s+(.+)$/.exec(segment);
      if (!exportPrefix) break;
      const body = exportPrefix[1]!;
      const sep = findUnquotedChainSeparator(body);
      if (!sep) {
        if (!consumeExportExpression(body)) {
          return { ok: false, error: "A quote in the pasted command is not closed." };
        }
        segment = "";
        break;
      }
      if (!consumeExportExpression(body.slice(0, sep.index).trim())) {
        return { ok: false, error: "A quote in the pasted command is not closed." };
      }
      segment = body.slice(sep.index + sep.length).trim();
    }

    if (!segment) continue;

    // Consume lines that consist solely of `KEY=VAL` assignments when followed by more lines.
    if (!findUnquotedChainSeparator(segment)) {
      const assignmentTokens = isPureAssignmentLine(segment);
      if (assignmentTokens) {
        for (const token of assignmentTokens) {
          const parsed = parseEnvAssignmentToken(token, warnings);
          if (parsed) upsertEnvEntry(env, parsed);
        }
        continue;
      }
    }

    commandLine = [segment, ...rawLines.slice(i + 1)].join(" ");
    break;
  }

  if (!commandLine) {
    return { ok: false, error: "No command found after environment assignments." };
  }

  const argv = splitMcpCommandLine(commandLine);
  if (!argv) {
    return { ok: false, error: "A quote in the pasted command is not closed." };
  }
  if (argv.length === 0) {
    return { ok: false, error: "Paste a server URL, command, JSON config, or CLI add snippet." };
  }

  const peeled = peelEnvWrapperAndAssignments(argv, env);
  if (!peeled.ok) {
    return peeled;
  }

  return {
    ok: true,
    format: "stdio_command",
    drafts: [
      buildStdioDraft({
        command: peeled.command,
        args: peeled.args,
        cwd: peeled.cwd,
        env,
        extraWarnings: warnings,
      }),
    ],
    warnings: [],
  };
}

function unwrapMarkdownCodeFence(input: string): string {
  const trimmed = input.replace(/^\uFEFF/, "").trim();
  const fence = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return fence ? fence[1]!.trim() : trimmed;
}

/**
 * Parse any common MCP server paste (remote/IPC URL, raw stdio command,
 * JSON/JSONC `mcpServers`/`servers`/single-server block, Codex `[mcp_servers.*]` TOML,
 * or `claude`/`codex`/`gemini mcp add`) into normalized PwrAgent connection drafts
 * with automatic secret classification.
 */
export function parseMcpPaste(rawInput: string): McpPasteParseResult {
  const text = unwrapMarkdownCodeFence(rawInput);
  if (!text) {
    return {
      ok: false,
      error: "Paste a server URL, command, JSON config, or CLI add snippet.",
    };
  }

  const jsonResult = tryParseJsonPaste(text);
  if (jsonResult) return jsonResult;

  const tomlResult = tryParseTomlPaste(text);
  if (tomlResult) return tomlResult;

  const cliResult = tryParseCliAddCommand(text);
  if (cliResult) return cliResult;

  const urlResult = tryParseRemoteUrlPaste(text);
  if (urlResult) return urlResult;

  return tryParseStdioCommandPaste(text);
}
