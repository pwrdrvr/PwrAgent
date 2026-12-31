import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { refreshFactoryLaunchBase } from "../factory-launch-git";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { checkpoint, origin } from "./helpers/factory-publish-fixture";

const changes = [
  "published", "base moved", "dirty", "offline", "checkout signer", "signature invalid", "head replaced",
  "same base replacement", "claim revoked", "unchanged",
] as const;
type Change = typeof changes[number];

// A delivery change that settles before reservation completes must fence
// the write. Later changes may race the final Git observation.
async function replay(change: Change, schedule: (label: string) => Promise<void>, delay = 0) {
  const input = checkpoint();
  const fork = "c".repeat(40);
  const refreshed = "e".repeat(40);
  const replacement = "f".repeat(40);
  const replacing = change === "head replaced" || change === "same base replacement";
  let remoteReads = 0;
  let head = input.headOid;
  let base = input.baseOid;
  let published = false;
  let dirty = false;
  let offline = false;
  let writes = 0;
  let staleWrite = false;
  let changeSettled = false;
  let settledBeforeReservation = false;
  let concurrent: Promise<void> | undefined;
  const update = async () => {
    for (let i = 0; i < delay; i++) await schedule("delivery update");
    if (change === "published") published = true;
    if (change === "base moved") base = "d".repeat(40);
    if (change === "dirty") dirty = true;
    if (change === "offline") offline = true;
    if (replacing) head = replacement;
    changeSettled = true;
  };
  const git: ThreadGitRunner = async (_, args) => {
    if (args.includes("rebase") && change === "claim revoked" && changeSettled) staleWrite = true;
    if (args[0] === "ls-remote" && ++remoteReads === 2 && change === "claim revoked") concurrent = update();
    await schedule(args.join(" "));
    switch (args[0]) {
      case "remote": return "https://github.com/test/demo.git";
      case "status": return `# branch.oid ${head}\n# branch.head topic\n` + (dirty ? "? edit" : "");
      case "fetch": case "rev-list": return "";
      case "config": return changeSettled && change === "checkout signer" ? "candidate-signers" : "";
      case "rev-parse": return args.at(-1) === "HEAD" ? head : base;
      case "ls-remote":
        if (offline) throw new Error("disconnected");
        return base + "\trefs/heads/main\n" + (published ? head + "\trefs/heads/topic" : "");
      case "--no-replace-objects":
        if (args[1] === "merge-base") {
          return args.includes(refreshed) || (args.includes(replacement) && change === "same base replacement")
            ? input.baseOid : fork;
        }
        if (args[1] === "reflog") {
          const finish = refreshed + "\0rebase (finish): refs/heads/topic onto " + input.baseOid;
          return head === replacement ? replacement + "\0reset: moving to other\n" + finish : finish + "\n" + input.headOid + "\0commit: topic";
        }
        if (args[1] === "log") return changeSettled && change === "signature invalid" ? "B" : "G";
        if (args[1] === "diff") {
          const file = args.at(-2) === base ? "pnpm-lock.yaml" : "src/main.ts";
          return `M\0${file}\0`;
        }
        break;
      case "-c":
        if (!args.includes("rebase")) break;
        writes++;
        head = refreshed;
        // A different clean, signed head can replace the checkout before
        // Git's successful exit reaches the owner.
        if (replacing) concurrent = update();
        await schedule("rewrite exit");
        return "";
    }
    throw new Error("Unexpected Git call " + args.join(" "));
  };
  const target = {
    ...input, origin, remote: "delivery", authorize: () => schedule("authorize"),
    assertClaim() { if (change === "claim revoked" && changeSettled) throw new Error("paused"); },
  };
  let refusal = "";
  const result = await refreshFactoryLaunchBase(target, git, async () => {
    if (!replacing && change !== "claim revoked") concurrent = update();
    await schedule("review");
    await schedule("reserve");
    settledBeforeReservation = changeSettled;
  }).catch((error: Error) => {
    refusal = error.message;
    return undefined;
  });
  await concurrent;
  expect(staleWrite).toBe(false);
  expect(writes).toBeLessThanOrEqual(1);
  if (change === "unchanged") {
    expect(writes).toBe(1);
    expect(result).toEqual({ headOid: head, baseOid: base });
  } else if (replacing) {
    expect(writes).toBe(1);
    if (result) expect(result.headOid).toBe(refreshed);
    if (!delay) expect(refusal).toMatch(change === "head replaced" ? /trusted base/ : /ref update/);
  } else if (settledBeforeReservation || !delay) {
    expect({ change, writes, completed: Boolean(result) }).toEqual({ change, writes: 0, completed: false });
  }
}

it.each(changes)("rechecks the delivery range after owner reservation (%s)", change => replay(change, async () => {}));

it("fences late delivery changes across scheduled review and reservation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(...changes), fc.nat(6), async (scheduler, change, delay) => {
    let done = false;
    const result = replay(change, label => scheduler.schedule(Promise.resolve(), label), delay)
      .then(() => undefined, error => error).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const failure = await result;
    if (failure) throw failure;
  }), { numRuns: dstRunCount(5), seed: 8120 });
});
