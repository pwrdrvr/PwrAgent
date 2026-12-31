import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { collectFactoryLocalItems, type FactoryLocalItemsPorts } from "../factory/factory-local-threads";
import { factoryLaunchChecks } from "../factory/factory-launch-checks";
import { localDeliveryGit } from "../factory/factory-local-delivery";
import { verificationInventory } from "../factory/factory-launch-inputs";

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

it("uses the trusted delivery ref and holds on unsigned commits or candidate-supplied signers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "factory-signed-"));
  const cwd = path.join(root, "repo");
  const git = (...args: string[]) => localDeliveryGit(cwd, args);
  try {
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
