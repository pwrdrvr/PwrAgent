import { execFile as execFileCallback } from "node:child_process";
import { readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { imageCodec, type HostImage } from "../owner-host";
import { readCachedApplicationIconDataUrl } from "../settings/application-discovery";
import { resolveCommandOnPath } from "../settings/command-discovery";
import {
  extractIcoPng,
  extractPeIconPngFromFile,
  isIcoBuffer,
} from "../settings/local-app-icon-formats";

const execFile = promisify(execFileCallback);

const ICON_RENDER_SIZE = 48;
const MAX_SCRIPT_BYTES = 16 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_DESKTOP_FILE_BYTES = 32 * 1024;
const MAX_SVG_BYTES = 24 * 1024;
const MAX_RAW_IMAGE_BYTES = 2 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_PARENT_PROCESS_HOPS = 4;
const MAX_WRAPPER_DEPTH = 3;

const RUNNER_BASENAMES: ReadonlySet<string> = new Set([
  "bash",
  "bun",
  "bunx",
  "cargo",
  "cmd",
  "dash",
  "deno",
  "docker",
  "dotnet",
  "env",
  "fish",
  "go",
  "java",
  "javaw",
  "node",
  "nodejs",
  "npm",
  "npx",
  "perl",
  "pipx",
  "pnpm",
  "pnpx",
  "podman",
  "powershell",
  "pwsh",
  "py",
  "python",
  "python3",
  "ruby",
  "sh",
  "uv",
  "uvx",
  "wsl",
  "zsh",
]);

const GENERIC_APP_STEMS: ReadonlySet<string> = new Set([
  "app",
  "bin",
  "cli",
  "default",
  "fastmcp",
  "index",
  "main",
  "mcp",
  "mcp-server",
  "mcp_server",
  "proxy",
  "relay",
  "rmcp",
  "run",
  "server",
  "server-mcp",
  "server_mcp",
  "service",
  "stdio",
  "tool",
  "tools",
]);

const MAC_BUNDLE_BINARY_SUBDIRS = [
  ["Contents", "MacOS"],
  ["Contents", "Resources"],
  ["Contents", "Helpers"],
  ["Contents", "SharedSupport", "bin"],
] as const;

const LINUX_ICON_SIZES = [
  "128x128",
  "64x64",
  "48x48",
  "256x256",
  "96x96",
  "32x32",
  "512x512",
  "scalable",
] as const;

export type LocalProcessInfo = {
  pid: number;
  ppid?: number;
  executablePath?: string;
  commandLine?: string;
  args?: string[];
};

export interface LocalMcpAppIconResolverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  macApplicationRoots?: readonly string[];
  /** Decode an image buffer into a HostImage (defaults to `imageCodec.createFromBuffer`). */
  decodeImage?: (buffer: Buffer) => Promise<HostImage>;
  /** Read a macOS `.app` bundle icon as a data URL (defaults to `readCachedApplicationIconDataUrl`). */
  readMacAppIcon?: (appPath: string) => Promise<string | undefined>;
  /** Windows-only Shell icon fallback (never called on macOS/Linux). */
  readWindowsFileIcon?: (filePath: string) => Promise<HostImage | undefined>;
  /** Override loopback TCP listener process inspection for deterministic tests. */
  findLoopbackListenerProcess?: (port: number) => Promise<LocalProcessInfo[]>;
  /** Override Unix socket listener process inspection for deterministic tests. */
  findUnixSocketListenerProcess?: (socketPath: string) => Promise<LocalProcessInfo[]>;
  /** Disable OS subprocess probes (`lsof`/`ps`/`netstat`/`powershell`) when running in sandboxed tests. */
  allowOsProcessProbes?: boolean;
}

export interface LocalMcpAppIconResolver {
  resolveForStdioCommand(command: string, args?: readonly string[]): Promise<string | undefined>;
  resolveForLoopbackUrl(url: URL): Promise<string | undefined>;
  resolveForIpcUrl(serverUrl: string): Promise<string | undefined>;
}

/** True when `hostname` addresses the local machine. */
export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    lower === "localhost"
    || lower === "127.0.0.1"
    || lower === "::1"
    || lower.endsWith(".localhost")
  );
}

/** Normalize a command basename (lowercased, stripping `.exe`/`.cmd`/`.bat`/`.ps1` and trailing python version). */
export function normalizeExecutableStem(commandOrPath: string): string {
  const base = commandOrPath.trim().split(/[/\\]/).pop() ?? "";
  return base
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat|ps1|sh|py|js|mjs|cjs|appimage)$/i, "");
}

/** True when `commandOrPath` is a generic language runtime/runner rather than an owning desktop app. */
export function isRunnerCommand(commandOrPath: string): boolean {
  const stem = normalizeExecutableStem(commandOrPath);
  if (!stem) return false;
  if (RUNNER_BASENAMES.has(stem)) return true;
  if (/^python3?(?:\.\d+)+$/.test(stem)) return true;
  return false;
}

/** Derive a candidate owning-app stem from a helper executable name (e.g. `1password-mcp` -> `1password`). */
export function extractOwningAppStem(commandOrPath: string): string | undefined {
  const stem = normalizeExecutableStem(commandOrPath);
  if (!stem) return undefined;
  const stripped = stem
    .replace(/^(?:mcp[-_]?server[-_]?|mcp[-_]?)/, "")
    .replace(/(?:[-_]?mcp[-_]?server|[-_]?mcp|[-_]?relay|[-_]?helper|[-_]?cli|[-_]?bridge)$/, "")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  const candidate = stripped || stem;
  if (candidate.length < 2 || GENERIC_APP_STEMS.has(candidate) || isRunnerCommand(candidate)) {
    return undefined;
  }
  return candidate;
}

function isMacRuntimeBundlePath(bundlePath: string, fullPath: string): boolean {
  const lowerBundle = bundlePath.toLowerCase();
  const lowerFull = fullPath.toLowerCase();
  if (lowerBundle.startsWith("/system/library/") || lowerBundle.startsWith("/library/developer/")) {
    return true;
  }
  if (lowerBundle.includes(".framework/")) {
    return true;
  }
  if (lowerBundle.endsWith("/xcode.app") && lowerFull.includes("/contents/developer/")) {
    return true;
  }
  return false;
}

/**
 * Find the enclosing macOS `.app` bundle for `filePath`, skipping OS/developer
 * runtime bundles such as `Python.app` inside `Python3.framework` or
 * `Xcode.app/Contents/Developer/...`.
 */
export function findMacAppBundleAncestor(filePath: string): string | undefined {
  const normalized = filePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  // Walk from outermost to innermost so an embedded helper `.app` inside
  // `Foo.app/Contents/...` still attributes to the owning outer `Foo.app`,
  // unless the outer bundle is Xcode's Developer toolchain.
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (!segment.toLowerCase().endsWith(".app") || segment.length <= 4) continue;
    const candidate = segments.slice(0, index + 1).join("/") || "/";
    if (!candidate.startsWith("/")) continue;
    if (isMacRuntimeBundlePath(candidate, normalized)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Extract candidate macOS `.app` bundle paths from an unquoted command line
 * (such as `ps -o args=`) or shell wrapper script, preserving spaces in bundle
 * names like `/Applications/PwrSuiteLab Control.app/Contents/Resources/service.py`.
 */
export function extractMacAppBundlesFromText(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const lower = text.toLowerCase();
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const appIdx = lower.indexOf(".app", searchFrom);
    if (appIdx < 0) break;
    searchFrom = appIdx + 4;
    const endIdx = appIdx + 4;
    const after = text[endIdx];
    if (after !== undefined && after !== "/" && !/[\s"'`:;)]/.test(after)) {
      continue;
    }

    // Walk backward to the start of the absolute path (`/` at string start or
    // after whitespace / quote / `=`). Because macOS bundle names can contain
    // spaces (e.g. `PwrSuiteLab Control.app`), keep walking past spaces that
    // are NOT immediately followed by `/`.
    let slashStart = -1;
    for (let cursor = appIdx; cursor >= 0; cursor -= 1) {
      const ch = text[cursor]!;
      if (ch === "\n" || ch === "\r" || ch === "\0") break;
      if (ch === "/" && (cursor === 0 || /[\s"'=:(]/.test(text[cursor - 1]!))) {
        slashStart = cursor;
        break;
      }
      if (ch === "\"" || ch === "'") {
        break;
      }
    }
    if (slashStart < 0) continue;

    const fullTailEnd = (() => {
      let cursor = endIdx;
      while (cursor < text.length && !/[\n\r\0"']/.test(text[cursor]!)) {
        if (text[cursor] === " " && text[cursor + 1] === "/") break;
        cursor += 1;
      }
      return cursor;
    })();
    const fullContext = text.slice(slashStart, fullTailEnd);
    const bundlePath = findMacAppBundleAncestor(fullContext);
    if (!bundlePath) continue;
    if (seen.has(bundlePath)) continue;
    seen.add(bundlePath);
    results.push(bundlePath);
  }

  return results;
}

/** Extract absolute Windows file paths from a process `CommandLine` string. */
export function extractWindowsCommandLinePaths(commandLine: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^["']+|["']+$/g, "");
    if (!/^[a-zA-Z]:[\\/]/.test(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(cleaned);
  };
  for (const match of commandLine.matchAll(/"([a-zA-Z]:[\\/][^"\r\n]{1,300})"/g)) {
    add(match[1]!);
  }
  for (const match of commandLine.matchAll(/(?:^|\s)([a-zA-Z]:[\\/][^\s"'\r\n]{1,300})/g)) {
    add(match[1]!);
  }
  return results;
}

/**
 * Reject Windows UNC (`\\server\share`), device (`\\?\`, `\\.\`), and `..`
 * traversal paths so filesystem reads and Shell icon APIs never trigger
 * outbound SMB/NTLM requests for untrusted paths.
 */
export function isSafeWindowsIconPath(filePath: string): boolean {
  if (!filePath || filePath.length > 2048) return false;
  if (/^(?:\\\\|\/\/)/.test(filePath)) return false;
  if (/[<>"|?*\r\n]/.test(filePath)) return false;
  return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath);
}

/** Extract referenced `.exe` paths from a Windows `.cmd`, `.bat`, or `.ps1` shim script. */
export function extractWindowsShimExeTargets(
  scriptContent: string,
  shimDir: string,
): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const normalizedDir = shimDir.replace(/[\\/]+$/, "");

  const pushCandidate = (raw: string) => {
    let cleaned = raw.trim().replace(/^["']+|["']+$/g, "");
    if (!cleaned) return;
    cleaned = cleaned
      .replace(/%~dp0\\?/gi, `${normalizedDir}\\`)
      .replace(/\$PSScriptRoot[\\/]?/gi, `${normalizedDir}\\`);
    if (!cleaned.toLowerCase().endsWith(".exe")) return;
    const resolved = /^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith("\\\\")
      ? path.win32.normalize(cleaned)
      : path.win32.resolve(normalizedDir, cleaned);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(resolved);
  };

  // Quoted paths (may include spaces)
  for (const match of scriptContent.matchAll(/["']([^"'\r\n]{3,300}\.exe)["']/gi)) {
    pushCandidate(match[1]!);
  }
  // Unquoted paths
  for (const match of scriptContent.matchAll(/(?:^|[\s=])((?:%~dp0|\$PSScriptRoot|[a-zA-Z]:[\\/]|\\\\)[^\s"'`<>|\r\n]{1,260}\.exe)(?=$|[\s"'`])/gim)) {
    pushCandidate(match[1]!);
  }
  return results;
}

/** Parse candidate relative logo paths from a Windows MSIX `AppxManifest.xml`. */
export function parseAppxManifestLogoPaths(xml: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("..")) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  // Prefer crisp square app-list logos before store logos.
  for (const attr of ["Square44x44Logo", "Square150x150Logo", "Square71x71Logo", "SmallLogo", "Logo"]) {
    const pattern = new RegExp(`\\b${attr}\\s*=\\s*"([^"]+)"`, "gi");
    for (const match of xml.matchAll(pattern)) {
      add(match[1]);
    }
  }
  for (const match of xml.matchAll(/<Logo>\s*([^<\r\n]+?)\s*<\/Logo>/gi)) {
    add(match[1]);
  }
  return candidates;
}

/** Rank MRT-qualified Windows MSIX asset filenames matching a manifest logo stem. */
export function rankMsixAssetVariants(
  baseStem: string,
  entries: readonly string[],
): string[] {
  const lowerStem = baseStem.toLowerCase();
  const matched = entries.filter((entry) => {
    const lower = entry.toLowerCase();
    if (!lower.endsWith(".png") && !lower.endsWith(".ico")) return false;
    return lower === `${lowerStem}.png`
      || lower === `${lowerStem}.ico`
      || lower.startsWith(`${lowerStem}.`);
  });

  const score = (name: string): number => {
    const lower = name.toLowerCase();
    let points = 0;
    if (lower.endsWith(".png")) points += 100;
    if (lower.includes("contrast-")) points -= 50;
    if (lower.includes("altform-unplated")) points += 20;
    if (lower.includes("targetsize-48") || lower.includes("scale-200")) points += 40;
    else if (lower.includes("targetsize-64") || lower.includes("scale-150")) points += 35;
    else if (lower.includes("targetsize-96") || lower.includes("scale-400")) points += 30;
    else if (lower.includes("targetsize-32") || lower.includes("scale-100")) points += 25;
    else if (lower === `${lowerStem}.png`) points += 28;
    return points;
  };

  return [...matched].sort((left, right) => score(right) - score(left));
}

export type ParsedDesktopEntry = {
  execCommand?: string;
  icon?: string;
  noDisplay: boolean;
};

/** Parse the `[Desktop Entry]` section of a FreeDesktop `.desktop` file. */
export function parseLinuxDesktopEntry(content: string): ParsedDesktopEntry | undefined {
  let inDesktopEntry = false;
  let execRaw: string | undefined;
  let icon: string | undefined;
  let noDisplay = false;
  let entryType: string | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      if (inDesktopEntry) break; // Stop before `[Desktop Action ...]`
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "Type") entryType = value;
    else if (key === "Exec" && !execRaw) execRaw = value;
    else if (key === "Icon" && !icon) icon = value;
    else if (key === "NoDisplay") noDisplay = value.toLowerCase() === "true";
  }

  if (entryType && entryType !== "Application") return undefined;
  if (!execRaw && !icon) return undefined;
  return {
    ...(execRaw ? { execCommand: extractDesktopExecCommand(execRaw) } : {}),
    ...(icon ? { icon } : {}),
    noDisplay,
  };
}

/** Extract the executable token from a `.desktop` `Exec=` line, skipping `env KEY=VAL` prefixes. */
export function extractDesktopExecCommand(execLine: string): string | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | undefined;

  for (let index = 0; index < execLine.length; index += 1) {
    const ch = execLine[index]!;
    if (quote) {
      if (ch === "\\" && quote === "\"" && index + 1 < execLine.length) {
        current += execLine[index + 1]!;
        index += 1;
      } else if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === "\\" && index + 1 < execLine.length) {
      current += execLine[index + 1]!;
      index += 1;
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);

  let idx = 0;
  if (tokens[idx] === "env" || tokens[idx]?.endsWith("/env")) {
    idx += 1;
    while (idx < tokens.length) {
      const token = tokens[idx]!;
      if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
        idx += 2;
        continue;
      }
      if (token.includes("=") || token.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  const command = tokens[idx];
  if (!command || command.startsWith("%")) return undefined;
  return command;
}

/** Extract referenced absolute executable paths from a Linux `#!` wrapper script (ignoring the shebang line and shells/runners). */
export function extractLinuxWrapperTargets(scriptContent: string): string[] {
  const body = scriptContent.startsWith("#!")
    ? scriptContent.slice(scriptContent.indexOf("\n") + 1)
    : scriptContent;
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const trimmed = candidate.trim().replace(/^["']+|["']+$/g, "");
    if (!trimmed.startsWith("/") || trimmed.length < 3 || seen.has(trimmed)) return;
    if (isRunnerCommand(trimmed)) return;
    seen.add(trimmed);
    results.push(trimmed);
  };
  for (const match of body.matchAll(/["'](\/[^"'\r\n]{2,240})["']/g)) {
    add(match[1]!);
  }
  for (const match of body.matchAll(/(?:^|[\s=])(\/(?:opt|usr\/lib|usr\/libexec|usr\/share|app|snap)\/[^\s"'`;|&<>]{1,220})/gm)) {
    add(match[1]!);
  }
  return results;
}

/** Parse listening TCP PIDs for `port` from Windows `netstat -ano -p tcp` output. */
export function parseWindowsNetstatListeningPids(output: string, port: number): number[] {
  const pids: number[] = [];
  const seen = new Set<number>();
  const portSuffix = `:${port}`;
  for (const rawLine of output.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const proto = parts[0]!.toUpperCase();
    if (proto !== "TCP") continue;
    const localAddr = parts[1]!;
    const state = parts[3]!.toUpperCase();
    const pid = Number(parts[4]);
    if (state !== "LISTENING" || !Number.isInteger(pid) || pid <= 0) continue;
    if (!localAddr.endsWith(portSuffix)) continue;
    const hostPart = localAddr.slice(0, -portSuffix.length);
    if (
      hostPart !== "127.0.0.1"
      && hostPart !== "0.0.0.0"
      && hostPart !== "[::1]"
      && hostPart !== "[::]"
    ) {
      continue;
    }
    if (!seen.has(pid)) {
      seen.add(pid);
      pids.push(pid);
    }
  }
  return pids;
}

/** Parse listening loopback socket inodes for `port` from Linux `/proc/net/tcp` or `/proc/net/tcp6`. */
export function parseProcNetTcpListeningInodes(
  content: string,
  port: number,
  ipv6: boolean,
): string[] {
  const targetPortHex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes: string[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/).slice(1);
  for (const rawLine of lines) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const localAddress = fields[1]!;
    const state = fields[3]!.toUpperCase();
    const inode = fields[9]!;
    if (state !== "0A" || !inode || inode === "0") continue;
    const [addrHex, portHex] = localAddress.split(":");
    if (!addrHex || !portHex || portHex.toUpperCase() !== targetPortHex) continue;
    const upperAddr = addrHex.toUpperCase();
    const isLoopbackOrWildcard = ipv6
      ? (upperAddr === "00000000000000000000000001000000"
        || upperAddr === "00000000000000000000000000000000")
      : (upperAddr === "0100007F" || upperAddr === "00000000");
    if (!isLoopbackOrWildcard) continue;
    if (!seen.has(inode)) {
      seen.add(inode);
      inodes.push(inode);
    }
  }
  return inodes;
}

/** Parse listening Unix socket inodes matching `socketPath` from Linux `/proc/net/unix`. */
export function parseProcNetUnixInodes(content: string, socketPath: string): string[] {
  const inodes: string[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/).slice(1);
  for (const rawLine of lines) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 8) continue;
    const inode = fields[6]!;
    const boundPath = fields.slice(7).join(" ");
    if (!inode || inode === "0" || boundPath !== socketPath) continue;
    if (!seen.has(inode)) {
      seen.add(inode);
      inodes.push(inode);
    }
  }
  return inodes;
}

/** Parse `ppid` and `args` from `ps -p <pid> -o ppid=,args=`. */
export function parseMacPsOutput(output: string): { ppid?: number; commandLine: string } | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const match = /^(\d+)\s+(.+)$/s.exec(trimmed);
  if (!match) return undefined;
  const ppid = Number(match[1]);
  return {
    ...(Number.isInteger(ppid) && ppid > 0 ? { ppid } : {}),
    commandLine: match[2]!.trim(),
  };
}

function isGenericSystemDir(dirPath: string, platform: NodeJS.Platform, homeDir: string): boolean {
  if (platform === "win32") {
    const normalized = path.win32.normalize(dirPath).replace(/[\\/]+$/, "").toLowerCase();
    if (/^[a-z]:$/.test(normalized) || normalized === "\\" || normalized === "") return true;
    const base = path.win32.basename(normalized);
    if (
      base === "program files"
      || base === "program files (x86)"
      || base === "windows"
      || base === "system32"
      || base === "syswow64"
      || base === "windowsapps"
      || base === "programs"
      || base === "appdata"
      || base === "local"
      || base === "roaming"
      || base === "users"
      || base === "node_modules"
    ) {
      return true;
    }
    const lowerHome = path.win32.normalize(homeDir).replace(/[\\/]+$/, "").toLowerCase();
    return normalized === lowerHome;
  }

  const normalized = path.posix.normalize(dirPath).replace(/\/+$/, "") || "/";
  const lowerHome = path.posix.normalize(homeDir).replace(/\/+$/, "");
  if (normalized === lowerHome) return true;
  return (
    normalized === "/"
    || normalized === "/bin"
    || normalized === "/sbin"
    || normalized === "/usr"
    || normalized === "/usr/bin"
    || normalized === "/usr/sbin"
    || normalized === "/usr/local"
    || normalized === "/usr/local/bin"
    || normalized === "/usr/lib"
    || normalized === "/usr/libexec"
    || normalized === "/usr/share"
    || normalized === "/opt"
    || normalized === "/opt/homebrew"
    || normalized === "/opt/homebrew/bin"
    || normalized === "/home"
    || normalized === "/tmp"
    || normalized === "/var"
    || normalized === "/snap"
    || normalized === "/app"
    || normalized.endsWith("/.local/bin")
    || normalized.endsWith("/node_modules/.bin")
  );
}

/** Return the owning app directory root on Linux/Windows (or undefined if in a generic system bin dir). */
function findOwningAppDirectory(
  filePath: string,
  platform: NodeJS.Platform,
  homeDir: string,
): string | undefined {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  let dir = pathMod.dirname(filePath);
  for (let hop = 0; hop < 3; hop += 1) {
    if (isGenericSystemDir(dir, platform, homeDir)) return undefined;
    const base = pathMod.basename(dir).toLowerCase();
    if (
      base === "resources"
      || base === "bin"
      || base === "scripts"
      || base === "helpers"
      || base === "mcp"
      || base === "libexec"
    ) {
      const parent = pathMod.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
      continue;
    }
    return dir;
  }
  return isGenericSystemDir(dir, platform, homeDir) ? undefined : dir;
}

function isIgnoredWindowsHelperExe(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.startsWith("unins")
    || lower.includes("uninstall")
    || lower === "update.exe"
    || lower === "squirrel.exe"
    || lower.includes("updater")
    || lower.includes("crash")
    || lower.includes("elevation")
    || lower.includes("setup")
    || lower.endsWith("-mcp.exe")
    || lower.endsWith("_mcp.exe")
  );
}

async function isRegularFile(candidatePath: string): Promise<boolean> {
  try {
    return (await stat(candidatePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(candidatePath: string): Promise<boolean> {
  try {
    return (await stat(candidatePath)).isDirectory();
  } catch {
    return false;
  }
}

async function readSmallTextFile(filePath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export function createLocalMcpAppIconResolver(
  options: LocalMcpAppIconResolverOptions = {},
): LocalMcpAppIconResolver {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const baseEnv = options.env ?? process.env;
  let canonicalHomeDirPromise: Promise<string> | undefined;
  const getCanonicalHomeDir = async (): Promise<string> => {
    canonicalHomeDirPromise ??= realpath(homeDir).catch(() => homeDir);
    return await canonicalHomeDirPromise;
  };
  const allowOsProcessProbes = options.allowOsProcessProbes ?? (process.env.VITEST === undefined);
  const decodeImage = options.decodeImage ?? ((buffer: Buffer) => imageCodec.createFromBuffer(buffer));
  const readMacAppIcon = options.readMacAppIcon ?? readCachedApplicationIconDataUrl;
  const readWindowsFileIcon = options.readWindowsFileIcon ?? (
    platform === "win32"
      ? (filePath: string) => imageCodec.readWindowsFileIcon?.(filePath) ?? Promise.resolve(undefined)
      : undefined
  );
  const macAppRoots = options.macApplicationRoots ?? [
    "/Applications",
    path.join(homeDir, "Applications"),
    "/Applications/Utilities",
    "/System/Applications",
  ];

  async function encodeHostImageToDataUrl(image: HostImage | undefined): Promise<string | undefined> {
    if (!image || image.isEmpty()) return undefined;
    return image
      .resize({ width: ICON_RENDER_SIZE, height: ICON_RENDER_SIZE, quality: "best" })
      .toDataURL();
  }

  async function encodeImageBufferToDataUrl(buffer: Buffer): Promise<string | undefined> {
    if (buffer.length === 0 || buffer.length > MAX_RAW_IMAGE_BYTES) return undefined;
    const pngOrRaw = isIcoBuffer(buffer) ? extractIcoPng(buffer, ICON_RENDER_SIZE * 2) : buffer;
    if (!pngOrRaw) return undefined;
    try {
      const image = await decodeImage(pngOrRaw);
      return await encodeHostImageToDataUrl(image);
    } catch {
      return undefined;
    }
  }

  async function readImageFileToDataUrl(filePath: string): Promise<string | undefined> {
    const lower = filePath.toLowerCase();
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size === 0) return undefined;
      if (lower.endsWith(".svg")) {
        if (info.size > MAX_SVG_BYTES) return undefined;
        const svgText = await readFile(filePath, "utf8");
        if (!/<svg[\s>]/i.test(svgText) || /<script[\s>]/i.test(svgText)) return undefined;
        return `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;
      }
      if (info.size > MAX_RAW_IMAGE_BYTES) return undefined;
      const bytes = await readFile(filePath);
      return await encodeImageBufferToDataUrl(bytes);
    } catch {
      return undefined;
    }
  }

  async function resolveExecutablePath(command: string): Promise<string | undefined> {
    const trimmed = command.trim();
    if (!trimmed) return undefined;
    if (trimmed.includes("/") || trimmed.includes("\\")) {
      return trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
    }
    const searchEnv = buildPwrAgentChildProcessEnv(baseEnv);
    return await resolveCommandOnPath(trimmed, searchEnv, platform);
  }

  // ---- macOS ---------------------------------------------------------------

  async function findMacAppBundleByInode(targetPath: string): Promise<string | undefined> {
    let targetStat: Awaited<ReturnType<typeof stat>>;
    try {
      targetStat = await stat(targetPath);
    } catch {
      return undefined;
    }
    if (!targetStat.isFile()) return undefined;
    const baseName = path.basename(targetPath);
    const stem = extractOwningAppStem(baseName)?.replace(/[^a-z0-9]/g, "");

    for (const root of macAppRoots) {
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch {
        continue;
      }
      const appDirs = entries.filter((entry) => entry.toLowerCase().endsWith(".app"));
      for (const appDir of appDirs) {
        const appPath = path.join(root, appDir);
        for (const sub of MAC_BUNDLE_BINARY_SUBDIRS) {
          const candidate = path.join(appPath, ...sub, baseName);
          try {
            const candidateStat = await stat(candidate);
            if (candidateStat.dev === targetStat.dev && candidateStat.ino === targetStat.ino) {
              return appPath;
            }
          } catch {
            // Not in this bundle subpath.
          }
        }
        // If the app name matches the helper stem (e.g. `1password` -> `1Password.app`),
        // also check every binary in `Contents/MacOS/` by exact (dev, ino) in case the
        // symlink name differs from the bundled binary name.
        if (stem) {
          const appNameNorm = appDir.slice(0, -4).toLowerCase().replace(/[^a-z0-9]/g, "");
          if (appNameNorm === stem || appNameNorm.startsWith(stem) || stem.startsWith(appNameNorm)) {
            const macOsDir = path.join(appPath, "Contents", "MacOS");
            const macOsFiles = await readdir(macOsDir).catch(() => []);
            for (const file of macOsFiles) {
              if (file === baseName) continue;
              try {
                const candidateStat = await stat(path.join(macOsDir, file));
                if (candidateStat.dev === targetStat.dev && candidateStat.ino === targetStat.ino) {
                  return appPath;
                }
              } catch {
                // Skip unreadable entry.
              }
            }
          }
        }
      }
    }
    return undefined;
  }

  async function resolveMacIconForPath(candidatePath: string): Promise<string | undefined> {
    const directBundle = findMacAppBundleAncestor(candidatePath);
    if (directBundle && await isDirectory(directBundle)) {
      const icon = await readMacAppIcon(directBundle);
      if (icon) return icon;
    }

    const real = await realpath(candidatePath).catch(() => undefined);
    if (real && real !== candidatePath) {
      const realBundle = findMacAppBundleAncestor(real);
      if (realBundle && await isDirectory(realBundle)) {
        const icon = await readMacAppIcon(realBundle);
        if (icon) return icon;
      }
    }

    // Small `#!` wrapper script pointing into a `.app` bundle.
    const scriptText = await readSmallTextFile(real ?? candidatePath, MAX_SCRIPT_BYTES);
    if (scriptText?.startsWith("#!")) {
      for (const bundle of extractMacAppBundlesFromText(scriptText)) {
        if (await isDirectory(bundle)) {
          const icon = await readMacAppIcon(bundle);
          if (icon) return icon;
        }
      }
    }

    // Symlink whose target cannot be `readlink()`'d (e.g. 1Password's `0700 root:admin`
    // `/usr/local/bin/1password-mcp`), or hardlink into a `.app` bundle: match by (dev, ino).
    const inodeBundle = await findMacAppBundleByInode(candidatePath);
    if (inodeBundle) {
      const icon = await readMacAppIcon(inodeBundle);
      if (icon) return icon;
    }

    return undefined;
  }

  // ---- Windows -------------------------------------------------------------

  async function readMsixManifestIcon(appDir: string): Promise<string | undefined> {
    const manifestPath = path.join(appDir, "AppxManifest.xml");
    const xml = await readSmallTextFile(manifestPath, MAX_MANIFEST_BYTES);
    if (!xml) return undefined;
    for (const relLogo of parseAppxManifestLogoPaths(xml)) {
      const normalizedRel = relLogo.replace(/\\/g, path.sep);
      const exactPath = path.join(appDir, normalizedRel);
      if (await isRegularFile(exactPath)) {
        const icon = await readImageFileToDataUrl(exactPath);
        if (icon) return icon;
      }
      const logoDir = path.dirname(exactPath);
      const logoExt = path.extname(exactPath);
      const logoStem = path.basename(exactPath, logoExt);
      const entries = await readdir(logoDir).catch(() => []);
      for (const variant of rankMsixAssetVariants(logoStem, entries)) {
        const icon = await readImageFileToDataUrl(path.join(logoDir, variant));
        if (icon) return icon;
      }
    }
    return undefined;
  }

  async function readWindowsPeIcon(exePath: string): Promise<string | undefined> {
    const png = await extractPeIconPngFromFile(exePath, ICON_RENDER_SIZE * 2);
    if (!png) return undefined;
    return await encodeImageBufferToDataUrl(png);
  }

  async function resolveWindowsIconForPath(
    candidatePath: string,
    visited: Set<string> = new Set(),
    depth = 0,
  ): Promise<string | undefined> {
    if (depth > MAX_WRAPPER_DEPTH || !isSafeWindowsIconPath(candidatePath)) return undefined;
    const real = await realpath(candidatePath).catch(() => candidatePath);
    if (!isSafeWindowsIconPath(real)) return undefined;
    const visitKey = real.toLowerCase();
    if (visited.has(visitKey)) return undefined;
    visited.add(visitKey);
    const ext = path.extname(real).toLowerCase();

    // `.cmd` / `.bat` / `.ps1` shims: inspect referenced `.exe` targets first.
    if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") {
      const script = await readSmallTextFile(real, MAX_SCRIPT_BYTES);
      if (script) {
        for (const targetExe of extractWindowsShimExeTargets(script, path.dirname(real))) {
          const icon = await resolveWindowsIconForPath(targetExe, visited, depth + 1);
          if (icon) return icon;
        }
      }
    }

    // Check MSIX `AppxManifest.xml` in ancestor directories (up to 3 levels).
    const effectiveHomeDir = await getCanonicalHomeDir();
    let dir = path.dirname(real);
    for (let hop = 0; hop < 3; hop += 1) {
      if (isGenericSystemDir(dir, "win32", homeDir) || isGenericSystemDir(dir, "win32", effectiveHomeDir)) break;
      const msixIcon = await readMsixManifestIcon(dir);
      if (msixIcon) return msixIcon;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    // Try extracting the PE icon directly from the executable itself.
    if (ext === ".exe") {
      const directPe = await readWindowsPeIcon(real);
      if (directPe) return directPe;
    }

    // Walk up into the owning app directory (e.g. `App\resources\helper-mcp.exe` -> `App\App.exe`
    // or standalone `.ico` / `.png`).
    const appDir = findOwningAppDirectory(real, "win32", effectiveHomeDir);
    if (appDir) {
      const dirName = path.basename(appDir);
      const stem = extractOwningAppStem(real);
      const iconFiles = [
        path.join(appDir, "app.ico"),
        path.join(appDir, "icon.ico"),
        path.join(appDir, `${dirName}.ico`),
        ...(stem ? [path.join(appDir, `${stem}.ico`)] : []),
        path.join(appDir, "resources", "app.ico"),
        path.join(appDir, "resources", "icon.ico"),
        path.join(appDir, "icon.png"),
        path.join(appDir, "app-icon.png"),
        path.join(appDir, "resources", "icon.png"),
      ];
      for (const iconFile of iconFiles) {
        if (await isRegularFile(iconFile)) {
          const icon = await readImageFileToDataUrl(iconFile);
          if (icon) return icon;
        }
      }

      // Check sibling/parent main GUI `.exe` files in the owning app directory.
      const entries = await readdir(appDir).catch(() => []);
      const exeCandidates = entries
        .filter((entry) => entry.toLowerCase().endsWith(".exe") && !isIgnoredWindowsHelperExe(entry))
        .sort((left, right) => {
          const score = (name: string): number => {
            const lower = name.slice(0, -4).toLowerCase().replace(/[^a-z0-9]/g, "");
            const dirNorm = dirName.toLowerCase().replace(/[^a-z0-9]/g, "");
            const stemNorm = stem?.replace(/[^a-z0-9]/g, "") ?? "";
            if (lower === dirNorm) return 3;
            if (stemNorm && lower === stemNorm) return 2;
            if (stemNorm && (lower.includes(stemNorm) || stemNorm.includes(lower))) return 1;
            return 0;
          };
          return score(right) - score(left);
        });
      for (const exeName of exeCandidates.slice(0, 4)) {
        const exePath = path.join(appDir, exeName);
        if (exePath.toLowerCase() === real.toLowerCase()) continue;
        const icon = await readWindowsPeIcon(exePath);
        if (icon) return icon;
      }
    }

    // Windows-only Shell fallback (crucial for zero-byte MSIX App Execution Aliases
    // under `%LOCALAPPDATA%\Microsoft\WindowsApps\*.exe`).
    if (readWindowsFileIcon) {
      const shellIcon = await readWindowsFileIcon(candidatePath).catch(() => undefined);
      const encoded = await encodeHostImageToDataUrl(shellIcon);
      if (encoded) return encoded;
    }

    return undefined;
  }

  // ---- Linux ---------------------------------------------------------------

  function linuxXdgDataDirs(): string[] {
    const xdgHome = baseEnv.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");
    const xdgDirs = (baseEnv.XDG_DATA_DIRS?.trim() || "/usr/local/share:/usr/share")
      .split(":")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const all = [
      xdgHome,
      ...xdgDirs,
      path.join(homeDir, ".local", "share", "flatpak", "exports", "share"),
      "/var/lib/flatpak/exports/share",
    ];
    return [...new Set(all)];
  }

  async function resolveLinuxIconName(iconNameOrPath: string): Promise<string | undefined> {
    const trimmed = iconNameOrPath.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("/")) {
      return await readImageFileToDataUrl(trimmed);
    }

    const iconRoots = [
      ...linuxXdgDataDirs().map((dir) => path.join(dir, "icons")),
      path.join(homeDir, ".icons"),
    ];
    const hasExt = /\.(?:png|svg|jpg|jpeg|webp|ico)$/i.test(trimmed);
    const fileNames = hasExt ? [trimmed] : [`${trimmed}.png`, `${trimmed}.svg`];

    for (const size of LINUX_ICON_SIZES) {
      for (const root of iconRoots) {
        for (const fileName of fileNames) {
          const candidate = path.join(root, "hicolor", size, "apps", fileName);
          if (await isRegularFile(candidate)) {
            const icon = await readImageFileToDataUrl(candidate);
            if (icon) return icon;
          }
        }
      }
    }

    for (const fileName of fileNames) {
      const pixmap = path.join("/usr/share/pixmaps", fileName);
      if (await isRegularFile(pixmap)) {
        const icon = await readImageFileToDataUrl(pixmap);
        if (icon) return icon;
      }
    }

    return undefined;
  }

  async function findLinuxDesktopIcon(
    originalPath: string,
    resolvedPath: string,
    appDir: string | undefined,
    stem: string | undefined,
  ): Promise<string | undefined> {
    const desktopDirs = [
      ...linuxXdgDataDirs().map((dir) => path.join(dir, "applications")),
      "/var/lib/snapd/desktop/applications",
    ];

    let bestMatch: { score: number; icon: string } | undefined;

    for (const dir of desktopDirs) {
      const files = await readdir(dir).catch(() => []);
      for (const file of files) {
        if (!file.endsWith(".desktop")) continue;
        const content = await readSmallTextFile(path.join(dir, file), MAX_DESKTOP_FILE_BYTES);
        if (!content) continue;
        const entry = parseLinuxDesktopEntry(content);
        if (!entry?.icon) continue;

        let score = 0;
        if (entry.execCommand) {
          const execReal = entry.execCommand.startsWith("/")
            ? await realpath(entry.execCommand).catch(() => entry.execCommand!)
            : entry.execCommand;
          if (execReal === resolvedPath || entry.execCommand === originalPath || entry.execCommand === resolvedPath) {
            score = 100;
          } else if (
            appDir
            && execReal.startsWith("/")
            && (execReal.startsWith(`${appDir}/`) || path.dirname(execReal) === appDir)
          ) {
            score = 80;
          } else if (stem && stem.length >= 3) {
            const execStem = normalizeExecutableStem(entry.execCommand);
            if (execStem === stem) score = 50;
          }
        }
        if (score === 0 && stem && stem.length >= 3) {
          const desktopStem = file.slice(0, -8).toLowerCase();
          if (desktopStem === stem || desktopStem.endsWith(`.${stem}`)) {
            score = 40;
          }
        }
        if (score > 0 && !entry.noDisplay) score += 5;
        if (score > (bestMatch?.score ?? 0)) {
          bestMatch = { score, icon: entry.icon };
          if (score >= 105) break;
        }
      }
      if ((bestMatch?.score ?? 0) >= 105) break;
    }

    if (!bestMatch) return undefined;
    return await resolveLinuxIconName(bestMatch.icon);
  }

  async function resolveLinuxAppDirIcon(
    appDir: string,
    stem: string | undefined,
  ): Promise<string | undefined> {
    for (const size of LINUX_ICON_SIZES) {
      const dir = path.join(appDir, "resources", "icons", "hicolor", size, "apps");
      const files = await readdir(dir).catch(() => []);
      const png = files.find((file) => file.toLowerCase().endsWith(".png"));
      if (png) {
        const icon = await readImageFileToDataUrl(path.join(dir, png));
        if (icon) return icon;
      }
      const svg = files.find((file) => file.toLowerCase().endsWith(".svg"));
      if (svg) {
        const icon = await readImageFileToDataUrl(path.join(dir, svg));
        if (icon) return icon;
      }
    }

    const dirName = path.basename(appDir).toLowerCase();
    const candidates = [
      path.join(appDir, "resources", "app-icon.png"),
      path.join(appDir, "resources", "icon.png"),
      path.join(appDir, "icon.png"),
      path.join(appDir, "logo.png"),
      path.join(appDir, `${dirName}.png`),
      ...(stem ? [path.join(appDir, `${stem}.png`), path.join(appDir, `${stem}.svg`)] : []),
    ];
    for (const candidate of candidates) {
      if (await isRegularFile(candidate)) {
        const icon = await readImageFileToDataUrl(candidate);
        if (icon) return icon;
      }
    }
    return undefined;
  }

  async function resolveLinuxIconForPath(
    candidatePath: string,
    visited: Set<string> = new Set(),
    depth = 0,
  ): Promise<string | undefined> {
    if (depth > MAX_WRAPPER_DEPTH) return undefined;
    const real = await realpath(candidatePath).catch(() => candidatePath);
    if (visited.has(real)) return undefined;
    visited.add(real);
    const scriptText = await readSmallTextFile(real, MAX_SCRIPT_BYTES);
    if (scriptText?.startsWith("#!")) {
      for (const wrapped of extractLinuxWrapperTargets(scriptText)) {
        if (wrapped !== real && await isRegularFile(wrapped)) {
          const icon = await resolveLinuxIconForPath(wrapped, visited, depth + 1);
          if (icon) return icon;
        }
      }
    }

    const effectiveHomeDir = await getCanonicalHomeDir();
    const appDir = findOwningAppDirectory(real, "linux", effectiveHomeDir);
    const stem = extractOwningAppStem(real) ?? extractOwningAppStem(candidatePath);

    const desktopIcon = await findLinuxDesktopIcon(candidatePath, real, appDir, stem);
    if (desktopIcon) return desktopIcon;

    if (appDir) {
      const dirIcon = await resolveLinuxAppDirIcon(appDir, stem);
      if (dirIcon) return dirIcon;
    }

    if (stem && stem.length >= 3) {
      const themeIcon = await resolveLinuxIconName(stem);
      if (themeIcon) return themeIcon;
    }

    return undefined;
  }

  // ---- Dispatch by platform & command/args --------------------------------

  async function resolveIconForPath(candidatePath: string): Promise<string | undefined> {
    if (platform === "darwin") return await resolveMacIconForPath(candidatePath);
    if (platform === "win32") return await resolveWindowsIconForPath(candidatePath);
    return await resolveLinuxIconForPath(candidatePath);
  }

  async function resolveForCommandAndArgs(
    command: string,
    args: readonly string[] = [],
  ): Promise<string | undefined> {
    const trimmedCommand = command.trim();
    if (!trimmedCommand) return undefined;
    const runner = isRunnerCommand(trimmedCommand);

    const pathLikeArgs = args
      .map((arg) => arg.trim())
      .filter((arg) => arg.length > 0 && !arg.startsWith("-") && (arg.includes("/") || arg.includes("\\")));

    // For runners (`python`, `node`, `sh`, etc.), check script/app path arguments
    // FIRST so `Python /Applications/PwrSuiteLab Control.app/.../service.py`
    // resolves to PwrSuiteLab Control instead of the Python/Xcode runtime.
    if (runner) {
      for (const arg of pathLikeArgs) {
        const icon = await resolveIconForPath(arg);
        if (icon) return icon;
      }
      return undefined;
    }

    const resolved = await resolveExecutablePath(trimmedCommand);
    if (resolved) {
      const icon = await resolveIconForPath(resolved);
      if (icon) return icon;
    }
    if (resolved !== trimmedCommand && (trimmedCommand.includes("/") || trimmedCommand.includes("\\"))) {
      const icon = await resolveIconForPath(trimmedCommand);
      if (icon) return icon;
    }

    for (const arg of pathLikeArgs) {
      const icon = await resolveIconForPath(arg);
      if (icon) return icon;
    }
    return undefined;
  }

  async function resolveForProcessChain(processes: readonly LocalProcessInfo[]): Promise<string | undefined> {
    for (const proc of processes) {
      // On macOS, inspect unquoted `commandLine` first so `.app` names with
      // spaces (e.g. `PwrSuiteLab Control.app`) stay intact.
      if (platform === "darwin" && proc.commandLine) {
        for (const bundle of extractMacAppBundlesFromText(proc.commandLine)) {
          if (await isDirectory(bundle)) {
            const icon = await readMacAppIcon(bundle);
            if (icon) return icon;
          }
        }
      }

      if (proc.args && proc.args.length > 0) {
        const icon = await resolveForCommandAndArgs(proc.args[0]!, proc.args.slice(1));
        if (icon) return icon;
      } else if (platform === "darwin" && proc.commandLine) {
        // When `ps -o args=` has no literal `.app` path (e.g. a symlink like
        // `/usr/local/bin/1password-mcp`, hardlink, or `#!` wrapper), still run
        // the executable and path-like args through `resolveForCommandAndArgs`
        // so `realpath()`, wrapper inspection, and `(dev, ino)` matching apply.
        const tokens = proc.commandLine.trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 0) {
          const icon = await resolveForCommandAndArgs(tokens[0]!, tokens.slice(1));
          if (icon) return icon;
        }
      }

      if (platform === "win32" && proc.commandLine && (!proc.executablePath || isRunnerCommand(proc.executablePath))) {
        for (const candidate of extractWindowsCommandLinePaths(proc.commandLine)) {
          if (isRunnerCommand(candidate)) continue;
          const icon = await resolveIconForPath(candidate);
          if (icon) return icon;
        }
      }

      if (proc.executablePath && !isRunnerCommand(proc.executablePath)) {
        const icon = await resolveIconForPath(proc.executablePath);
        if (icon) return icon;
      }
    }
    return undefined;
  }

  // ---- OS listener process lookup (loopback TCP & Unix sockets) -----------

  async function readMacProcessChain(startPid: number): Promise<LocalProcessInfo[]> {
    const chain: LocalProcessInfo[] = [];
    let pid: number | undefined = startPid;
    const visited = new Set<number>();

    for (let hop = 0; hop < MAX_PARENT_PROCESS_HOPS && pid && pid > 1; hop += 1) {
      if (visited.has(pid)) break;
      visited.add(pid);
      try {
        const { stdout } = await execFile("/bin/ps", ["-p", String(pid), "-o", "ppid=,args="], {
          timeout: PROBE_TIMEOUT_MS,
        });
        const parsed = parseMacPsOutput(stdout);
        if (!parsed) break;
        chain.push({
          pid,
          ...(parsed.ppid ? { ppid: parsed.ppid } : {}),
          commandLine: parsed.commandLine,
        });
        pid = parsed.ppid;
      } catch {
        break;
      }
    }
    return chain;
  }

  async function findMacLsofPids(args: readonly string[]): Promise<number[]> {
    try {
      const { stdout } = await execFile("/usr/sbin/lsof", [...args], {
        timeout: PROBE_TIMEOUT_MS,
      });
      const pids: number[] = [];
      const seen = new Set<number>();
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.startsWith("p")) continue;
        const pid = Number(line.slice(1));
        if (Number.isInteger(pid) && pid > 1 && !seen.has(pid)) {
          seen.add(pid);
          pids.push(pid);
        }
      }
      return pids;
    } catch {
      return [];
    }
  }

  async function readLinuxProcessChain(startPid: number): Promise<LocalProcessInfo[]> {
    const chain: LocalProcessInfo[] = [];
    let pid: number | undefined = startPid;
    const visited = new Set<number>();

    for (let hop = 0; hop < MAX_PARENT_PROCESS_HOPS && pid && pid > 1; hop += 1) {
      if (visited.has(pid)) break;
      visited.add(pid);
      const currentPid: number = pid;
      const procDir = `/proc/${currentPid}`;
      const [exePath, rawCmdline, statText]: [string | undefined, string | undefined, string | undefined] =
        await Promise.all([
          readlink(`${procDir}/exe`).catch(() => undefined),
          readFile(`${procDir}/cmdline`, "utf8").catch(() => undefined),
          readFile(`${procDir}/stat`, "utf8").catch(() => undefined),
        ]);
      const args = rawCmdline ? rawCmdline.split("\0").filter(Boolean) : undefined;
      let ppid: number | undefined;
      if (statText) {
        const closeParen = statText.lastIndexOf(")");
        if (closeParen > 0) {
          const rest = statText.slice(closeParen + 2).trim().split(/\s+/);
          const parsedPpid = Number(rest[1]);
          if (Number.isInteger(parsedPpid) && parsedPpid > 1) ppid = parsedPpid;
        }
      }
      if (!exePath && (!args || args.length === 0)) break;
      chain.push({
        pid: currentPid,
        ...(ppid ? { ppid } : {}),
        ...(exePath ? { executablePath: exePath } : {}),
        ...(args && args.length > 0 ? { args } : {}),
      });
      pid = ppid;
    }
    return chain;
  }

  async function findLinuxPidForSocketInodes(inodes: readonly string[]): Promise<number | undefined> {
    if (inodes.length === 0) return undefined;
    const targets = new Set(inodes.map((inode) => `socket:[${inode}]`));
    const procEntries = await readdir("/proc").catch(() => []);
    for (const entry of procEntries) {
      if (!/^\d+$/.test(entry)) continue;
      const fdDir = `/proc/${entry}/fd`;
      const fds = await readdir(fdDir).catch(() => undefined);
      if (!fds) continue;
      for (const fd of fds) {
        const target = await readlink(`${fdDir}/${fd}`).catch(() => undefined);
        if (target && targets.has(target)) {
          return Number(entry);
        }
      }
    }
    return undefined;
  }

  async function readWindowsProcessChain(startPid: number): Promise<LocalProcessInfo[]> {
    const chain: LocalProcessInfo[] = [];
    let pid: number | undefined = startPid;
    const visited = new Set<number>();

    for (let hop = 0; hop < MAX_PARENT_PROCESS_HOPS && pid && pid > 0; hop += 1) {
      if (visited.has(pid)) break;
      visited.add(pid);
      try {
        const { stdout } = await execFile(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
          ],
          { timeout: PROBE_TIMEOUT_MS, windowsHide: true },
        );
        const trimmed = stdout.trim();
        if (!trimmed) break;
        const parsed = JSON.parse(trimmed) as {
          ParentProcessId?: number;
          ExecutablePath?: string | null;
          CommandLine?: string | null;
        };
        const ppid = typeof parsed.ParentProcessId === "number" && parsed.ParentProcessId > 0
          ? parsed.ParentProcessId
          : undefined;
        chain.push({
          pid,
          ...(ppid ? { ppid } : {}),
          ...(parsed.ExecutablePath ? { executablePath: parsed.ExecutablePath } : {}),
          ...(parsed.CommandLine ? { commandLine: parsed.CommandLine } : {}),
        });
        pid = ppid;
      } catch {
        break;
      }
    }
    return chain;
  }

  async function defaultFindLoopbackListenerProcess(port: number): Promise<LocalProcessInfo[]> {
    if (!allowOsProcessProbes || !Number.isInteger(port) || port < 1 || port > 65535) return [];

    if (platform === "darwin") {
      const pids = await findMacLsofPids(["-nP", "-F", "p", `-iTCP:${port}`, "-sTCP:LISTEN"]);
      for (const pid of pids.slice(0, 2)) {
        const chain = await readMacProcessChain(pid);
        if (chain.length > 0) return chain;
      }
      return [];
    }

    if (platform === "linux") {
      const [tcp4, tcp6] = await Promise.all([
        readFile("/proc/net/tcp", "utf8").catch(() => ""),
        readFile("/proc/net/tcp6", "utf8").catch(() => ""),
      ]);
      const inodes = [
        ...parseProcNetTcpListeningInodes(tcp4, port, false),
        ...parseProcNetTcpListeningInodes(tcp6, port, true),
      ];
      const pid = await findLinuxPidForSocketInodes(inodes);
      return pid ? await readLinuxProcessChain(pid) : [];
    }

    if (platform === "win32") {
      try {
        const { stdout } = await execFile("netstat.exe", ["-ano", "-p", "tcp"], {
          timeout: PROBE_TIMEOUT_MS,
          windowsHide: true,
        });
        const pids = parseWindowsNetstatListeningPids(stdout, port);
        for (const pid of pids.slice(0, 2)) {
          const chain = await readWindowsProcessChain(pid);
          if (chain.length > 0) return chain;
        }
      } catch {
        return [];
      }
    }

    return [];
  }

  async function defaultFindUnixSocketListenerProcess(socketPath: string): Promise<LocalProcessInfo[]> {
    if (!allowOsProcessProbes || !socketPath.startsWith("/")) return [];

    if (platform === "darwin") {
      const pids = await findMacLsofPids(["-nP", "-F", "p", "--", socketPath]);
      for (const pid of pids.slice(0, 2)) {
        const chain = await readMacProcessChain(pid);
        if (chain.length > 0) return chain;
      }
      return [];
    }

    if (platform === "linux") {
      const unixTable = await readFile("/proc/net/unix", "utf8").catch(() => "");
      const inodes = parseProcNetUnixInodes(unixTable, socketPath);
      const pid = await findLinuxPidForSocketInodes(inodes);
      return pid ? await readLinuxProcessChain(pid) : [];
    }

    return [];
  }

  const findLoopbackListener = options.findLoopbackListenerProcess ?? defaultFindLoopbackListenerProcess;
  const findUnixSocketListener = options.findUnixSocketListenerProcess ?? defaultFindUnixSocketListenerProcess;

  return {
    async resolveForStdioCommand(command: string, args: readonly string[] = []): Promise<string | undefined> {
      return await resolveForCommandAndArgs(command, args);
    },

    async resolveForLoopbackUrl(url: URL): Promise<string | undefined> {
      if (!isLoopbackHostname(url.hostname)) return undefined;
      const port = url.port
        ? Number(url.port)
        : url.protocol === "https:"
          ? 443
          : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
      const processes = await findLoopbackListener(port);
      if (processes.length === 0) return undefined;
      return await resolveForProcessChain(processes);
    },

    async resolveForIpcUrl(serverUrl: string): Promise<string | undefined> {
      let endpoint: ReturnType<typeof parseMcpIpcUrl>;
      try {
        endpoint = parseMcpIpcUrl(serverUrl);
      } catch {
        return undefined;
      }
      if (endpoint.scheme !== "unix") return undefined;
      const direct = await resolveIconForPath(endpoint.path);
      if (direct) return direct;
      const processes = await findUnixSocketListener(endpoint.path);
      if (processes.length === 0) return undefined;
      return await resolveForProcessChain(processes);
    },
  };
}
