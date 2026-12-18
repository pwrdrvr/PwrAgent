import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeGitOriginUrl } from "@pwragent/shared/directory-navigation";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { getMainLogger } from "../log";
import { computeWorktreePath } from "../app-server/git-directory-service";
import { runGitCommand } from "../app-server/git-executable";
import { addManagedWorktree, removeManagedWorktree } from "../app-server/managed-worktree";
import { checkDatabaseMigration, DatabaseMigrationError } from "./database-migration-check";

export interface ConflictWorktreeInput {
  cwd: string;
  prKey: string;
  branch: string;
  headSha: string;
  baseRefName: string;
  baseSha: string;
  isIdle: () => boolean;
  requireDatabaseMigrationCheck?: boolean;
  signRebase?: boolean;
}

export interface ConflictTelemetry {
  files: string[];
  lines: number;
  hunks: number;
  excerpt: string;
}

export interface ConflictWorktree {
  cwd: string;
  telemetry: ConflictTelemetry | null;
  inspect: (needsEvidence?: boolean) => Promise<string>;
  continueRebase: () => Promise<ConflictTelemetry | null>;
  push: (guard: {
    canAdmit: () => Promise<boolean>;
    signal: AbortSignal;
    verify?: (path: string, candidate: string, signal: AbortSignal) => Promise<void>;
    onMigrationApproved?: (candidate: string) => void;
    onPublishing?: () => void;
  }) => Promise<{ newHeadSha: string; localWorktreeSynced: boolean; migrationChecked?: boolean }>;
}

const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key),
  )),
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
});

// Git normally omits patches that appeared anywhere upstream, even when
// subsequent upstream changes make replaying the patch a real conflict.
async function requireReapply(cwd: string, executable: string) {
  const help = await runGitCommand(cwd, ["rebase", "-h"], {
    env: gitEnv(), timeout: 10_000,
    beforeSpawn: selected => {
      if (selected !== executable) throw new Error("Git selection changed.");
    },
  }).catch((error: unknown) => {
    // Git's short help usually exits with status 129.
    if (error && typeof error === "object" && ("stdout" in error || "stderr" in error)) {
      return { stdout: "stdout" in error ? error.stdout : "", stderr: "stderr" in error ? error.stderr : "" };
    }
    throw error;
  });
  if (!/^[ \t]+--(?:\[no-\])?reapply-cherry-picks(?:[ \t]|$)/m.test(help.stdout + "\n" + help.stderr)) {
    throw new Error("Selected Git does not advertise reapplying cherry-picks.");
  }
}

async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await runGitCommand(cwd, args, {
      env: gitEnv(), timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      beforeSpawn: args.includes("--reapply-cherry-picks") ? executable => requireReapply(cwd, executable) : undefined,
    });
    return stdout.trimEnd();
  } catch {
    // Do not send process output (e.g. an authenticated remote URL) to the parent.
    const operation = args[0] === "-c" ? "rebase" : args[0];
    throw new Error(`Git ${operation} failed during merge conflict resolution.`);
  }
}

async function requireRemote(cwd: string, input: ConflictWorktreeInput, head: string, checkBase = true) {
  const expected = input.prKey.replace(/#\d+$/, "").toLowerCase();
  for (const flags of [[], ["--push"]]) {
    const url = await git(cwd, "remote", "get-url", ...flags, "--all", "origin");
    if (url.includes("\n") || normalizeGitOriginUrl(url) !== expected) {
      throw new Error("Origin does not uniquely match the pull request.");
    }
  }
  const branch = "refs/heads/" + input.branch;
  const base = "refs/heads/" + input.baseRefName;
  const refs = (await git(cwd, "ls-remote", "--refs", "origin", branch, base)).split(/\r?\n/);
  if (!refs.includes(head + "\t" + branch)) throw new Error("Remote PR head changed.");
  if (checkBase && !refs.includes(input.baseSha + "\t" + base)) throw new Error("Remote base changed.");
}

async function requireSettled(cwd: string) {
  const entries = await readdir(await git(cwd, "rev-parse", "--absolute-git-dir"));
  if (entries.some((entry) => ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"].includes(entry))) {
    throw new Error("A rebase or other Git operation is still in progress.");
  }
  if (await git(cwd, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none")) {
    throw new Error("Worktree has uncommitted changes.");
  }
}

// Hold Git's ref lock through the two-tree checkout. Unlike a hard reset this
// refuses overlapping edits even if they arrive after the cleanliness probe.
async function syncOwner(input: ConflictWorktreeInput, next: string): Promise<boolean> {
  const { cwd, headSha, isIdle } = input;
  if (!isIdle()) return false;
  const currentBranch = () => git(cwd, "branch", "--show-current");
  const checkedOut = await currentBranch();
  if (checkedOut && checkedOut !== input.branch) return false;
  // Never follow HEAD into a different branch during a concurrent checkout.
  const branch = checkedOut ? "refs/heads/" + checkedOut : "HEAD";
  const onBranch = async () => await currentBranch() === checkedOut;
  let updated = false;
  try {
    await runGitCommand(cwd, ["update-ref", "--stdin", "-m", "PwrAgent: sync resolved PR"], {
      env: gitEnv(),
      input: `start\noption no-deref\nupdate ${branch} ${next} ${headSha}\nprepare\n`,
      preparedRefUpdate: async () => {
        await requireSettled(cwd);
        if (!await onBranch() || !isIdle()) throw new Error("Owner checkout changed.");
        await git(cwd, "read-tree", "-m", "-u", headSha, next);
        updated = true;
      },
    });
    return updated;
  } catch {
    if (updated && await onBranch()) {
      const current = await git(cwd, "rev-parse", "HEAD");
      if (current === next) return true;
      if (current === headSha) await git(cwd, "read-tree", "-m", "-u", next, headSha);
    }
    return false;
  }
}

async function rebase(cwd: string, base: string, sign = false): Promise<ConflictTelemetry | null> {
  try {
    // A detached HEAD alone does not protect the owner's branch if updateRefs is enabled.
    await git(cwd, "-c", "rebase.updateRefs=false", "-c", "rerere.enabled=false", "rebase",
      ...(base === "--continue" ? [base] : [...(sign ? ["-S"] : []), "--reapply-cherry-picks", base]));
    return null;
  } catch (error) {
    const files = (await git(cwd, "diff", "--name-only", "--diff-filter=U", "-z")).split("\0").filter(Boolean);
    if (!files.length) throw error;
    if (files.length > 256 || files.join("\n").length > 16_384) {
      throw new Error("Conflict file list exceeds the automation limit.", { cause: error });
    }
    const diff = await git(cwd, "diff", "--cc", "--no-ext-diff", "--no-textconv", "--no-color", "-U0");
    let hunks = 0;
    let lines = 0;
    let inside = false;
    let excerpt = "";
    for (const line of diff.split("\n")) {
      if (/^\+\+<{7,}/.test(line)) {
        hunks++;
        inside = true;
      }
      if (excerpt.length < 12_000 && (inside || line.startsWith("diff --cc "))) {
        excerpt += (line + "\n").slice(0, 12_000 - excerpt.length);
      }
      if (/^\+\+>{7,}/.test(line)) inside = false;
      if (inside && !/^\+\+(?:<{7,}|={7,}|\|{7,})/.test(line)) lines++;
    }
    return { files, lines, hunks, excerpt };
  }
}

async function verifyHead(cwd: string, base: string) {
  await requireSettled(cwd);
  if (await git(cwd, "branch", "--show-current")) throw new Error("Expected a detached resolution worktree.");
  const head = await git(cwd, "rev-parse", "HEAD");
  if (head === base || await git(cwd, "merge-base", base, head) !== base) {
    throw new Error("Resolution does not contain PR commits rebased onto the expected base.");
  }
  return head;
}

export async function withConflictWorktree<T>(
  input: ConflictWorktreeInput,
  callback: (worktree: ConflictWorktree) => Promise<T>,
): Promise<T> {
  const { cwd, headSha, baseSha, branch, baseRefName } = input;
  if (!isGitObjectId(headSha) || !isGitObjectId(baseSha) || branch === baseRefName) {
    throw new Error("Expected distinct PR and base refs with full commit IDs.");
  }
  // Git otherwise searches ancestors and can silently select a different project.
  if (!path.isAbsolute(cwd) || await git(cwd, "rev-parse", "--is-inside-work-tree", "--show-prefix") !== "true") {
    throw new Error("Expected the authorized checkout root.");
  }
  for (const ref of [branch, baseRefName]) await git(cwd, "check-ref-format", "refs/heads/" + ref);
  await requireRemote(cwd, input, headSha);
  await git(cwd, "fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", "refs/heads/" + baseRefName, "refs/heads/" + branch);
  // Plain rebase discards merge commits, including edits made only while
  // resolving those merges. A clean replay cannot prove those edits survived.
  if (await git(cwd, "rev-list", "--merges", "--max-count=1", baseSha + ".." + headSha)) {
    throw new Error("PR contains merge commits. Review merge-only edits before rebasing.");
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-conflict-"));
  const ownerGit = (args: string[]) => git(cwd, ...args);
  let verified = false;
  let checking: Promise<void> | undefined;
  let retainCheckout = false;
  function cleanupFailure(stage: string, error: unknown) {
    if (!verified) throw error;
    getMainLogger("pwragent:workflows").warn("Verified rebase needs checkout cleanup", {
      stage, root, prKey: input.prKey,
    });
  }
  try {
    const worktreePath = await computeWorktreePath({ repoRoot: cwd, storage: "user-home", homeDir: root });
    await addManagedWorktree({ repoRoot: cwd, worktreePath, addArgs: ["--detach", worktreePath, headSha], git: ownerGit });
    try {
      const run = (...args: string[]) => git(worktreePath, ...args);
      const telemetry = await rebase(worktreePath, baseSha, input.signRebase);
      let stoppedAt = telemetry && await run("rev-parse", "--verify", "REBASE_HEAD");
      let inspected: string | undefined;
      return await callback({
        cwd: worktreePath,
        telemetry,
        continueRebase: async () => {
          if (!stoppedAt || await run("rev-parse", "--verify", "REBASE_HEAD") !== stoppedAt) {
            throw new Error("Resolver advanced the rebase unexpectedly.");
          }
          if (await run("ls-files", "-u")) throw new Error("Resolver left unmerged paths.");
          const next = await rebase(worktreePath, "--continue");
          stoppedAt = next && await run("rev-parse", "--verify", "REBASE_HEAD");
          return next;
        },
        inspect: async (needsEvidence = true) => {
          inspected = undefined;
          const head = await verifyHead(worktreePath, baseSha);
          const diff = await run("diff", "--no-ext-diff", "--no-textconv", "--no-color", baseSha, head);
          if (/^\+\s*(?:<{7,}|={7,}|>{7,})(?:\s|$)/m.test(diff)) throw new Error("Resolution still contains conflict markers.");
          if (!needsEvidence) {
            inspected = head;
            return "";
          }
          const range = await run("range-diff", "--no-color", "--no-ext-diff", baseSha + ".." + headSha, baseSha + ".." + head);
          if (range.length > 12_000 || diff.length > 12_000) {
            throw new Error("Invalid workflow resolution evidence exceeds judge limit. Inspect the full changes manually.");
          }
          inspected = head;
          return range + "\n" + diff;
        },
        push: async ({ canAdmit, signal, verify, onMigrationApproved, onPublishing }) => {
          const newHeadSha = await verifyHead(worktreePath, baseSha);
          if (newHeadSha !== inspected) throw new Error("The resolution has not been inspected at this commit.");
          if (input.requireDatabaseMigrationCheck) {
            signal.throwIfAborted();
            checking = checkDatabaseMigration(worktreePath, newHeadSha, baseSha, signal);
            await checking;
            signal.throwIfAborted();
            if (await verifyHead(worktreePath, baseSha) !== newHeadSha) {
              throw new DatabaseMigrationError("changed");
            }
            onMigrationApproved?.(newHeadSha);
          }
          if (verify) {
            signal.throwIfAborted();
            checking = (async () => {
              await verify(worktreePath, newHeadSha, signal);
              signal.throwIfAborted();
              await requireSignatures(worktreePath, baseSha, newHeadSha);
              if (await verifyHead(worktreePath, baseSha) !== newHeadSha) throw new Error("Verified head changed.");
            })();
            await checking;
            signal.throwIfAborted();
          }
          await requireRemote(worktreePath, input, headSha);
          const ref = "refs/heads/" + branch;
          // Pin the exact inspected object even if HEAD moves during the remote probe.
          signal.throwIfAborted();
          const cancelled = Promise.withResolvers<never>();
          const abort = () => cancelled.reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          try {
            if (!await Promise.race([canAdmit(), cancelled.promise])) throw new Error("Workflow lost push admission.");
          } finally {
            signal.removeEventListener("abort", abort);
          }
          signal.throwIfAborted();
          onPublishing?.();
          await run("push", "--no-follow-tags", "--force-with-lease=" + ref + ":" + headSha, "origin", newHeadSha + ":" + ref);
          await requireRemote(worktreePath, input, newHeadSha, false);
          verified = true;
          const localWorktreeSynced = await syncOwner(input, newHeadSha).catch(() => false);
          return { newHeadSha, localWorktreeSynced, migrationChecked: input.requireDatabaseMigrationCheck };
        },
      });
    } finally {
      // The engine can return on cancellation or step expiry while the
      // verifier's process group is still draining in this checkout.
      await checking?.catch(error => {
        retainCheckout = error instanceof DatabaseMigrationError && error.reason === "cleanup";
      });
      if (retainCheckout) {
        getMainLogger("pwragent:workflows").warn("Migration checker shutdown unconfirmed", { root, prKey: input.prKey });
      } else {
        await removeManagedWorktree({ worktreePath, git: ownerGit, force: true })
          .catch(error => cleanupFailure("worktree", error));
      }
    }
  } finally {
    if (!retainCheckout) await rm(root, { recursive: true, force: true }).catch(error => cleanupFailure("directory", error));
  }
}

async function requireSignatures(cwd: string, headSha: string, candidate: string) {
  const signatures = await git(cwd, "log", "--format=%G?", headSha + ".." + candidate);
  if (!/^G(?:\r?\nG)*$/.test(signatures)) throw new Error("Repair commits must have valid trusted signatures.");
}

/** Reuse the conflict workflow's exact remote and edit-preservation checks. */
export async function checkRecoveryCheckout(input: ConflictWorktreeInput, candidate?: string) {
  const { cwd, branch, baseRefName, headSha } = input;
  if (!path.isAbsolute(cwd) || await git(cwd, "rev-parse", "--is-inside-work-tree", "--show-prefix") !== "true"
    || await git(cwd, "branch", "--show-current") !== branch
    || await git(cwd, "rev-parse", "HEAD") !== (candidate ?? headSha)) throw new Error("Owner checkout changed.");
  for (const ref of [branch, baseRefName]) await git(cwd, "check-ref-format", "refs/heads/" + ref);
  await requireSettled(cwd);
  if (candidate) {
    if (!isGitObjectId(candidate) || await git(cwd, "merge-base", headSha, candidate) !== headSha) {
      throw new Error("Repair does not extend the published head.");
    }
    await requireSignatures(cwd, headSha, candidate);
  }
  await requireRemote(cwd, input, headSha);
}

export async function readRecoveryHead(cwd: string) {
  return git(cwd, "rev-parse", "HEAD");
}
