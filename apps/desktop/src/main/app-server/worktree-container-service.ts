import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type WorktreeContainerCleanup = {
  worktreePath: string;
  containerPath: string;
  removed: boolean;
  skippedReason?: string;
  error?: string;
  /** Decimal device and file IDs. NTFS file IDs are 64-bit and exceed 2^53,
   * so a JS number can round two directories to one identity. */
  identity?: { dev: string; ino: string };
};

function containerIdentity(stats: BigIntStats): NonNullable<WorktreeContainerCleanup["identity"]> {
  return { dev: stats.dev.toString(), ino: stats.ino.toString() };
}

/** Removes only the empty id directory directly below a managed worktree
 * root: PwrAgent's own, or $CODEX_HOME/worktrees, which holds the worktrees
 * earlier builds created for Codex threads. Never removes a checkout, follows a container symlink, climbs
 * to a grandparent, or uses recursive deletion. */
export class WorktreeContainerService {
  private readonly codexRoot: string;
  private readonly managedRoots: () => Promise<readonly string[]>;
  /** Each root seen so far: its canonical path to its configured spelling. */
  private readonly rootSpellings = new Map<string, string>();

  constructor(options: { codexHome?: string; managedRoots?: () => Promise<readonly string[]> } = {}) {
    this.codexRoot = path.resolve(options.codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "worktrees");
    this.managedRoots = options.managedRoots ?? (async () => []);
  }

  private async locate(worktreePath: string): Promise<{ containerPath: string; root: string } | undefined> {
    const container = path.dirname(path.resolve(worktreePath));
    const parent = path.dirname(container);
    for (const configured of [this.codexRoot, ...await this.managedRoots()]) {
      const root = path.resolve(configured);
      let canonical: string;
      try {
        canonical = await realpath(root);
      } catch (error) {
        // Another root's unplugged drive must not stop this lookup.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || parent !== root) continue;
        throw error;
      }
      this.rootSpellings.set(canonical, root);
      if (parent !== root && parent !== canonical) continue;
      // Canonicalize the root, not the id itself: following an id symlink
      // would defeat the ordinary-directory check in inspect/prune.
      return { containerPath: path.join(canonical, path.basename(container)), root };
    }
    return undefined;
  }

  async containerPath(worktreePath: string): Promise<string | undefined> {
    return (await this.locate(worktreePath))?.containerPath;
  }

  comparisonPaths(containerPath: string): string[] {
    const spelling = this.rootSpellings.get(path.dirname(containerPath));
    return spelling === undefined
      ? [containerPath]
      : [containerPath, path.join(spelling, path.basename(containerPath))];
  }

  worktreeComparisonPaths(worktreePath: string): string[] {
    const resolved = path.resolve(worktreePath);
    const container = path.dirname(resolved);
    const parent = path.dirname(container);
    for (const [canonical, spelling] of this.rootSpellings) {
      if (parent !== canonical && parent !== spelling) continue;
      return this.comparisonPaths(path.join(canonical, path.basename(container))).map((value) => path.join(value, path.basename(resolved)));
    }
    return [resolved];
  }

  async inspect(worktreePath: string): Promise<WorktreeContainerCleanup | undefined> {
    let result: WorktreeContainerCleanup = { worktreePath, containerPath: path.dirname(path.resolve(worktreePath)), removed: false };
    try {
      const located = await this.locate(worktreePath);
      if (!located) return undefined;
      const { containerPath } = located;
      result = { ...result, containerPath };
      const container = await lstat(containerPath, { bigint: true });
      if (!container.isDirectory() || container.isSymbolicLink()) {
        return { ...result, skippedReason: "Container is not an ordinary directory." };
      }
      result = { ...result, identity: containerIdentity(container) };
      const root = await realpath(located.root);
      if (path.dirname(await realpath(containerPath)) !== root) {
        return { ...result, skippedReason: "Container is outside the selected worktree root." };
      }
      if ((await readdir(containerPath)).length > 0) {
        return { ...result, skippedReason: "Container is not empty." };
      }
      // A direct empty container implies its checkout is gone. No stat of a
      // possibly dangling checkout symlink, and no inspection of private data.
      return result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ...result, skippedReason: "Container no longer exists." };
      }
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async prune(worktreePath: string, assertCurrent?: () => void, expectedIdentity?: WorktreeContainerCleanup["identity"]): Promise<WorktreeContainerCleanup | undefined> {
    let result = { worktreePath, containerPath: path.dirname(path.resolve(worktreePath)), removed: false };
    try {
      const located = await this.locate(worktreePath);
      if (!located) return undefined;
      const { containerPath } = located;
      result = { ...result, containerPath };
      const before = await lstat(containerPath, { bigint: true });
      if (expectedIdentity && (before.dev.toString() !== expectedIdentity.dev || before.ino.toString() !== expectedIdentity.ino)) {
        return { ...result, skippedReason: "Container identity changed since discovery." };
      }
      const root = await realpath(located.root);
      const inspection = await this.inspect(worktreePath);
      if (!inspection || inspection.skippedReason || inspection.error) return inspection;
      const current = await lstat(containerPath, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino
        || await realpath(located.root) !== root || path.dirname(await realpath(containerPath)) !== root) {
        return { ...result, skippedReason: "Container identity changed before removal." };
      }
      assertCurrent?.();
      // rmdir checks emptiness at the syscall, including content created after
      // inspection. A symlink swapped in during inspection is never followed.
      await rmdir(result.containerPath);
      return { ...result, removed: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") {
        return { ...result, skippedReason: "Container disappeared or changed before removal." };
      }
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
