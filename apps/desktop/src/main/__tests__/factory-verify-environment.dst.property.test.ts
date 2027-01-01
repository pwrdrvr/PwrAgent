import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { verifyFactoryLocalDelivery } from "../factory/factory-local-delivery";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const ports = vi.hoisted(() => ({ git: vi.fn(), command: vi.fn() }));
vi.mock("../app-server/git-executable", () => ({ runGitCommand: ports.git }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  exec: ports.command,
}));

// Losing the grant supersedes both a pass and a failure. The caller saves
// either outcome to the workflow unless it receives the authority exception.
async function replay(scheduler: fc.Scheduler, revokeAt: number, fault: string, commands: number) {
  const clock = createSimulatedClock();
  const lost = new Error("Grant lost");
  const revoked = () => clock.monotonic() >= 100;
  let boundary = 0;
  const starts: string[] = [];
  const late: string[] = [];
  const step = async (label: string) => {
    if (++boundary === revokeAt) {
      void scheduler.schedule(Promise.resolve(), "lease expired").then(() => {
        clock.advance(100);
      });
    }
    await scheduler.schedule(Promise.resolve(), label);
  };
  ports.git.mockImplementation(async (_cwd: string, args: string[]) => {
    await step(args[0]!);
    return { stdout: args[0] === "status" ? "" : "a".repeat(40) };
  });
  ports.command.mockImplementation((cmd: string, options: { env: NodeJS.ProcessEnv }, callback: (error?: Error) => void) => {
    if (revoked() || options.env.PATH !== "/prepared") late.push(cmd);
    starts.push(cmd);
    void step(cmd).then(() => callback(fault === cmd ? new Error("failed") : undefined));
  });
  const expected = Array.from({ length: commands }, (_, n) => "check" + n);
  let result: unknown;
  let lostAtSettlement = false;
  let done = false;
  function settle(error?: unknown) {
    lostAtSettlement = revoked();
    result = error;
    done = true;
  }
  try {
    void verifyFactoryLocalDelivery({
      cwd: "/work",
      authorize: () => { if (revoked()) throw lost; },
      prepare: async () => {
        starts.push("prepare");
        await step("prepare");
        if (fault === "prepare") throw new Error("prepare failed");
        return {
          baseRef: "refs/heads/main", commands: expected,
          setup: async authorize => {
            authorize();
            starts.push("setup");
            await step("setup");
            if (fault === "setup") throw new Error("setup failed");
            return { PATH: "/prepared" };
          },
        };
      },
    }).then(() => settle(), settle);
    await drainSchedulerUntil(scheduler, () => done && scheduler.count() === 0);
    expect(late).toEqual([]);
    const plan = ["prepare", "setup", ...expected];
    expect(starts).toEqual(plan.slice(0, starts.length));
    if (lostAtSettlement) expect(result).toBe(lost);
    else if (plan.includes(fault)) {
      expect(result).toBeInstanceOf(Error);
      expect(starts).toEqual(plan.slice(0, plan.indexOf(fault) + 1));
    } else {
      expect(result).toBeUndefined();
      expect(starts).toEqual(plan);
    }
  } finally {
    clock.restore();
    ports.git.mockReset();
    ports.command.mockReset();
  }
}

it("preserves authority loss while the environment blob read fails", () =>
  replay(fc.schedulerFor([1, 2]), 1, "prepare", 1));

it("rejects a pass when authority expires during the last check", () =>
  replay(fc.schedulerFor([1, 2, 3, 4, 5, 6, 7, 9, 8, 10, 11, 12, 13]), 8, "ok", 1));

it("preserves authority loss when the in-flight setup fails", () =>
  replay(fc.schedulerFor([1, 2, 3, 4, 5, 6]), 5, "setup", 1));

it("fences Local Delivery setup and checks through proof settlement", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 15 }),
    fc.constantFrom("ok", "prepare", "setup", "check0", "check1"), fc.integer({ min: 1, max: 5 }), replay),
  { numRuns: dstRunCount(5) });
});
