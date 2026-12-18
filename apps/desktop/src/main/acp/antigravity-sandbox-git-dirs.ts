import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isInsideDirectory } from "../bundled-git";

/** Matches Git's own pointer files (`.git` gitfile and `commondir`). */
const MAX_GIT_POINTER_BYTES = 4096;
const MAX_HEAD_BYTES = 512;
const GIT_HEAD_CONTENT = /^(?:ref:\s+\S+|[0-9a-f]{40}|[0-9a-f]{64})\r?$/u;

export type AntigravityGitDirFsOps = {
  lstat: typeof lstat;
  readFile: typeof readFile;
  realpath: typeof realpath;
  stat: typeof stat;
};

const DEFAULT_FS_OPS: AntigravityGitDirFsOps = {
  lstat,
  readFile,
  realpath,
  stat,
};

async function readBoundedTextFile(
  filePath: string,
  maxBytes: number,
  fsOps: AntigravityGitDirFsOps,
): Promise<string | undefined> {
  const info = await fsOps.stat(filePath).catch(() => undefined);
  if (!info?.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
  return await fsOps.readFile(filePath, "utf8").catch(() => undefined);
}

function parseGitDirPointer(contents: string): string | undefined {
  const firstLine = contents.split(/\r?\n/u, 1)[0];
  const match = /^gitdir:\s*(.+?)\s*$/u.exec(firstLine ?? "");
  const target = match?.[1];
  if (!target || target.includes("\0")) return undefined;
  return target;
}

function parseCommonDirPointer(contents: string): string | undefined {
  const firstLine = contents.split(/\r?\n/u, 1)[0]?.trim();
  if (!firstLine || firstLine.includes("\0")) return undefined;
  return firstLine;
}

async function hasValidGitHead(
  directory: string,
  fsOps: AntigravityGitDirFsOps,
): Promise<boolean> {
  const content = await readBoundedTextFile(path.join(directory, "HEAD"), MAX_HEAD_BYTES, fsOps);
  if (!content) return false;
  const firstLine = content.split(/\r?\n/u, 1)[0] ?? "";
  return GIT_HEAD_CONTENT.test(firstLine);
}

async function isValidGitCommonDirectory(
  directory: string,
  fsOps: AntigravityGitDirFsOps,
): Promise<boolean> {
  const objects = await fsOps.stat(path.join(directory, "objects")).catch(() => undefined);
  if (!objects?.isDirectory()) return false;
  return await hasValidGitHead(directory, fsOps);
}

async function resolveGitDirectoriesForCanonicalRoot(
  start: string,
  dirCache: Map<string, string[]>,
  fsOps: AntigravityGitDirFsOps,
): Promise<string[]> {
  const visited: string[] = [];
  const cacheAll = (result: string[]): string[] => {
    for (const dir of visited) {
      dirCache.set(dir, result);
    }
    return result;
  };

  for (let current = start; ; current = path.dirname(current)) {
    const cached = dirCache.get(current);
    if (cached !== undefined) {
      return cacheAll(cached);
    }
    visited.push(current);

    const marker = path.join(current, ".git");
    const linkInfo = await fsOps.lstat(marker).catch(() => undefined);
    if (linkInfo) {
      const targetInfo = linkInfo.isSymbolicLink()
        ? await fsOps.stat(marker).catch(() => undefined)
        : linkInfo;
      if (!targetInfo) return cacheAll([]);

      if (targetInfo.isDirectory()) {
        const realGitDir = await fsOps.realpath(marker).catch(() => marker);
        return cacheAll((await isValidGitCommonDirectory(realGitDir, fsOps)) ? [realGitDir] : []);
      }

      if (targetInfo.isFile()) {
        const pointerText = await readBoundedTextFile(marker, MAX_GIT_POINTER_BYTES, fsOps);
        if (!pointerText) return cacheAll([]);
        const gitDirTarget = parseGitDirPointer(pointerText);
        if (!gitDirTarget) return cacheAll([]);
        const adminPath = path.resolve(current, gitDirTarget);
        const adminStat = await fsOps.stat(adminPath).catch(() => undefined);
        if (!adminStat?.isDirectory()) return cacheAll([]);
        const realAdmin = await fsOps.realpath(adminPath).catch(() => adminPath);
        if (!await hasValidGitHead(realAdmin, fsOps)) return cacheAll([]);

        const commonText = await readBoundedTextFile(
          path.join(realAdmin, "commondir"),
          MAX_GIT_POINTER_BYTES,
          fsOps,
        );
        if (commonText) {
          const commonTarget = parseCommonDirPointer(commonText);
          if (!commonTarget) return cacheAll([]);
          const commonPath = path.resolve(realAdmin, commonTarget);
          const commonStat = await fsOps.stat(commonPath).catch(() => undefined);
          if (!commonStat?.isDirectory()) return cacheAll([]);
          const realCommon = await fsOps.realpath(commonPath).catch(() => commonPath);
          if (!await isValidGitCommonDirectory(realCommon, fsOps)) return cacheAll([]);
          return cacheAll(
            isInsideDirectory(realCommon, realAdmin)
              ? [realCommon]
              : [realCommon, realAdmin],
          );
        }

        return cacheAll((await isValidGitCommonDirectory(realAdmin, fsOps)) ? [realAdmin] : []);
      }

      return cacheAll([]);
    }

    const parent = path.dirname(current);
    if (parent === current) return cacheAll([]);
  }
}

/**
 * Resolves Git metadata directories (such as a linked worktree's shared
 * `<repo>/.git` common directory, a submodule's `.git/modules/<name>` admin
 * directory, or an enclosing repository's `.git` when opened in a subdirectory)
 * that sit outside the given workspace roots.
 *
 * Antigravity's Auto-mode terminal sandbox mounts only the session's workspace
 * roots (`cwd` and wire `additionalDirectories`). Passing these verified Git
 * metadata directories on the wire lets Git work inside linked worktrees
 * without exposing the parent checkout's working tree or persisting `.git` as
 * a user-attached workspace folder.
 */
export async function resolveAntigravitySandboxGitDirectories(
  workspaceRoots: readonly string[],
  options: { fsOps?: AntigravityGitDirFsOps } = {},
): Promise<string[]> {
  const fsOps = options.fsOps ?? DEFAULT_FS_OPS;
  const coveredRoots: string[] = [];
  const coveredExact = new Set<string>();
  const canonicalRoots: string[] = [];
  const seenCanonical = new Set<string>();

  for (const root of workspaceRoots) {
    if (!root.trim()) continue;
    const resolved = path.resolve(root);
    if (!coveredExact.has(resolved)) {
      coveredExact.add(resolved);
      coveredRoots.push(resolved);
    }
    const canonical = await fsOps.realpath(resolved).catch(() => resolved);
    if (!coveredExact.has(canonical)) {
      coveredExact.add(canonical);
      coveredRoots.push(canonical);
    }
    if (!seenCanonical.has(canonical)) {
      seenCanonical.add(canonical);
      canonicalRoots.push(canonical);
    }
  }
  if (coveredRoots.length === 0) return [];

  const isCovered = (candidate: string): boolean =>
    coveredExact.has(candidate)
    || coveredRoots.some((root) => isInsideDirectory(root, candidate));

  const dirCache = new Map<string, string[]>();
  const extraDirs: string[] = [];
  for (const canonicalRoot of canonicalRoots) {
    const gitDirs = await resolveGitDirectoriesForCanonicalRoot(canonicalRoot, dirCache, fsOps);
    for (const dir of gitDirs) {
      if (isCovered(dir)) continue;
      extraDirs.push(dir);
      coveredExact.add(dir);
      coveredRoots.push(dir);
    }
  }
  return extraDirs;
}
