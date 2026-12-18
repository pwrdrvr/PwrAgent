import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

async function resolveMissingCheckoutPath(resolved: string): Promise<string> {
  let missing = resolved;
  for (;;) {
    const parent = path.dirname(missing);
    if (parent === missing) return resolved;
    try {
      return path.join(await realpath(parent), path.relative(parent, resolved));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return resolved;
    }
    missing = parent;
  }
}

/**
 * The key every spelling of one checkout shares, for reservations that must
 * cover each thread working in it: a trailing separator, a symlink, a
 * subdirectory, and (on macOS and Windows) different case all resolve to the
 * same key. It is the real path of the nearest folder at or above `cwd` with
 * a `.git` entry. A linked worktree's `.git` is a file pointing at the main
 * repository's metadata; the walk stops there, because the worktree is a
 * checkout of its own and never shares a working tree with the main one.
 *
 * Without Git metadata the key is the folder's real path. A deleted
 * worktree keeps its own path, with existing parent symlinks resolved.
 * Otherwise an unreadable path falls back to its resolved spelling.
 */
export async function resolveThreadCheckoutIdentity(cwd: string): Promise<string> {
  const resolved = path.resolve(cwd);
  let real: string;
  try {
    // The native realpath returns the case stored on disk.
    real = await realpath(resolved);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? await resolveMissingCheckoutPath(resolved)
      : resolved;
  }
  for (let directory = real; ; directory = path.dirname(directory)) {
    try {
      await lstat(path.join(directory, ".git"));
      return directory;
    } catch {
      // Not the checkout root; keep walking up.
    }
    if (path.dirname(directory) === directory) return real;
  }
}
