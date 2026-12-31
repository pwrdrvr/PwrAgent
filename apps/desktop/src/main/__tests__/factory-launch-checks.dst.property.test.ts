import fc from "fast-check";
import { expect, it } from "vitest";
import { runFactoryChecks } from "../factory/factory-launch-verify";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it.each([0, 1])("holds a claim revoked during Git confirmation after %i commands", async at => {
  let live = true;
  let starts = 0;
  const target = {
    worktreePath: "/fixture", headOid: "head", baseBranch: "main", baseOid: "base",
    assertClaim() { if (!live) throw new Error("paused"); },
    async authorize() { this.assertClaim(); },
  };
  await expect(runFactoryChecks(target, {
    prepare: async () => ({
      commands: [["test"]],
      async confirm() { if (starts === at) live = false; },
    }),
    async run() { starts++; return { exitCode: 0, stdout: "", stderr: "" }; },
  }, () => {})).rejects.toThrow("paused");
  expect(starts).toBe(at);
});

it("never dispatches or certifies after revocation during validation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 14 }), fc.integer({ min: 0, max: 4 }),
    async (scheduler, delay, failAt) => {
      let revoked = false;
      let finished = false;
      let terminal = false;
      let approvedAt = -1;
      const started: string[] = [];
      const outputs: string[] = [];
      const plan = [["test"], ["lint"], ["build"]];
      const tick = (label: string) => scheduler.schedule(Promise.resolve(), label);
      const revoke = async () => {
        for (let i = 0; i <= delay; i++) await tick("grant update");
        revoked = true;
        terminal = true;
      };
      const observation = runFactoryChecks({
        worktreePath: "/fixture", headOid: "head", baseBranch: "main", baseOid: "base",
        authorize: async () => {
          await tick("read authorization");
          if (revoked) throw new Error("Revoked");
        },
        assertClaim() {
          if (revoked) throw new Error("Revoked");
          approvedAt = started.length;
        },
      }, {
        prepare: async () => {
          await tick("inspect");
          return { commands: plan, confirm: () => tick("confirm checkout") };
        },
        run: async (_cwd, [arg]) => {
          expect(revoked).toBe(false);
          started.push(arg);
          await tick("command returned");
          return { exitCode: failAt === started.length ? 1 : 0, stdout: "result", stderr: "" };
        },
      }, (entry) => outputs.push(entry.command)).then(() => true, () => false)
        .finally(() => { finished = true; });
      const change = revoke();
      await drainSchedulerUntil(scheduler, () => terminal && finished);
      await change;
      expect(await observation).toBe(approvedAt === 3 && (failAt === 0 || failAt > 3));
      expect(started).toEqual(["test", "lint", "build"].slice(0, started.length));
      expect(outputs).toEqual(started.map((name) => "pnpm " + name));
      if (failAt) expect(started.length).toBeLessThanOrEqual(failAt);
    }), { numRuns: dstRunCount(15) });
});
