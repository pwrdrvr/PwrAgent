import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { collectFactoryLocalItems, type FactoryLocalItemsPorts } from "../factory/factory-local-threads";
import { factoryLaunchChecks } from "../factory/factory-launch-checks";
import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import { factoryLaunchFailure } from "../factory/factory-launch-failure";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { localDeliveryGit } from "../factory/factory-local-delivery";
import { verificationInventory } from "../factory/factory-launch-inputs";
import { createFactoryLaunchVerify, runFactoryChecks } from "../factory/factory-launch-verify";
import { refreshFactoryLaunchBase } from "../factory-launch-git";
import { origin } from "./helpers/factory-publish-fixture";

it("bounds verification inventory to test and configuration candidates", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "factory-inventory-"));
  try {
    await localDeliveryGit(cwd, ["init", "--initial-branch=main"]);
    const paths = [
      ".dependency-cruiser.cjs", ".oxlintrc.json", "oxlint.typed.json", "package.json", "pnpm-workspace.yaml",
      "pnpm-lock.yaml", ".npmrc", ".pnpmfile.cjs", ".yarnrc.yml", ".env.local", "VITEST.CONFIG.TS",
      "vitest.workspace.mts", "tsconfig.test.json", "scripts/build.js", "a.test.ts", "b.spec.ts",
    ].map(name => "nested/" + name);
    await mkdir(path.join(cwd, "nested", "scripts"), { recursive: true });
    await Promise.all([...paths, "main.ts", "README.md"].map(name => writeFile(path.join(cwd, name), "")));
    await localDeliveryGit(cwd, ["add", "-f", "."]);
    await localDeliveryGit(cwd, ["update-index", "--assume-unchanged", "nested/scripts/build.js"]);
    const inventory = await verificationInventory(cwd);
    expect(inventory.sort()).toEqual(paths.map(name => (name.includes("/scripts/") ? "h " : "H ") + name).sort());
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function signedFixture(withTest = false) {
  const root = await mkdtemp(path.join(tmpdir(), "factory-signed-"));
  const cwd = path.join(root, "repo");
  const git = (...args: string[]) => localDeliveryGit(cwd, args);
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(cwd);
  const key = path.join(root, "fixture-key");
  const trusted = path.join(root, "trusted");
  await promisify(execFile)("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { cwd });
  await writeFile(trusted, "fixture@example.invalid " + await readFile(key + ".pub", "utf8"));
  await git("init", "--initial-branch=main");
  await git("config", "user.name", "Factory fixture");
  await git("config", "user.email", "fixture@example.invalid");
  await git("config", "gpg.format", "ssh");
  await git("config", "gpg.ssh.program", "ssh-keygen");
  await git("config", "user.signingKey", key);
  await git("config", "gpg.ssh.allowedSignersFile", trusted);
  const scripts = { test: "node check.js", lint: "node check.js", typecheck: "node check.js", "lint:boundaries": "node check.js", build: "node check.js" };
  await writeFile(path.join(cwd, "package.json"), JSON.stringify({ scripts }));
  await writeFile(path.join(cwd, "check.js"), "console.log('check passed')");
  if (withTest) await writeFile(path.join(cwd, "change.test.ts"), "test()");
  await git("add", ".");
  await git("commit", "-S", "-m", "Base");
  const baseOid = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", baseOid);
  await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await git("switch", "-c", "feature");
  await writeFile(path.join(cwd, "change.ts"), "export const value = 1;");
  await git("add", "change.ts");
  await git("commit", "-S", "-m", "Signed change");
  const headOid = await git("rev-parse", "HEAD");
  const target = { worktreePath: cwd, baseBranch: "main", branch: "feature", headOid, baseOid };
  return { root, target, cwd, git, trusted, headOid, baseOid };
}

it("holds an ignored manifest edit made during authorization even when status stays clean", async () => {
  const { target, cwd, git } = await signedFixture();
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const authorize = async () => {
    await git("update-index", "--assume-unchanged", "package.json");
    await writeFile(path.join(cwd, "package.json"), "{}");
    expect(await git("status", "--porcelain")).toBe("");
  };
  await expect(runFactoryChecks({ ...target, authorize }, { ...factoryLaunchChecks, run }, () => {}))
    .rejects.toThrow("configuration");
  expect(run).not.toHaveBeenCalled();
});

it.each([".npmrc", "nested/vitest.config.ts"])("rechecks ignored configuration after authorizing receipt replay (%s)", async file => {
  const { root, target, cwd, headOid } = await signedFixture();
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const open = () => createFactoryLaunchVerify({ evidenceDir: path.join(root, "proof"), checks: { ...factoryLaunchChecks, run } });
  const input = { ...target, policyKey: "policy", projectKey: "directory:" + cwd, claimId: "verify", reviewedHeadOid: headOid };
  await open().verifyRecovery({ ...input, authorize: async () => {} });
  await mkdir(path.join(cwd, "nested"));
  await writeFile(path.join(cwd, ".git", "info", "exclude"), file + "\n");
  let calls = 0;
  await expect(open().verifyRecovery({
    ...input, resume: true,
    async authorize() {
      if (++calls === 2) await writeFile(path.join(cwd, file), "local");
    },
  })).rejects.toThrow("configuration");
  expect(run).toHaveBeenCalledTimes(5);
});

it("holds an ignored Vitest config created during authorization outside dependencies", async () => {
  const { cwd, target } = await signedFixture();
  await writeFile(path.join(cwd, ".git", "info", "exclude"), "node_modules/\nvitest.config.ts\n");
  await mkdir(path.join(cwd, "app/node_modules/lib"), { recursive: true });
  await writeFile(path.join(cwd, "app/node_modules/lib/package.json"), "{}");
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const authorize = vi.fn(() => writeFile(path.join(cwd, "vitest.config.ts"), "local"));
  await expect(runFactoryChecks({ ...target, authorize }, { ...factoryLaunchChecks, run }, () => {}))
    .rejects.toThrow(/configuration/);
  expect(authorize).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
});

it.each(["prepare", "authorize"])("refuses a skipped selected test at %s", async phase => {
  const { cwd, git, target } = await signedFixture(true);
  expect((await factoryLaunchChecks.inspect(target))[0]).toEqual(["test", "change.test.ts"]);
  const hide = async () => {
    await git("update-index", phase === "prepare" ? "--assume-unchanged" : "--skip-worktree", "change.test.ts");
    await writeFile(path.join(cwd, "change.test.ts"), "edited");
    expect(await git("status", "--porcelain")).toBe("");
  };
  if (phase === "prepare") await hide();
  const authorize = vi.fn(async () => { if (phase === "authorize") await hide(); });
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  await expect(runFactoryChecks({ ...target, authorize }, { ...factoryLaunchChecks, run }, () => {}))
    .rejects.toThrow(/skips/);
  expect(authorize).toHaveBeenCalledTimes(phase === "prepare" ? 0 : 1);
  expect(run).not.toHaveBeenCalled();
});

// Construct signed sibling history without switching the topic checkout.
// Intercept the rewrite. Only the history case models its completed ref
// transaction, using a signed commit and the real branch reflog.
async function refreshFixture(file: string, reverted: boolean) {
  const { cwd, git, baseOid, headOid, target } = await signedFixture();
  let parent = baseOid;
  if (reverted) {
    const pick = await git("commit-tree", "-S", "HEAD^{tree}", "-p", baseOid, "-m", "Picked");
    parent = await git("commit-tree", "-S", baseOid + "^{tree}", "-p", pick, "-m", "Reverted");
    await writeFile(path.join(cwd, "second.ts"), "second");
    await git("add", "second.ts");
    await git("commit", "-S", "-m", "Second");
    target.headOid = await git("rev-parse", "HEAD");
  }
  await git("read-tree", baseOid);
  await writeFile(path.join(cwd, file), "upstream");
  await git("add", "-f", file);
  target.baseOid = await git("commit-tree", "-S", await git("write-tree"), "-p", parent, "-m", "New input");
  await git("read-tree", "HEAD");
  await rm(path.join(cwd, file));
  await git("update-ref", "refs/remotes/origin/main", target.baseOid);
  if (reverted) expect(await git("cherry", target.baseOid, "HEAD")).toBe("- " + headOid + "\n+ " + target.headOid);
  const writes: string[][] = [];
  const refresh = (reserve: () => Promise<void>) => refreshFactoryLaunchBase({
    ...target, remote: "origin", origin, authorize: async () => {},
  }, async (_, args) => {
    if (args[0] === "remote") return "https://github.com/test/demo.git";
    if (args[0] === "fetch") return "";
    if (args[0] === "ls-remote") return target.baseOid + "\trefs/heads/main";
    if (args.includes("rebase")) {
      writes.push(args);
      if (!reverted) throw new Error("intercepted");
      await writeFile(path.join(cwd, file), "upstream");
      await git("add", file);
      const next = await git("commit-tree", "-S", await git("write-tree"), "-p", target.baseOid, "-m", "Replayed");
      const ref = "refs/heads/feature";
      await git("update-ref", "-m", "rebase (finish): " + ref + " onto " + target.baseOid, ref, next, target.headOid);
      return "";
    }
    return git(...args);
  }, reserve);
  return { cwd, refresh, writes, git, target };
}

it.each(["trust", "tool"])("offers an explicit recheck after repairing owner %s at the same head", async cause => {
  const { trusted, target, cwd, git } = await signedFixture();
  const keys = await readFile(trusted);
  if (cause === "trust") await writeFile(trusted, "");
  else await git("config", "gpg.ssh.program", path.join(cwd, "missing-verifier"));
  const board = automaticFixture("ask");
  Object.assign(board.checkout, { worktreePath: cwd, branch: target.branch, headOid: target.headOid });
  board.git.baseTipCommit = target.baseOid;
  const complete = board.ports.owner.advance;
  const run = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  const verify = createFactoryLaunchVerify({ evidenceDir: path.dirname(cwd), checks: { ...factoryLaunchChecks, run } });
  board.ports.owner.advance = input => input.step.kind === "verify" ? verify.advance(input) : complete(input);
  const scheduler = createFactoryAutomaticScheduler(board.ports);
  scheduler.request();
  await scheduler.drain();
  expect(run).not.toHaveBeenCalled();
  const failure = factoryLaunchFailure(board.item())!;
  expect(failure.reason).toContain("trusted, valid signature");
  expect(failure.operatorAction).toContain("Retry Verify");
  const retry = factoryVerifyRecovery(board.item())!.retry!;
  await writeFile(trusted, keys);
  await git("config", "gpg.ssh.program", "ssh-keygen");
  await scheduler.approve({ ...board.identity, projectKey: board.projectKey, ...retry, approval: retry.verifyRetry });
  await scheduler.drain();
  expect(run).toHaveBeenCalled();
  expect(board.item().run?.failed).toBeUndefined();
  expect(board.item().headOid).toBe(target.headOid);
  scheduler.dispose();
});

it.each(["upstream configuration", "ignored configuration", "unsigned commit"])(
  "reports the repair and requires valid inputs before Verify runs (%s)", async cause => {
    const { cwd, target, git } = cause === "upstream configuration"
      ? await refreshFixture(".npmrc", false) : await signedFixture();
    if (cause === "ignored configuration") {
      await writeFile(path.join(cwd, ".git", "info", "exclude"), ".npmrc\n");
      await writeFile(path.join(cwd, ".npmrc"), "local");
    } else if (cause === "unsigned commit") {
      await git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Unsigned");
      target.headOid = await git("rev-parse", "HEAD");
    }
    const board = automaticFixture();
    board.checkout.worktreePath = cwd;
    board.checkout.branch = target.branch;
    board.checkout.headOid = target.headOid;
    board.git.baseTipCommit = target.baseOid;
    const run = vi.fn();
    const verify = createFactoryLaunchVerify({ evidenceDir: path.dirname(cwd), checks: { ...factoryLaunchChecks, run } });
    const complete = board.ports.owner.advance;
    board.ports.owner.advance = input => input.step.kind === "verify" ? verify.advance(input) : complete(input);
    const notice = vi.fn();
    board.ports.notifyFailure = notice;
    const scheduler = createFactoryAutomaticScheduler(board.ports);
    scheduler.request();
    await scheduler.drain();
    scheduler.dispose();
    expect(board.errors).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledOnce();
    const failure = factoryLaunchFailure(board.item())!;
    const detail = notice.mock.calls[0]![0].detail;
    expect(failure.reason).toContain("See verification");
    expect(detail).not.toContain("See verification");
    expect(detail).toContain(failure.operatorAction);
    if (cause === "ignored configuration") {
      expect(failure.operatorAction).toContain("Restore the trusted manifest and move ignored verification configuration outside the checkout.");
      expect(failure.operatorAction).toContain(`Retry Verify at ${target.headOid.slice(0, 10)}`);
    } else if (cause === "upstream configuration") {
      expect(detail).not.toContain("Retry Verify");
      expect(failure.operatorAction).toContain("reassess the new range");
      expect(detail).toContain("lacks the trusted base's verification configuration");
      expect(failure.operatorAction).toContain("signed rebase");
    } else {
      expect(failure.operatorAction).toContain("Sign any unsigned commits");
      expect(detail).toContain("trusted, valid signature");
      expect(factoryVerifyRecovery(board.item())?.retry).toBeDefined();
      await expect(factoryLaunchChecks.inspect(target)).rejects.toThrow("signature");
    }
  },
);

it("preserves an ignored file added upstream even when created during reservation", async () => {
  const { cwd, refresh, writes } = await refreshFixture(".npmrc", false);
  await writeFile(path.join(cwd, ".git", "info", "exclude"), ".npmrc\n");
  const file = path.join(cwd, ".npmrc");
  await expect(refresh(() => writeFile(file, "owner"))).rejects.toThrow(/ignored/);
  expect(writes).toEqual([]);
  expect(await readFile(file, "utf8")).toBe("owner");
});

it("reapplies a reverted upstream pick alongside a second topic commit", async () => {
  const { refresh, writes, git } = await refreshFixture("pnpm-lock.yaml", true);
  const result = await refresh(async () => {});
  expect(writes).toEqual([expect.arrayContaining(["--reapply-cherry-picks", "--gpg-sign"])]);
  expect(result.headOid).toBe(await git("rev-parse", "HEAD"));
});

it("uses the trusted delivery ref and holds on unsigned commits or candidate-supplied signers", async () => {
  const { target, cwd, git, trusted, headOid, baseOid } = await signedFixture();
  // An editor merge base can claim there is no work. Only the delivery
  // ref actually determines what will be published.
  const projectKey = "directory:" + cwd;
  const thread: NavigationThreadSummary = {
    id: "work", source: "codex", projectKey, title: "Fixture", titleSource: "explicit", threadStatus: "idle", updatedAt: 1,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "dir", path: cwd, worktreePath: cwd, gitBranch: "feature", label: "Fixture", kind: "worktree" }],
    gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0, baseBranch: "other",
      baseTipCommit: headOid, baseAheadCommitCount: 0, baseBehindCommitCount: 0 },
  };
  const ports: FactoryLocalItemsPorts = {
    listThreads: () => [thread], hasActiveTurn: () => false, isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [], readWorkflowRun: () => undefined, readDeliveryBaseBranch: () => "main",
    readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [projectKey]: { workflowId: "pr-late" } } }),
    readProjectAutopilotMode: () => "semi_auto", projectLabel: () => "Fixture",
  };
  const items = await collectFactoryLocalItems(ports, [projectKey]);
  expect(items[0]?.git).toMatchObject({ baseTipCommit: baseOid, baseAheadCommitCount: 1, baseBehindCommitCount: 0 });
  expect(items[0]?.disposition.nextStep?.step.id).toBe("investigate");
  expect(await factoryLaunchChecks.inspect(target)).toEqual([["test"], ["lint"], ["typecheck"], ["lint:boundaries"], ["build"]]);
  const moved = await git("commit-tree", "HEAD^{tree}", "-p", baseOid, "-m", "New base", "-S");
  await git("update-ref", "refs/remotes/origin/main", moved, baseOid);
  await expect(factoryLaunchChecks.inspect(target)).rejects.toThrow("base changed");
  expect(await git("rev-parse", "HEAD")).toBe(headOid);
  await git("update-ref", "refs/remotes/origin/main", baseOid, moved);
  // Simulate an external squash and branch deletion while the cached
  // directory still says feature. The merged tip is absent from main.
  thread.prs = [{
    provider: "github.com", org: "example", repo: "fixture", number: 1,
    url: "https://github.com/example/fixture/pull/1", headRefName: "feature",
    state: "passing", lifecycleState: "merged", headSha: headOid, linkedDirectoryPaths: [cwd],
  }];
  await git("switch", "--detach", headOid);
  await git("branch", "-D", "feature");
  expect(await collectFactoryLocalItems(ports, [projectKey])).toEqual([]);
  await writeFile(path.join(cwd, "new.ts"), "export const followUp = 1;");
  expect(await collectFactoryLocalItems(ports, [projectKey])).toMatchObject([{ detached: true, git: { dirtyFiles: 1 } }]);
  await rm(path.join(cwd, "new.ts"));
  await git("switch", "-c", "feature");
  await git("config", "gpg.ssh.allowedSignersFile", path.join(cwd, "check.js"));
  await expect(factoryLaunchChecks.inspect(target)).rejects.toThrow("outside");
  await git("config", "gpg.ssh.allowedSignersFile", trusted);
  await git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Unsigned change");
  await expect(factoryLaunchChecks.inspect({ ...target, headOid: await git("rev-parse", "HEAD") })).rejects.toThrow("signature");
});
