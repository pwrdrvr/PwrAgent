import { lstatSync, realpathSync } from "node:fs";
import { mkdir, open, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";

export const DEFAULT_ACP_FS_MAX_READ_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ACP_FS_MAX_WRITE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ACP_FS_MAX_CHANGED_PATHS = 500;

export type AcpClientRequestResult =
  | { outcome: "allowed"; result?: unknown }
  | { outcome: "permission-required"; reason: string }
  | { outcome: "denied"; reason: string };

export type AcpClientRequestHandlerOptions = {
  executionMode: ThreadExecutionMode;
  approvalPolicy?: "default" | "deny-all";
  workspaceRoots: string[];
  maxReadBytes?: number;
  maxWriteBytes?: number;
  maxChangedPaths?: number;
};

export type AcpWorkspacePathResolution =
  | { allowed: true; canonicalPath: string; matchedRoot: string }
  | { allowed: false; reason: "no-workspace-roots" | "dangling-symlink" | "path-outside-workspace" };

/**
 * Resolve `candidate` against `workspaceRoots` using `realpathSync.native` so
 * symlink escapes and dangling symlinks cannot bypass workspace containment.
 *
 * For paths that do not yet exist (e.g., new files or nested directories), this
 * walks upward to the deepest existing ancestor, rejects any dangling symlink
 * encountered along the way, resolves the existing ancestor with
 * `realpathSync.native`, and appends the remaining relative tail.
 */
export function resolveCanonicalWorkspacePath(
  candidate: string,
  workspaceRoots: readonly string[],
): AcpWorkspacePathResolution {
  const validRoots = workspaceRoots.map((root) => root.trim()).filter((root) => root.length > 0);
  if (validRoots.length === 0) {
    return { allowed: false, reason: "no-workspace-roots" };
  }
  const baseRoot = validRoots[0]!;
  const resolvedCandidate = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(baseRoot, candidate);

  const canonicalCandidate = canonicalizePathStrict(resolvedCandidate);
  if (!canonicalCandidate.ok) {
    return { allowed: false, reason: canonicalCandidate.reason };
  }

  for (const root of validRoots) {
    const resolvedRoot = path.resolve(root);
    const canonicalRoot = canonicalizePathStrict(resolvedRoot);
    if (!canonicalRoot.ok) {
      continue;
    }
    if (isInsideCanonicalRoot(canonicalCandidate.path, canonicalRoot.path)) {
      return {
        allowed: true,
        canonicalPath: canonicalCandidate.path,
        matchedRoot: canonicalRoot.path,
      };
    }
  }

  return { allowed: false, reason: "path-outside-workspace" };
}

function canonicalizePathStrict(
  absolutePath: string,
): { ok: true; path: string } | { ok: false; reason: "dangling-symlink" } {
  const trailingSegments: string[] = [];
  let current = absolutePath;

  while (true) {
    try {
      const stats = lstatSync(current);
      if (stats.isSymbolicLink()) {
        try {
          const resolved = realpathSync.native(current);
          return {
            ok: true,
            path: trailingSegments.length > 0
              ? path.join(resolved, ...trailingSegments.reverse())
              : resolved,
          };
        } catch {
          // A symlink whose target does not exist must never be traversed or
          // written through because creating its target could escape the root.
          return { ok: false, reason: "dangling-symlink" };
        }
      }
      const resolved = realpathSync.native(current);
      return {
        ok: true,
        path: trailingSegments.length > 0
          ? path.join(resolved, ...trailingSegments.reverse())
          : resolved,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { ok: false, reason: "dangling-symlink" };
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return {
          ok: true,
          path: trailingSegments.length > 0
            ? path.join(current, ...trailingSegments.reverse())
            : current,
        };
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideCanonicalRoot(candidate: string, root: string): boolean {
  const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return (
    relative === ""
    || (relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))
  );
}

export function sliceTextFileLines(
  content: string,
  line?: number | null,
  limit?: number | null,
): string {
  if (line == null && limit == null) {
    return content;
  }
  const lines = content.split("\n");
  const startIndex = line != null && Number.isInteger(line) && line > 1 ? line - 1 : 0;
  if (startIndex >= lines.length) {
    return "";
  }
  const endIndex = limit != null && Number.isInteger(limit) && limit > 0
    ? startIndex + limit
    : lines.length;
  return lines.slice(startIndex, endIndex).join("\n");
}

export class AcpClientRequestHandler {
  private readonly changedPaths = new Set<string>();
  private readonly maxReadBytes: number;
  private readonly maxWriteBytes: number;
  private readonly maxChangedPaths: number;
  private executionMode: ThreadExecutionMode;
  private approvalPolicy: "default" | "deny-all" | undefined;
  private workspaceRoots: string[];

  constructor(options: AcpClientRequestHandlerOptions) {
    this.executionMode = options.executionMode;
    this.approvalPolicy = options.approvalPolicy;
    this.workspaceRoots = [...options.workspaceRoots];
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_ACP_FS_MAX_READ_BYTES;
    this.maxWriteBytes = options.maxWriteBytes ?? DEFAULT_ACP_FS_MAX_WRITE_BYTES;
    this.maxChangedPaths = options.maxChangedPaths ?? DEFAULT_ACP_FS_MAX_CHANGED_PATHS;
  }

  /**
   * Update mutable per-session policy and workspace roots while preserving
   * accumulated `changedPaths` tracking.
   */
  configure(policy: {
    executionMode: ThreadExecutionMode;
    approvalPolicy?: "default" | "deny-all";
    workspaceRoots: readonly string[];
  }): void {
    this.executionMode = policy.executionMode;
    this.approvalPolicy = policy.approvalPolicy;
    this.workspaceRoots = [...policy.workspaceRoots];
  }

  get changedPathCount(): number {
    return this.changedPaths.size;
  }

  listChangedPaths(): string[] {
    return [...this.changedPaths];
  }

  async readTextFile(request: {
    path: string;
    line?: number | null;
    limit?: number | null;
  }): Promise<AcpClientRequestResult> {
    if (this.approvalPolicy === "deny-all") {
      return { outcome: "denied", reason: "policy-deny-all" };
    }
    const resolved = resolveCanonicalWorkspacePath(request.path, this.workspaceRoots);
    if (!resolved.allowed) {
      return { outcome: "denied", reason: resolved.reason };
    }

    let fileStats;
    try {
      fileStats = await stat(resolved.canonicalPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { outcome: "denied", reason: "file-not-found" };
      }
      return { outcome: "denied", reason: "file-unreadable" };
    }

    if (!fileStats.isFile()) {
      return { outcome: "denied", reason: "not-a-regular-file" };
    }
    if (fileStats.size > this.maxReadBytes) {
      return { outcome: "denied", reason: "file-too-large" };
    }

    let handle;
    let buffer: Buffer;
    try {
      handle = await open(resolved.canonicalPath, "r");
      const openStats = await handle.stat();
      if (!openStats.isFile()) {
        return { outcome: "denied", reason: "not-a-regular-file" };
      }
      if (openStats.size > this.maxReadBytes) {
        return { outcome: "denied", reason: "file-too-large" };
      }
      buffer = await handle.readFile();
    } catch {
      return { outcome: "denied", reason: "file-unreadable" };
    } finally {
      await handle?.close().catch(() => undefined);
    }

    if (buffer.includes(0)) {
      return { outcome: "denied", reason: "binary-or-invalid-utf8" };
    }
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return { outcome: "denied", reason: "binary-or-invalid-utf8" };
    }

    return {
      outcome: "allowed",
      result: {
        content: sliceTextFileLines(decoded, request.line, request.limit),
      },
    };
  }

  async writeTextFile(request: {
    path: string;
    content: string;
    approved?: boolean;
  }): Promise<AcpClientRequestResult> {
    if (this.approvalPolicy === "deny-all") {
      return { outcome: "denied", reason: "policy-deny-all" };
    }
    const resolved = resolveCanonicalWorkspacePath(request.path, this.workspaceRoots);
    if (!resolved.allowed) {
      return { outcome: "denied", reason: resolved.reason };
    }
    if (Buffer.byteLength(request.content, "utf8") > this.maxWriteBytes) {
      return { outcome: "denied", reason: "content-too-large" };
    }
    if (
      !this.changedPaths.has(resolved.canonicalPath)
      && this.changedPaths.size >= this.maxChangedPaths
    ) {
      return { outcome: "denied", reason: "changed-path-limit-exceeded" };
    }
    if (this.executionMode !== "full-access" && request.approved !== true) {
      return { outcome: "permission-required", reason: "write-requires-approval" };
    }

    const targetDir = path.dirname(resolved.canonicalPath);
    await mkdir(targetDir, { recursive: true });
    // Re-verify containment after directory creation so an intermediate symlink
    // cannot redirect the actual write outside workspace roots.
    const verified = resolveCanonicalWorkspacePath(
      resolved.canonicalPath,
      this.workspaceRoots,
    );
    if (!verified.allowed) {
      return { outcome: "denied", reason: verified.reason };
    }
    await writeFile(verified.canonicalPath, request.content, "utf8");
    this.changedPaths.add(verified.canonicalPath);
    return { outcome: "allowed" };
  }

  async createTerminal(request: {
    cwd: string;
    command: string;
    approved?: boolean;
  }): Promise<AcpClientRequestResult> {
    if (this.approvalPolicy === "deny-all") {
      return { outcome: "denied", reason: "policy-deny-all" };
    }
    const resolved = resolveCanonicalWorkspacePath(request.cwd, this.workspaceRoots);
    if (!resolved.allowed) {
      return {
        outcome: "denied",
        reason: resolved.reason === "path-outside-workspace"
          ? "cwd-outside-workspace"
          : resolved.reason,
      };
    }
    if (this.executionMode !== "full-access" && request.approved !== true) {
      return {
        outcome: "permission-required",
        reason: "terminal-requires-approval",
      };
    }

    return {
      outcome: "allowed",
      result: {
        cwd: resolved.canonicalPath,
        command: request.command,
      },
    };
  }
}
