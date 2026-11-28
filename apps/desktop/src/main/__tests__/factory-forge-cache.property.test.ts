import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";

const heads = ["a".repeat(40), "b".repeat(40)];
const base = "c".repeat(40);
const scope = { projectKey: "directory:/example", repository: "Aster" };
const selection = { repositoryId: "R_aster", number: 1 };

function fixture() {
  let head = 0;
  let now = 100_000;
  let canonical: { pr: Partial<PrSummary>; fetchedAt: number } | undefined;
  const github = vi.fn(async (_repo: unknown, request: { body?: unknown }) => {
    const row = {
      number: selection.number, state: "OPEN", headRepository: { id: selection.repositoryId },
      headRefOid: heads[head], baseRef: { target: { oid: base } },
    };
    const body = request.body as { variables: { number?: number } };
    return { data: { repository: {
      id: selection.repositoryId, nameWithOwner: "example/Aster",
      pullRequests: { nodes: [row], pageInfo: { hasNextPage: false } },
      ...(body.variables.number ? { selected: {
        ...row, additions: 1, deletions: 0, changedFiles: 1,
        files: { nodes: [{ path: `head-${head}.ts`, additions: 1, deletions: 0 }], pageInfo: { hasNextPage: false } },
      } } : {}),
    } } };
  });
  const ports = {
    github, forgeCache: new FactoryForgeCache(), now: () => now, readReview: () => undefined,
    cachedStatuses: (keys: readonly string[]) => new Map(keys.map((key) => [key, canonical])),
    resolveProject: async () => ({ path: "/example", origin: { host: "github.com", owner: "example", repo: "Aster" } }),
  };
  return {
    github,
    read: (action: "list" | "select" | "refresh" | "refreshDetail") => collectFactoryProject({
      ...scope,
      ...(action === "select" || action === "refreshDetail" ? { selection } : {}),
      refresh: action === "refresh" || action === "refreshDetail",
    }, ports),
    advance: () => { now += 60_000; return now; },
    push: () => { head = 1 - head; return head; },
    observeStatus: (revision: number, lifecycleState: PrSummary["lifecycleState"] = "open") => {
      canonical = { pr: { headSha: heads[revision], baseSha: base, checkState: "failing", lifecycleState }, fetchedAt: now };
    },
  };
}

type Action = "list" | "select" | "refresh" | "refreshDetail" | "push";

async function replay(actions: readonly Action[]) {
  const app = fixture();
  let inventory: { head: number; at: number } | undefined;
  let detail: typeof inventory;
  let providerHead = 0;
  let lists = 0;
  let details = 0;
  for (const action of actions) {
    const at = app.advance();
    if (action === "push") {
      providerHead = app.push();
      continue;
    }
    const selects = action === "select" || action === "refreshDetail";
    const needsDetail = selects && (action === "refreshDetail" || !detail || inventory?.head !== detail.head);
    if (!inventory || action === "refresh" || needsDetail) {
      lists++;
      inventory = { head: providerHead, at };
    }
    if (needsDetail) {
      details++;
      detail = { head: providerHead, at };
    }
    const page = await app.read(action);
    expect(app.github.mock.calls).toHaveLength(lists);
    expect(app.github.mock.calls.filter(([, request]) => (request.body as { variables: { number?: number } }).variables.number))
      .toHaveLength(details);
    expect(page.authority.observedAt).toBe(inventory.at);
    if (selects && detail) {
      expect(page.selected).toMatchObject({
        kind: "observed", observedAt: detail.at,
        evidence: { revision: { headOid: heads[detail.head] } },
        change: { files: [{ path: `head-${detail.head}.ts` }] },
      });
    }
  }
}

it("keeps the original observation time across refocus and reselection", () =>
  replay(["list", "select", "select", "list", "refresh", "refreshDetail"]));

it("looks up files again after a board refresh observes a new head", () =>
  replay(["list", "select", "push", "refresh", "select", "select"]));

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
  expect((await app.read("list")).pullRequests).toEqual([]);
  expect(app.github).toHaveBeenCalledTimes(3);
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

it("matches the cache model across reads, refreshes and pushes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<Action>("list", "select", "refresh", "refreshDetail", "push"), {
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
