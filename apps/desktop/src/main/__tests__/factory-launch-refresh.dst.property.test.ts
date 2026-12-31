import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { refreshFactoryLaunchBase } from "../factory-launch-git";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { checkpoint, origin } from "./helpers/factory-publish-fixture";

const changes = ["published", "base moved", "dirty", "offline", "checkout signer", "signature invalid", "unchanged"] as const;
type Change = typeof changes[number];

// A delivery change that settles before reservation completes must fence
// the write. Later changes may race the final Git observation.
async function replay(change: Change, schedule: (label: string) => Promise<void>, delay = 0) {
  const input = checkpoint();
  const fork = "c".repeat(40);
  let head = input.headOid;
  let base = input.baseOid;
  let published = false;
  let dirty = false;
  let offline = false;
  let writes = 0;
  let changeSettled = false;
  let settledBeforeReservation = false;
  let concurrent: Promise<void> | undefined;
  const update = async () => {
    for (let i = 0; i < delay; i++) await schedule("delivery update");
    if (change === "published") published = true;
    if (change === "base moved") base = "d".repeat(40);
    if (change === "dirty") dirty = true;
    if (change === "offline") offline = true;
    changeSettled = true;
  };
  const git: ThreadGitRunner = async (_, args) => {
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
        if (args[1] === "merge-base") return fork;
        if (args[1] === "log") return changeSettled && change === "signature invalid" ? "B" : "G";
        if (args[1] === "diff") {
          const file = args.at(-2) === base ? "pnpm-lock.yaml" : "src/main.ts";
          return `:100644 100644 ${fork} ${args.at(-2)} M\0${file}\0`;
        }
        break;
      case "-c":
        if (!args.includes("rebase")) break;
        writes++;
        head = "e".repeat(40);
        return "";
    }
    throw new Error("Unexpected Git call " + args.join(" "));
  };
  const target = { ...input, origin, remote: "delivery", authorize: () => schedule("authorize") };
  const result = await refreshFactoryLaunchBase(target, git, async () => {
    concurrent = update();
    await schedule("review");
    await schedule("reserve");
    settledBeforeReservation = changeSettled;
  }).catch(() => undefined);
  await concurrent;
  expect(writes).toBeLessThanOrEqual(1);
  if (change === "unchanged") {
    expect(writes).toBe(1);
    expect(result).toEqual({ headOid: head, baseOid: base });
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
