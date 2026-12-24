import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { assertFactoryLaunchUnpublished, collectFactoryLocalItems, type FactoryLocalItemsPorts } from "../factory/factory-local-threads";

const project = "directory:/src/PwrAgnt";
const cwd = "/worktrees/expiry/PwrAgnt";
const branch = "fix/cloudflare-gateway-expiry-reconciliation";
const head = "69d4db945c5418cd1eb2eec21e45415ccc96b3d3";
const next = "b".repeat(40);
const id = "01a2a694-cdcf-7f80-879d-05bd4c1f46a7";
const merged: PrSummary = {
  provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: 5779,
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5779", headRefName: branch, headSha: head,
  linkedDirectoryPaths: [cwd], lifecycleState: "merged", state: "passing", checkState: "passing",
  mergedAt: Date.parse("2026-12-24T15:27:00Z"),
};

function fixture(prs: PrSummary[], gitBranch = branch, dirtyFiles = 0) {
  const thread = {
    id, source: "codex", title: "Token Renewal Message Mismatch", projectKey: project,
    updatedAt: merged.mergedAt, threadStatus: "idle", prs,
    linkedDirectories: [{ path: "/src/PwrAgnt", worktreePath: cwd, gitBranch, label: "PwrAgnt" }],
    gitWorkingState: {
      dirtyFiles, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 5,
      baseBranch: "main", baseAheadCommitCount: 5, baseBehindCommitCount: 2,
    },
  } as NavigationThreadSummary;
  const ports: FactoryLocalItemsPorts = {
    listThreads: () => [thread], hasActiveTurn: () => false, isLiveReviewRunning: () => false,
    iterateThreadReviews: () => [], readWorkflowRun: () => undefined,
    readWorkflowLibrary: () => ({ workflows: [], assignments: {}, snippets: [] }),
    readProjectAutopilotMode: () => "off", repositoryKey: () => "github.com/pwrdrvr/pwragent",
    projectLabel: () => "PwrAgnt", readHeadOid: () => head,
    readLaunchBase: async () => ({ baseTipCommit: next, baseAheadCommitCount: 5, baseBehindCommitCount: 2 }),
  };
  return { ports, thread, read: () => collectFactoryLocalItems(ports, [project]) };
}

it("retires #5779 after squash as 341ce4106e even on a cold detached checkout with five commits ahead", async () => {
  const { ports, read } = fixture([merged], "HEAD");
  ports.iterateThreadReviews = () => [{
    backend: "codex", threadId: id, id: "review", title: "Review", sourceKey: "test", status: "handled",
    origin: "automatic", items: [], createdAt: 1, updatedAt: 2, context: { workspacePath: cwd, headCommit: head },
  }];
  expect((await read()).map((item) => item.disposition.lane)).toEqual([]);
});

it("uses any matching merged attachment, without suppressing another checkout, repo, branch or dirty work", async () => {
  const other = { ...merged, number: 5780, url: "https://github.com/pwrdrvr/PwrAgent/pull/5780", headSha: next, headRefName: "other", mergedAt: merged.mergedAt! + 1 };
  const unrelated = [
    { ...merged, repo: "other", url: "https://github.com/pwrdrvr/other/pull/5779" }, { ...merged, linkedDirectoryPaths: ["/src/PwrAgnt"] },
    { ...merged, headSha: head.slice(0, 7) }, { ...merged, headRefName: "other" },
    { ...other, lifecycleState: "open" as const },
  ];
  for (const pr of unrelated) expect(await fixture([pr]).read()).toHaveLength(1);
  expect(await fixture([other, merged], branch, 1).read()).toHaveLength(1);
  expect(await fixture([merged, other]).read()).toHaveLength(0);
});

it.each([
  ["open", "other", next, "", 1],
  ["open", "(detached)", next, "", 1],
  ["merged", "(detached)", head, "", 0],
  ["merged", "(detached)", head, "? new-work.txt", 1],
] as const)("observes %s with live %s at %s and changes '%s' despite stale navigation", async (lifecycleState, name, oid, changes, expected) => {
  const { ports, read } = fixture([{ ...merged, lifecycleState }]);
  delete ports.readHeadOid;
  ports.git = async (path, args) => {
    expect(path).toBe(cwd);
    expect(args).toContain("status");
    return `# branch.oid ${oid}\0# branch.head ${name}\0${changes}\0`;
  };
  const items = await read();
  expect(items).toHaveLength(expected);
  if (expected) expect(items[0]?.headOid).toBe(oid);
});

it("rechecks attachments when a merge arrives during Git inspection", async () => {
  const { ports, read } = fixture([]);
  let current: PrSummary[] = [];
  const gate = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  ports.readHeadOid = () => { started.resolve(); return gate.promise; };
  const live = { ...ports, currentPullRequests: () => current };
  const pending = collectFactoryLocalItems(live, [project]);
  await started.promise;
  current = [merged];
  gate.resolve(head);
  expect(await pending).toHaveLength(0);
  expect(await read()).toHaveLength(1);
});

it("tracks external publication, closure, reopening, review, merge and subsequent commits with autopilot off", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("publish", "close", "review", "merge", "detach", "commit"), {
    minLength: 3, maxLength: 18, size: "max",
  }), async (events) => {
    const { ports, thread, read } = fixture([]);
    let published = false;
    let landed = false;
    let revised = false;
    ports.readHeadOid = () => revised ? next : head;
    for (const event of events) {
      if (event === "publish" && !landed) published = true;
      if (event === "close") published = false;
      if (event === "merge" && published) { published = false; landed = true; }
      if (event === "detach") thread.linkedDirectories[0]!.gitBranch = "HEAD";
      if (event === "commit" && landed) revised = true;
      thread.prs = [{ ...merged, lifecycleState: landed ? "merged" : published ? "open" : "closed",
        mergedAt: landed ? merged.mergedAt : undefined, reviewState: event === "review" ? "ready_for_review" : undefined }];
      expect((await read()).length, event).toBe(published || (landed && !revised) ? 0 : 1);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("reads HEAD once per unique worktree for a batch of attached threads", async () => {
  const { ports, thread, read } = fixture([merged]);
  const readHead = vi.fn(() => head);
  ports.readHeadOid = readHead;
  for (const count of [8, 16, 32]) {
    const threads = Array.from({ length: count }, (_, i) => ({
      ...thread, id: String(i), prs: [{ ...merged, linkedDirectoryPaths: undefined }],
      linkedDirectories: [{ ...thread.linkedDirectories[0]!, worktreePath: cwd + Math.floor(i / 2) }],
    }));
    ports.listThreads = () => threads;
    readHead.mockClear();
    const items = await read();
    expect(readHead).toHaveBeenCalledTimes(count / 2);
    expect(items).toHaveLength(0);
  }
});


it("refuses automatic launch or publication replay if #5779 merged after discovery", async () => {
  const { read } = fixture([]);
  const [item] = await read();
  const repository = "github.com/pwrdrvr/pwragent";
  expect(() => assertFactoryLaunchUnpublished(item!, repository, [], false)).not.toThrow();
  for (const replay of [true, false]) {
    expect(() => assertFactoryLaunchUnpublished(item!, repository, [merged], replay)).toThrow(/publication changed/);
  }
});
