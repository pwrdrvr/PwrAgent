import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { landFactoryLocalDelivery } from "../factory/factory-local-delivery";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("node:fs/promises", { spy: true });

it("publishes only when the worktree and local base are still cleared at transaction preparation", async () => {
  const common = tmpdir();
  // The simulated Git worktrees already report canonical paths. Keep realpath
  // off the filesystem so its completion is independent of the scheduler's drain.
  using _realpath = vi.spyOn(fs, "realpath").mockImplementation(async (file) => String(file));
  const originalHead = "a".repeat(40);
  const originalBase = "b".repeat(40);
  const moved = "c".repeat(40);
  const baseRef = "refs/heads/main";
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("head", "base", "dirty"), async (scheduler, change) => {
    let head = originalHead;
    let base = originalBase;
    let dirty = false;
    let prepared = false;
    let committed = false;
    let changeBeforePrepare = false;
    let finished = false;
    const changing = scheduler.schedule(Promise.resolve(), "concurrent operator edit").then(() => {
      changeBeforePrepare = !prepared;
      if (change === "head" && !prepared) head = moved;
      if (change === "base" && !prepared) base = moved;
      if (change === "dirty") dirty = true;
    });
    const landing = landFactoryLocalDelivery(async (_cwd, args) => {
      if (args[2] === "--git-common-dir") return common;
      const snapshot = args[0] === "status" ? dirty ? "?? edited.txt" : ""
        : args[0] === "rev-parse" ? args[2] === "HEAD" ? head : base : "";
      return await scheduler.schedule(Promise.resolve(snapshot), args[0]);
    }, {
      cwd: common, projectPath: common, baseRef, headOid: originalHead, baseOid: originalBase,
      method: "fast_forward", title: "Deliver local work",
    }, async (effect, onPrepared) => {
      await scheduler.schedule(Promise.resolve(), "prepare transaction");
      if (effect.baseOid !== base || effect.headOid !== head) throw new Error("stale transaction");
      prepared = true;
      await onPrepared();
      committed = true;
    }).then(() => true, () => false).finally(() => { finished = true; });
    await drainSchedulerUntil(scheduler, () => finished);
    await scheduler.waitAll();
    await changing;
    expect(await landing).toBe(committed);
    if (changeBeforePrepare) expect(committed).toBe(false);
  }), { numRuns: dstRunCount(5) });
});
