import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Git records a worktree by its real path, and a deleted folder has none to
 * resolve. Resolve the nearest ancestor that still exists instead, so
 * `/var/...` and `/private/var/...` name the same record on macOS.
 */
export async function comparablePath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(await realpath(current), ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}
