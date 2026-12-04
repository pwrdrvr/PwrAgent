import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isInsideDirectory } from "../bundled-git";

/** Matches Git's own pointer files (`.git` gitfile and `commondir`). */
const MAX_GIT_POINTER_BYTES = 4096;
const MAX_HEAD_BYTES = 512;
const GIT_HEAD_CONTENT = /^(?:ref:\s+\S+|[0-9a-f]{40}|[0-9a-f]{64})\r?$/u;

async function readBoundedTextFile(filePath: string, maxBytes: number): Promise<string | undefined> {
  const info = await stat(filePath).catch(() => undefined);
  if (!info?.isFile() || info.size === 0 || info.size > maxBytes) return undefined;
  return await readFile(filePath, "utf8").catch(() => undefined);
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

async function hasValidGitHead(directory: string): Promise<boolean> {
  const content = await readBoundedTextFile(path.join(directory, "HEAD"), MAX_HEAD_BYTES);
  if (!content) return false;
  const firstLine = content.split(/\r?\n/u, 1)[0] ?? "";
  return GIT_HEAD_CONTENT.test(firstLine);
}

async function isValidGitCommonDirectory(directory: string): Promise<boolean> {
  const objects = await stat(path.join(directory, "objects")).catch(() => undefined);
  if (!objects?.isDirectory()) return false;
  return await hasValidGitHead(directory);
}

async function resolveGitDirectoriesForRoot(root: string): Promise<string[]> {
  const resolvedRoot = path.resolve(root);
  const start = await realpath(resolvedRoot).catch(() => resolvedRoot);

  for (let current = start; ; current = path.dirname(current)) {
    const marker = path.join(current, ".git");
    const linkInfo = await lstat(marker).catch(() => undefined);
    if (linkInfo) {
      const targetInfo = linkInfo.isSymbolicLink()
        ? await stat(marker).catch(() => undefined)
        : linkInfo;
      if (!targetInfo) return [];

      if (targetInfo.isDirectory()) {
        const realGitDir = await realpath(marker).catch(() => marker);
        return (await isValidGitCommonDirectory(realGitDir)) ? [realGitDir] : [];
      }

      if (targetInfo.isFile()) {
        const pointerText = await readBoundedTextFile(marker, MAX_GIT_POINTER_BYTES);
        if (!pointerText) return [];
        const gitDirTarget = parseGitDirPointer(pointerText);
        if (!gitDirTarget) return [];
        const adminPath = path.resolve(current, gitDirTarget);
        const adminStat = await stat(adminPath).catch(() => undefined);
        if (!adminStat?.isDirectory()) return [];
        const realAdmin = await realpath(adminPath).catch(() => adminPath);
        if (!await hasValidGitHead(realAdmin)) return [];

        const commonText = await readBoundedTextFile(
          path.join(realAdmin, "commondir"),
          MAX_GIT_POINTER_BYTES,
        );
        if (commonText) {
          const commonTarget = parseCommonDirPointer(commonText);
          if (!commonTarget) return [];
          const commonPath = path.resolve(realAdmin, commonTarget);
          const commonStat = await stat(commonPath).catch(() => undefined);
          if (!commonStat?.isDirectory()) return [];
          const realCommon = await realpath(commonPath).catch(() => commonPath);
          if (!await isValidGitCommonDirectory(realCommon)) return [];
          return isInsideDirectory(realCommon, realAdmin)
            ? [realCommon]
            : [realCommon, realAdmin];
        }

        return (await isValidGitCommonDirectory(realAdmin)) ? [realAdmin] : [];
      }

      return [];
    }

    const parent = path.dirname(current);
    if (parent === current) return [];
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
): Promise<string[]> {
  const coveredRoots: string[] = [];
  for (const root of workspaceRoots) {
    if (!root.trim()) continue;
    const resolved = path.resolve(root);
    coveredRoots.push(resolved);
    const canonical = await realpath(resolved).catch(() => resolved);
    if (canonical !== resolved) coveredRoots.push(canonical);
  }
  if (coveredRoots.length === 0) return [];

  const isCovered = (candidate: string): boolean =>
    coveredRoots.some((root) => isInsideDirectory(root, candidate));

  const extraDirs: string[] = [];
  for (const root of workspaceRoots) {
    if (!root.trim()) continue;
    const gitDirs = await resolveGitDirectoriesForRoot(root);
    for (const dir of gitDirs) {
      if (isCovered(dir)) continue;
      extraDirs.push(dir);
      coveredRoots.push(dir);
    }
  }
  return extraDirs;
}
