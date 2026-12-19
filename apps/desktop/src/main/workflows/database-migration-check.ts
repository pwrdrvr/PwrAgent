import { access, constants, lstat } from "node:fs/promises";
import path from "node:path";
import { OwnedCommandCleanupError, runOwnedTextCommand } from "../owned-text-command";
import { resolveActiveProfileDir } from "../profile";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { wrapCommandInWindowsJob } from "../windows-job-wrapper";

const timeout = 120_000;
const maxBuffer = 16_384;

export class DatabaseMigrationError extends Error {
  constructor(readonly reason: "missing" | "failed" | "stale" | "changed" | "cleanup") {
    const messages = {
      missing: "Install an executable checks/database-migration in the active profile.",
      failed: "The database-migration checker failed or returned invalid output.",
      stale: "The database-migration checker did not approve this commit.",
      changed: "The database-migration result belongs to a changed candidate.",
      cleanup: "Could not confirm database-migration shutdown. The detached checkout was retained.",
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
  const launch = {
    command: checker, args: [headSha, baseSha],
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1",
    },
  };
  let result: unknown;
  try {
    const job = process.platform === "win32" ? wrapCommandInWindowsJob({
      ...launch, cwd, keepDrainEvidenceOnStop: true, compiledLauncher: windowsJobLauncherPath(),
    }) : undefined;
    try {
      const deadline = performance.now() + timeout;
      const { stdout, stderr } = await runOwnedTextCommand({
        jobName: "database-migration", launch: job ?? launch, windowsJob: job, cwd, signal, timeout, maxBuffer,
      });
      // Even if close beats a delayed timer, the approval has expired.
      if (performance.now() >= deadline || Buffer.byteLength(stdout) > maxBuffer || Buffer.byteLength(stderr) > maxBuffer) {
        throw new DatabaseMigrationError("failed");
      }
      result = JSON.parse(stdout);
    } finally {
      job?.cleanup();
    }
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) throw new DatabaseMigrationError("cleanup");
    signal.throwIfAborted();
    // stderr, paths and database diagnostics are private to the verifier.
    throw new DatabaseMigrationError("failed");
  }
  signal.throwIfAborted();
  if (!result || typeof result !== "object" || !("name" in result) || result.name !== "database-migration"
    || !("headSha" in result) || typeof result.headSha !== "string") {
    throw new DatabaseMigrationError("failed");
  }
  if (result.headSha !== headSha) throw new DatabaseMigrationError("stale");
  if (!("passed" in result) || result.passed !== true) throw new DatabaseMigrationError("failed");
}
