import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { factoryLaunchChecks } from "../factory/factory-launch-checks";
import { localDeliveryGit } from "../factory/factory-local-delivery";
import { runFactoryChecks } from "../factory/factory-launch-verify";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("../factory/factory-local-delivery", () => ({ localDeliveryGit: vi.fn() }));
vi.mock("../factory/factory-branch-evidence", () => ({ readFactoryDeliveryRemote: () => tick("delivery remote") }));
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  lstat: async () => { await tick("stat manifest"); return { isFile: () => true }; },
  readFile: async () => { await tick("read manifest"); return manifest; },
}));

const head = "a".repeat(40);
const base = "b".repeat(40);
const changes = ["skipped script", "ignored npmrc", "local signer", "unchanged"] as const;
type Change = typeof changes[number];
const manifest = JSON.stringify({ scripts: { test: "test", lint: "lint", typecheck: "types", "lint:boundaries": "boundaries" } });
type Tick = (label: string) => Promise<void>;
let tick: Tick;

async function replay(change: Change, at: number, schedule: Tick = async () => {}, delay = 0) {
  tick = schedule;
  const plan = ["test", "lint", "typecheck", "lint:boundaries"];
  let state: Change = "unchanged";
  let concurrent: Promise<void> | undefined;
  const update = async () => {
    for (let i = 0; i < delay; i++) await tick("edit");
    state = change;
  };
  const started: string[] = [];
  const authorized: boolean[] = [];
  const work = { starts: 0, deltaRows: 0, inventories: 0 };
  const size = 8;
  const rows = Array.from({ length: size }, (_, i) => `:100644 100644 ${base} ${head} M\0src/${i}.ts\0`).join("");
  vi.mocked(localDeliveryGit).mockReset().mockImplementation(async (_, args) => {
    work.starts++;
    await tick(args[0]!);
    switch (args[0]) {
      case "check-ref-format": case "status": case "ls-tree": return "";
      case "symbolic-ref": return "refs/remotes/origin/main";
      case "rev-parse": return args.includes("--symbolic-full-name") ? "refs/heads/topic" : args.at(-1) === "HEAD" ? head : base;
      case "config": return state === "local signer" ? "candidate-signers" : "";
      case "log": return head + " G";
      case "merge-base": return base;
      case "diff": work.deltaRows += size; return rows;
      case "show": return manifest;
      case "ls-files":
        if (args.includes("--ignored")) return state === "ignored npmrc" ? ".npmrc" : "";
        work.inventories++;
        return (state === "skipped script" ? "h" : "H") + " scripts/test.js\0";
      default: throw new Error("Unexpected command " + args.join(" "));
    }
  });
  const result = await runFactoryChecks({
    worktreePath: "/fixture", branch: "topic", headOid: head, baseBranch: "main", baseOid: base,
    async authorize() {
      if (started.length === at) concurrent = update();
      await tick("authorize");
      authorized.push(state === "unchanged");
    },
  }, {
    ...factoryLaunchChecks,
    async run(_, args) {
      started.push(args[0]!);
      await tick("exit");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  }, () => {}).then(() => "passed", () => "held");
  await concurrent;
  // An edit that finishes after authorization can race the Git read. It
  // must block dispatch at the latest by the next authorization boundary.
  expect(started).toEqual(plan.slice(0, started.length));
  expect(started.length).toBeGreaterThanOrEqual(at);
  expect(authorized.slice(0, started.length)).not.toContain(false);
  if (change === "unchanged" || result === "passed") {
    expect(result).toBe("passed");
    expect(started).toEqual(plan);
    expect(authorized).toEqual([true, true, true, true, true]);
  }
  return work;
}

it("checks skipped scripts after authorization before the first command", () => replay("skipped script", 0));
it("checks ignored npm configuration before continuing", () => replay("ignored npmrc", 1));
it("refuses certification when the trusted signer changes during final authorization", () => replay("local signer", 4));
it("reads the pinned tree difference once per verification", async () => {
  const work = await replay("unchanged", 0);
  expect(work.deltaRows).toBe(8);
  expect(work.inventories).toBeGreaterThanOrEqual(5);
  expect(work.starts).toBeLessThanOrEqual(65);
});

it("only executes the prefix authorized with trusted inputs", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(...changes), fc.integer({ min: 0, max: 4 }), fc.nat(8),
    async (scheduler, change, at, delay) => {
      let done = false;
      const result = replay(change, at, label => scheduler.schedule(Promise.resolve(), label), delay)
        .then(() => undefined, error => error).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const failure = await result;
      if (failure) throw failure;
    }), { numRuns: dstRunCount(5), seed: 73422 });
});
