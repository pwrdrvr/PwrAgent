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

function directMatchesManagedName(
  directServerName: string,
  connection: ManagedMcpConnectionTarget,
): boolean {
  const directSlug = normalizeMcpServerNameSlug(directServerName);
  if (!directSlug) return false;
  const candidateSlugs = [
    normalizeMcpServerNameSlug(connection.id),
    normalizeMcpServerNameSlug(`${PWRAGENT_MCP_SERVER_PREFIX}${connection.id}`),
    normalizeMcpServerNameSlug(connection.displayName),
  ].filter(Boolean);
  return candidateSlugs.includes(directSlug);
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
  if (direct.draft.disabled) return false;
  if (direct.draft.kind === "remote") {
    const directUrl = normalizeMcpUrlForDedup(direct.draft.serverUrl);
    if (directUrl && managedConnectionUrls(connection).includes(directUrl)) {
      return true;
    }
  } else if (directMatchesManagedStdio(direct.draft, connection)) {
    return true;
  }
  // Built-in Sandboxer/Boat ids like "builtin:sandboxer" shouldn't collide by
  // id alone unless displayName or endpoint matched.
  if (connection.id === SANDBOXER_MCP_CONNECTION_ID) {
    return normalizeMcpServerNameSlug(direct.serverName) === "sandboxer";
  }
  return directMatchesManagedName(direct.serverName, connection);
}

/**
 * Returns `connectionId -> directServerName` for every managed connection that
 * duplicates a direct server Claude Code already loads itself.
 */
export function findClaudeDuplicateManagedConnections(
  connections: readonly ManagedMcpConnectionTarget[],
  directServers: readonly DirectMcpServerTarget[],
): Map<string, string> {
  const duplicates = new Map<string, string>();
  for (const connection of connections) {
    const match = directServers.find((direct) => directServerMatchesManagedConnection(direct, connection));
    if (match) {
      duplicates.set(connection.id, match.serverName);
    }
  }
  return duplicates;
}

/**
 * Returns inherited Codex MCP server names that duplicate any of the selected
 * managed connections, intersected with the live `inheritedNames` inventory so
 * Codex never receives a transport-less `{ enabled: false }` entry.
 */
export function findCodexDuplicateInheritedServerNames(
  connections: readonly ManagedMcpConnectionTarget[],
  directServers: readonly DirectMcpServerTarget[],
  inheritedNames: readonly string[] | undefined,
): string[] {
  if (!inheritedNames?.length || connections.length === 0) return [];
  const inheritedSet = new Set(inheritedNames);
  const matched = new Set<string>();
  for (const connection of connections) {
    for (const direct of directServers) {
      if (!inheritedSet.has(direct.serverName)) continue;
      if (directServerMatchesManagedConnection(direct, connection)) {
        matched.add(direct.serverName);
      }
    }
    // Also catch inherited servers whose config key matches displayName/id slug
    // even if Codex config file parsing missed them (e.g. dynamic config layer).
    for (const inheritedName of inheritedSet) {
      if (directMatchesManagedName(inheritedName, connection)) {
        matched.add(inheritedName);
      }
    }
  }
  return [...matched].sort();
}
