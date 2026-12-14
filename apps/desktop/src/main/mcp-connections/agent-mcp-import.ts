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
import {
  GITHUB_MCP_PUBLIC_HOST,
  extractGithubMcpStdioHost,
  githubMcpServerUrlHost,
} from "@pwragent/shared/github-mcp";
import { isMcpIpcUrl, parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import {
  extractMcpServersFromToml,
  parseMcpServerRecord,
  stripJsoncCommentsAndTrailingCommas,
  type ParsedMcpConnectionDraft,
  type ParsedMcpEnvEntry,
  type ParsedMcpHeaderEntry,
} from "@pwragent/shared/mcp-paste-parser";

/** Refuse to read unexpectedly large external config files. */
const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DISPLAY_NAME_LENGTH = 80;

type ConfigFormat = "json_mcp_servers" | "json_vscode_servers" | "toml_mcp_servers";

type ConfigSourceSpec = {
  sourceId: AgentMcpImportSourceId;
  sourceLabel: string;
  scope: AgentMcpImportScope;
  configPath: string;
  format: ConfigFormat;
  /** Project root directory for resolving relative stdio `cwd` in project-scoped configs. */
  projectDirectory?: string;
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
  /** Optional allowlisted config path(s) to restrict file reads during targeted copy. */
  targetConfigPaths?: readonly string[];
  /** Optional instrumentation hook invoked once per allowlisted config file stat attempt. */
  onConfigFileStat?: (configPath: string) => void;
};

export type AgentMcpCopyBatchItem = {
  importId: string;
  displayName?: string;
  configPath?: string;
};

export type ResolvedAgentMcpCopyBatchItem =
  | {
      importId: string;
      ok: true;
      request: CreateMcpConnectionRequest;
    }
  | {
      importId: string;
      ok: false;
      error: string;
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
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      scope: "user",
      configPath: path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      format: "json_mcp_servers",
    },
    {
      sourceId: "kiro",
      sourceLabel: "Kiro",
      scope: "user",
      configPath: path.join(homeDir, ".kiro", "settings", "mcp.json"),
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
        projectDirectory: projectDir,
      },
      {
        sourceId: "codex",
        sourceLabel: "Codex",
        scope: "project",
        configPath: path.join(projectDir, ".codex", "config.toml"),
        format: "toml_mcp_servers",
        projectDirectory: projectDir,
      },
      {
        sourceId: "cursor",
        sourceLabel: "Cursor",
        scope: "project",
        configPath: path.join(projectDir, ".cursor", "mcp.json"),
        format: "json_mcp_servers",
        projectDirectory: projectDir,
      },
      {
        sourceId: "gemini",
        sourceLabel: "Gemini CLI",
        scope: "project",
        configPath: path.join(projectDir, ".gemini", "settings.json"),
        format: "json_mcp_servers",
        projectDirectory: projectDir,
      },
      {
        sourceId: "grok",
        sourceLabel: "Grok CLI",
        scope: "project",
        configPath: path.join(projectDir, ".grok", "settings.json"),
        format: "json_mcp_servers",
        projectDirectory: projectDir,
      },
      {
        sourceId: "vscode",
        sourceLabel: "VS Code",
        scope: "project",
        configPath: path.join(projectDir, ".vscode", "mcp.json"),
        format: "json_vscode_servers",
        projectDirectory: projectDir,
      },
      {
        sourceId: "kiro",
        sourceLabel: "Kiro",
        scope: "project",
        configPath: path.join(projectDir, ".kiro", "settings", "mcp.json"),
        format: "json_mcp_servers",
        projectDirectory: projectDir,
      },
    );
  }

  return sources;
}

/**
 * Extract only `[mcp_servers.*]` tables from a TOML config file using
 * PwrAgent's full TOML 1.0 parser with per-section fault isolation.
 */
export function parseMcpServersToml(source: string): Record<string, Record<string, unknown>> {
  return extractMcpServersFromToml(source);
}

/** Read-only bounded read of a single documented MCP configuration file. */
async function readBoundedConfigFile(
  filePath: string,
  onConfigFileStat?: (configPath: string) => void,
): Promise<{ status: "ok"; text: string } | { status: "missing" } | { status: "error"; warning: string }> {
  onConfigFileStat?.(filePath);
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
    baseDir?: string,
  ) => {
    for (const [serverName, rawDef] of Object.entries(rawMap)) {
      if (!isPlainRecord(rawDef)) continue;
      const parsedDraft = parseMcpServerRecord(serverName, rawDef);
      if (!parsedDraft) continue;
      const draft =
        parsedDraft.kind === "stdio"
        && parsedDraft.cwd
        && !path.isAbsolute(parsedDraft.cwd)
        && baseDir
          ? { ...parsedDraft, cwd: path.resolve(baseDir, parsedDraft.cwd) }
          : parsedDraft;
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
    appendMap(servers, spec.scope, "", spec.projectDirectory);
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
    if (servers) appendMap(servers, spec.scope, "", spec.projectDirectory);
    return { entries };
  }

  if (isPlainRecord(parsed.mcpServers)) {
    appendMap(parsed.mcpServers, spec.scope, "", spec.projectDirectory);
  } else if (isPlainRecord(parsed.servers)) {
    appendMap(parsed.servers, spec.scope, "", spec.projectDirectory);
  }

  // Claude Code stores per-project MCP servers inside ~/.claude.json under `projects[dir].mcpServers`.
  if (spec.claudeProjectDirectories?.length && isPlainRecord(parsed.projects)) {
    for (const dir of spec.claudeProjectDirectories) {
      const projectBlock = parsed.projects[dir];
      if (isPlainRecord(projectBlock) && isPlainRecord(projectBlock.mcpServers)) {
        appendMap(projectBlock.mcpServers, "project", `#${dir}`, dir);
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

function stdioTargetKey(command: string, args: readonly string[], cwd?: string): string {
  return JSON.stringify([normalizeCommandBasename(command), args, cwd ?? ""]);
}

function normalizeUrlForComparison(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (isMcpIpcUrl(trimmed)) {
    try {
      return parseMcpIpcUrl(trimmed).url;
    } catch {
      return trimmed;
    }
  }
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

function clampDisplayName(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, " ");
  if (!collapsed) return "MCP server";
  if (collapsed.length <= MAX_DISPLAY_NAME_LENGTH) return collapsed;
  return collapsed.slice(0, MAX_DISPLAY_NAME_LENGTH).trimEnd() || "MCP server";
}

function withBoundedSuffix(base: string, suffix: string): string {
  const cleanBase = clampDisplayName(base);
  const full = `${cleanBase} ${suffix}`;
  if (full.length <= MAX_DISPLAY_NAME_LENGTH) return full;
  const maxBaseLength = Math.max(1, MAX_DISPLAY_NAME_LENGTH - suffix.length - 1);
  return `${cleanBase.slice(0, maxBaseLength).trimEnd()} ${suffix}`;
}

type ExistingConnectionRef = {
  id: string;
  displayName: string;
};

type ExistingConnectionIndex = {
  byRemoteUrl: Map<string, ExistingConnectionRef>;
  byStdioKey: Map<string, ExistingConnectionRef>;
  byNameOrId: Map<string, ExistingConnectionRef>;
};

function buildExistingConnectionIndex(
  existingConnections: readonly McpConnectionRecord[],
): ExistingConnectionIndex {
  const byRemoteUrl = new Map<string, ExistingConnectionRef>();
  const byStdioKey = new Map<string, ExistingConnectionRef>();
  const byNameOrId = new Map<string, ExistingConnectionRef>();

  for (const connection of existingConnections) {
    const ref: ExistingConnectionRef = {
      id: connection.id,
      displayName: connection.displayName,
    };
    const nameKey = connection.displayName.trim().toLowerCase();
    if (nameKey && !byNameOrId.has(nameKey)) {
      byNameOrId.set(nameKey, ref);
    }
    const idKey = connection.id.toLowerCase();
    if (idKey && !byNameOrId.has(idKey)) {
      byNameOrId.set(idKey, ref);
    }
    if (connection.kind === "stdio" && connection.stdio) {
      const key = stdioTargetKey(
        connection.stdio.command,
        connection.stdio.args,
        connection.stdio.cwd,
      );
      if (!byStdioKey.has(key)) {
        byStdioKey.set(key, ref);
      }
    } else if (connection.kind !== "github") {
      const urlKey = normalizeUrlForComparison(connection.serverUrl);
      if (urlKey && !byRemoteUrl.has(urlKey)) {
        byRemoteUrl.set(urlKey, ref);
      }
    }
  }

  return { byRemoteUrl, byStdioKey, byNameOrId };
}

function recordPlannedConnectionInIndex(
  index: ExistingConnectionIndex,
  displayName: string,
  draft: ParsedMcpConnectionDraft,
): void {
  const ref: ExistingConnectionRef = {
    id: displayName.toLowerCase(),
    displayName,
  };
  index.byNameOrId.set(displayName.trim().toLowerCase(), ref);
  if (draft.kind === "remote") {
    index.byRemoteUrl.set(normalizeUrlForComparison(draft.serverUrl), ref);
  } else {
    index.byStdioKey.set(stdioTargetKey(draft.command, draft.args, draft.cwd), ref);
  }
}

function pickUniqueSuggestedName(
  desiredName: string,
  sourceLabel: string,
  index: ExistingConnectionIndex,
): string {
  const firstCandidate = withBoundedSuffix(desiredName, `(${sourceLabel})`);
  if (!index.byNameOrId.has(firstCandidate.toLowerCase())) {
    return firstCandidate;
  }
  for (let suffixNum = 2; suffixNum < 1000; suffixNum += 1) {
    const candidate = withBoundedSuffix(desiredName, `(${sourceLabel} ${suffixNum})`);
    if (!index.byNameOrId.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return firstCandidate;
}

function detectConflict(
  draft: ParsedMcpConnectionDraft,
  sourceLabel: string,
  index: ExistingConnectionIndex,
): {
  conflict: AgentMcpImportConflictKind;
  existingConnectionId?: string;
  existingConnectionName?: string;
  suggestedName: string;
} {
  const boundedDesired = clampDisplayName(draft.suggestedName);
  if (draft.kind === "remote") {
    const exact = index.byRemoteUrl.get(normalizeUrlForComparison(draft.serverUrl));
    if (exact) {
      return {
        conflict: "duplicate",
        existingConnectionId: exact.id,
        existingConnectionName: exact.displayName,
        suggestedName: boundedDesired,
      };
    }
  } else {
    const exact = index.byStdioKey.get(stdioTargetKey(draft.command, draft.args, draft.cwd));
    if (exact) {
      return {
        conflict: "duplicate",
        existingConnectionId: exact.id,
        existingConnectionName: exact.displayName,
        suggestedName: boundedDesired,
      };
    }
  }

  const nameMatch = index.byNameOrId.get(boundedDesired.toLowerCase());
  if (nameMatch) {
    return {
      conflict: "name_collision",
      existingConnectionId: nameMatch.id,
      existingConnectionName: nameMatch.displayName,
      suggestedName: pickUniqueSuggestedName(boundedDesired, sourceLabel, index),
    };
  }

  return {
    conflict: "none",
    suggestedName: boundedDesired,
  };
}

function isSupportedPwrAgentRemoteUrl(
  serverUrl: string,
  platform: NodeJS.Platform,
): boolean {
  const trimmed = serverUrl.trim();
  if (isMcpIpcUrl(trimmed)) {
    try {
      const endpoint = parseMcpIpcUrl(trimmed);
      return endpoint.scheme === "pipe" ? platform === "win32" : platform !== "win32";
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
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
  index: ExistingConnectionIndex,
  platform: NodeJS.Platform,
): AgentMcpImportCandidate {
  const { draft } = entry;
  const conflictInfo = detectConflict(draft, entry.sourceLabel, index);

  if (draft.kind === "remote") {
    const headers = draft.headers.map(redactFieldPreview);
    const isIpc = isMcpIpcUrl(draft.serverUrl);
    const secretCount = isIpc
      ? (draft.ipcBearerToken ? 1 : 0)
      : draft.headers.filter((h) => h.secret).length
        + (draft.oauthClient?.clientSecret ? 1 : 0);
    const hasPlaceholders = headers.some((h) => h.placeholder);
    const missingSecretValue = !isIpc && draft.headers.some((h) => h.secret && h.value.trim() === "");
    const githubHost = githubMcpServerUrlHost(draft.serverUrl);
    const isGithub = githubHost !== undefined;
    const supportedUrl = isSupportedPwrAgentRemoteUrl(draft.serverUrl, platform);
    const importHint: AgentMcpImportHint | undefined = isGithub
      ? "github_builtin"
      : !supportedUrl
        ? "unsupported_url"
        : missingSecretValue
          ? "missing_secret_value"
          : undefined;
    const canDirectImport = !isGithub && supportedUrl && !missingSecretValue && conflictInfo.conflict !== "duplicate";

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
      ...(githubHost ? { githubHint: { host: githubHost, server: "hosted" as const } } : {}),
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
  const githubStdio = extractGithubMcpStdioHost({
    command: draft.command,
    args: draft.args,
    env: draft.env,
  });
  const importHint: AgentMcpImportHint | undefined = githubStdio
    ? "github_builtin"
    : missingSecretValue
      ? "missing_secret_value"
      : undefined;
  const canDirectImport = !githubStdio && !missingSecretValue && conflictInfo.conflict !== "duplicate";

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
    ...(githubStdio
      ? {
          githubHint: {
            ...(githubStdio.host ? { host: githubStdio.host } : {}),
            enterprise: githubStdio.enterprise,
            server: "local" as const,
            ...(githubStdio.command ? { command: githubStdio.command } : {}),
          },
        }
      : {}),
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
  const allSpecs = buildAgentMcpConfigSources(options);
  let specs = allSpecs;
  if (options.targetConfigPaths && options.targetConfigPaths.length > 0) {
    // Only filter down to paths that are already in the allowlisted spec list.
    const requested = new Set(options.targetConfigPaths.map((p) => path.resolve(p)));
    const matched = allSpecs.filter((spec) => requested.has(path.resolve(spec.configPath)));
    const matchedPaths = new Set(matched.map((spec) => path.resolve(spec.configPath)));
    if (matchedPaths.size === requested.size) {
      specs = matched;
    }
  }

  const readResults = await Promise.all(
    specs.map(async (spec) => ({
      spec,
      readResult: await readBoundedConfigFile(spec.configPath, options.onConfigFileStat),
    })),
  );

  const entries: DiscoveredAgentMcpEntry[] = [];
  const sources: AgentMcpImportSourceSummary[] = [];
  const warnings: string[] = [];
  const seenImportIds = new Set<string>();

  for (const { spec, readResult } of readResults) {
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
  const platform = options.platform ?? process.platform;
  const index = buildExistingConnectionIndex(existing);
  const { entries, sources, warnings } = await scanInternal(options);
  return {
    candidates: entries.map((entry) => toRedactedCandidate(entry, index, platform)),
    sources,
    warnings,
  };
}

function buildCopyCreateRequestForEntry(
  match: DiscoveredAgentMcpEntry,
  requestedDisplayName: string | undefined,
  index: ExistingConnectionIndex,
  platform: NodeJS.Platform,
): CreateMcpConnectionRequest {
  const conflictInfo = detectConflict(match.draft, match.sourceLabel, index);
  if (conflictInfo.conflict === "duplicate") {
    throw new Error(
      `${conflictInfo.existingConnectionName ?? match.serverName} is already configured in PwrAgent.`,
    );
  }
  const displayName = clampDisplayName(requestedDisplayName?.trim() || conflictInfo.suggestedName);

  if (match.draft.kind === "remote") {
    const githubHost = githubMcpServerUrlHost(match.draft.serverUrl);
    if (githubHost) {
      throw new Error(
        githubHost === GITHUB_MCP_PUBLIC_HOST
          ? "GitHub's hosted MCP server is built into PwrAgent. Use Set up GitHub in Settings → Plugins & MCPs instead."
          : `GitHub's hosted MCP server for ${githubHost} is built into PwrAgent. Use Set up GitHub Enterprise in Settings → Plugins & MCPs instead.`,
      );
    }
    if (!isSupportedPwrAgentRemoteUrl(match.draft.serverUrl, platform)) {
      throw new Error("Remote MCP servers must use HTTPS (or loopback HTTP / supported local IPC).");
    }
    const isIpc = isMcpIpcUrl(match.draft.serverUrl);
    if (!isIpc) {
      const missingSecret = match.draft.headers.find((entry) => entry.secret && entry.value.trim() === "");
      if (missingSecret) {
        throw new Error(
          `${missingSecret.name} has no value in ${match.sourceLabel}'s config. Open this server in the custom form to enter it.`,
        );
      }
    }
    const headers = !isIpc && match.draft.headers.length > 0
      ? match.draft.headers.map((entry) => ({
          name: entry.name,
          secret: entry.secret,
          value: entry.value,
        }))
      : undefined;
    const hasAuthHeader = Boolean(
      headers?.some((entry) =>
        entry.secret || /^(?:authorization|x-api-key|api-key|apikey|x-auth-token)$/i.test(entry.name)),
    );
    const authMode = isIpc
      ? undefined
      : match.draft.oauthClient
        ? "oauth"
        : hasAuthHeader
          ? "none"
          : undefined;
    return {
      displayName,
      serverUrl: match.draft.serverUrl,
      ...(authMode ? { authMode } : {}),
      ...(headers ? { headers } : {}),
      ...(match.draft.oauthClient ? { oauthClient: match.draft.oauthClient } : {}),
      ...(match.draft.ipcBearerToken ? { ipcBearerToken: match.draft.ipcBearerToken } : {}),
    };
  }

  const githubStdio = extractGithubMcpStdioHost({
    command: match.draft.command,
    args: match.draft.args,
    env: match.draft.env,
  });
  if (githubStdio) {
    throw new Error(
      !githubStdio.enterprise
        ? "GitHub's MCP server is built into PwrAgent. Use Set up GitHub in Settings → Plugins & MCPs instead."
        : githubStdio.host
          ? `GitHub's MCP server for ${githubStdio.host} is built into PwrAgent. Use Set up GitHub Enterprise in Settings → Plugins & MCPs instead.`
          : "GitHub's Enterprise MCP server is built into PwrAgent. Use Set up GitHub Enterprise in Settings → Plugins & MCPs instead.",
    );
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

/**
 * Build a main-process `CreateMcpConnectionRequest` for a discovered server by
 * re-reading its external config strictly inside the main process. Secret env
 * values and IPC bearer tokens never cross IPC and go directly into PwrAgent's
 * encrypted vaults.
 */
export async function resolveAgentMcpCopyRequest(
  importId: string,
  options: AgentMcpScannerOptions & { displayName?: string; configPath?: string } = {},
): Promise<CreateMcpConnectionRequest> {
  const existing = options.existingConnections ?? [];
  const platform = options.platform ?? process.platform;
  const index = buildExistingConnectionIndex(existing);
  const targetConfigPaths = options.configPath
    ? [options.configPath]
    : options.targetConfigPaths;

  let { entries } = await scanInternal({
    ...options,
    ...(targetConfigPaths ? { targetConfigPaths } : {}),
  });
  let match = entries.find((entry) => entry.importId === importId);
  // If a targeted configPath hint missed (e.g., stale path), fall back once to full allowlist scan.
  if (!match && targetConfigPaths && targetConfigPaths.length > 0) {
    ({ entries } = await scanInternal({
      ...options,
      targetConfigPaths: undefined,
    }));
    match = entries.find((entry) => entry.importId === importId);
  }
  if (!match) {
    throw new Error("That external MCP server could not be found. Rescan agent CLIs and try again.");
  }
  return buildCopyCreateRequestForEntry(match, options.displayName, index, platform);
}

/**
 * Resolve a batch of discovered external CLI servers in a single read-only scan
 * so bulk copy scales as O(F + k) instead of re-reading every config file k times,
 * while preventing duplicate targets and duplicate display names across the batch.
 */
export async function resolveAgentMcpCopyRequests(
  items: readonly AgentMcpCopyBatchItem[],
  options: AgentMcpScannerOptions = {},
): Promise<ResolvedAgentMcpCopyBatchItem[]> {
  if (items.length === 0) return [];
  const existing = options.existingConnections ?? [];
  const platform = options.platform ?? process.platform;
  const index = buildExistingConnectionIndex(existing);

  const hintedPaths = items
    .map((item) => item.configPath)
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  const allHaveHints = hintedPaths.length === items.length;
  const { entries } = await scanInternal({
    ...options,
    ...(allHaveHints ? { targetConfigPaths: hintedPaths } : {}),
  });

  const entryById = new Map<string, DiscoveredAgentMcpEntry>();
  for (const entry of entries) {
    entryById.set(entry.importId, entry);
  }

  const results: ResolvedAgentMcpCopyBatchItem[] = [];
  for (const item of items) {
    const match = entryById.get(item.importId);
    if (!match) {
      results.push({
        importId: item.importId,
        ok: false,
        error: "That external MCP server could not be found. Rescan agent CLIs and try again.",
      });
      continue;
    }
    try {
      const request = buildCopyCreateRequestForEntry(match, item.displayName, index, platform);
      recordPlannedConnectionInIndex(index, request.displayName, match.draft);
      results.push({
        importId: item.importId,
        ok: true,
        request,
      });
    } catch (error) {
      results.push({
        importId: item.importId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

const MAX_PROVIDER_MCP_CONFIG_CACHE_ENTRIES = 64;

type CachedProviderMcpConfigFile = {
  mtimeMs: number;
  size: number;
  entries: DiscoveredAgentMcpEntry[];
};

const providerMcpConfigFileCache = new Map<string, CachedProviderMcpConfigFile>();

async function readCachedProviderMcpConfigEntries(
  spec: ConfigSourceSpec,
  onConfigFileRead?: (configPath: string) => void,
): Promise<readonly DiscoveredAgentMcpEntry[]> {
  const cacheKey = JSON.stringify([spec.configPath, spec.claudeProjectDirectories ?? []]);
  let info;
  try {
    info = await stat(spec.configPath);
  } catch {
    providerMcpConfigFileCache.delete(cacheKey);
    return [];
  }
  if (!info.isFile() || info.size > MAX_CONFIG_FILE_BYTES) {
    providerMcpConfigFileCache.delete(cacheKey);
    return [];
  }
  const cached = providerMcpConfigFileCache.get(cacheKey);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    // Refresh LRU order.
    providerMcpConfigFileCache.delete(cacheKey);
    providerMcpConfigFileCache.set(cacheKey, cached);
    return cached.entries;
  }
  onConfigFileRead?.(spec.configPath);
  const readResult = await readBoundedConfigFile(spec.configPath);
  if (readResult.status !== "ok") {
    providerMcpConfigFileCache.delete(cacheKey);
    return [];
  }
  const entries = extractEntriesFromConfigText(spec, readResult.text).entries;
  providerMcpConfigFileCache.delete(cacheKey);
  providerMcpConfigFileCache.set(cacheKey, {
    mtimeMs: info.mtimeMs,
    size: info.size,
    entries,
  });
  while (providerMcpConfigFileCache.size > MAX_PROVIDER_MCP_CONFIG_CACHE_ENTRIES) {
    const oldest = providerMcpConfigFileCache.keys().next().value;
    if (oldest === undefined) break;
    providerMcpConfigFileCache.delete(oldest);
  }
  return entries;
}

/**
 * Read active (non-disabled) MCP servers configured directly for a specific
 * provider CLI (`claude_code` or `codex`) from allowlisted user and project
 * config files. Uses a bounded stat-validated cache so repeated turns do not
 * re-read unchanged multi-MB config files, and applies project-over-user scope
 * precedence so project-level disabled entries shadow user-level servers.
 */
export async function readProviderConfiguredMcpServers(options: {
  sourceId: "claude_code" | "codex";
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  projectDirectories?: readonly string[];
  /**
   * When true, keep winning (project-over-user) disabled entries in the result
   * so Codex dedup can distinguish explicitly disabled inherited servers from
   * active duplicates. Defaults to false (returns active servers only).
   */
  includeDisabled?: boolean;
  onConfigFileRead?: (configPath: string) => void;
}): Promise<DiscoveredAgentMcpEntry[]> {
  let specs = buildAgentMcpConfigSources(options).filter(
    (spec) => spec.sourceId === options.sourceId,
  );
  const env = options.env ?? process.env;
  if (options.sourceId === "claude_code" && env.CLAUDE_CONFIG_DIR?.trim()) {
    // Claude Code redirects user config from ~/.claude.json to
    // $CLAUDE_CONFIG_DIR/.claude.json; replace the default user spec rather
    // than reading both so servers only in ~/.claude.json are not treated as active.
    const claudeConfigFile = path.join(path.resolve(env.CLAUDE_CONFIG_DIR.trim()), ".claude.json");
    const projectDirs = normalizeProjectDirectories(options.projectDirectories);
    specs = specs.filter(
      (spec) => !(spec.scope === "user" && path.basename(spec.configPath) === ".claude.json"),
    );
    specs.push({
      sourceId: "claude_code",
      sourceLabel: "Claude Code",
      scope: "user",
      configPath: claudeConfigFile,
      format: "json_mcp_servers",
      ...(projectDirs.length > 0 ? { claudeProjectDirectories: projectDirs } : {}),
    });
  }
  // Evaluate user-scoped configs before project-scoped configs so a disabled
  // entry in a higher-precedence project config shadows an active user server.
  const orderedSpecs = [
    ...specs.filter((spec) => spec.scope !== "project"),
    ...specs.filter((spec) => spec.scope === "project"),
  ];
  const fileEntries = await Promise.all(
    orderedSpecs.map((spec) => readCachedProviderMcpConfigEntries(spec, options.onConfigFileRead)),
  );
  const effectiveByServerName = new Map<string, DiscoveredAgentMcpEntry>();
  for (const entries of fileEntries) {
    for (const entry of entries) {
      if (entry.draft.disabled && !options.includeDisabled) {
        effectiveByServerName.delete(entry.serverName);
      } else {
        effectiveByServerName.set(entry.serverName, entry);
      }
    }
  }
  return [...effectiveByServerName.values()];
}
