import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { resolveActiveProfileDir } from "../profile";

const execute = promisify(execFile);

// Only the profile owner installs this validator. Never resolve a command,
// arguments, working directory or pass result from the graph or PR contents.
export async function checkDatabaseMigration(cwd: string, headSha: string, baseSha: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const directory = path.join(resolveActiveProfileDir(), "checks");
  const checker = path.join(directory, process.platform === "win32" ? "database-migration.exe" : "database-migration");
  let result: unknown;
  try {
    if (!(await lstat(directory)).isDirectory() || !(await lstat(checker)).isFile()) {
      throw new Error("Missing migration verifier");
    }
    signal.throwIfAborted();
    const { stdout } = await execute(checker, [headSha, baseSha], {
      cwd, signal, timeout: 120_000, maxBuffer: 16_384, windowsHide: true,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    result = JSON.parse(stdout);
  } catch {
    signal.throwIfAborted();
    // stderr, paths and database diagnostics are private to the verifier.
    throw new Error("Invalid workflow database-migration check unavailable or failed");
  }
  signal.throwIfAborted();
  if (!result || typeof result !== "object" || !("name" in result) || result.name !== "database-migration"
    || !("headSha" in result) || result.headSha !== headSha || !("passed" in result) || result.passed !== true) {
    throw new Error("Invalid workflow database-migration check failed or stale");
  }
}
