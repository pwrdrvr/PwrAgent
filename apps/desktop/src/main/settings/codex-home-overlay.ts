/**
 * Shared history across Codex auth profiles (`[models.codex] auth_overlay`).
 *
 * Each Codex auth profile is its own Codex home, so signing in to a second
 * account used to split session history in two. With shared history on, an
 * auth-profile home keeps its own `auth.json`, `models_cache.json` and
 * `config.toml`, and four folder slots in it become links to the same
 * folders in the default Codex home.
 *
 * Boundary rules (docs/harness-and-provider-usage.md, the Codex data
 * boundary):
 * - This module arranges Codex's home folders and never looks inside them.
 *   It reads only the link entries themselves (`readlink`, `realpath` to
 *   tell a dangling link) and decides whether a real folder is empty with
 *   `rmdir`, which refuses a folder that holds anything.
 * - It never touches `auth.json` or any credential.
 * - It never moves, merges or deletes history: a slot that already holds a
 *   folder with content, a file, or a working link elsewhere is kept and
 *   reported.
 * - A pass that fails part way undoes its own steps in reverse order.
 */

import { promises as fsPromises } from "node:fs";
import path from "node:path";
import type { DesktopCodexAuthOverlayEntryState } from "@pwragent/shared/contracts/settings";

/** The folder slots an auth-profile home shares with the default Codex home. */
export const CODEX_SHARED_HOME_ENTRIES = ["sessions", "archived_sessions", "sqlite", "skills"] as const;

/** The filesystem calls this module makes; injected for tests. */
export type CodexHomeOverlayFs = {
  readlink(linkPath: string): Promise<string>;
  realpath(entryPath: string): Promise<string>;
  symlink(target: string, linkPath: string, type?: "dir" | "junction"): Promise<void>;
  unlink(linkPath: string): Promise<void>;
  rmdir(directoryPath: string): Promise<void>;
  mkdir(directoryPath: string, options: { recursive: true }): Promise<string | undefined>;
};

export type CodexHomeOverlayEntry = {
  name: string;
  state: DesktopCodexAuthOverlayEntryState;
};

export type CodexHomeOverlayResult = {
  entries: CodexHomeOverlayEntry[];
  /** Set when the pass failed; its own steps were undone. No secrets. */
  error?: string;
};

type Options = {
  overlayHome: string;
  sharedHome: string;
  fs: CodexHomeOverlayFs;
  platform?: NodeJS.Platform;
};

type Undo = () => Promise<unknown>;

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function pathApi(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Compare a link's target with the path PwrAgent would write. */
export function sameCodexHomePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const api = pathApi(platform);
  // Windows reports a junction's target with the `\\?\` prefix.
  const normalize = (value: string) => {
    const resolved = api.resolve(value.replace(/^\\\\\?\\/u, ""));
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

/** True when the overlay home is the default home itself, where nothing links. */
export function isSharedCodexHome(overlayHome: string, sharedHome: string, platform: NodeJS.Platform): boolean {
  return sameCodexHomePath(overlayHome, sharedHome, platform);
}

async function inspectEntry(
  fs: CodexHomeOverlayFs,
  entryPath: string,
  target: string,
  platform: NodeJS.Platform,
): Promise<DesktopCodexAuthOverlayEntryState> {
  try {
    const linkTarget = await fs.readlink(entryPath);
    const absolute = pathApi(platform).resolve(pathApi(platform).dirname(entryPath), linkTarget.replace(/^\\\\\?\\/u, ""));
    return sameCodexHomePath(absolute, target, platform) ? "linked" : "kept-link";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return "missing";
    // Exists and is not a link: a real folder or a file.
    if (code === "EINVAL" || code === "UNKNOWN") return "kept-directory";
    throw error;
  }
}

/** Each slot's state, without changing anything. */
export async function inspectCodexHomeOverlay(options: Options): Promise<CodexHomeOverlayEntry[]> {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  if (isSharedCodexHome(options.overlayHome, options.sharedHome, platform)) return [];
  const entries: CodexHomeOverlayEntry[] = [];
  for (const name of CODEX_SHARED_HOME_ENTRIES) {
    entries.push({
      name,
      state: await inspectEntry(options.fs, api.join(options.overlayHome, name), api.join(options.sharedHome, name), platform),
    });
  }
  return entries;
}

/**
 * Link every free slot in `overlayHome` to `sharedHome`. Idempotent: a slot
 * already linked is left alone, so a second pass changes nothing.
 */
export async function ensureCodexHomeOverlay(options: Options): Promise<CodexHomeOverlayResult> {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const { fs } = options;
  if (isSharedCodexHome(options.overlayHome, options.sharedHome, platform)) return { entries: [] };
  const linkType = platform === "win32" ? "junction" : "dir";
  const undo: Undo[] = [];
  const entries: CodexHomeOverlayEntry[] = [];
  try {
    for (const name of CODEX_SHARED_HOME_ENTRIES) {
      const entryPath = api.join(options.overlayHome, name);
      const target = api.join(options.sharedHome, name);
      let state = await inspectEntry(fs, entryPath, target, platform);
      if (state === "kept-link") {
        // A dangling link holds nothing; replace it. A working one is the
        // operator's own arrangement.
        let dangling = false;
        try {
          await fs.realpath(entryPath);
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error;
          dangling = true;
        }
        if (dangling) {
          const previous = await fs.readlink(entryPath);
          await fs.unlink(entryPath);
          undo.push(() => fs.symlink(previous, entryPath, linkType));
          state = "missing";
        }
      } else if (state === "kept-directory") {
        // rmdir refuses a folder that holds anything, so history is never lost.
        try {
          await fs.rmdir(entryPath);
          undo.push(() => fs.mkdir(entryPath, { recursive: true }));
          state = "missing";
        } catch (error) {
          const code = errorCode(error);
          if (code === "ENOTDIR") state = "kept-file";
          else if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") throw error;
        }
      }
      if (state !== "missing" && state !== "linked") {
        entries.push({ name, state });
        continue;
      }
      // The target must exist, or Codex would fail to create a folder where
      // a dangling link sits. A slot already linked to a shared folder that
      // was since deleted is the same case.
      const created = await fs.mkdir(target, { recursive: true });
      if (created) {
        // `mkdir` names the first folder it made; remove each made one, deepest first.
        undo.push(async () => {
          for (let folder = target; ; folder = api.dirname(folder)) {
            await fs.rmdir(folder);
            if (sameCodexHomePath(folder, created, platform) || api.dirname(folder) === folder) break;
          }
        });
      }
      if (state === "linked") {
        entries.push({ name, state });
        continue;
      }
      try {
        await fs.symlink(target, entryPath, linkType);
        undo.push(() => fs.unlink(entryPath));
        entries.push({ name, state: "linked" });
      } catch (error) {
        // Another PwrAgent window may have linked it first.
        if (errorCode(error) !== "EEXIST") throw error;
        entries.push({ name, state: await inspectEntry(fs, entryPath, target, platform) });
      }
    }
    return { entries };
  } catch (error) {
    for (const step of undo.reverse()) {
      await step().catch(() => undefined);
    }
    return {
      entries: await inspectCodexHomeOverlay(options).catch(() => []),
      error: `Shared history could not be set up (${errorCode(error) ?? "unknown error"}). Nothing was changed.`,
    };
  }
}

/**
 * Remove the links PwrAgent made. A slot holding anything else is left
 * alone. The shared folders and their history stay where they are.
 */
export async function removeCodexHomeOverlay(options: Options): Promise<CodexHomeOverlayResult> {
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  if (isSharedCodexHome(options.overlayHome, options.sharedHome, platform)) return { entries: [] };
  const entries: CodexHomeOverlayEntry[] = [];
  try {
    for (const name of CODEX_SHARED_HOME_ENTRIES) {
      const entryPath = api.join(options.overlayHome, name);
      const state = await inspectEntry(options.fs, entryPath, api.join(options.sharedHome, name), platform);
      if (state === "linked") {
        await options.fs.unlink(entryPath);
        entries.push({ name, state: "missing" });
      } else {
        entries.push({ name, state });
      }
    }
    return { entries };
  } catch (error) {
    return {
      entries: await inspectCodexHomeOverlay(options).catch(() => []),
      error: `Shared history links could not be removed (${errorCode(error) ?? "unknown error"}).`,
    };
  }
}

/** The real filesystem. Windows links folders as junctions, which need no privilege. */
export const nodeCodexHomeOverlayFs: CodexHomeOverlayFs = {
  readlink: async (linkPath) => await fsPromises.readlink(linkPath),
  realpath: async (entryPath) => await fsPromises.realpath(entryPath),
  symlink: async (target, linkPath, type) => await fsPromises.symlink(target, linkPath, type),
  unlink: async (linkPath) => await fsPromises.unlink(linkPath),
  rmdir: async (directoryPath) => await fsPromises.rmdir(directoryPath),
  mkdir: async (directoryPath, options) => await fsPromises.mkdir(directoryPath, options),
};
