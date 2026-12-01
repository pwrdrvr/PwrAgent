import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AgentMcpImportCandidate,
  AgentMcpImportConflictKind,
  AgentMcpImportFieldPreview,
  AgentMcpImportHint,
  AgentMcpImportScope,
  AgentMcpImportSourceId,
  AgentMcpImportSourceSummary,
  CreateMcpConnectionRequest,
  McpConnectionRecord,
  ScanAgentMcpConfigsResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import { isGithubMcpServerUrl } from "@pwragent/shared/github-mcp";
import { isMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import {
  parseMcpServerRecord,
  stripJsoncCommentsAndTrailingCommas,
  type ParsedMcpConnectionDraft,
  type ParsedMcpEnvEntry,
  type ParsedMcpHeaderEntry,
} from "@pwragent/shared/mcp-paste-parser";

/** Refuse to read unexpectedly large external config files. */
const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

type ConfigFormat = "json_mcp_servers" | "json_vscode_servers" | "toml_mcp_servers";

type ConfigSourceSpec = {
  sourceId: AgentMcpImportSourceId;
  sourceLabel: string;
  scope: AgentMcpImportScope;
  configPath: string;
  format: ConfigFormat;
  /** When reading `~/.claude.json`, optionally inspect project-scoped mcpServers for these directories. */
  claudeProjectDirectories?: readonly string[];
};

export type DiscoveredAgentMcpEntry = {
  importId: string;
  sourceId: AgentMcpImportSourceId;
  sourceLabel: string;
  scope: AgentMcpImportScope;
  configPath: string;
  serverName: string;
  draft: ParsedMcpConnectionDraft;
};

export type AgentMcpScannerOptions = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  projectDirectories?: readonly string[];
  existingConnections?: readonly McpConnectionRecord[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stableImportId(
  sourceId: AgentMcpImportSourceId,
  configPath: string,
  serverName: string,
): string {
  return createHash("sha256")
    .update(`${sourceId}\0${configPath}\0${serverName}`)
    .digest("hex")
    .slice(0, 24);
}

function configRootForApp(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  macSubpath: readonly string[],
  winSubpath: readonly string[],
  linuxSubpath: readonly string[],
): string {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", ...macSubpath);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, ...winSubpath);
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
  return path.join(xdgConfig, ...linuxSubpath);
}

function normalizeProjectDirectories(directories?: readonly string[]): string[] {
  if (!directories?.length) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of directories) {
    const trimmed = raw.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    unique.push(resolved);
  }
  return unique;
}

/**
 * Enumerate the allowlisted user and project MCP configuration files to read.
 * Only documented MCP server configuration files are included; auth files and
 * local harness databases are never touched.
 */
export function buildAgentMcpConfigSources(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  projectDirectories?: readonly string[];
} = {}): ConfigSourceSpec[] {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const projectDirs = normalizeProjectDirectories(options.projectDirectories);

  const codexDir = env.CODEX_HOME?.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(homeDir, ".codex");

  const sources: ConfigSourceSpec[] = [
    {
      sourceId: "claude_code",
      sourceLabel: "Claude Code",
      scope: "user",
      configPath: path.join(homeDir, ".claude.json"),
      format: "json_mcp_servers",
      ...(projectDirs.length > 0 ? { claudeProjectDirectories: projectDirs } : {}),
    },
    {
      sourceId: "claude_desktop",
      sourceLabel: "Claude Desktop",
      scope: "user",
      configPath: configRootForApp(
        homeDir,
        env,
        platform,
        ["Claude", "claude_desktop_config.json"],
        ["Claude", "claude_desktop_config.json"],
        ["Claude", "claude_desktop_config.json"],
      ),
      format: "json_mcp_servers",
    },
    {
      sourceId: "codex",
      sourceLabel: "Codex",
      scope: "user",
      configPath: path.join(codexDir, "config.toml"),
      format: "toml_mcp_servers",
    },
    {
      sourceId: "cursor",
      sourceLabel: "Cursor",
      scope: "user",
      configPath: path.join(homeDir, ".cursor", "mcp.json"),
      format: "json_mcp_servers",
    },
    {
      sourceId: "gemini",
      sourceLabel: "Gemini CLI",
      scope: "user",
      configPath: path.join(homeDir, ".gemini", "settings.json"),
      format: "json_mcp_servers",
    },
    {
      sourceId: "grok",
      sourceLabel: "Grok CLI",
      scope: "user",
      configPath: path.join(homeDir, ".grok", "settings.json"),
      format: "json_mcp_servers",
    },
    {
      sourceId: "grok",
      sourceLabel: "Grok CLI",
      scope: "user",
      configPath: path.join(homeDir, ".grok", "mcp.json"),
      format: "json_mcp_servers",
    },
    {
      sourceId: "vscode",
      sourceLabel: "VS Code",
      scope: "user",
      configPath: configRootForApp(
        homeDir,
        env,
        platform,
        ["Code", "User", "mcp.json"],
        ["Code", "User", "mcp.json"],
        ["Code", "User", "mcp.json"],
      ),
      format: "json_vscode_servers",
    },
  ];

  for (const projectDir of projectDirs) {
    sources.push(
      {
        sourceId: "claude_code",
        sourceLabel: "Claude Code",
        scope: "project",
        configPath: path.join(projectDir, ".mcp.json"),
        format: "json_mcp_servers",
      },
      {
        sourceId: "codex",
        sourceLabel: "Codex",
        scope: "project",
        configPath: path.join(projectDir, ".codex", "config.toml"),
        format: "toml_mcp_servers",
      },
      {
        sourceId: "cursor",
        sourceLabel: "Cursor",
        scope: "project",
        configPath: path.join(projectDir, ".cursor", "mcp.json"),
        format: "json_mcp_servers",
      },
      {
        sourceId: "gemini",
        sourceLabel: "Gemini CLI",
        scope: "project",
        configPath: path.join(projectDir, ".gemini", "settings.json"),
        format: "json_mcp_servers",
      },
      {
        sourceId: "grok",
        sourceLabel: "Grok CLI",
        scope: "project",
        configPath: path.join(projectDir, ".grok", "settings.json"),
        format: "json_mcp_servers",
      },
      {
        sourceId: "vscode",
        sourceLabel: "VS Code",
        scope: "project",
        configPath: path.join(projectDir, ".vscode", "mcp.json"),
        format: "json_vscode_servers",
      },
    );
  }

  return sources;
}

function stripTomlComment(line: string): string {
  let quote: "\"" | "'" | undefined;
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
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function splitTomlHeaderPath(rawHeader: string): string[] | undefined {
  const segments: string[] = [];
  let i = 0;
  const text = rawHeader.trim();
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i >= text.length) break;
    const ch = text[i]!;
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      i += 1;
      let segment = "";
      let closed = false;
      while (i < text.length) {
        const current = text[i]!;
        if (quote === "\"" && current === "\\" && i + 1 < text.length) {
          segment += text[i + 1]!;
          i += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          i += 1;
          break;
        }
        segment += current;
        i += 1;
      }
      if (!closed) return undefined;
      segments.push(segment);
    } else {
      let segment = "";
      while (i < text.length && text[i] !== "." && !/\s/.test(text[i]!)) {
        segment += text[i]!;
        i += 1;
      }
      if (!segment) return undefined;
      segments.push(segment);
    }
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (i < text.length) {
      if (text[i] !== ".") return undefined;
      i += 1;
    }
  }
  return segments.length > 0 ? segments : undefined;
}

function parseTomlQuotedString(raw: string, start: number): { value: string; next: number } | undefined {
  const quote = raw[start];
  if (quote !== "\"" && quote !== "'") return undefined;
  let i = start + 1;
  let out = "";
  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") return { value: out, next: i + 1 };
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      const esc = raw[i + 1]!;
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "\"" || esc === "\\") out += esc;
      else out += esc;
      i += 2;
      continue;
    }
    if (ch === "\"") return { value: out, next: i + 1 };
    out += ch;
    i += 1;
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    const parsed = parseTomlQuotedString(inner, i);
    if (!parsed) return undefined;
    items.push(parsed.value);
    i = parsed.next;
  }
  return items;
}

function parseTomlInlineTable(raw: string): Record<string, string> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const inner = trimmed.slice(1, -1);
  const record = Object.create(null) as Record<string, string>;
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    let key: string;
    if (inner[i] === "\"" || inner[i] === "'") {
      const parsedKey = parseTomlQuotedString(inner, i);
      if (!parsedKey) return undefined;
      key = parsedKey.value;
      i = parsedKey.next;
    } else {
      const start = i;
      while (i < inner.length && /[A-Za-z0-9_-]/.test(inner[i]!)) i += 1;
      key = inner.slice(start, i);
      if (!key) return undefined;
    }
    while (i < inner.length && /\s/.test(inner[i]!)) i += 1;
    if (inner[i] !== "=") return undefined;
    i += 1;
    while (i < inner.length && /\s/.test(inner[i]!)) i += 1;
    if (inner[i] === "\"" || inner[i] === "'") {
      const parsedVal = parseTomlQuotedString(inner, i);
      if (!parsedVal) return undefined;
      if (key !== "__proto__") record[key] = parsedVal.value;
      i = parsedVal.next;
    } else {
      const start = i;
      while (i < inner.length && inner[i] !== "," && inner[i] !== "}") i += 1;
      const bare = inner.slice(start, i).trim();
      if (key !== "__proto__") record[key] = bare;
    }
  }
  return record;
}

function parseTomlKeyLine(line: string): { keys: string[]; rawValue: string } | undefined {
  // Find the first unquoted `=` separating the (possibly dotted) key path from its value.
  let quote: "\"" | "'" | undefined;
  let eqIndex = -1;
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
    if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "=") {
      eqIndex = i;
      break;
    }
  }
  if (eqIndex <= 0) return undefined;
  const keys = splitTomlHeaderPath(line.slice(0, eqIndex));
  if (!keys || keys.length === 0) return undefined;
  return { keys, rawValue: line.slice(eqIndex + 1).trim() };
}

function parseTomlValue(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("\"") || trimmed.startsWith("'")) {
    const parsed = parseTomlQuotedString(trimmed, 0);
    return parsed && parsed.next === trimmed.length ? parsed.value : undefined;
  }
  if (trimmed.startsWith("[")) return parseTomlStringArray(trimmed);
  if (trimmed.startsWith("{")) return parseTomlInlineTable(trimmed);
  return undefined;
}

function hasUnbalancedBrackets(raw: string): boolean {
  let quote: "\"" | "'" | undefined;
  let squareDepth = 0;
  let curlyDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === "\"") {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === "\"") quote = undefined;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      squareDepth += 1;
    } else if (ch === "]") {
      squareDepth -= 1;
    } else if (ch === "{") {
      curlyDepth += 1;
    } else if (ch === "}") {
      curlyDepth -= 1;
    }
  }
  return squareDepth > 0 || curlyDepth > 0;
}

/**
 * Extract only `[mcp_servers.*]` tables from a TOML config file.
 * Every other section is skipped without error so unrelated or exotic TOML
 * syntax elsewhere in the file never breaks MCP server discovery.
 */
export function parseMcpServersToml(source: string): Record<string, Record<string, unknown>> {
  const servers = Object.create(null) as Record<string, Record<string, unknown>>;
  const lines = source.split(/\r?\n/);

  let activeServer: string | undefined;
  let activeSubTable: "env" | "http_headers" | "env_http_headers" | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const cleaned = stripTomlComment(lines[index]!).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[")) {
      activeServer = undefined;
      activeSubTable = undefined;
      if (cleaned.startsWith("[[")) continue;
      if (!cleaned.endsWith("]")) continue;
      const segments = splitTomlHeaderPath(cleaned.slice(1, -1));
      if (!segments || segments[0] !== "mcp_servers") continue;
      if (segments.length === 2 && segments[1] && segments[1] !== "__proto__") {
        activeServer = segments[1];
        servers[activeServer] ??= Object.create(null) as Record<string, unknown>;
      } else if (
        segments.length === 3
        && segments[1]
        && segments[1] !== "__proto__"
        && (segments[2] === "env" || segments[2] === "http_headers" || segments[2] === "env_http_headers")
      ) {
        activeServer = segments[1];
        activeSubTable = segments[2];
        const server = (servers[activeServer] ??= Object.create(null) as Record<string, unknown>);
        if (!isPlainRecord(server[activeSubTable])) {
          server[activeSubTable] = Object.create(null) as Record<string, unknown>;
        }
      }
      continue;
    }

    if (!activeServer) continue;
    const assignment = parseTomlKeyLine(cleaned);
    if (!assignment || assignment.keys.some((segment) => segment === "__proto__")) continue;

    let rawValue = assignment.rawValue;
    while (hasUnbalancedBrackets(rawValue) && index + 1 < lines.length) {
      index += 1;
      rawValue += " " + stripTomlComment(lines[index]!).trim();
    }

    const parsedValue = parseTomlValue(rawValue);
    if (parsedValue === undefined) continue;

    const server = servers[activeServer]!;
    const setSubTableScalar = (
      tableName: "env" | "http_headers" | "env_http_headers",
      entryKey: string,
      value: unknown,
    ) => {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return;
      const existing = isPlainRecord(server[tableName])
        ? (server[tableName] as Record<string, unknown>)
        : (Object.create(null) as Record<string, unknown>);
      existing[entryKey] = String(value);
      server[tableName] = existing;
    };

    if (activeSubTable) {
      if (assignment.keys.length === 1) {
        setSubTableScalar(activeSubTable, assignment.keys[0]!, parsedValue);
      }
    } else if (
      assignment.keys.length === 2
      && (assignment.keys[0] === "env" || assignment.keys[0] === "http_headers" || assignment.keys[0] === "env_http_headers")
    ) {
      // Dotted keys inside `[mcp_servers.<name>]`, e.g. `env.GITHUB_TOKEN = "..."`.
      setSubTableScalar(assignment.keys[0], assignment.keys[1]!, parsedValue);
    } else if (assignment.keys.length === 1) {
      const key = assignment.keys[0]!;
      if (
        (key === "env" || key === "http_headers" || key === "env_http_headers")
        && isPlainRecord(parsedValue)
      ) {
        const existing = isPlainRecord(server[key])
          ? (server[key] as Record<string, unknown>)
          : (Object.create(null) as Record<string, unknown>);
        for (const [k, v] of Object.entries(parsedValue)) {
          if (k !== "__proto__") existing[k] = v;
        }
        server[key] = existing;
      } else {
        server[key] = parsedValue;
      }
    }
  }

  return servers;
}

/** Read-only bounded read of a single documented MCP configuration file. */
async function readBoundedConfigFile(
  filePath: string,
): Promise<{ status: "ok"; text: string } | { status: "missing" } | { status: "error"; warning: string }> {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "error", warning: `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!info.isFile()) return { status: "missing" };
  if (info.size > MAX_CONFIG_FILE_BYTES) {
    return { status: "error", warning: `Skipped ${filePath} because it exceeds 2 MB.` };
  }
  try {
    const text = await readFile(filePath, "utf8");
    return { status: "ok", text };
  } catch (error) {
    return { status: "error", warning: `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function extractEntriesFromConfigText(
  spec: ConfigSourceSpec,
  text: string,
): { entries: DiscoveredAgentMcpEntry[]; warning?: string } {
  const entries: DiscoveredAgentMcpEntry[] = [];
  const appendMap = (
    rawMap: Record<string, unknown>,
    scope: AgentMcpImportScope,
    keyPrefix = "",
  ) => {
    for (const [serverName, rawDef] of Object.entries(rawMap)) {
      if (!isPlainRecord(rawDef)) continue;
      const draft = parseMcpServerRecord(serverName, rawDef);
      if (!draft) continue;
      entries.push({
        importId: stableImportId(spec.sourceId, `${spec.configPath}${keyPrefix}`, serverName),
        sourceId: spec.sourceId,
        sourceLabel: spec.sourceLabel,
        scope,
        configPath: spec.configPath,
        serverName,
        draft,
      });
    }
  };

  if (spec.format === "toml_mcp_servers") {
    const servers = parseMcpServersToml(text);
    appendMap(servers, spec.scope);
    return { entries };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(text));
  } catch {
    return { entries: [], warning: `Could not parse ${spec.configPath} as JSON.` };
  }
  if (!isPlainRecord(parsed)) {
    return { entries: [], warning: `Ignored ${spec.configPath}: expected a JSON object.` };
  }

  if (spec.format === "json_vscode_servers") {
    const servers = isPlainRecord(parsed.servers)
      ? parsed.servers
      : isPlainRecord(parsed.mcp) && isPlainRecord(parsed.mcp.servers)
        ? parsed.mcp.servers
        : isPlainRecord(parsed.mcpServers)
          ? parsed.mcpServers
          : undefined;
    if (servers) appendMap(servers, spec.scope);
    return { entries };
  }

  if (isPlainRecord(parsed.mcpServers)) {
    appendMap(parsed.mcpServers, spec.scope);
  } else if (isPlainRecord(parsed.servers)) {
    appendMap(parsed.servers, spec.scope);
  }

  // Claude Code stores per-project MCP servers inside ~/.claude.json under `projects[dir].mcpServers`.
  if (spec.claudeProjectDirectories?.length && isPlainRecord(parsed.projects)) {
    for (const dir of spec.claudeProjectDirectories) {
      const projectBlock = parsed.projects[dir];
      if (isPlainRecord(projectBlock) && isPlainRecord(projectBlock.mcpServers)) {
        appendMap(projectBlock.mcpServers, "project", `#${dir}`);
      }
    }
  }

  return { entries };
}

function redactFieldPreview(
  entry: ParsedMcpEnvEntry | ParsedMcpHeaderEntry,
): AgentMcpImportFieldPreview {
  const hasValue = entry.value.length > 0;
  if (entry.secret) {
    return {
      name: entry.name,
      secret: true,
      hasValue,
      placeholder: entry.placeholder,
      maskedHint: !hasValue
        ? "(empty)"
        : entry.placeholder
          ? "•••• (placeholder)"
          : "••••",
    };
  }
  return {
    name: entry.name,
    secret: false,
    value: entry.value,
    hasValue,
    placeholder: entry.placeholder,
  };
}

function normalizeCommandBasename(command: string): string {
  return path.basename(command.trim()).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
}

function normalizeUrlForComparison(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (isMcpIpcUrl(trimmed)) return trimmed;
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

function detectConflict(
  draft: ParsedMcpConnectionDraft,
  sourceLabel: string,
  existingConnections: readonly McpConnectionRecord[],
): {
  conflict: AgentMcpImportConflictKind;
  existingConnectionId?: string;
  existingConnectionName?: string;
  suggestedName: string;
} {
  if (draft.kind === "remote") {
    const normalizedUrl = normalizeUrlForComparison(draft.serverUrl);
    const exact = existingConnections.find(
      (connection) =>
        connection.kind !== "stdio"
        && connection.kind !== "github"
        && normalizeUrlForComparison(connection.serverUrl) === normalizedUrl,
    );
    if (exact) {
      return {
        conflict: "duplicate",
        existingConnectionId: exact.id,
        existingConnectionName: exact.displayName,
        suggestedName: draft.suggestedName,
      };
    }
  } else {
    const cmdBase = normalizeCommandBasename(draft.command);
    const exact = existingConnections.find((connection) => {
      if (connection.kind !== "stdio" || !connection.stdio) return false;
      if (normalizeCommandBasename(connection.stdio.command) !== cmdBase) return false;
      if (connection.stdio.args.length !== draft.args.length) return false;
      if (!connection.stdio.args.every((arg, i) => arg === draft.args[i])) return false;
      return (connection.stdio.cwd ?? "") === (draft.cwd ?? "");
    });
    if (exact) {
      return {
        conflict: "duplicate",
        existingConnectionId: exact.id,
        existingConnectionName: exact.displayName,
        suggestedName: draft.suggestedName,
      };
    }
  }

  const desiredLower = draft.suggestedName.trim().toLowerCase();
  const nameMatch = existingConnections.find(
    (connection) =>
      connection.displayName.trim().toLowerCase() === desiredLower
      || connection.id.toLowerCase() === desiredLower,
  );
  if (nameMatch) {
    return {
      conflict: "name_collision",
      existingConnectionId: nameMatch.id,
      existingConnectionName: nameMatch.displayName,
      suggestedName: `${draft.suggestedName} (${sourceLabel})`,
    };
  }

  return {
    conflict: "none",
    suggestedName: draft.suggestedName,
  };
}

function isSupportedPwrAgentRemoteUrl(serverUrl: string): boolean {
  if (isMcpIpcUrl(serverUrl)) return true;
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol === "https:") return true;
    const loopback =
      parsed.hostname === "127.0.0.1"
      || parsed.hostname === "localhost"
      || parsed.hostname === "[::1]";
    return parsed.protocol === "http:" && loopback;
  } catch {
    return false;
  }
}

function toRedactedCandidate(
  entry: DiscoveredAgentMcpEntry,
  existingConnections: readonly McpConnectionRecord[],
): AgentMcpImportCandidate {
  const { draft } = entry;
  const conflictInfo = detectConflict(draft, entry.sourceLabel, existingConnections);

  if (draft.kind === "remote") {
    const headers = draft.headers.map(redactFieldPreview);
    // Only IPC bearer tokens are stored in PwrAgent's credential vault; static
    // network HTTP headers are not persisted or sent on HTTPS connections.
    const secretCount = draft.ipcBearerToken ? 1 : 0;
    const hasPlaceholders = headers.some((h) => h.placeholder);
    const isGithub = isGithubMcpServerUrl(draft.serverUrl);
    const supportedUrl = isSupportedPwrAgentRemoteUrl(draft.serverUrl);
    const importHint: AgentMcpImportHint | undefined = isGithub
      ? "github_builtin"
      : !supportedUrl
        ? "unsupported_url"
        : undefined;
    const canDirectImport = !isGithub && supportedUrl && conflictInfo.conflict !== "duplicate";

    return {
      importId: entry.importId,
      sourceId: entry.sourceId,
      sourceLabel: entry.sourceLabel,
      scope: entry.scope,
      configPath: entry.configPath,
      serverName: entry.serverName,
      suggestedName: conflictInfo.suggestedName,
      kind: "remote",
      serverUrl: draft.serverUrl,
      transport: draft.transport,
      headers,
      ...(draft.disabled ? { disabled: true } : {}),
      secretCount,
      hasPlaceholders,
      canDirectImport,
      ...(importHint ? { importHint } : {}),
      conflict: conflictInfo.conflict,
      ...(conflictInfo.existingConnectionId ? { existingConnectionId: conflictInfo.existingConnectionId } : {}),
      ...(conflictInfo.existingConnectionName ? { existingConnectionName: conflictInfo.existingConnectionName } : {}),
      warnings: [...draft.warnings],
    };
  }

  const env = draft.env.map(redactFieldPreview);
  const secretCount = env.filter((item) => item.secret).length;
  const hasPlaceholders = env.some((item) => item.placeholder);
  const missingSecretValue = draft.env.some((item) => item.secret && item.value.trim() === "");
  const importHint: AgentMcpImportHint | undefined = missingSecretValue
    ? "missing_secret_value"
    : undefined;
  const canDirectImport = !missingSecretValue && conflictInfo.conflict !== "duplicate";

  return {
    importId: entry.importId,
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    scope: entry.scope,
    configPath: entry.configPath,
    serverName: entry.serverName,
    suggestedName: conflictInfo.suggestedName,
    kind: "stdio",
    command: draft.command,
    args: [...draft.args],
    ...(draft.cwd ? { cwd: draft.cwd } : {}),
    env,
    ...(draft.disabled ? { disabled: true } : {}),
    secretCount,
    hasPlaceholders,
    canDirectImport,
    ...(importHint ? { importHint } : {}),
    conflict: conflictInfo.conflict,
    ...(conflictInfo.existingConnectionId ? { existingConnectionId: conflictInfo.existingConnectionId } : {}),
    ...(conflictInfo.existingConnectionName ? { existingConnectionName: conflictInfo.existingConnectionName } : {}),
    warnings: [...draft.warnings],
  };
}

async function scanInternal(
  options: AgentMcpScannerOptions,
): Promise<{
  entries: DiscoveredAgentMcpEntry[];
  sources: AgentMcpImportSourceSummary[];
  warnings: string[];
}> {
  const specs = buildAgentMcpConfigSources(options);
  const entries: DiscoveredAgentMcpEntry[] = [];
  const sources: AgentMcpImportSourceSummary[] = [];
  const warnings: string[] = [];
  const seenImportIds = new Set<string>();

  for (const spec of specs) {
    const readResult = await readBoundedConfigFile(spec.configPath);
    if (readResult.status === "missing") {
      sources.push({
        sourceId: spec.sourceId,
        sourceLabel: spec.sourceLabel,
        scope: spec.scope,
        configPath: spec.configPath,
        found: false,
        serverCount: 0,
      });
      continue;
    }
    if (readResult.status === "error") {
      warnings.push(readResult.warning);
      sources.push({
        sourceId: spec.sourceId,
        sourceLabel: spec.sourceLabel,
        scope: spec.scope,
        configPath: spec.configPath,
        found: true,
        serverCount: 0,
        warning: readResult.warning,
      });
      continue;
    }

    const extracted = extractEntriesFromConfigText(spec, readResult.text);
    if (extracted.warning) warnings.push(extracted.warning);
    let added = 0;
    for (const entry of extracted.entries) {
      if (seenImportIds.has(entry.importId)) continue;
      seenImportIds.add(entry.importId);
      entries.push(entry);
      added += 1;
    }
    sources.push({
      sourceId: spec.sourceId,
      sourceLabel: spec.sourceLabel,
      scope: spec.scope,
      configPath: spec.configPath,
      found: true,
      serverCount: added,
      ...(extracted.warning ? { warning: extracted.warning } : {}),
    });
  }

  return { entries, sources, warnings };
}

/**
 * Scan standard external agent CLI config files strictly read-only and return
 * a redacted preview suitable for IPC transfer to the renderer.
 */
export async function scanAgentMcpConfigs(
  options: AgentMcpScannerOptions = {},
): Promise<ScanAgentMcpConfigsResponse> {
  const existing = options.existingConnections ?? [];
  const { entries, sources, warnings } = await scanInternal(options);
  return {
    candidates: entries.map((entry) => toRedactedCandidate(entry, existing)),
    sources,
    warnings,
  };
}

/**
 * Build a main-process `CreateMcpConnectionRequest` for a discovered server by
 * re-reading its external config strictly inside the main process. Secret env
 * values and IPC bearer tokens never cross IPC and go directly into PwrAgent's
 * encrypted vaults.
 */
export async function resolveAgentMcpCopyRequest(
  importId: string,
  options: AgentMcpScannerOptions & { displayName?: string } = {},
): Promise<CreateMcpConnectionRequest> {
  const existing = options.existingConnections ?? [];
  const { entries } = await scanInternal(options);
  const match = entries.find((entry) => entry.importId === importId);
  if (!match) {
    throw new Error("That external MCP server could not be found. Rescan agent CLIs and try again.");
  }

  const conflictInfo = detectConflict(match.draft, match.sourceLabel, existing);
  if (conflictInfo.conflict === "duplicate") {
    throw new Error(
      `${conflictInfo.existingConnectionName ?? match.serverName} is already configured in PwrAgent.`,
    );
  }
  const displayName = options.displayName?.trim() || conflictInfo.suggestedName;

  if (match.draft.kind === "remote") {
    if (isGithubMcpServerUrl(match.draft.serverUrl)) {
      throw new Error(
        "GitHub's hosted MCP server is built into PwrAgent. Use Set up GitHub in Settings → Plugins instead.",
      );
    }
    if (!isSupportedPwrAgentRemoteUrl(match.draft.serverUrl)) {
      throw new Error("Remote MCP servers must use HTTPS (or loopback HTTP / local IPC).");
    }
    return {
      displayName,
      serverUrl: match.draft.serverUrl,
      ...(match.draft.ipcBearerToken ? { ipcBearerToken: match.draft.ipcBearerToken } : {}),
    };
  }

  const missingSecret = match.draft.env.find((entry) => entry.secret && entry.value.trim() === "");
  if (missingSecret) {
    throw new Error(
      `${missingSecret.name} has no value in ${match.sourceLabel}'s config. Open this server in the custom form to enter it.`,
    );
  }

  return {
    displayName,
    stdio: {
      command: match.draft.command,
      args: [...match.draft.args],
      ...(match.draft.cwd ? { cwd: match.draft.cwd } : {}),
      env: match.draft.env.map((entry) => ({
        name: entry.name,
        secret: entry.secret,
        value: entry.value,
      })),
    },
  };
}
