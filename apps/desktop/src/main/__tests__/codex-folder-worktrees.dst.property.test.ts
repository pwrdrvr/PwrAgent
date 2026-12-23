import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listUnlockedCodexFolderWorktrees,
  protectCodexFolderWorktrees,
  worktreesInUse,
} from "../app-server/codex-folder-worktrees";
import * as gitBoundary from "../app-server/git-executable";
import { addManagedWorktree, protectCodexFolderWorktree, removeManagedWorktree } from "../app-server/managed-worktree";
import type { ThreadArchiveCandidate } from "../app-server/thread-archive-sweeper";
import { nodeWorktreeRootReader } from "../app-server/unreferenced-worktrees";
import { WorktreeRecoveryService } from "../app-server/worktree-recovery-service";
import {
  PWRAGENT_CODEX_FOLDER_LOCK_REASON,
  PWRAGENT_WORKTREE_LOCK_REASON,
  readWorktreeLockHolder,
} from "../app-server/worktree-volume-lock";

const readdirNames = nodeWorktreeRootReader.listDirectories;
const cleanupPaths: string[] = [];
let previousCodexHome: string | undefined;

beforeEach(() => {
  previousCodexHome = process.env.CODEX_HOME;
});

afterEach(async () => {
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  vi.restoreAllMocks();
  await Promise.all(cleanupPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=PwrAgent Tests", "-c", "user.email=tests@example.invalid", "-C", cwd, ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function fixture(): Promise<{ root: string; repo: string; codexRoot: string }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-folder-")));
  cleanupPaths.push(root);
  const repo = path.join(root, "atlas");
  await mkdir(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", "seed"]);
  const codexRoot = path.join(root, "codex-home", "worktrees");
  await mkdir(codexRoot, { recursive: true });
  process.env.CODEX_HOME = path.dirname(codexRoot);
  return { root, repo, codexRoot };
}

function lockReason(repo: string, worktree: string): string | undefined {
  const block = git(repo, ["worktree", "list", "--porcelain"]).split(/\r?\n\r?\n/).map((entry) => entry.split(/\r?\n/))
    .find((lines) => path.resolve(lines[0]!.slice("worktree ".length)) === path.resolve(worktree));
  return block?.find((line) => line.startsWith("locked"))?.slice("locked ".length);
}

function thread(id: string, paths: { projectKey?: string; worktreePath?: string }, archived = false): Pick<ThreadArchiveCandidate, "thread" | "overlay"> {
  return {
    thread: {
      id, title: id, titleSource: "explicit", source: "codex",
      ...(paths.projectKey ? { projectKey: paths.projectKey } : {}),
      ...(archived ? { archivedAt: 1 } : {}),
      linkedDirectories: paths.worktreePath
        ? [{ id: `d-${id}`, label: "atlas", kind: "worktree", path: "/src/atlas", worktreePath: paths.worktreePath }] : [],
    },
  };
}

const folderId = (index: number) => (Date.UTC(2026, 5, 1) + index).toString(36);

/** The ChatGPT app's cleanup: Git refuses a locked worktree under one --force. */
function chatGptCleanup(repo: string, worktrees: readonly string[]): void {
  for (const worktree of worktrees) {
    try { git(repo, ["worktree", "remove", "--force", worktree]); } catch { /* locked: kept */ }
  }
}

describe("worktrees in the folder the ChatGPT app cleans up", () => {
  /**
   * Rule: after the pass, that cleanup removes no worktree PwrAgent created
   * that an unarchived thread works in. The pass never locks a worktree the
   * ChatGPT app created or one no thread uses, and never replaces a lock.
   */
  it("survive its cleanup while a thread uses them", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        madeBy: fc.constantFrom("pwragent", "chatgpt"),
        use: fc.constantFrom("worktree", "subfolder", "archived", "none"),
        lock: fc.constantFrom("none", "none", "operator", "drive"),
      }), { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      async (checkouts, aliasedRoot) => {
        const { root, repo, codexRoot } = await fixture();
        // Threads can record the folder through a symlinked home.
        let recordedRoot = codexRoot;
        if (aliasedRoot && process.platform !== "win32") {
          recordedRoot = path.join(root, "alias");
          await symlink(codexRoot, recordedRoot);
        }
        const threads: Pick<ThreadArchiveCandidate, "thread" | "overlay">[] = [];
        const worktrees = checkouts.map((checkout, index) => {
          const id = checkout.madeBy === "pwragent" ? folderId(index) : (0xa100 + index).toString(16);
          const worktree = path.join(codexRoot, id, "atlas");
          git(repo, ["worktree", "add", "-q", "--detach", worktree]);
          if (checkout.lock !== "none") {
            git(repo, ["worktree", "lock", "--reason", checkout.lock === "drive" ? PWRAGENT_WORKTREE_LOCK_REASON : "keep", worktree]);
          }
          const recorded = path.join(recordedRoot, id, "atlas");
          if (checkout.use === "subfolder") threads.push(thread(`t${index}`, { projectKey: path.join(recorded, "apps", "web") }));
          else if (checkout.use !== "none") threads.push(thread(`t${index}`, { worktreePath: recorded }, checkout.use === "archived"));
          return worktree;
        });

        await protectCodexFolderWorktrees({
          listCandidates: async () => threads, signal: new AbortController().signal, root: recordedRoot,
        });

        const locks = worktrees.map((worktree) => lockReason(repo, worktree));
        chatGptCleanup(repo, worktrees);
        checkouts.forEach((checkout, index) => {
          const protectedHere = checkout.madeBy === "pwragent" && (checkout.use === "worktree" || checkout.use === "subfolder");
          const expected = checkout.lock === "drive" ? PWRAGENT_WORKTREE_LOCK_REASON
            : checkout.lock === "operator" ? "keep"
            : protectedHere ? PWRAGENT_CODEX_FOLDER_LOCK_REASON : undefined;
          expect(locks[index]).toBe(expected);
          expect(existsSync(worktrees[index]!)).toBe(expected !== undefined);
        });
      },
    ), {
      numRuns: 4,
      examples: [[[
        { madeBy: "pwragent", use: "worktree", lock: "none" }, { madeBy: "chatgpt", use: "worktree", lock: "none" },
        { madeBy: "pwragent", use: "archived", lock: "none" }, { madeBy: "pwragent", use: "subfolder", lock: "operator" },
      ], true]],
    });
  }, 60_000);

  /**
   * Rule: PwrAgent's own removal succeeds whatever order its Git commands and
   * the pass's take, and an operator's lock still stops it.
   */
  it("never fail PwrAgent's own removal when the pass overlaps it", async () => {
    await fc.assert(fc.asyncProperty(
      // Which waiting command runs next, by position among those waiting.
      fc.array(fc.nat(1), { minLength: 5, maxLength: 5 }), fc.constantFrom("none", "pwragent", "operator"),
      async (picks, initial) => {
        const { repo, codexRoot } = await fixture();
        const worktree = path.join(codexRoot, folderId(0), "atlas");
        git(repo, ["worktree", "add", "-q", "--detach", worktree]);
        if (initial !== "none") {
          git(repo, ["worktree", "lock", "--reason", initial === "operator" ? "keep" : PWRAGENT_CODEX_FOLDER_LOCK_REASON, worktree]);
        }
        const waiting: (() => void)[] = [];
        const turn = () => new Promise<void>((resolve) => { waiting.push(resolve); });
        const scheduledGit = async (args: string[]) => {
          await turn();
          return git(repo, args);
        };
        // Either side can start first, and the other at any step after it.
        const remove = turn().then(() => removeManagedWorktree({ worktreePath: worktree, force: true, git: scheduledGit }))
          .then(() => "removed", () => "refused");
        const protect = turn().then(() => protectCodexFolderWorktree({ worktreePath: worktree, codexRoot, git: scheduledGit }));
        let settled = false;
        const all = Promise.all([remove, protect]).finally(() => { settled = true; });
        for (let step = 0; !settled; step += 1) {
          // Let both sides' file reads reach their next command, so the picks,
          // not disk speed, decide the order.
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (waiting.length) waiting.splice((picks[step % picks.length] ?? 0) % waiting.length, 1)[0]!();
        }
        const [outcome] = await all;

        expect(outcome).toBe(initial === "operator" ? "refused" : "removed");
        expect(existsSync(worktree)).toBe(initial === "operator");
        if (initial === "operator") expect(lockReason(repo, worktree)).toBe("keep");
      },
    ), {
      numRuns: 5,
      // Orders that fail the removal without the guard: the lock lands after
      // the removal found none, after its unlock, or was already on its way.
      examples: [[[0, 0, 1, 0, 0], "none"], [[0, 1, 0, 1, 0], "pwragent"], [[1, 0, 0, 0, 0], "none"]],
    });
  }, 60_000);

  it("can be removed again while an earlier removal hangs", async () => {
    const { repo, codexRoot } = await fixture();
    const worktreePath = path.join(codexRoot, folderId(0), "atlas");
    git(repo, ["worktree", "add", "-q", "--detach", worktreePath]);
    void removeManagedWorktree({ worktreePath, git: () => new Promise(() => {}) });
    await removeManagedWorktree({ worktreePath, git: async (args) => git(repo, args) });
    expect(existsSync(worktreePath)).toBe(false);
  });

  it("are locked when PwrAgent creates them there, and not elsewhere", async () => {
    const { root, repo, codexRoot } = await fixture();
    const inside = path.join(codexRoot, folderId(0), "atlas");
    const outside = path.join(root, "worktrees", folderId(1), "atlas");
    for (const worktreePath of [inside, outside]) {
      await addManagedWorktree({
        repoRoot: repo, worktreePath, addArgs: ["--detach", worktreePath], git: async (args) => git(repo, args),
      });
    }
    expect(lockReason(repo, inside)).toBe(PWRAGENT_CODEX_FOLDER_LOCK_REASON);
    expect(lockReason(repo, outside)).toBeUndefined();
    expect(await readWorktreeLockHolder(git(inside, ["rev-parse", "--absolute-git-dir"]).trim())).toBe("pwragent");
  });

  // Unlike a drive lock, this one never means an unplugged drive.
  it("come back after their whole folder is deleted", async () => {
    const { repo, codexRoot } = await fixture();
    const worktreePath = path.join(codexRoot, folderId(0), "atlas");
    const service = new WorktreeRecoveryService();
    await addManagedWorktree({
      repoRoot: repo, worktreePath, addArgs: ["-b", "fix/retry", worktreePath], git: async (args) => git(repo, args),
    });
    await rm(path.dirname(worktreePath), { recursive: true });
    expect(await service.recreate({ backend: "codex", threadId: "t1", repositoryPath: repo, worktreePath, branch: "fix/retry" }))
      .toMatchObject({ status: "recreated", branch: "fix/retry" });
    expect(lockReason(repo, worktreePath)).toBe(PWRAGENT_CODEX_FOLDER_LOCK_REASON);
    await rm(path.dirname(worktreePath), { recursive: true });
    expect(await service.releaseMissingWorktree({ repositoryPath: repo, worktreePath })).toBe(true);
  });

  // Work counts, not time: one lock command per checkout once, then none.
  it("cost one Git command each, once, and no thread list afterwards", async () => {
    const { repo, codexRoot } = await fixture();
    const starts = vi.spyOn(gitBoundary, "runGitCommand");
    let made = 0;
    const threads: Pick<ThreadArchiveCandidate, "thread" | "overlay">[] = [];
    for (const added of [2, 2, 4]) {
      for (let index = 0; index < added; index += 1, made += 1) {
        const worktree = path.join(codexRoot, folderId(made), "atlas");
        git(repo, ["worktree", "add", "-q", "--detach", worktree]);
        threads.push(thread(`t${made}`, { worktreePath: worktree }));
      }
      const listCandidates = vi.fn(async () => threads);
      const pass = () => protectCodexFolderWorktrees({ listCandidates, signal: new AbortController().signal, root: codexRoot });
      starts.mockClear();
      expect(await pass()).toBe(added);
      expect(starts).toHaveBeenCalledTimes(added);
      expect(await pass()).toBe(0);
      expect(starts).toHaveBeenCalledTimes(added);
      expect(listCandidates).toHaveBeenCalledTimes(1);
    }
    expect(await listUnlockedCodexFolderWorktrees(codexRoot)).toEqual([]);
  });

  it("are matched with one path read per thread, however many there are", () => {
    const reads = (checkoutCount: number, threadCount: number) => {
      let count = 0;
      const checkouts = Array.from({ length: checkoutCount }, (_, index) => path.resolve("/codex/worktrees", folderId(index), "atlas"));
      const threads = Array.from({ length: threadCount }, (_, index) => {
        const entry = thread(`t${index}`, {});
        Object.defineProperty(entry.thread, "projectKey", { get: () => { count += 1; return checkouts[index % checkoutCount]; } });
        return entry;
      });
      expect(worktreesInUse(checkouts, threads, [path.resolve("/codex/worktrees")])).toHaveLength(Math.min(checkoutCount, threadCount));
      return count;
    };
    expect([reads(50, 100), reads(200, 100), reads(200, 200), reads(200, 400)]).toEqual([100, 100, 200, 400]);
  });

  // Quitting waits for the sweep, so its scan must not run to the end.
  it("stop being scanned once the app is quitting", async () => {
    const { codexRoot } = await fixture();
    for (let index = 0; index < 20; index += 1) await mkdir(path.join(codexRoot, folderId(index), "atlas"), { recursive: true });
    const quitting = new AbortController();
    const reads = vi.spyOn(nodeWorktreeRootReader, "listDirectories");
    reads.mockImplementation(async (folder) => {
      if (reads.mock.calls.length === 3) quitting.abort();
      return await readdirNames(folder);
    });
    const listCandidates = vi.fn(async () => []);
    expect(await protectCodexFolderWorktrees({ listCandidates, signal: quitting.signal, root: codexRoot })).toBe(0);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(listCandidates).not.toHaveBeenCalled();
  });

  it("are left alone when the folder does not exist", async () => {
    const listCandidates = vi.fn(async () => []);
    expect(await protectCodexFolderWorktrees({
      listCandidates, signal: new AbortController().signal, root: path.join(os.tmpdir(), "pwragent-no-such-codex-folder"),
    })).toBe(0);
    expect(listCandidates).not.toHaveBeenCalled();
  });
});
