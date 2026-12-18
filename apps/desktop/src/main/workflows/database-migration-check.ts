import { execFile } from "node:child_process";
import { access, constants, lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { resolveActiveProfileDir } from "../profile";

const execute = promisify(execFile);

export class DatabaseMigrationError extends Error {
  constructor(reason: "missing" | "failed" | "stale" | "changed") {
    const messages = {
      missing: "Install an executable checks/database-migration in the active profile.",
      failed: "The database-migration checker failed or returned invalid output.",
      stale: "The database-migration checker did not approve this commit.",
      changed: "The database-migration result belongs to a changed candidate.",
    };
    super("Push blocked. " + messages[reason]);
  }
}

// Preview reports only presence. Resolve again at publication, even when
// preview found a valid executable.
export async function findDatabaseMigrationChecker() {
  const directory = path.join(resolveActiveProfileDir(), "checks");
  const checker = path.join(directory, process.platform === "win32" ? "database-migration.exe" : "database-migration");
  try {
    if (!(await lstat(directory)).isDirectory() || !(await lstat(checker)).isFile()) return;
    await access(checker, constants.X_OK);
    return checker;
  } catch {
    return undefined;
  }
}

// Only the profile owner installs this validator. Never resolve a command,
// arguments, working directory or pass result from the graph or PR contents.
export async function checkDatabaseMigration(cwd: string, headSha: string, baseSha: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const checker = await findDatabaseMigrationChecker();
  signal.throwIfAborted();
  if (!checker) throw new DatabaseMigrationError("missing");
  let result: unknown;
  try {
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
    throw new DatabaseMigrationError("failed");
  }
  signal.throwIfAborted();
  if (!result || typeof result !== "object" || !("name" in result) || result.name !== "database-migration"
    || !("headSha" in result) || result.headSha !== headSha || !("passed" in result) || result.passed !== true) {
    throw new DatabaseMigrationError("stale");
  }
}
