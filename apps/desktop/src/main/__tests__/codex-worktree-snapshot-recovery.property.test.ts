import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { worktreeArchiveInternals } from "../app-server/worktree-archive-service";
import { WorktreeRecoveryService } from "../app-server/worktree-recovery-service";

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=PwrAgent Tests", "-c", "user.email=tests@example.invalid", "-c", "core.autocrlf=false",
    "-C", cwd, ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

async function fixture(): Promise<{ repo: string; worktree: string }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-snapshot-")));
  cleanupPaths.push(root);
  const repo = path.join(root, "atlas");
  await mkdir(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  await writeFile(path.join(repo, "deliver.ts"), "export const delay = 1;\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  const worktree = path.join(root, "codex-home", "worktrees", "my09c4nn", "atlas");
  await mkdir(path.dirname(worktree), { recursive: true });
  git(repo, ["worktree", "add", "-q", "-b", "fix/retry", worktree]);
  return { repo, worktree };
}

/** What the ChatGPT app leaves behind: a commit on the checkout's HEAD that
 * holds its uncommitted files, a ref named after the path, and no checkout. */
function removeLikeChatGpt(repo: string, worktree: string, body: string | undefined): { head: string; snapshot: string } {
  const head = git(worktree, ["rev-parse", "HEAD"]);
  git(worktree, ["add", "-A"]);
  const tree = git(worktree, ["write-tree"]);
  const snapshot = git(worktree, [
    "commit-tree", tree, "-p", head, "-m", "Codex worktree snapshot: startup-cleanup", ...(body ? ["-m", body] : []),
  ]);
  git(repo, ["update-ref", worktreeArchiveInternals.snapshotRefForBackend("codex", worktree), snapshot]);
  git(repo, ["worktree", "remove", "--force", worktree]);
  return { head, snapshot };
}

/**
 * Rule: Recreate puts back what the checkout held when the ChatGPT app
 * removed it: the same HEAD, and every changed or new file, uncommitted.
 * The files read before the removal are the oracle.
 */
describe("recovery of a worktree the ChatGPT app removed", () => {
  it("restores HEAD and the uncommitted files", async () => {
    await fc.assert(fc.asyncProperty(
      fc.record({
        edited: fc.boolean(),
        added: fc.uniqueArray(fc.constantFrom("jitter.ts", "docs/notes.md", "with space.txt"), { maxLength: 3 }),
        commits: fc.integer({ min: 0, max: 2 }),
        detached: fc.boolean(),
        trailer: fc.boolean(),
        automaticSend: fc.boolean(),
      }).filter(({ edited, added }) => edited || added.length > 0),
      async (scenario) => {
        const { repo, worktree } = await fixture();
        for (let index = 0; index < scenario.commits; index += 1) {
          await writeFile(path.join(worktree, "history.ts"), `export const step = ${index};\n`);
          git(worktree, ["add", "."]);
          git(worktree, ["commit", "-q", "-m", `step ${index}`]);
        }
        if (scenario.detached) git(worktree, ["switch", "-q", "--detach"]);
        const files = new Map<string, string>();
        if (scenario.edited) files.set("deliver.ts", "export const delay = 300;\n");
        for (const name of scenario.added) files.set(name, `${name}\n`);
        for (const [name, contents] of files) {
          await mkdir(path.dirname(path.join(worktree, name)), { recursive: true });
          await writeFile(path.join(worktree, name), contents);
        }
        const { head, snapshot } = removeLikeChatGpt(repo, worktree,
          scenario.trailer ? "Co-authored-by: Codex <noreply@example.invalid>" : undefined);

        const service = new WorktreeRecoveryService();
        // The card promises exactly what Recreate then applies.
        expect(await service.findUnrecordedCheckpoint({ backend: "codex", repositoryPath: repo, worktreePath: worktree }))
          .toMatchObject({ snapshotCommit: snapshot, sourceHead: head, archivedAt: expect.any(Number) });
        const result = await service.recreate({
          backend: "codex", threadId: "t1", repositoryPath: repo, worktreePath: worktree,
          ...(scenario.detached ? {} : { branch: "fix/retry" }),
          ...(scenario.automaticSend ? { fallbackMissingSources: true } : {}),
        });

        expect(result).toMatchObject({
          status: "recreated",
          checkpoint: { snapshotCommit: snapshot, restored: true, changedFileCount: files.size },
        });
        expect(git(worktree, ["rev-parse", "HEAD"])).toBe(head);
        expect(git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(scenario.detached ? "HEAD" : "fix/retry");
        expect(git(worktree, ["diff", "--cached", "--name-only"])).toBe("");
        for (const [name, contents] of files) {
          expect(await readFile(path.join(worktree, name), "utf8")).toBe(contents);
        }
      },
    ), {
      numRuns: 4,
      examples: [[{ edited: true, added: ["jitter.ts"], commits: 1, detached: false, trailer: true, automaticSend: false }]],
    });
  }, 60_000);
});
