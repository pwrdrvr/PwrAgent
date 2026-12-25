import fc from "fast-check";
import { expect, it } from "vitest";
import { commitAndPushCheckout, switchCheckoutBranch, type ThreadGitRunner } from "../app-server/thread-git-actions";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const remote = "fork/team";
const request = { remote, message: "publish" };

// Model a tag refresh while the owner writes. The branch and upstream
// never change. Only Git's shortest unambiguous spellings can change.
function checkout(branch: string, dirty: boolean, otherRemotes: number) {
  const names = ["fork", remote, ...Array.from({ length: otherRemotes }, (_, i) => `other-${i}`)];
  const writes: string[][] = [];
  const work = { starts: 0, walks: 0, bytes: 0 };
  let tagged = false;
  const git: ThreadGitRunner = async (_, args, options) => {
    work.starts++;
    const [command, option] = args;
    if (command === "symbolic-ref" && args.at(-1) === "HEAD") {
      if (args.includes("--short")) return tagged ? `heads/${branch}` : branch;
      return `refs/heads/${branch}`;
    }
    if (command === "rev-parse" && args.includes("@{upstream}")) {
      const name = `${remote}/${branch}`;
      if (args.includes("--abbrev-ref")) return tagged ? `remotes/${name}` : name;
      return `refs/remotes/${name}`;
    }
    if (command === "remote" && !option) return names.join("\n");
    if (command === "rev-parse" && (args.includes("HEAD") || args.includes(`refs/heads/${branch}`))) return "abcd123";
    if (command === "rev-list") {
      work.walks++;
      work.bytes += options?.input?.length ?? 0;
      return args.includes(`--remotes=${remote}`) ? "1" : "0";
    }
    if (command === "status") return dirty ? " M tracked.txt\n" : "";
    if (["add", "commit", "push", "switch"].includes(command)) writes.push(args);
    return "";
  };
  return { git, work, writes, addTags() { tagged = true; } };
}

it("keeps the same checkout and push destination across tag arrivals", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.constantFrom("feature", "topic/x", "heads/release"), fc.boolean(), fc.nat(5),
    async (scheduler, branch, dirty, others) => {
      const repo = checkout(branch, dirty, others);
      const git: ThreadGitRunner = async (cwd, args, options) => {
        await scheduler.schedule(Promise.resolve(), args.join(" "));
        return repo.git(cwd, args, options);
      };
      let done = false;
      async function write() {
        const switched = await switchCheckoutBranch(git, "/repo", branch);
        const pushed = await commitAndPushCheckout(git, "/repo", request);
        return { switched, pushed };
      }
      const result = Promise.all([
        write(),
        scheduler.schedule(Promise.resolve(), "fetch tags").then(() => repo.addTags()),
      ]).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const [{ switched, pushed }] = await result;
      expect(switched).toEqual({ ok: true, branch, switched: false });
      expect(pushed).toMatchObject({ ok: true, branch, remote });
      expect(repo.work.walks).toBe(dirty ? 0 : 1);
      expect(repo.writes).toEqual([
        ...(dirty ? [["add", "--all"], ["commit", "--message", request.message]] : []),
        ["push", "--", remote, `HEAD:refs/heads/${branch}`],
      ]);
    },
  ), { numRuns: dstRunCount(12) });
});

it("walks history only for the selected push remote and sends each merged head once", async () => {
  const repo = checkout("feature", false, 14);
  const acceptedPushedCommitShas = ["a".repeat(40), "b".repeat(40)];
  const result = await commitAndPushCheckout(repo.git, "/repo", request, { acceptedPushedCommitShas });
  expect(result).toMatchObject({ ok: true, remote });
  // Each exclusion consists of a caret, the object ID, and a newline.
  expect(repo.work).toMatchObject({ walks: 1, bytes: 2 * 42 });
  expect(repo.work.starts).toBeLessThanOrEqual(10);
});
