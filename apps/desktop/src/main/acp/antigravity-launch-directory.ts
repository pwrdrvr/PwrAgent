import { lstat, mkdtemp, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

async function isOutsideGitWorktrees(directory: string): Promise<boolean> {
  for (let current = directory; ; current = path.dirname(current)) {
    try {
      await lstat(path.join(current, ".git"));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (current === path.dirname(current)) return true;
  }
}

export async function createAntigravityLaunchDirectory(prefix: string): Promise<string> {
  const fallback = process.platform === "win32"
    ? [path.join(homedir(), "AppData", "Local", "Temp"), ...(process.env.SystemRoot ? [path.join(process.env.SystemRoot, "Temp")] : [])]
    : ["/tmp", "/var/tmp"];
  for (const candidate of new Set([tmpdir(), ...fallback])) {
    try {
      const root = await realpath(candidate);
      if (await isOutsideGitWorktrees(root)) return await mkdtemp(path.join(root, prefix));
    } catch {
      // A missing, inaccessible, or unsuitable root cannot be used for this process.
    }
  }
  throw new Error("Could not create a private Antigravity launch directory outside Git worktrees.");
}
