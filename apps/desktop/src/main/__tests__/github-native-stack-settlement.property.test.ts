import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { stackDispatchBlock, type StackUnsettledReason } from "@pwragent/shared/stacks/stack-automation";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { forgetGithubForgeStacks, recordGithubForgeStack } from "../stacks/github-forge-stacks";
import { StackReader } from "../stacks/stack-reader";
import { isolateProcessGitEnvironment, runIsolatedGitSync } from "./helpers/isolated-git";

async function nativeStackFixture(diverged: boolean, layerCount = 3) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-native-stack-settlement-")));
  onTestFinished(async () => await rm(cwd, { recursive: true, force: true }));
  onTestFinished(isolateProcessGitEnvironment());
  forgetGithubForgeStacks();
  onTestFinished(forgetGithubForgeStacks);
  const git = (...args: string[]) => runIsolatedGitSync(cwd, args).trim();
  const commit = (message: string) => {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  const trunk = commit("trunk");
  const branches = Array.from({ length: layerCount }, (_, index) => `layer-${index + 1}`);
  const bases = ["main", ...branches.slice(0, -1)];
  const heads = branches.map((branch) => {
    git("checkout", "-b", branch);
    return commit(branch);
  });
  git("checkout", "main");
  const trunkTip = commit("trunk advanced independently");
  git("checkout", branches[0]!);
  const originalFirst = heads[0]!;
  if (diverged) heads[0] = commit("lower advanced since middle branched");
  const baseShas = [trunk, ...heads.slice(0, -1)];
  const prs = branches.map((branch, index): PrSummary => ({
    provider: "github.com", org: "fixture", repo: "project", number: index + 1,
    url: `https://github.com/fixture/project/pull/${index + 1}`,
    lifecycleState: "open", state: "passing", checkState: "passing", mergeState: "mergeable",
    headRefName: branch, headSha: heads[index], baseRefName: bases[index], baseSha: baseShas[index],
    linkedDirectoryPaths: [cwd], githubStack: { number: 10, position: index + 1, size: branches.length },
  }));
  const recordHeads = (memberHeads = heads) => recordGithubForgeStack({
    repository: "github.com:fixture/project", number: 10, trunk: "main",
    layers: branches.map((branch, index) => ({
      number: index + 1, branch, head: memberHeads[index], base: bases[index], open: true, merged: false,
    })),
  });
  recordHeads();
  const reader = new StackReader();
  const readLayers = async (attachments = prs) => {
    const view = await reader.read([{
      id: "fixture", source: "codex", title: "Native stack",
      linkedDirectories: [{ id: cwd, kind: "local", label: "Fixture", path: cwd }], prs: attachments,
    }], []);
    expect(view.stacks[0]?.githubStack).toBe(10);
    return view.stacks[0]!.layers;
  };
  const read = async (attachments = prs) => (await readLayers(attachments))
    .map(({ health, unsettled, heldBy }) => ({ health, unsettled, heldBy: heldBy?.number }));
  return { read, readLayers, prs, cwd, git, commit, trunkTip, originalFirst, recordHeads };
}

it("names the diverged middle layer as the blocker in a GitHub-only stack", async () => {
  const { read } = await nativeStackFixture(true);
  // GitHub can merge the bottom PR. The middle PR misses the current tip
  // of its parent, even though GitHub's individual PR checks are green.
  expect(await read()).toEqual([
    { health: "in_sync", unsettled: undefined, heldBy: undefined },
    { health: "needs_restack", unsettled: "needs restack", heldBy: undefined },
    { health: "in_sync", unsettled: undefined, heldBy: 2 },
  ]);
});

it("settles every GitHub-only layer with matching heads and linear ancestry", async () => {
  const layers = 3;
  const { read } = await nativeStackFixture(false, layers);
  const starts = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  onTestFinished(() => { starts.mockRestore(); });
  const ancestryStarts = () => starts.mock.calls.filter(([, [verb]]) => verb === "merge-base").length;
  const settled = Array.from({ length: layers }, () => ({
    health: "in_sync", unsettled: undefined, heldBy: undefined,
  }));
  expect(await read()).toEqual(settled);
  expect(ancestryStarts()).toBe(layers);
  starts.mockClear();
  expect(await read()).toEqual(settled);
  expect(ancestryStarts()).toBe(0);
});

it("keeps the first layer held until ancestry and forge status are conclusive", async () => {
  const { read, prs } = await nativeStackFixture(false);
  const first = prs[0]!;
  const cases: { changed: Partial<PrSummary>; reason: StackUnsettledReason }[] = [
    { changed: { baseSha: undefined }, reason: "settlement unknown" },
    { changed: { baseSha: "f".repeat(40) }, reason: "settlement unknown" },
    { changed: { headSha: prs[1]!.headSha }, reason: "needs push" },
    { changed: { mergeState: "unknown" }, reason: "settlement unknown" },
    { changed: { checksStillRunning: true }, reason: "CI running" },
  ];
  for (const { changed, reason } of cases) {
    const [lower, middle, top] = await read([{ ...first, ...changed }, ...prs.slice(1)]);
    expect([lower?.unsettled, middle?.heldBy, top?.heldBy], JSON.stringify(changed)).toEqual([reason, 1, 1]);
  }
  expect((await read()).map((layer) => layer.heldBy)).toEqual([undefined, undefined, undefined]);
});

it("holds CI repair while a child poll still names the previous parent tip", async () => {
  const { readLayers, prs, originalFirst } = await nativeStackFixture(true);
  const [first, middle, top] = await readLayers([
    prs[0]!, { ...prs[1]!, baseSha: originalFirst, state: "failing", checkState: "failing" }, prs[2]!,
  ]);
  expect(first?.unsettled).toBeUndefined();
  expect(stackDispatchBlock(middle!)).toMatchObject({ number: 2, reason: "stack base unverified" });
  expect(top?.heldBy?.number).toBe(2);
});

it("waits for a retargeted child to contain the current trunk tip", async () => {
  const { read, prs, git, commit, trunkTip } = await nativeStackFixture(false);
  const first = prs[0]!;
  const middle = prs[1]!;
  const top = prs[2]!;
  const retargeted = [
    { ...first, lifecycleState: "merged" },
    { ...middle, baseRefName: "main", baseSha: first.baseSha },
    top,
  ] satisfies PrSummary[];
  expect((await read(retargeted))[2]?.heldBy).toBe(2);
  git("checkout", "main");
  git("checkout", "-B", middle.headRefName!);
  const middleTip = commit("middle replayed on current trunk");
  git("checkout", "-B", top.headRefName!);
  const topTip = commit("upper replayed on middle");
  const layers = await read([
    retargeted[0]!, { ...retargeted[1]!, headSha: middleTip, baseSha: trunkTip },
    { ...top, headSha: topTip, baseSha: middleTip },
  ]);
  expect(layers.slice(1).map(({ health, heldBy }) => [health, heldBy])).toEqual([
    ["in_sync", undefined], ["in_sync", undefined],
  ]);
});

it("blocks an older polled head when GitHub's member and the tracking ref agree on a newer head", async () => {
  const { cwd, git, commit, recordHeads, read, prs } = await nativeStackFixture(false);
  git("checkout", "-b", "new-remote-tip");
  const newer = commit("newer published commit");
  git("remote", "add", "origin", path.join(cwd, "fixture-remote"));
  git("update-ref", "refs/remotes/origin/layer-1", newer);
  git("branch", "--set-upstream-to=origin/layer-1", "layer-1");
  recordHeads([newer, ...prs.slice(1).map((pr) => pr.headSha!)]);
  const [lower, middle] = await read();
  expect(lower).toMatchObject({ health: "remote_ahead", unsettled: "remote head changed" });
  expect(middle?.heldBy).toBe(1);
});

it("keeps ancestry inconclusive when a shallow boundary hides a present parent", async () => {
  const { cwd, prs, read } = await nativeStackFixture(false);
  await writeFile(path.join(cwd, ".git", "shallow"), `${prs[1]!.headSha}\n`);
  const [, middle, top] = await read();
  expect(middle).toMatchObject({ health: "base_unverified", unsettled: "stack base unverified" });
  expect(top?.heldBy).toBe(2);
});

it("does not start a promisor fetch when the base is missing in a partial clone", async () => {
  const { cwd, git, prs, read } = await nativeStackFixture(false);
  git("remote", "add", "origin", path.join(cwd, "fixture-remote"));
  git("config", "extensions.partialClone", "origin");
  git("config", "remote.origin.promisor", "true");
  const tracePath = path.join(cwd, "git-trace.json");
  vi.stubEnv("GIT_TRACE2_EVENT", tracePath);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const [lower] = await read([{ ...prs[0]!, baseSha: "f".repeat(40) }, ...prs.slice(1)]);
  expect(lower?.unsettled).toBe("settlement unknown");
  const trace = await readFile(tracePath, "utf8");
  expect(trace).toContain("merge-base");
  expect(trace).not.toMatch(/"event":"child_start"[^\n]*"fetch"/);
});
