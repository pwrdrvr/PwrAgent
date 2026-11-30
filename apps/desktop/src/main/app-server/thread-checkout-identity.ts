import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * The key every spelling of one checkout shares, for reservations that must
 * cover each thread working in it: a trailing separator, a symlink, a
 * subdirectory, and (on macOS and Windows) different case all resolve to the
 * same key. It is the real path of the nearest folder at or above `cwd` with
 * a `.git` entry. A linked worktree's `.git` is a file pointing at the main
 * repository's metadata; the walk stops there, because the worktree is a
 * checkout of its own and never shares a working tree with the main one.
 *
 * Without Git metadata the key is the folder's real path, and without a
 * readable folder it is the resolved path, so a reservation still covers
 * every thread that names the folder the same way.
 */
export async function resolveThreadCheckoutIdentity(cwd: string): Promise<string> {
  const resolved = path.resolve(cwd);
  let real: string;
  try {
    // The native realpath returns the case stored on disk.
    real = await realpath(resolved);
  } catch {
    return resolved;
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
