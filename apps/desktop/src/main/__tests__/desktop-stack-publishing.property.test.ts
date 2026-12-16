import fc from "fast-check";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { buildThreadIdentityKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { StackLayer, StackSummary } from "@pwragent/shared/stacks/stack-status";
import { StackGit } from "@pwragent/owner-core/stacks/engine/git";
import { initializeDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { ForgeReadError } from "../pr-status/forge-tool-contract";
import { stackGitRunner } from "../stacks/stack-engine-ports";

const { publishStackLayer } = vi.hoisted(() => ({ publishStackLayer: vi.fn() }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    stackThreadActive: () => false,
    isThreadLocked: async () => false,
    publishStackLayer,
  }),
}));
vi.mock("../settings/desktop-settings-singleton", async (importOriginal) => ({
  ...await importOriginal<typeof import("../settings/desktop-settings-singleton")>(),
  getDesktopSettingsService: () => ({ isForgeEnabled: () => true }),
}));

afterEach(() => { vi.restoreAllMocks(); });

const firstChildHead = "a".repeat(40);
const secondChildHead = "b".repeat(40);

it("blocks a GitHub-rebased layer before approval until the checkout contains that revision", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pwragent-stack-approval-"));
  onTestFinished(async () => await rm(cwd, { recursive: true, force: true }));
  const git = new StackGit(stackGitRunner, cwd);
  await git.output(["init", "-b", "main"]);
  await git.output(["config", "user.email", "fixture@example.invalid"]);
  await git.output(["config", "user.name", "Fixture"]);
  await git.output(["config", "commit.gpgSign", "false"]);
  await git.output(["commit", "--allow-empty", "-m", "trunk"]);
  const trunk = (await git.tip("main"))!;
  await git.output(["switch", "-c", "lower"]);
  await git.output(["commit", "--allow-empty", "-m", "lower layer"]);
  const lower = (await git.tip("lower"))!;
  await git.output(["switch", "-c", "upper"]);
  await writeFile(join(cwd, "upper.txt"), "upper layer\n");
  await git.output(["add", "upper.txt"]);
  await git.output(["commit", "-m", "upper layer"]);
  const oldHead = (await git.tip("upper"))!;
  await git.output(["switch", "main"]);
  await git.output(["commit", "--allow-empty", "-m", "squash lower layer"]);
  await git.output(["switch", "-c", "github-rebase"]);
  await git.output(["cherry-pick", oldHead]);
  const newHead = (await git.tip("github-rebase"))!;
  await git.output(["update-ref", "refs/remotes/origin/upper", newHead]);
  await git.output(["remote", "add", "origin", "https://github.com/fixture/stack.git"]);
  const catalog = JSON.stringify({ schemaVersion: 1, repository: "github.com:fixture/stack", stacks: [{
    trunk: { branch: "main", head: trunk },
    branches: [
      { branch: "lower", head: lower, base: trunk, pullRequest: { number: 1, merged: true } },
      { branch: "upper", head: oldHead, base: lower, pullRequest: { number: 2 } },
    ],
  }] });
  await writeFile(join(cwd, ".git", "gh-stack"), catalog);

  resetAppServerServiceForTests();
  const service = initializeDesktopAppServerService();
  const pr: PrSummary = {
    number: 2, provider: "github.com", org: "fixture", repo: "stack", state: "passing", lifecycleState: "open",
    url: "https://github.com/fixture/stack/pull/2", headRefName: "upper", baseRefName: "main", headSha: newHead,
  };
  service["forgePrToolScope"] = async () => ({ remotes: [], attached: [pr], branch: "upper", directories: [cwd], privateRoots: [] });
  const args = { number: 2, expectedHeadSha: newHead };
  const context = { backend: "codex", threadId: "upper-thread", transport: "mcp" } as const;
  const prepare = () => service.prepareForgePrToolForAgent("publish_stack_layer", args, context);

  expect(await git.ancestor(newHead, oldHead)).toBe(false);
  await expect(prepare()).rejects.toMatchObject({ code: "stale_plan", message: "Remote head contains work outside the local replay" });
  expect(await git.tip("upper")).toBe(oldHead);
  await git.output(["branch", "-f", "upper", newHead]);
  await expect(prepare()).resolves.toMatchObject({ args });
});

it("admits a GitLab tracked layer to the same approval preflight as GitHub", async () => {
  resetAppServerServiceForTests();
  const service = initializeDesktopAppServerService();
  const pr: PrSummary = {
    number: 2, provider: "gitlab.com", org: "fixture/subgroup", repo: "stack", state: "passing", lifecycleState: "open",
    url: "https://gitlab.com/fixture/subgroup/stack/-/merge_requests/2", headRefName: "upper", baseRefName: "lower", headSha: firstChildHead,
  };
  service["forgePrToolScope"] = async () => ({ remotes: [], attached: [pr], branch: "upper", directories: ["/fixture"], privateRoots: [] });
  vi.spyOn(service["stackOperations"], "verifyPublishHead").mockResolvedValue(undefined);
  vi.spyOn(service["getPrFetcher"]().gitlab, "readApi").mockResolvedValue({
    iid: 2, state: "opened", source_project_id: 7, target_project_id: 7, source_branch: "upper", target_branch: "lower", sha: firstChildHead,
  });
  const context = { backend: "codex", threadId: "upper-thread", transport: "mcp" } as const;
  await expect(service.prepareForgePrToolForAgent("publish_stack_layer", { number: 2 }, context))
    .resolves.toMatchObject({ args: { number: 2, expectedHeadSha: firstChildHead }, repository: { provider: "gitlab" } });
});

function startPublishPolling(failure: Error, requestApproval = false, provider: "github" | "gitlab" = "github") {
  resetAppServerServiceForTests();
  const service = initializeDesktopAppServerService();
  service["ownerNavigationActive"] = true;
  service["backgroundPrPollingEnabled"] = true;
  publishStackLayer.mockReset().mockImplementation(async (_args, _context, onApprovalDelivered?: () => void) => {
    if (requestApproval) onApprovalDelivered?.();
    throw failure;
  });

  const host = `${provider}.com`;
  const route = provider === "gitlab" ? "-/merge_requests" : "pull";
  const url = (number: number) => `https://${host}/fixture/stack/${route}/${number}`;
  const upperPr: PrSummary = {
    number: 2, provider: host, org: "fixture", repo: "stack", state: "passing",
    url: url(2), lifecycleState: "open",
    headRefName: "upper", baseRefName: "lower",
  };
  const upper: StackLayer = {
    branch: "upper", parent: "lower", health: "needs_restack", unsettled: "needs restack",
    role: "layer", thread: { key: buildThreadIdentityKey("codex", "upper-thread"), title: "Upper layer" },
    pullRequest: { number: 2, lifecycleState: "open" },
  };
  const stack: StackSummary = {
    key: "fixture-stack", name: "Stack", repository: `${host}:fixture/stack`, inferred: false, trunk: "main",
    layers: [
      { branch: "lower", parent: "main", health: "in_sync", role: "unbound", pullRequest: { number: 1, lifecycleState: "open" } },
      upper,
    ],
  };

  let fetchedAt = 0;
  return async (parentHead: number, childHead = firstChildHead, localHead?: string, merged = false) => {
    const parent: PrSummary = {
      ...upperPr, number: 1, url: url(1), lifecycleState: merged ? "merged" : "open",
      headRefName: "lower", baseRefName: "main", headSha: parentHead.toString(16).padStart(40, "0"),
    };
    const child = { ...upperPr, headSha: childHead };
    upper.localHead = localHead;
    if (merged) stack.layers[0]!.pullRequest!.lifecycleState = "merged";
    service["rememberPrStatuses"]([parent, child], ++fetchedAt, "background-poll");
    await service["advanceStackFromObservation"](child, stack, upper);
  };
}

it("schedules an owned GitLab layer through the same publisher when the lower MR merges", async () => {
  const observe = startPublishPolling(new Error("Stop after observing publish admission"), false, "gitlab");
  await observe(1, firstChildHead, undefined, true);
  expect(publishStackLayer).toHaveBeenCalledExactlyOnceWith({
    number: 2, expectedHeadSha: firstChildHead,
    repository: { provider: "gitlab", host: "gitlab.com", owner: "fixture", repo: "stack" },
  }, expect.objectContaining({ backend: "codex", threadId: "upper-thread", transport: "mcp" }), expect.any(Function));
});

async function checkParentObservations(parentHeads: readonly number[]): Promise<void> {
  const observe = startPublishPolling(new Error("Transient publish failure"));
  let previousHead: number | undefined;
  let expectedAttempts = 0;
  for (const head of parentHeads) {
    await observe(head);

    // During the cooldown, only a changed parent head allows another try.
    if (head !== previousHead) expectedAttempts += 1;
    expect(publishStackLayer).toHaveBeenCalledTimes(expectedAttempts);
    expect(publishStackLayer).toHaveBeenLastCalledWith(
      expect.objectContaining({ number: 2, expectedHeadSha: firstChildHead }),
      expect.objectContaining({ backend: "codex", threadId: "upper-thread" }),
      expect.any(Function),
    );
    previousHead = head;
  }
}

it("retries a failed upper-layer publish when the parent head changes during cooldown", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  await checkParentObservations([1, 1, 2, 2]);
});

it("throttles repeated parent heads while retrying on each newly observed head", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 2, maxLength: 12 }),
    checkParentObservations), { numRuns: 25 });
});

async function checkApprovalObservations(delays: readonly number[], failure: Error) {
  let now = 10_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const observe = startPublishPolling(failure, true);

  await observe(1);
  for (const delay of delays) {
    now += delay;
    await observe(1);
    // A background approval is only requested once for unchanged evidence.
    expect(publishStackLayer).toHaveBeenCalledTimes(1);
  }

  await observe(2);
  expect(publishStackLayer).toHaveBeenCalledTimes(2);
}

it("does not ask again after an approved background publish fails", async () => {
  await checkApprovalObservations([0, 30_000, ...Array<number>(14).fill(180_000)],
    new Error("Remote head contains work outside the local replay"));
});

it("does not ask again after a background approval times out", async () => {
  await checkApprovalObservations([180_000], new DOMException("Approval timed out", "TimeoutError"));
});

async function checkLocalHeadObservations(localHeads: readonly number[]) {
  const observe = startPublishPolling(new DOMException("Approval timed out", "TimeoutError"), true);
  let previousHead: number | undefined;
  let expectedAttempts = 0;
  for (const head of localHeads) {
    await observe(1, firstChildHead, head.toString(16).padStart(40, "0"));
    if (head !== previousHead) expectedAttempts += 1;
    expect(publishStackLayer).toHaveBeenCalledTimes(expectedAttempts);
    previousHead = head;
  }
}

it("asks for a new local layer tip after an earlier approval timed out", async () => {
  await checkLocalHeadObservations([1, 1, 2, 2]);
});

it("distinguishes local tip updates from redelivered observations", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 16 }), (commits) => {
    let head = 1;
    return checkLocalHeadObservations([head, ...commits.map((commit) => commit ? ++head : head)]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("requests at most one approval across redeliveries of an unchanged observation", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.integer({ min: 0, max: 300_000 }), { minLength: 2, maxLength: 16 }),
    (delays) => checkApprovalObservations(delays, new Error("Publish failed after approval")),
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("continues to retry failures before an approval was requested", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const observe = startPublishPolling(new Error("Transient preflight failure"));
  await observe(1);
  clock.mockReturnValue(40_001);
  await observe(1);
  expect(publishStackLayer).toHaveBeenCalledTimes(2);
});

async function checkDeclinedObservations(observations: readonly { parentHead: number; childHead: string }[]) {
  const observe = startPublishPolling(new ForgeReadError("declined", "Operator declined stack publishing"));
  let previousChildHead: string | undefined;
  let expectedAttempts = 0;
  for (const { parentHead, childHead } of observations) {
    await observe(parentHead, childHead);

    // A decline suppresses further requests for this child head.
    if (childHead !== previousChildHead) expectedAttempts += 1;
    expect(publishStackLayer).toHaveBeenCalledTimes(expectedAttempts);
    expect(publishStackLayer).toHaveBeenLastCalledWith(
      expect.objectContaining({ number: 2, expectedHeadSha: childHead }),
      expect.objectContaining({ backend: "codex", threadId: "upper-thread" }),
      expect.any(Function),
    );
    previousChildHead = childHead;
  }
}

it("keeps a decline after the parent moves and allows a request for a new child head", async () => {
  await checkDeclinedObservations([
    { parentHead: 1, childHead: firstChildHead },
    { parentHead: 2, childHead: firstChildHead },
    { parentHead: 2, childHead: secondChildHead },
  ]);
});

it("keys declined publish requests to the child head across parent and child updates", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    parentHead: fc.integer({ min: 1, max: 4 }),
    childHead: fc.constantFrom(firstChildHead, secondChildHead),
  }), { minLength: 2, maxLength: 12 }), checkDeclinedObservations), { numRuns: 25 });
});
