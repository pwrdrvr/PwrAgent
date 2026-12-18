import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { deriveLocalPrePrPlan, disposeLocalThread, resolveEffectiveProjectWorkflow, withProjectOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import { createGitDefaultBranchPolicyReader } from "../factory/factory-autopilot-runtime";
import { readFactoryDeliveryRemote } from "../factory/factory-branch-evidence";
import { readFactoryProjectsBatch } from "../factory/factory-projects-batch";
import { landFactoryLocalDelivery, localDeliveryGit, readFactoryLocalBaseRef, readLocalDeliveryGitSummary, type FactoryLocalLandingInput } from "../factory/factory-local-delivery";
import { openFactoryLocalPullRequest } from "../factory/factory-local-threads";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<FactoryLocalLandingInput> {
  const projectPath = await mkdtemp(path.join(tmpdir(), "pwr-factory-local-"));
  const cwd = `${projectPath}-branch`;
  roots.push(projectPath, cwd);
  await localDeliveryGit(projectPath, ["init", "--initial-branch=trunk"]);
  await localDeliveryGit(projectPath, ["config", "user.email", "fixture@example.invalid"]);
  await localDeliveryGit(projectPath, ["config", "user.name", "Factory fixture"]);
  await writeFile(path.join(projectPath, ".gitattributes"), "example.txt text eol=lf\n");
  await writeFile(path.join(projectPath, "example.txt"), "base\n");
  await localDeliveryGit(projectPath, ["add", ".gitattributes", "example.txt"]);
  await localDeliveryGit(projectPath, ["commit", "-m", "Base"]);
  const baseOid = await localDeliveryGit(projectPath, ["rev-parse", "HEAD"]);
  await localDeliveryGit(projectPath, ["worktree", "add", "-b", "feature", cwd]);
  await writeFile(path.join(cwd, "example.txt"), "change\n");
  await localDeliveryGit(cwd, ["commit", "-am", "Change"]);
  const headOid = await localDeliveryGit(cwd, ["rev-parse", "HEAD"]);
  return { cwd, projectPath, baseRef: "refs/heads/trunk", baseOid, headOid, method: "squash", title: "Deliver change" };
}

it.each([64, 128, 256])("bounds local base discovery with %i sibling branches", async (siblingCount) => {
  const base = "refs/heads/main";
  let returnedRows = 0;
  const git = vi.fn(async (_cwd: string, args: string[]) => {
    if (args[0] === "show-ref" && args.at(-1) === base) return "";
    if (args[0] === "for-each-ref") {
      returnedRows += siblingCount + 1;
      return [base, ...Array.from({ length: siblingCount }, (_, index) => `refs/heads/topic-${index}`)].join("\n");
    }
    throw new Error("Unexpected Git command");
  });
  expect(await readFactoryLocalBaseRef(git, "/fixture")).toBe(base);
  expect({ processes: git.mock.calls.length, returnedRows }).toEqual({ processes: 1, returnedRows: 0 });
});

it.each(["squash", "fast_forward"] as const)("lands locally with %s and keeps the primary checkout clean", async (method) => {
  const input = await fixture();
  expect(await readFactoryLocalBaseRef(localDeliveryGit, input.projectPath)).toBe(input.baseRef);
  const commit = await landFactoryLocalDelivery(localDeliveryGit, { ...input, method });
  expect(await localDeliveryGit(input.projectPath, ["rev-parse", "HEAD"])).toBe(commit);
  expect(await localDeliveryGit(input.projectPath, ["rev-parse", "HEAD^"])).toBe(input.baseOid);
  expect(commit === input.headOid).toBe(method === "fast_forward");
  expect(await localDeliveryGit(input.projectPath, ["status", "--porcelain"])).toBe("");
  expect(await readFile(path.join(input.projectPath, "example.txt"), "utf8")).toBe("change\n");
});

it.each([
  ["worktree dirty", false, false, "Factory worktree has uncommitted changes"],
  ["target checkout dirty", true, false, "target checkout has uncommitted changes"],
  ["base moved", true, true, "local base moved"],
  ["head moved", false, true, "worktree head moved"],
] as const)("refuses local landing when %s", async (_name, target, commit, reason) => {
  const input = await fixture();
  const changed = target ? input.projectPath : input.cwd;
  if (commit) await localDeliveryGit(changed, ["commit", "--allow-empty", "-m", "Concurrent work"]);
  else await writeFile(path.join(changed, "untracked.txt"), "operator work\n");
  const baseBefore = await localDeliveryGit(input.projectPath, ["rev-parse", "HEAD"]);
  await expect(landFactoryLocalDelivery(localDeliveryGit, input)).rejects.toThrow(reason);
  expect(await localDeliveryGit(input.projectPath, ["rev-parse", "HEAD"])).toBe(baseBefore);
  expect(await readFile(path.join(input.projectPath, "example.txt"), "utf8")).toBe("base\n");
});

it("refuses a base move between the initial proof read and the prepared update", async () => {
  const input = await fixture();
  const racingGit: typeof localDeliveryGit = async (cwd, args, options) => {
    if (args[0] === "commit-tree") await localDeliveryGit(input.projectPath, ["commit", "--allow-empty", "-m", "Other delivery"]);
    return await localDeliveryGit(cwd, args, options);
  };
  await expect(landFactoryLocalDelivery(racingGit, input)).rejects.toThrow(/cannot lock ref|is at .* but expected/i);
  expect(await readFile(path.join(input.projectPath, "example.txt"), "utf8")).toBe("base\n");
});

it("switches a tracked checkout to PR delivery after adding a GitHub remote", async () => {
  const { projectPath } = await fixture();
  const projectKey = `directory:${projectPath}`;
  const library = withProjectOpenPrAuthority({ workflows: [], snippets: [], assignments: {} }, projectKey, "auto_draft");
  const request = { projects: [{ projectKey }], refresh: true };
  const forge = vi.fn(async () => ({
    projectKey, repository: { host: "github.com" as const, owner: "example", name: "fixture" },
    authority: { source: "local_owner_github" as const, observedAt: 1 },
    inventory: "observed" as const, truncated: false, pullRequests: [],
  }));
  const read = async () => {
    const remote = await readFactoryDeliveryRemote(projectPath);
    return remote ? await forge() : { localOnly: true as const };
  };
  expect(await readFactoryProjectsBatch(request, read)).toEqual([{ projectKey, ok: true, localOnly: true }]);
  expect(forge).not.toHaveBeenCalled();
  expect(resolveEffectiveProjectWorkflow(projectKey, library, undefined, true).prMode).toBe("local");
  await localDeliveryGit(projectPath, ["remote", "add", "publish", "https://github.com/example/fixture.git"]);
  expect(await readFactoryProjectsBatch(request, read)).toEqual([{ projectKey, ok: true, projection: await forge.mock.results[0]?.value }]);
  expect(forge).toHaveBeenCalledTimes(1);
  expect(resolveEffectiveProjectWorkflow(projectKey, library).steps.find((step) => step.kind === "open_pr")).toMatchObject({ gate: "auto", draft: true });
});

it("reads the selected delivery remote's default tip and fails closed without that remote's HEAD", async () => {
  const { projectPath, baseOid, headOid } = await fixture();
  await mkdir(path.join(projectPath, ".pwragent"));
  await writeFile(path.join(projectPath, ".pwragent", "FACTORY.md"), "---\nworkflow:\n  steps:\n    - id: open_pr\n      kind: open_pr\n      gate: ask\n---\n");
  await localDeliveryGit(projectPath, ["add", ".pwragent/FACTORY.md"]);
  await localDeliveryGit(projectPath, ["commit", "-m", "Require approval on publishing repository"]);
  const policyHead = await localDeliveryGit(projectPath, ["rev-parse", "HEAD"]);
  await localDeliveryGit(projectPath, ["update-ref", "refs/remotes/publish/trunk", policyHead]);
  await localDeliveryGit(projectPath, ["update-ref", "refs/remotes/origin/main", headOid]);
  await localDeliveryGit(projectPath, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  const reader = createGitDefaultBranchPolicyReader();
  expect((await reader.readDefaultBranchPolicy(projectPath, { remote: "publish" })).policy.source.commitOid).toMatch(/^0+$/);
  await localDeliveryGit(projectPath, ["symbolic-ref", "refs/remotes/publish/HEAD", "refs/remotes/publish/trunk"]);
  const { policy } = await reader.readDefaultBranchPolicy(projectPath, { remote: "publish" });
  expect(policy.source).toMatchObject({ commitOid: policyHead, ref: "refs/remotes/publish/trunk", found: true });
  expect(policy.workflow?.steps.find((step) => step.kind === "open_pr")?.gate).toBe("ask");
  expect((await reader.readDefaultBranchPolicy(projectPath, { remote: "origin" })).policy.source.commitOid).toBe(headOid);
  expect(policyHead).not.toBe(baseOid);
});

it("refreshes the base used by publication policy even with a custom fetch mapping", async () => {
  const { projectPath, cwd, baseOid } = await fixture();
  const remoteBase = "refs/remotes/publish/trunk";
  await localDeliveryGit(cwd, ["remote", "add", "publish", projectPath]);
  await localDeliveryGit(cwd, ["config", "remote.publish.fetch", "+refs/heads/*:refs/remotes/publish/custom/*"]);
  await localDeliveryGit(cwd, ["update-ref", remoteBase, baseOid]);
  await localDeliveryGit(projectPath, ["commit", "--allow-empty", "-m", "Update delivery base"]);
  const latestBase = await localDeliveryGit(projectPath, ["rev-parse", "HEAD"]);
  const requestGithub = vi.fn().mockResolvedValue({ number: 9 });
  const git: typeof localDeliveryGit = async (directory, args, options) => {
    if (args[0] === "push") throw new Error("Publication should still require authorization");
    return await localDeliveryGit(directory, args, options);
  };
  await expect(openFactoryLocalPullRequest({
    git, requestGithub, attachPullRequest: vi.fn(),
    resolveWorktree: async () => ({ cwd, remoteName: "publish", origin: { host: "github.com", owner: "example", repo: "fixture" },
      title: "Fixture", baseBranch: "trunk", badges: [], rebaseRequired: false }),
    authorize: async () => {
      expect(await localDeliveryGit(cwd, ["rev-parse", "--verify", remoteBase])).toBe(latestBase);
      throw new Error("Factory grant revoked");
    },
  }, { projectKey: `directory:${projectPath}`, backend: "codex", threadId: "t-1" })).rejects.toThrow("Factory grant revoked");
  expect(requestGithub).not.toHaveBeenCalled();
});

it("blocks Commit on the base checkout and selects Rebase recovery for a conflicted worktree", async () => {
  const { projectPath, cwd, baseRef, baseOid } = await fixture();
  const { steps } = resolveEffectiveProjectWorkflow("directory:/fixture", { workflows: [], snippets: [], assignments: {} }, undefined, true);
  async function disposition(checkout: string, headOid: string) {
    const git = { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
      ...await readLocalDeliveryGitSummary(localDeliveryGit, checkout, baseRef, headOid) };
    const { plan } = deriveLocalPrePrPlan({ headOid, git, agentRunning: false, review: { status: "none", open: 0, rounds: 0 } }, steps);
    return { git, result: disposeLocalThread({ plan, headOid, autopilotMode: "semi_auto", agentRunning: false }) };
  }
  await writeFile(path.join(projectPath, "example.txt"), "concurrent trunk change\n");
  const dirty = await disposition(projectPath, baseOid);
  expect(dirty.result).toMatchObject({ auto: false, nextStep: { status: "blocked", step: { kind: "commit" } } });
  await localDeliveryGit(projectPath, ["commit", "-am", "Diverge trunk"]);
  await expect(localDeliveryGit(cwd, ["rebase", baseRef])).rejects.toThrow();
  const conflict = await disposition(cwd, await localDeliveryGit(cwd, ["rev-parse", "HEAD"]));
  expect(conflict.git).toMatchObject({ rebaseInProgress: true, conflictedFiles: ["example.txt"] });
  expect(conflict.result).toMatchObject({ auto: false, nextStep: { status: "blocked", step: { kind: "rebase" } } });
});
