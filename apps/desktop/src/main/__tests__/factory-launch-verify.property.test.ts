import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { resolveFactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import { factoryLaunchStages } from "../factory-launch-owner";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { factoryLaunchCommands, type FactoryCheckPorts } from "../factory/factory-launch-checks";
import { launchInputs } from "../factory/factory-launch-inputs";
import { createFactoryLaunchVerify } from "../factory/factory-launch-verify";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "factory-verify-"));
  roots.push(root);
  const worktreePath = path.join(root, "work");
  const evidenceDir = path.join(root, "state");
  await mkdir(worktreePath);
  const headOid = "b".repeat(40);
  const baseOid = "a".repeat(40);
  const policyKey = "profile-1";
  const subject = { threadId: "thread", backend: "codex", projectKey: "directory:/fixture" } as const;
  const ref = { headOid, branch: "work", baseBranch: "main", policyKey, worktreePath };
  const done = ["investigate", "review", "rebase"].map((stepId, at) => ({
    stepId, at, headOid, baseOid, policyKey, reviewedHeadOid: headOid, reviewId: "review-1", turnId: "turn",
  }));
  const input: FactoryLaunchInput = {
    ...subject, ...ref, baseOid, ownerProjectKey: subject.projectKey,
    claimId: "claim", planDigest: "plan", resume: false, authorize: async () => {},
    automation: resolveFactoryProjectAutomation(), openPrAuthority: "ask",
    step: { id: "verify", kind: "verify", label: "Verify", gate: "auto" },
    item: {
      ...subject, ...ref, workflowId: "pr-late", workflowName: "PR Late", detached: false, prMode: "late",
      key: "thread:codex:thread", threadRef: "thread", projectLabel: "Fixture", title: "Work", lastActivityAt: 0,
      review: { status: "clean", open: 0, rounds: 1 }, agentRunning: false, plan: [], badges: [],
      disposition: { lane: "pre_pr", reasonRank: 1, pill: "Verify", pillKind: "decision", reasonLine: "Verify", auto: true },
      git: { dirtyFiles: 0, untrackedFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, unpushedCommits: 1, baseTipCommit: baseOid },
      run: { ...subject, workflowId: "pr-late", done, updatedAt: 1, resumedGates: [] },
    },
  };
  const checks: FactoryCheckPorts = {
    prepare: async () => ({ commands: [["test"], ["lint"], ["build"]], confirm: async () => {} }),
    run: vi.fn(async () => ({ exitCode: 0, stdout: "Passed", stderr: "" })),
  };
  const file = path.join(evidenceDir, "verify", createHash("sha256").update(input.claimId).digest("hex"), "result.json");
  return { input, file, checks, open: () => createFactoryLaunchVerify({ evidenceDir, checks }) };
}

const scripts = { test: "test", lint: "pnpm typecheck && pnpm lint:boundaries", typecheck: "types", "lint:boundaries": "check", build: "build" };

it("keeps protected paths on either side out of automatic script execution and selects tests from the branch alone", async () => {
  const target = { worktreePath: "/fixture", headOid: "b".repeat(40), baseOid: "c".repeat(40) };
  const fork = "a".repeat(40);
  const source = "src/a.ts";
  for (const file of ["package.json", "app/package.json", "pnpm-lock.yaml", "scripts/check.js", "vitest.workspace.mts", ".npmrc"]) {
    for (const branchOwns of [false, true]) {
      for (const baseOwns of [false, true]) {
        const inputs = launchInputs(target, async (_, args) => {
          if (args[0] === "merge-base") return fork;
          const head = args.at(-2) === target.headOid;
          const paths = [head ? source : "unrelated.md"];
          if (head ? branchOwns : baseOwns) paths.push(file);
          return paths.map(path => `M\0${path}\0`).join("");
        });
        if (branchOwns) {
          await expect(inputs).rejects.toThrow("branch changes verification");
        } else {
          const result = await inputs;
          expect(result).toEqual({ changed: [source], overlap: false, staleConfiguration: baseOwns, additions: [] });
          expect(factoryLaunchCommands(scripts, result.changed, ["src/a.test.ts"], [])[0]).toEqual(["test", "src/a.test.ts"]);
        }
      }
    }
  }
});

it("selects matching tests, widens on incomplete coverage and runs missing lint components separately", () => {
  expect(factoryLaunchCommands(scripts, ["src/a.ts"], ["src/a.test.ts"], []))
    .toEqual([["test", "src/a.test.ts"], ["lint"], ["build"]]);
  expect(factoryLaunchCommands({ ...scripts, lint: "lint" }, ["src/a.ts", "other"], ["src/a.test.ts"], []))
    .toEqual([["test"], ["lint"], ["typecheck"], ["lint:boundaries"], ["build"]]);
  expect(() => factoryLaunchCommands({ ...scripts, lint: undefined }, ["file"], [], [])).toThrow("Missing");
});

it("cannot execute altered package configuration or branch-supplied flags and shell syntax", () => {
  for (const file of ["nested/package.json", ".npmrc", "scripts/check.js", "vitest.workspace.mts", "pnpm-workspace.yaml"]) {
    expect(() => factoryLaunchCommands(scripts, [file], [], [])).toThrow("configuration");
  }
  fc.assert(fc.property(fc.constantFrom("--config", ";", "|", "$(", "../"), fc.string(), (prefix, suffix) => {
    expect(() => factoryLaunchCommands(scripts, ["a.ts"], [], ["pnpm test " + prefix + suffix])).toThrow("Unsupported");
  }), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
});

it("reopens a signed result once, compares recorded commands and rejects altered local outputs", async () => {
  const { input, checks, open, file } = await fixture();
  const result = await open().advance(input);
  if (result.status !== "completed") throw new Error(JSON.stringify(result));
  expect(await open().advance({ ...input, resume: true })).toEqual(result);
  input.item.run!.done.push(result.evidence);
  await open().validate(input);
  expect(checks.run).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(result)).not.toContain("Passed\"");
  const body = await readFile(file, "utf8");
  expect(body).toContain("Passed");
  await expect(open().validate({ ...input, planDigest: "changed" })).rejects.toThrow("Stale");
  await expect(open().validate({ ...input, baseOid: "d".repeat(40) })).rejects.toThrow();
  result.evidence.verification!.commands[0]!.command = "different";
  await expect(open().validate(input)).rejects.toThrow("receipt");
  await writeFile(file, body.replace("Passed", "Altered"));
  await expect(open().validate(input)).rejects.toThrow("signature");
});

it("blocks a failed command across restart, preserves output privately and never continues", async () => {
  const { input, checks, open, file } = await fixture();
  checks.run = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "fixture failure" }));
  for (const resume of [false, true]) {
    expect(await open().advance({ ...input, resume })).toMatchObject({ status: "blocked", reason: expect.stringContaining("pnpm test failed") });
  }
  expect(await readFile(file, "utf8")).toContain("fixture failure");
  expect(checks.run).toHaveBeenCalledTimes(1);
});

it("refuses an uncertain resume and an unrelated clean review without dispatching", async () => {
  const { input, checks, open } = await fixture();
  expect(await open().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
  input.item.run!.done[1]!.reviewedHeadOid = "old";
  expect(await open().advance(input)).toMatchObject({ status: "blocked" });
  expect(checks.run).not.toHaveBeenCalled();
});

it("fences concurrent claims and holds when the base moves during the final command", async () => {
  const { input, checks, open } = await fixture();
  let moved = false;
  checks.run = vi.fn(async (_cwd, args) => {
    if (args[0] === "build") moved = true;
    return { exitCode: 0, stdout: "passed", stderr: "" };
  });
  input.authorize = async () => { if (moved) throw new Error("Base changed"); };
  const results = await Promise.all([open().advance(input), open().advance(input)]);
  expect(results.map((entry) => entry.status)).toEqual(["blocked", "blocked"]);
  expect(checks.run).toHaveBeenCalledTimes(3);
});

it("widens when a same-named test belongs to an unrelated source directory", () => {
  const tests = ["apps/desktop/src/main/__tests__/index.test.ts"];
  expect(factoryLaunchCommands(scripts, ["packages/federation/src/pwf3/index.ts"], tests, [])[0]).toEqual(["test"]);
  expect(factoryLaunchCommands(scripts, ["apps/desktop/src/main/index.ts"], tests, [])[0]).toEqual(["test", ...tests]);
});

it("blocks changed dependency boundary configuration", () => {
  expect(() => factoryLaunchCommands(scripts, [".dependency-cruiser.cjs"], [], [])).toThrow("configuration");
});

it("widens if any changed test is absent from the current test inventory", () => {
  expect(factoryLaunchCommands(scripts, ["deleted.test.ts", "a.test.ts"], ["a.test.ts"], [])[0]).toEqual(["test"]);
});

it("honors full-suite policy across whitespace variants", () => {
  for (const command of ["pnpm  test", "pnpm\ttest"]) {
    expect(factoryLaunchCommands(scripts, ["a.ts"], ["a.test.ts"], [command])[0]).toEqual(["test"]);
  }
});

it("resolves the Windows pnpm shim to a trusted Node entry point without a shell", async () => {
  const { windowsPnpmInvocation } = await import("../factory/factory-launch-checks");
  const bin = "C:\\Program Files\\nodejs";
  const cli = path.win32.join(bin, "node_modules", "corepack", "dist", "pnpm.js");
  const files = new Set([bin + "\\pnpm.cmd", bin + "\\node.exe", cli]);
  const lookup = vi.fn(async (name: string) => name === bin || files.has(name) ? name : undefined);
  const launch = await windowsPnpmInvocation(bin + ";Z:\\offline", ["lint"], lookup);
  expect(launch).toEqual({ command: bin + "\\node.exe", args: [cli, "lint"], searchPath: bin });
  expect(lookup.mock.calls.some(([name]) => name.startsWith("Z:"))).toBe(false);
});

it("uses a Windows shim before a separate Node directory, omitting rejected PATH entries", async () => {
  const { windowsPnpmInvocation } = await import("../factory/factory-launch-checks");
  const shim = "C:\\pnpm";
  const node = "C:\\node";
  const cli = path.win32.join(shim, "node_modules/pnpm/bin/pnpm.cjs");
  const files = new Set([shim, node, shim + "\\pnpm.cmd", cli, node + "\\node.exe"]);
  const result = await windowsPnpmInvocation(
    'relative;C:\\rejected;"' + shim + '";' + node, ["test"], async file => files.has(file) ? file : undefined,
  );
  expect(result).toEqual({ command: node + "\\node.exe", args: [cli, "test"], searchPath: shim + ";" + node });
});

it("falls back to native Windows pnpm when an earlier shim has no Node", async () => {
  const { windowsPnpmInvocation } = await import("../factory/factory-launch-checks");
  const shim = "C:\\shim";
  const native = "C:\\standalone";
  const exe = native + "\\pnpm.exe";
  const files = new Set([shim, shim + "\\pnpm.cmd", shim + "\\node_modules\\corepack\\dist\\pnpm.js", native, exe]);
  const result = await windowsPnpmInvocation(shim + ";" + native, ["test"], async file => files.has(file) ? file : undefined);
  expect(result).toMatchObject({ command: exe, args: ["test"] });
});

it("cancels Windows discovery while a mapped drive lookup is pending", async () => {
  const { windowsPnpmInvocation } = await import("../factory/factory-launch-checks");
  const controller = new AbortController();
  const lookup = vi.fn(async () => {
    queueMicrotask(() => controller.abort());
    return new Promise<undefined>(() => {});
  });
  await expect(windowsPnpmInvocation("Z:\\offline;C:\\bin", ["test"], lookup, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("does not send inspection stderr into the scheduler or SQLite on failure", async () => {
  const { input, checks, open, file } = await fixture();
  checks.prepare = async () => { throw new Error("Command failed: git show\nprivate fixture stderr"); };
  const result = await open().advance(input);
  expect(result.status).toBe("blocked");
  expect(JSON.stringify(result)).not.toContain("private fixture");
  expect(await readFile(file, "utf8")).toContain("private fixture stderr");
});

it("propagates cancellation to a running check and never accepts its late success", async () => {
  const { input, open, checks } = await fixture();
  const controller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  checks.run = async (_cwd, _args, signal) => {
    signals.push(signal);
    controller.abort();
    return { exitCode: 0, stdout: "late", stderr: "" };
  };
  await expect(open().verifyRecovery({ ...input, reviewedHeadOid: input.headOid, signal: controller.signal }))
    .rejects.toThrow(/cancelled/);
  expect(signals).toEqual([controller.signal]);
});

it.each([0, 1, 3])("dismissal after %i checks prevents further commands and a Verify pass", async (after) => {
  const { input, checks, open } = await fixture();
  const { owner } = automaticFixture().ports;
  let dismissed = false;
  const ran: string[] = [];
  const prepare = checks.prepare;
  checks.prepare = async target => {
    const plan = await prepare(target);
    if (after === 0) dismissed = true;
    return plan;
  };
  checks.run = async (_cwd, args) => {
    ran.push(args[0]!);
    if (ran.length === after) dismissed = true;
    return { exitCode: 0, stdout: "Passed", stderr: "" };
  };
  const validated: (string | undefined)[] = [];
  const stages = factoryLaunchStages(owner.readSetup, {
    ...owner,
    async validate(current) {
      validated.push(current.item.run?.done.find((row) => row.stepId === "review")?.reviewId);
      if (dismissed) throw new Error("Review dismissed.");
    },
  }, open(), owner);
  expect(await stages.advance(input)).toMatchObject({ status: "blocked" });
  expect(ran).toEqual(["test", "lint", "build"].slice(0, after));
  expect(new Set(validated)).toEqual(new Set(["review-1"]));
});

it("runs selected setup once per claim, confirms the checkout after setup and never repeats it on replay", async () => {
  const { input, checks, open, file } = await fixture();
  const events: string[] = [];
  const setup = vi.fn(async () => {
    events.push("setup");
    return { PATH: "/owner/bin", JAVA_HOME: "/private-tool-home" };
  });
  checks.prepare = async () => ({
    commands: [["test"], ["lint"]], setup, environment: "ci",
    confirm: async () => { events.push("confirm"); },
  });
  checks.run = async (_cwd, args, _signal, _base, _assert, env) => {
    expect(env).toEqual({ PATH: "/owner/bin", JAVA_HOME: "/private-tool-home" });
    events.push(args[0]!);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const result = await open().advance(input);
  expect(events).toEqual(["confirm", "setup", "confirm", "test", "confirm", "lint", "confirm"]);
  expect(result.status).toBe("completed");
  expect(await open().advance({ ...input, resume: true })).toEqual(result);
  expect(setup).toHaveBeenCalledTimes(1);
  expect(await readFile(file, "utf8")).not.toContain("private-tool-home");
  checks.prepare = async () => ({ commands: [["test"], ["lint"]], confirm: async () => {} });
  expect(await open().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
  expect(setup).toHaveBeenCalledTimes(1);
});

it("never starts a command after the claim changes during environment setup", async () => {
  const { input, checks, open } = await fixture();
  let revoked = false;
  input.assertClaim = () => { if (revoked) throw new Error("revoked"); };
  checks.prepare = async () => ({
    commands: [["test"]], confirm: async () => {}, environment: "ci",
    setup: async () => { revoked = true; return { PATH: "/bin" }; },
  });
  expect(await open().advance(input)).toMatchObject({ status: "blocked" });
  expect(checks.run).not.toHaveBeenCalled();
});
