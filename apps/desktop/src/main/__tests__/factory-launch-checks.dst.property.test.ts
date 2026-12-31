import fc from "fast-check";
import { expect, it } from "vitest";
import { runFactoryChecks } from "../factory/factory-launch-verify";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("never certifies partial commands or a revocation observed before the final authorization", async () => {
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
          approvedAt = started.length;
        },
      }, {
        prepare: async () => {
          await tick("inspect");
          return { commands: plan, confirm: () => tick("confirm checkout") };
        },
        run: async (_cwd, [arg]) => {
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
