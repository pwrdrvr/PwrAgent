import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";

const heads = ["a".repeat(40), "b".repeat(40)];
const base = "c".repeat(40);
const advancedBase = "d".repeat(40);
const scope = { projectKey: "directory:/example", repository: "Aster" };
const selection = { repositoryId: "R_aster", number: 1 };
const prKey = buildPullRequestStatusKey({ provider: "github.com", org: "example", repo: scope.repository, number: selection.number });

function fixture() {
  let head = 0;
  let target = base;
  let repositoryId = selection.repositoryId;
  let repositoryCreatedAt = 1;
  let onPage = true;
  let rollup = "SUCCESS";
  let conclusion = "SUCCESS";
  let now = 100_000;
  let canonical: { pr: Partial<PrSummary>; fetchedAt: number } | undefined;
  const github = vi.fn(async (_repo: unknown, request: { body?: unknown }) => {
    const row = {
      number: selection.number, state: "OPEN", headRepository: { id: repositoryId },
      headRefOid: heads[head], baseRefOid: base, baseRef: { target: { oid: target } },
      commits: { nodes: [{ commit: { oid: heads[head],
        statusCheckRollup: { state: rollup, contexts: { pageInfo: { hasNextPage: false },
          nodes: [{ name: "build", status: "COMPLETED", conclusion }],
        } },
        checkSuites: { nodes: [], pageInfo: { hasNextPage: false } },
      } }] },
    };
    const body = request.body as { variables: { number?: number } };
    return { data: { repository: {
      id: repositoryId, nameWithOwner: "example/Aster", createdAt: new Date(repositoryCreatedAt).toISOString(),
      pullRequests: {
        nodes: onPage ? [row] : Array.from({ length: 25 }, (_, index) => ({ ...row, number: index + 2 })),
        pageInfo: { hasNextPage: !onPage },
      },
      ...(body.variables.number ? { selected: {
        ...row, additions: 1, deletions: 0, changedFiles: 1,
        files: { nodes: [{ path: `head-${head}.ts`, additions: 1, deletions: 0 }], pageInfo: { hasNextPage: false } },
      } } : {}),
    } } };
  });
  const ports = {
    github, forgeCache: new FactoryForgeCache(), now: () => now, readReview: () => undefined, prImportPolicy: () => "all" as const,
    cachedStatuses: (keys: readonly string[]) => new Map(keys.includes(prKey) ? [[prKey, canonical]] : []),
    resolveProject: async () => ({ path: "/example", origin: { host: "github.com", owner: "example", repo: "Aster" } }),
  };
  return {
    github,
    invalidate: () => ports.forgeCache.invalidatePullRequest({ host: "github.com", owner: "example", repo: scope.repository }, selection.number),
    read: (action: "list" | "select" | "refresh" | "refreshDetail") => collectFactoryProject({
      ...scope,
      ...(action === "select" || action === "refreshDetail" ? { selection: { ...selection, repositoryId, requiredChecks: ["build"] } } : {}),
      refresh: action === "refresh" || action === "refreshDetail",
    }, ports),
    advance: () => { now += 60_000; return now; },
    push: () => { head = 1 - head; return head; },
    observeStatus: (revision: number, lifecycleState: PrSummary["lifecycleState"] = "open", checkState: PrSummary["checkState"] = "failing") => {
      canonical = { pr: { headSha: heads[revision], baseSha: base, checkState, lifecycleState }, fetchedAt: now };
    },
    advanceTarget: () => { target = advancedBase; },
    setChecks: (state: string, build: string) => { rollup = state; conclusion = build; },
    replaceRepository: () => { repositoryId = "R_replacement"; repositoryCreatedAt = now; },
    moveOffPage: () => { onPage = false; },
  };
}

type Action = "list" | "select" | "refresh" | "refreshDetail" | "push" | "rerun" | "skipBuild";
type Build = "passing" | "rerunning" | "skipped";

async function replay(actions: readonly Action[]) {
  const app = fixture();
  let inventory: { head: number; at: number; build: Build } | undefined;
  let detail: (NonNullable<typeof inventory> & { superseded: boolean }) | undefined;
  let providerHead = 0;
  let build: Build = "passing";
  let lists = 0;
  let details = 0;
  for (const action of actions) {
    const at = app.advance();
    if (action === "push") {
      providerHead = app.push();
      continue;
    }
    if (action === "rerun" || action === "skipBuild") {
      build = action === "rerun" ? "rerunning" : "skipped";
      app.setChecks(build === "rerunning" ? "PENDING" : "SUCCESS", "SKIPPED");
      continue;
    }
    const selects = action === "select" || action === "refreshDetail";
    const needsDetail = selects && (action === "refreshDetail" || !detail || inventory?.head !== detail.head);
    if (!inventory || action === "refresh" || needsDetail) {
      lists++;
      inventory = { head: providerHead, at, build };
      if (detail?.head === providerHead && (detail.build === "rerunning") !== (build === "rerunning")) detail.superseded = true;
    }
    if (needsDetail) {
      details++;
      detail = { head: providerHead, at, build, superseded: false };
    }
    const page = await app.read(action);
    expect(app.github.mock.calls).toHaveLength(lists);
    expect(app.github.mock.calls.filter(([, request]) => (request.body as { variables: { number?: number } }).variables.number))
      .toHaveLength(details);
    expect(page.authority.observedAt).toBe(inventory.at);
    if (selects && detail) {
      expect(page.selected).toMatchObject({
        kind: "observed", observedAt: detail.at,
        evidence: {
          revision: { headOid: heads[detail.head] },
          ci: inventory.build === "rerunning" ? "pending" : detail.superseded || detail.build === "skipped" ? "inconclusive" : "passed",
        },
        change: { files: [{ path: `head-${detail.head}.ts` }] },
      });
    }
  }
}

it("keeps the original observation time across refocus and reselection", () =>
  replay(["list", "select", "select", "list", "refresh", "refreshDetail"]));

it("looks up files again after a board refresh observes a new head", () =>
  replay(["list", "select", "push", "refresh", "select", "select"]));

it("accepts a force-push back to an earlier head on a cache miss", () =>
  replay(["list", "refreshDetail", "push", "refresh", "push", "select", "list"]));

it("matches the registry and hides old files while a selected refresh lags behind it", async () => {
  const app = fixture();
  await app.read("select");
  app.advance();
  app.observeStatus(1);
  app.advance();
  expect((await app.read("list")).pullRequests[0]).toMatchObject({
    revision: { headOid: heads[1] }, activity: { checks: "failed" },
  });
  expect((await app.read("select")).selected).toEqual({ kind: "revision_changed" });
  expect((await app.read("select")).selected).toEqual({ kind: "revision_changed" });
  expect(app.github).toHaveBeenCalledTimes(2);
  app.push();
  expect((await app.read("refreshDetail")).selected).toMatchObject({ change: { files: [{ path: "head-1.ts" }] } });
  app.observeStatus(1, "merged");
  expect(await app.read("list")).toMatchObject({ pullRequests: [], terminalPullRequestNumbers: [1] });
  expect(app.github).toHaveBeenCalledTimes(3);
  app.moveOffPage();
  const offPage = await app.read("refresh");
  expect(offPage).toMatchObject({ terminalPullRequestNumbers: [1], truncated: true });
  expect(offPage.pullRequests.map(({ number }) => number)).not.toContain(1);
});

it("keeps the live target when a newer poll sampled the recorded GitHub base", async () => {
  const app = fixture();
  app.advanceTarget();
  await app.read("select");
  app.advance();
  app.observeStatus(0, "open", "passing");
  const page = await app.read("select");
  expect(page.pullRequests[0]?.revision?.baseOid).toBe(advancedBase);
  expect(page.selected).toMatchObject({ kind: "observed", evidence: {
    revision: { baseOid: advancedBase }, receipts: expect.arrayContaining([
      expect.objectContaining({ source: "owner_pr_status", status: "stale_base" }),
    ]),
  } });
  expect(app.github).toHaveBeenCalledOnce();
});

it("prefers fresh head and CI observations over an older pending poll", async () => {
  const app = fixture();
  app.observeStatus(0, "open", "pending");
  await app.read("list");
  app.advance();
  expect((await app.read("refreshDetail")).selected).toMatchObject({ evidence: { ci: "passed" } });
  app.push();
  app.advance();
  const page = await app.read("refreshDetail");
  expect(page.pullRequests[0]).toMatchObject({ revision: { headOid: heads[1] }, activity: { checks: "passed" } });
  expect(page.selected).toMatchObject({ evidence: { revision: { headOid: heads[1] }, ci: "passed" } });
});

it("keeps required receipts invalidated once a same-head rerun is observed", async () => {
  const app = fixture();
  expect((await app.read("select")).selected).toMatchObject({ evidence: { ci: "passed" } });
  app.setChecks("PENDING", "SKIPPED");
  await app.read("refresh");
  app.setChecks("SUCCESS", "SKIPPED");
  await app.read("refresh");
  expect((await app.read("select")).selected).toMatchObject({ evidence: { ci: "inconclusive" } });
  expect(app.github).toHaveBeenCalledTimes(3);
  expect((await app.read("refreshDetail")).selected).toMatchObject({ evidence: { ci: "inconclusive" } });
  expect(app.github).toHaveBeenCalledTimes(4);
});

it("does not attach an old merge to a repository recreated at the same slug", async () => {
  const app = fixture();
  await app.read("list");
  app.observeStatus(0, "merged");
  app.advance();
  app.replaceRepository();
  const page = await app.read("refresh");
  expect(page.repository.id).toBe("R_replacement");
  expect(page.pullRequests).toMatchObject([{ number: 1, lifecycle: "open" }]);
  expect((await app.read("select")).selected).toMatchObject({ evidence: { pullRequest: { lifecycle: "open" } } });
});

it("coalesces two cold opens and preserves the observation when refresh fails", async () => {
  const app = fixture();
  const [first, second] = await Promise.all([app.read("list"), app.read("list")]);
  expect(first).toEqual(second);
  expect(app.github).toHaveBeenCalledOnce();
  app.github.mockRejectedValueOnce(new Error("GitHub unavailable"));
  await expect(app.read("refresh")).rejects.toThrow("GitHub unavailable");
  expect(await app.read("list")).toEqual(first);
  expect(app.github).toHaveBeenCalledTimes(2);
});

it("keeps a newer inventory when an older selected read finishes last", async () => {
  const app = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const request = app.github.getMockImplementation()!;
  app.github.mockImplementationOnce(async (...args) => {
    const response = await request(...args);
    started.resolve();
    await release.promise;
    return response;
  });
  const slow = app.read("select");
  await started.promise;
  app.push();
  const refreshed = await app.read("refresh").finally(() => release.resolve());
  const previous = await slow;
  expect(previous.pullRequests).toEqual(refreshed.pullRequests);
  expect(previous.selected).toEqual({ kind: "revision_changed" });
  expect((await app.read("select")).selected).toMatchObject({ change: { files: [{ path: "head-1.ts" }] } });
});

it("withdraws check contexts when a selected response sampled before a rerun finishes last", async () => {
  const app = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const request = app.github.getMockImplementation()!;
  app.github.mockImplementationOnce(async (...args) => {
    const response = await request(...args);
    started.resolve();
    await release.promise;
    return response;
  });
  const slow = app.read("select");
  await started.promise;
  try {
    app.setChecks("PENDING", "SKIPPED");
    await app.read("refresh");
    app.setChecks("SUCCESS", "SKIPPED");
    await app.read("refresh");
  } finally {
    release.resolve();
  }
  expect((await slow).selected).toMatchObject({ evidence: { ci: "inconclusive" } });
  expect((await app.read("select")).selected).toMatchObject({ evidence: { ci: "inconclusive" } });
  expect(app.github).toHaveBeenCalledTimes(3);
});

it("matches the cache model across reads, refreshes and pushes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<Action>("list", "select", "refresh", "refreshDetail", "push", "rerun", "skipBuild"), {
      minLength: 1, maxLength: 24, size: "max",
    }),
    (actions) => replay(["list", "list", ...actions]),
  ), { numRuns: 5 });
});

it.each([8, 16, 32])("keeps provider requests flat across %s warm refocus and reselect pairs", async (pairs) => {
  const app = fixture();
  await app.read("list");
  await app.read("select");
  for (let i = 0; i < pairs; i++) {
    await app.read("list");
    await app.read("select");
  }
  expect(app.github.mock.calls).toHaveLength(2);
});

it("a pre-mutation response cannot repopulate or evict the refreshed PR cache", async () => {
  const app = fixture();
  await app.read("select");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = app.github.getMockImplementation()!;
  app.github.mockImplementationOnce(async (...args) => {
    const old = await fetch(...args);
    entered.resolve();
    await resume.promise;
    return old;
  });
  const before = app.read("refreshDetail");
  await entered.promise;
  app.invalidate();
  app.push();
  const after = await app.read("select");
  resume.resolve();
  await expect(before).rejects.toThrow("invalidated");
  expect(after.pullRequests[0]?.revision?.headOid).toBe(heads[1]);
  expect((await app.read("select")).pullRequests).toEqual(after.pullRequests);
  expect(app.github).toHaveBeenCalledTimes(3);
});
