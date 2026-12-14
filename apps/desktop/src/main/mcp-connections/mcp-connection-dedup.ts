import path from "node:path";
import {
  GITHUB_MCP_LOCAL_PROGRAM,
  githubMcpHostedUrl,
  githubMcpHost,
} from "@pwragent/shared/github-mcp";
import {
  PWRGIT_MCP_CONNECTION_ID,
  PWRSNAP_MCP_CONNECTION_ID,
  SANDBOXER_MCP_CONNECTION_ID,
  SANDBOXER_MCP_URL,
  type McpConnectionRecord,
} from "@pwragent/shared/contracts/mcp-connections";
import { isMcpIpcUrl, parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { PWRAGENT_MCP_SERVER_PREFIX } from "../../shared/tool-activity";
import type { DiscoveredAgentMcpEntry } from "./agent-mcp-import";

export type DirectMcpServerTarget = Pick<DiscoveredAgentMcpEntry, "serverName" | "draft">;

export type ManagedMcpConnectionTarget = Pick<
  McpConnectionRecord,
  "id" | "displayName" | "kind" | "serverUrl" | "authMode" | "stdio" | "github"
>;

/**
 * Canonicalize remote HTTP(S) and local IPC URLs so equivalent endpoints match
 * reliably regardless of trailing slashes, default ports, or host casing.
 */
export function normalizeMcpUrlForDedup(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  if (isMcpIpcUrl(trimmed)) {
    try {
      return parseMcpIpcUrl(trimmed).url;
    } catch {
      return trimmed;
    }
  }
  try {
    const parsed = new URL(trimmed);
    const normalizedPath = parsed.pathname.length > 1
      ? parsed.pathname.replace(/\/+$/u, "")
      : parsed.pathname;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${normalizedPath}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

export function normalizeMcpServerNameSlug(name: string | undefined): string {
  return (name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function normalizeCommandBasename(command: string): string {
  return path.basename(command.trim()).toLowerCase().replace(/\.(?:exe|cmd|bat)$/iu, "");
}

function normalizeStdioArg(arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed) return "";
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : trimmed;
}

function stdioCommandAndArgsKey(command: string, args: readonly string[]): string {
  return JSON.stringify([normalizeCommandBasename(command), args.map(normalizeStdioArg)]);
}

function managedConnectionUrls(connection: ManagedMcpConnectionTarget): string[] {
  const urls: string[] = [];
  if (connection.kind === "remote") {
    const normalized = normalizeMcpUrlForDedup(connection.serverUrl);
    if (normalized) urls.push(normalized);
  } else if (connection.kind === "sandboxer" && connection.authMode !== "local_cli") {
    const normalized = normalizeMcpUrlForDedup(SANDBOXER_MCP_URL);
    if (normalized) urls.push(normalized);
  } else if (connection.kind === "github" && connection.github && connection.github.server !== "local") {
    const normalized = normalizeMcpUrlForDedup(githubMcpHostedUrl(githubMcpHost(connection.github)));
    if (normalized) urls.push(normalized);
  }
  return urls;
}

/**
 * Normalized name slugs that may identify a managed connection. Built-in
 * Sandboxer (`builtin:sandboxer`) only matches the explicit `"sandboxer"` slug
 * so displayName aliases like `"Boat"` never collide with unrelated servers.
 */
function managedConnectionNameSlugs(connection: ManagedMcpConnectionTarget): string[] {
  if (connection.id === SANDBOXER_MCP_CONNECTION_ID) {
    return ["sandboxer"];
  }
  return [
    normalizeMcpServerNameSlug(connection.id),
    normalizeMcpServerNameSlug(`${PWRAGENT_MCP_SERVER_PREFIX}${connection.id}`),
    normalizeMcpServerNameSlug(connection.displayName),
  ].filter(Boolean);
}

function directMatchesManagedStdio(
  direct: Extract<DirectMcpServerTarget["draft"], { kind: "stdio" }>,
  connection: ManagedMcpConnectionTarget,
): boolean {
  const directBase = normalizeCommandBasename(direct.command);
  if (connection.kind === "stdio" && connection.stdio) {
    if (stdioCommandAndArgsKey(direct.command, direct.args)
      !== stdioCommandAndArgsKey(connection.stdio.command, connection.stdio.args)) {
      return false;
    }
    if (direct.cwd && connection.stdio.cwd
      && path.resolve(direct.cwd) !== path.resolve(connection.stdio.cwd)) {
      return false;
    }
    return true;
  }
  if (connection.kind === PWRSNAP_MCP_CONNECTION_ID) {
    return directBase === "pwrsnap-mcp" || direct.args.some((arg) => normalizeCommandBasename(arg) === "pwrsnap-mcp");
  }
  if (connection.kind === PWRGIT_MCP_CONNECTION_ID) {
    return directBase === "pwrgit-mcp" || direct.args.some((arg) => normalizeCommandBasename(arg) === "pwrgit-mcp");
  }
  if (connection.kind === "sandboxer" && connection.authMode === "local_cli") {
    return directBase === "sbx" && direct.args[0] === "mcp";
  }
  if (connection.kind === "github" && connection.github?.server === "local") {
    const expected = normalizeCommandBasename(connection.github.command ?? GITHUB_MCP_LOCAL_PROGRAM);
    return directBase === expected;
  }
  return false;
}

/**
 * True when an active server configured directly in Claude/Codex refers to
 * the same MCP server as a PwrAgent managed connection (by endpoint URL,
 * local IPC URL, stdio launch target, or exact normalized name/displayName).
 */
export function directServerMatchesManagedConnection(
  direct: DirectMcpServerTarget,
  connection: ManagedMcpConnectionTarget,
): boolean {
  const draft = direct.draft;
  if (draft.disabled) return false;
  if (draft.kind === "remote") {
    const directUrl = normalizeMcpUrlForDedup(draft.serverUrl);
    if (directUrl && managedConnectionUrls(connection).includes(directUrl)) {
      return true;
    }
  } else if (directMatchesManagedStdio(draft, connection)) {
    return true;
  }
  const directSlug = normalizeMcpServerNameSlug(direct.serverName);
  return Boolean(directSlug) && managedConnectionNameSlugs(connection).includes(directSlug);
}

type IndexedDirectEntry = {
  serverName: string;
  order: number;
  cwd?: string;
};

type DirectServerIndex = {
  byUrl: Map<string, IndexedDirectEntry[]>;
  byStdioKey: Map<string, IndexedDirectEntry[]>;
  byStdioBase: Map<string, IndexedDirectEntry[]>;
  bySbxMcp: IndexedDirectEntry[];
  bySlug: Map<string, IndexedDirectEntry[]>;
  disabledNames: Set<string>;
};

function pushMultiMap(map: Map<string, IndexedDirectEntry[]>, key: string, value: IndexedDirectEntry): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function buildDirectServerIndex(
  directServers: readonly DirectMcpServerTarget[],
  allowedServerNames?: ReadonlySet<string>,
): DirectServerIndex {
  const index: DirectServerIndex = {
    byUrl: new Map(),
    byStdioKey: new Map(),
    byStdioBase: new Map(),
    bySbxMcp: [],
    bySlug: new Map(),
    disabledNames: new Set(),
  };
  for (let order = 0; order < directServers.length; order++) {
    const direct = directServers[order]!;
    const serverName = direct.serverName;
    const draft = direct.draft;
    if (draft.disabled) {
      index.disabledNames.add(serverName);
      continue;
    }
    if (allowedServerNames && !allowedServerNames.has(serverName)) {
      continue;
    }
    const entry: IndexedDirectEntry = {
      serverName,
      order,
      ...(draft.kind === "stdio" && draft.cwd ? { cwd: path.resolve(draft.cwd) } : {}),
    };
    if (draft.kind === "remote") {
      const normalizedUrl = normalizeMcpUrlForDedup(draft.serverUrl);
      if (normalizedUrl) pushMultiMap(index.byUrl, normalizedUrl, entry);
    } else {
      pushMultiMap(index.byStdioKey, stdioCommandAndArgsKey(draft.command, draft.args), entry);
      const base = normalizeCommandBasename(draft.command);
      if (base) pushMultiMap(index.byStdioBase, base, entry);
      for (const arg of draft.args) {
        const argBase = normalizeCommandBasename(arg);
        if (argBase === "pwrsnap-mcp" || argBase === "pwrgit-mcp") {
          pushMultiMap(index.byStdioBase, argBase, entry);
        }
      }
      if (base === "sbx" && draft.args[0] === "mcp") {
        index.bySbxMcp.push(entry);
      }
    }
    const slug = normalizeMcpServerNameSlug(serverName);
    if (slug) pushMultiMap(index.bySlug, slug, entry);
  }
  return index;
}

function matchingDirectEntriesForConnection(
  connection: ManagedMcpConnectionTarget,
  index: DirectServerIndex,
): IndexedDirectEntry[] {
  const matches: IndexedDirectEntry[] = [];
  for (const url of managedConnectionUrls(connection)) {
    const byUrl = index.byUrl.get(url);
    if (byUrl) matches.push(...byUrl);
  }
  if (connection.kind === "stdio" && connection.stdio) {
    const key = stdioCommandAndArgsKey(connection.stdio.command, connection.stdio.args);
    const resolvedCwd = connection.stdio.cwd ? path.resolve(connection.stdio.cwd) : undefined;
    for (const candidate of index.byStdioKey.get(key) ?? []) {
      if (!resolvedCwd || !candidate.cwd || candidate.cwd === resolvedCwd) {
        matches.push(candidate);
      }
    }
  } else if (connection.kind === PWRSNAP_MCP_CONNECTION_ID) {
    matches.push(...(index.byStdioBase.get("pwrsnap-mcp") ?? []));
  } else if (connection.kind === PWRGIT_MCP_CONNECTION_ID) {
    matches.push(...(index.byStdioBase.get("pwrgit-mcp") ?? []));
  } else if (connection.kind === "sandboxer" && connection.authMode === "local_cli") {
    matches.push(...index.bySbxMcp);
  } else if (connection.kind === "github" && connection.github?.server === "local") {
    const expected = normalizeCommandBasename(connection.github.command ?? GITHUB_MCP_LOCAL_PROGRAM);
    matches.push(...(index.byStdioBase.get(expected) ?? []));
  }
  for (const slug of managedConnectionNameSlugs(connection)) {
    const bySlug = index.bySlug.get(slug);
    if (bySlug) matches.push(...bySlug);
  }
  return matches;
}

/**
 * Returns `connectionId -> directServerName` for every managed connection that
 * duplicates a direct server Claude Code already loads itself. Runs in
 * O(|connections| + |directServers|) time via pre-indexed endpoint/slug maps.
 */
export function findClaudeDuplicateManagedConnections(
  connections: readonly ManagedMcpConnectionTarget[],
  directServers: readonly DirectMcpServerTarget[],
): Map<string, string> {
  const duplicates = new Map<string, string>();
  if (connections.length === 0 || directServers.length === 0) return duplicates;
  const index = buildDirectServerIndex(directServers);
  for (const connection of connections) {
    let best: IndexedDirectEntry | undefined;
    for (const candidate of matchingDirectEntriesForConnection(connection, index)) {
      if (!best || candidate.order < best.order) {
        best = candidate;
      }
    }
    if (best) {
      duplicates.set(connection.id, best.serverName);
    }
  }
  return duplicates;
}

/**
 * Returns inherited Codex MCP server names that duplicate any of the selected
 * managed connections, intersected with the live `inheritedNames` inventory so
 * Codex never receives a transport-less `{ enabled: false }` entry. Runs in
 * O(|connections| + |directServers| + |inheritedNames|) time.
 */
export function findCodexDuplicateInheritedServerNames(
  connections: readonly ManagedMcpConnectionTarget[],
  directServers: readonly DirectMcpServerTarget[],
  inheritedNames: readonly string[] | undefined,
): string[] {
  if (!inheritedNames?.length || connections.length === 0) return [];
  const inheritedSet = new Set(inheritedNames);
  const index = buildDirectServerIndex(directServers, inheritedSet);
  const inheritedBySlug = new Map<string, string[]>();
  for (const inheritedName of inheritedSet) {
    if (index.disabledNames.has(inheritedName)) continue;
    const slug = normalizeMcpServerNameSlug(inheritedName);
    if (!slug) continue;
    const bucket = inheritedBySlug.get(slug);
    if (bucket) bucket.push(inheritedName);
    else inheritedBySlug.set(slug, [inheritedName]);
  }
  const matched = new Set<string>();
  for (const connection of connections) {
    for (const candidate of matchingDirectEntriesForConnection(connection, index)) {
      matched.add(candidate.serverName);
    }
    // Also catch inherited servers whose config key matches an allowed slug
    // even if Codex config file parsing missed them (e.g. dynamic config layer),
    // while still respecting explicit disabled entries and built-in slug guards.
    for (const slug of managedConnectionNameSlugs(connection)) {
      for (const inheritedName of inheritedBySlug.get(slug) ?? []) {
        matched.add(inheritedName);
      }
    }
  }
  return [...matched].sort();
}
