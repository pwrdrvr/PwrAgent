import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { StackEngine, type GitRunner } from "../index";
import { isAsciiValidGitRefFormat, StackGit } from "../git";
import { StackCoordinator } from "../../stack-coordinator";
import { commit, git, memoryStore, repository, runner, withRepo, withStack } from "./fixture.test-support";

test("appending an existing upper branch replays only its commits and preserves the tracked layers", () => withStack(async ({ cwd, engine, initial, base, bottom, top }) => {
  await git(cwd, "switch", "-qc", "upper", "main");
  const oldUpper = await commit(cwd, "upper.txt", "upper\n");
  const stack = structuredClone(initial.stacks[0]!);
  stack.branches.push({ branch: "upper", head: oldUpper, base, pullRequest: { number: 3 } });
  const operation = { kind: "adopt", repository, stack, extend: "bottom", from: "upper" } as const;
  const stale = structuredClone(stack);
  stale.branches[0]!.head = top;
  await expect(engine.plan({ ...operation, stack: stale })).rejects.toThrow("tracked stack changed");
  const plan = await engine.plan(operation);
  expect(plan.moves.map(({ branch }) => branch)).toEqual(["upper"]);
  await engine.apply(plan, "append-upper", 1);
  expect(await git(cwd, "rev-parse", "bottom", "top")).toBe(`${bottom}\n${top}`);
  expect(await git(cwd, "log", "--format=%s", "top..upper")).toBe("upper.txt");
}));

test("a routed conflict records the verified rewritten parent and replays only descendant commits", () => withRepo(async (cwd, base) => {
  await git(cwd, "switch", "-qc", "parent");
  const oldParent = await commit(cwd, "base.txt", "old parent\n");
  await git(cwd, "switch", "-qc", "layer");
  const oldLayer = await commit(cwd, "base.txt", "layer edit\n");
  await git(cwd, "switch", "-qc", "leaf");
  const oldLeaf = await commit(cwd, "leaf.txt", "leaf edit\n");
  await git(cwd, "switch", "-qc", "replacement", base);
  const rewritten = await commit(cwd, "base.txt", "rewritten parent\n");
  await git(cwd, "update-ref", "refs/heads/parent", rewritten, oldParent);
  const commonDir = join(cwd, ".git");
  const store = memoryStore({ schemaVersion: 1, repository, stacks: [{
    trunk: { branch: "main", head: base },
    branches: [{ branch: "parent", head: oldParent, base }, { branch: "layer", head: oldLayer, base: oldParent },
      { branch: "leaf", head: oldLeaf, base: oldLayer }],
  }] });
  const engine = new StackEngine(runner, store, cwd, commonDir);
  const actor = { backend: "codex" as const, threadId: "lead" };
  const owner = { backend: "codex" as const, threadId: "owner", title: "Layer owner", branch: "layer",
    active: false, locked: false, remote: false };
  let routed = 0;
  let finishApply!: (result: { error?: unknown }) => void;
  const applied = new Promise<{ error?: unknown }>((resolve) => { finishApply = resolve; });
  const coordinator = new StackCoordinator({
    newId: () => "resolved-conflict", now: () => 1, plan: (operation) => engine.plan(operation),
    participants: async (moves) => moves.some(({ branch }) => branch === owner.branch) ? [owner] : [],
    hold: () => () => undefined, subscribe: () => () => undefined, exclusive: (work) => work(),
    requestWork: async (_sender, _owner, prompt) => {
      expect(prompt).toContain(rewritten);
      routed++;
    },
    apply: async (plan, id, when, hooks) => {
      try {
        const receipt = await engine.apply(plan, id, when, hooks);
        finishApply({});
        return receipt;
      } catch (error) {
        finishApply({ error });
        throw error;
      }
    },
    undo: () => { throw new Error("Unexpected undo"); }, receipt: () => { throw new Error("Unexpected receipt"); },
  });
  const operation = { kind: "restack" as const, root: "parent" };
  const { planId } = await coordinator.plan(actor, operation);
  coordinator.apply(actor, planId);
  await expect.poll(() => coordinator.status(actor, planId).issue?.code).toBe("forecast_conflict");
  await git(cwd, "update-ref", "refs/heads/parent", base, rewritten);
  await expect(coordinator.routeConflict(actor, planId)).rejects.toMatchObject({ code: "stale_plan" });
  expect(routed).toBe(0);
  await git(cwd, "update-ref", "refs/heads/parent", rewritten, base);
  await coordinator.routeConflict(actor, planId);
  expect(routed).toBe(1);
  await git(cwd, "switch", "-q", "layer");
  const conflict = await runner.run(cwd, ["rebase", "--onto", rewritten, oldParent]);
  expect(conflict.exitCode).toBe(1);
  await writeFile(join(cwd, "base.txt"), "resolved layer edit\n");
  await git(cwd, "add", "base.txt");
  await git(cwd, "-c", "core.editor=true", "rebase", "--continue");
  const resolved = await git(cwd, "rev-parse", "layer");
  expect((await runner.run(cwd, ["merge-base", "--is-ancestor", oldParent, resolved])).exitCode).toBe(1);
  await expect(engine.plan(operation)).rejects.toThrow("recorded base");
  await coordinator.continue(owner, planId);
  // Windows Git can outlast the polling budget. Wait for the real engine,
  // then check that the coordinator publishes its terminal state.
  expect(await applied).toEqual({});
  await expect.poll(() => coordinator.status(actor, planId).status).toBe("done");
  expect((await store.read(commonDir)).catalog.stacks[0]?.branches[1]).toMatchObject({ base: rewritten, head: resolved });
  expect(await git(cwd, "merge-base", "layer", "leaf")).toBe(resolved);
  expect(await git(cwd, "log", "--format=%s", "layer..leaf")).toBe("leaf.txt");
}));

describe("stack ref transaction", () => {
  test("EOF after prepare releases every lock without publishing any ref", () => withStack(async ({ cwd, commonDir, store, bottom, top }) => {
    await commit(cwd, "trunk.txt", "advance\n");
    const fault: GitRunner = {
      async run(directory, args, opts) {
        if (args[0] !== "update-ref" || !opts?.stdin) return runner.run(directory, args, opts);
        const prepared = await runner.run(directory, args, { stdin: opts.stdin.replace(/commit\n$/, "") });
        expect(prepared.stdout).toContain("prepare: ok");
        throw new Error("injected exit after prepare");
      },
    };
    const engine = new StackEngine(fault, store, cwd, commonDir);
    const plan = await engine.plan({ kind: "restack", root: "bottom" });
    expect(plan.moves).toHaveLength(2);
    await expect(engine.apply(plan, "fault", 1)).rejects.toThrow("injected exit");
    expect(await git(cwd, "rev-parse", "bottom", "top")).toBe(`${bottom}\n${top}`);
    expect(await git(cwd, "for-each-ref", "refs/pwragent/undo/")).toBe("");
  }));

  test("a concurrent branch move aborts the whole transaction", () => withStack(async ({ cwd, engine, bottom, top, base }) => {
    await commit(cwd, "trunk.txt", "advance\n");
    const plan = await engine.plan({ kind: "restack", root: "bottom" });
    await expect(engine.apply(plan, "race", 1, {
      beforeTransaction: async () => { await git(cwd, "update-ref", "refs/heads/top", base, top); },
    })).rejects.toThrow();
    expect(await git(cwd, "rev-parse", "bottom", "top")).toBe(`${bottom}\n${base}`);
    expect(await git(cwd, "for-each-ref", "refs/pwragent/undo/")).toBe("");
  }));

  test("linked worktrees follow moved refs and retain unrelated staged and unstaged work", () => withStack(async ({ cwd, engine, top }) => {
    await commit(cwd, "trunk.txt", "advance\n");
    const linked = join(cwd, "linked");
    await git(cwd, "worktree", "add", "-q", linked, "top");
    await writeFile(join(linked, "top.txt"), "staged local change\n");
    await git(linked, "add", "top.txt");
    await writeFile(join(linked, "top.txt"), "unstaged local change\n");
    const before = await git(linked, "status", "--porcelain");
    const plan = await engine.plan({ kind: "restack", root: "bottom" });
    expect(plan.blocked).toEqual([]);
    await engine.apply(plan, "worktree", 1);
    expect(await readFile(join(linked, "trunk.txt"), "utf8")).toBe("advance\n");
    expect(await git(linked, "status", "--porcelain")).toBe(before);
    expect(await git(linked, "show", ":top.txt")).toBe("staged local change");
    expect(await readFile(join(linked, "top.txt"), "utf8")).toBe("unstaged local change\n");
    await engine.undo("worktree");
    expect(await git(linked, "rev-parse", "HEAD")).toBe(top);
    expect(await git(linked, "status", "--porcelain")).toBe(before);
  }));

  test("overlap blocks before any checkout or ref change", () => withStack(async ({ cwd, engine, top }) => {
    await commit(cwd, "trunk.txt", "advance\n");
    await git(cwd, "switch", "-q", "top");
    await writeFile(join(cwd, "trunk.txt"), "untracked work");
    const plan = await engine.plan({ kind: "restack", root: "bottom" });
    expect(plan.blocked).toEqual([{ path: expect.any(String), files: ["trunk.txt"] }]);
    await expect(engine.apply(plan, "overlap", 1)).rejects.toThrow("trunk.txt");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(top);
  }));
});

test("gh-stack #586: the integrated boundary excludes the squash from replay", () => withRepo(async (cwd, old) => {
  await git(cwd, "switch", "-qc", "parent");
  await commit(cwd, "parent.txt", "one\n");
  const parent = await commit(cwd, "parent.txt", "two\n");
  await git(cwd, "switch", "-qc", "child");
  await commit(cwd, "child.txt", "child\n");
  await git(cwd, "switch", "-q", "main");
  await git(cwd, "merge", "--squash", "parent");
  await git(cwd, "commit", "-qm", "squash parent");
  const integrated = await commit(cwd, "integration.txt", "integrated\n");
  await git(cwd, "rebase", "--onto", "main", parent, "child");
  const child = await git(cwd, "rev-parse", "child");
  await git(cwd, "switch", "-q", "main");
  const trunk = await commit(cwd, "parent.txt", "three\n");
  await git(cwd, "switch", "-q", "child");
  // The naive stale-boundary rebase tries to reapply the squash itself.
  const naive = await runner.run(cwd, ["rebase", "--onto", "main", old, "child"]);
  expect(naive.exitCode).not.toBe(0);
  expect(await git(cwd, "show", "-s", "--format=%s", "REBASE_HEAD")).toBe("squash parent");
  await git(cwd, "rebase", "--abort");
  const store = memoryStore({
    schemaVersion: 1, repository,
    stacks: [{ trunk: { branch: "main", head: integrated }, branches: [{ branch: "child", head: child, base: integrated }] }],
  });
  const engine = new StackEngine(runner, store, cwd, join(cwd, ".git"));
  const plan = await engine.plan({ kind: "restack", root: "child" });
  expect(plan.steps[0].proof).toEqual({ preserved: 1, dropped: [] });
  await engine.apply(plan, "squash-boundary", 1);
  expect(await git(cwd, "log", "--format=%s", `${trunk}..child`)).toBe("child.txt");
  expect(await git(cwd, "show", "child:parent.txt")).toBe("three");
}));

test("a patch newly present upstream is accounted for in the proof", () => withRepo(async (cwd, base) => {
  await git(cwd, "switch", "-qc", "layer");
  const tip = await commit(cwd, "same.txt", "same\n");
  await git(cwd, "switch", "-q", "main");
  await commit(cwd, "trunk.txt", "trunk\n");
  await git(cwd, "cherry-pick", tip);
  const upstream = await git(cwd, "rev-parse", "HEAD");
  const store = memoryStore({
    schemaVersion: 1, repository,
    stacks: [{ trunk: { branch: "main", head: base }, branches: [{ branch: "layer", head: tip, base }] }],
  });
  const engine = new StackEngine(runner, store, cwd, join(cwd, ".git"));
  const plan = await engine.plan({ kind: "restack", root: "layer" });
  expect(plan.steps[0].proof).toEqual({ preserved: 0, dropped: [{ commit: tip, id: expect.any(String) }] });
  await engine.apply(plan, "upstream-patch", 1);
  expect(await git(cwd, "diff", upstream, "layer")).toBe("");
}));

test("StackGit.checkRefFormat matches git check-ref-format and skips subprocesses for ASCII refs", () => withRepo(async (cwd) => {
  const calls: string[][] = [];
  const tracked: GitRunner = {
    run: (dir, args, opts) => {
      calls.push(args);
      return runner.run(dir, args, opts);
    },
  };
  const stackGit = new StackGit(tracked, cwd);
  const refs = [
    "refs/heads/main",
    "refs/heads/feature/a-1_b.c",
    "refs/heads/@",
    "refs/heads/a..b",
    "refs/heads/.hidden",
    "refs/heads/foo.lock",
    "refs/heads/foo/bar/",
    "refs/heads/foo@{0}",
    "refs/heads/a~1",
    "refs/heads/a^2",
    "refs/heads/a:b",
    "refs/heads/a?b",
    "refs/heads/a*b",
    "refs/heads/a[b",
    "refs/heads/a\\b",
    "refs/heads/a b",
    "bare-without-slash",
    "@",
  ];
  for (const ref of refs) {
    const expected = (await runner.run(cwd, ["check-ref-format", ref])).exitCode === 0;
    expect(isAsciiValidGitRefFormat(ref), ref).toBe(expected);
    if (expected) {
      await expect(stackGit.checkRefFormat(ref)).resolves.toBeUndefined();
    } else {
      await expect(stackGit.checkRefFormat(ref)).rejects.toThrow(/Invalid Git ref format/);
    }
  }
  expect(calls.filter(args => args[0] === "check-ref-format")).toHaveLength(0);
  expect(isAsciiValidGitRefFormat("refs/heads/café")).toBeUndefined();
  await expect(stackGit.checkRefFormat("refs/heads/café")).resolves.toBeUndefined();
  expect(calls.filter(args => args[0] === "check-ref-format")).toEqual([["check-ref-format", "refs/heads/café"]]);
}));

test("StackGit.tips filters for-each-ref prefix matches, verifies missing refs, and throws on broken refs", () => withRepo(async (cwd, base) => {
  await git(cwd, "switch", "-qc", "feature/a/sub");
  const sub = await commit(cwd, "sub.txt", "sub\n");
  await git(cwd, "switch", "-q", "main");
  const calls: string[][] = [];
  const stackGit = new StackGit({
    run: (dir, args, opts) => {
      calls.push(args);
      return runner.run(dir, args, opts);
    },
  }, cwd);

  // All-present fast path uses a single for-each-ref subprocess.
  const present = await stackGit.tips(["main", "feature/a/sub", "main"]);
  expect(present).toEqual({ main: base, "feature/a/sub": sub });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[0]).toBe("for-each-ref");

  // Querying the parent prefix "feature/a" causes for-each-ref to emit refs/heads/feature/a/sub;
  // tips() must ignore the nested ref and return null for the absent parent prefix.
  const withPrefix = await stackGit.tips(["main", "feature/a", "missing"]);
  expect(withPrefix).toEqual({ main: base, "feature/a": null, missing: null });

  // Corrupt and dangling symbolic refs must throw just like StackGit.tip().
  await writeFile(join(cwd, ".git", "refs", "heads", "corrupt"), "not-a-valid-oid\n");
  await expect(stackGit.tip("corrupt")).rejects.toThrow();
  await expect(stackGit.tips(["main", "corrupt"])).rejects.toThrow();
  await writeFile(join(cwd, ".git", "refs", "heads", "dangling"), "ref: refs/heads/does-not-exist\n");
  await expect(stackGit.tip("dangling")).rejects.toThrow();
  await expect(stackGit.tips(["main", "dangling"])).rejects.toThrow("Cannot read refs/heads/dangling");
}));

test("StackGit.dirtyOverlap reports worktree-changed error when HEAD switches to an unborn branch", () => withRepo(async (cwd, base) => {
  await git(cwd, "switch", "-qc", "layer");
  const tip = await commit(cwd, "layer.txt", "layer\n");
  await git(cwd, "switch", "--orphan", "unborn");
  const stackGit = new StackGit(runner, cwd);
  await expect(stackGit.dirtyOverlap([{ branch: "layer", path: cwd, old: base, next: tip }]))
    .rejects.toThrow(`Stack worktree is missing or changed: ${cwd}`);
}));
