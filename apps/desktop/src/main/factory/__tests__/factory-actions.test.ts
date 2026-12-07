import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { performFactoryPullRequestAction } from "../factory-pull-request-actions";
import { readFactoryProjectsBatch } from "../factory-projects-batch";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";

const head = "a".repeat(40);
const request = { projectKey: "directory:x", prNumber: 17, prUrl: "https://github.com/org/x/pull/17", expectedHeadOid: head };
function setup(fields: Record<string, unknown> = {}) {
  const snapshot = {
    headRefOid: head, state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
    files: { nodes: [{ path: "src/a.ts" }], pageInfo: { hasNextPage: false } }, ...fields,
  };
  return {
    enabled: () => true,
    requestGithub: vi.fn(async () => ({ data: { repository: { pullRequest: snapshot } } })),
    origin: async () => ({ host: "github.com", owner: "org", repo: "x" }),
    merge: vi.fn(async () => {
      Object.assign(snapshot, { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } });
      return { summary: "merged", mergedUrl: request.prUrl };
    }),
    ready: vi.fn(), invalidate: vi.fn(),
  };
}

it("refuses every stale head without mutation or invalidation", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 39 }), async (i) => {
    const current = head.slice(0, i) + "b" + head.slice(i + 1);
    const ports = setup({ headRefOid: current });
    for (const action of ["merge", "ready"] as const) {
      const result = action === "merge" ? await performFactoryPullRequestAction("merge", request, ports)
        : await performFactoryPullRequestAction("ready", request, ports);
      expect(result).toMatchObject({ ok: false, code: "head_changed", currentHeadOid: current });
    }
    expect(ports.ready).not.toHaveBeenCalled();
    expect(ports.merge).not.toHaveBeenCalled();
    expect(ports.invalidate).not.toHaveBeenCalled();
  }), { numRuns: 10 });
});

it("verifies PR identity, lifecycle and mergeability before a pinned merge", async () => {
  for (const fields of [{ isDraft: true }, { state: "CLOSED" }, { mergeable: "CONFLICTING" }]) {
    const ports = setup(fields);
    expect((await performFactoryPullRequestAction("merge", request, ports)).ok).toBe(false);
    expect(ports.merge).not.toHaveBeenCalled();
  }
  const ports = setup();
  expect((await performFactoryPullRequestAction("merge", { ...request, prNumber: 18 }, ports)).ok).toBe(false);
  expect(ports.requestGithub).not.toHaveBeenCalled();
  expect(await performFactoryPullRequestAction("merge", request, ports)).toEqual({
    ok: true, headOid: head, prNumber: 17, mergeCommitSha: "b".repeat(40),
  });
  expect(ports.merge).toHaveBeenCalledWith(request.prUrl, head, "squash", expect.any(Function));
  expect(ports.invalidate).toHaveBeenCalledTimes(1);
  const draft = setup({ isDraft: true });
  expect(await performFactoryPullRequestAction("ready", request, draft)).toEqual({ ok: true, prNumber: 17, headOid: head });
  expect(draft.ready).toHaveBeenCalledWith(request.prUrl);
  expect(draft.invalidate).toHaveBeenCalledTimes(1);
});

it.each([8, 16, 32])("reads %i projects once each, isolates failures and bounds fanout", async (count) => {
  const projects = Array.from({ length: count }, (_, i) => ({ projectKey: "directory:" + i }));
  let active = 0;
  let peak = 0;
  const read = vi.fn(async ({ projectKey }: { projectKey: string }) => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    if (projectKey === projects[1]!.projectKey) throw new Error("offline");
    return { projectKey } as FactoryProjectProjection;
  });
  const batches = await Promise.all([
    readFactoryProjectsBatch({ projects: projects.slice(0, count / 2) }, read),
    readFactoryProjectsBatch({ projects: projects.slice(count / 2) }, read),
  ]);
  const rows = batches.flat();
  expect(read).toHaveBeenCalledTimes(count);
  expect(peak).toBe(4);
  expect(rows).toEqual(projects.map(({ projectKey }, i) => i === 1
    ? { projectKey, ok: false, message: "offline" }
    : { projectKey, ok: true, projection: { projectKey } }));
});

it("retains the new head if GitHub refuses the pinned merge after preflight", async () => {
  const ports = setup();
  ports.merge.mockImplementationOnce(async () => {
    ports.requestGithub.mockResolvedValueOnce({
      data: { repository: { pullRequest: { state: "OPEN", headRefOid: "c".repeat(40), isDraft: false, mergeable: "MERGEABLE",
        files: { nodes: [{ path: "src/a.ts" }], pageInfo: { hasNextPage: false } } } } },
    });
    throw new Error("GitHub rejected the head constraint.");
  });
  expect(await performFactoryPullRequestAction("merge", request, ports)).toMatchObject({
    ok: false, code: "head_changed", currentHeadOid: "c".repeat(40),
  });
});

it("rejects an oversized batch before reading any project", async () => {
  const projects = Array.from({ length: 65 }, (_, i) => ({ projectKey: "directory:" + i }));
  const read = vi.fn();
  await expect(readFactoryProjectsBatch({ projects }, read)).rejects.toThrow("64");
  expect(read).not.toHaveBeenCalled();
});

it("forwards refresh: true to batch readers and rejects invalid refresh values", async () => {
  const read = vi.fn(async (project: { projectKey: string }, waitForReviewCoverage: boolean, refresh: boolean) => ({
    projectKey: project.projectKey,
    waitForReviewCoverage,
    refresh,
  }) as unknown as FactoryProjectProjection);
  const rows = await readFactoryProjectsBatch({
    projects: [{ projectKey: "directory:/a" }],
    refresh: true,
    waitForReviewCoverage: false,
  }, read);
  expect(read).toHaveBeenCalledWith({ projectKey: "directory:/a" }, false, true);
  expect(rows[0]).toMatchObject({ ok: true, projectKey: "directory:/a" });
  await expect(readFactoryProjectsBatch({
    projects: [{ projectKey: "directory:/a" }],
    refresh: "yes" as unknown as boolean,
  }, read)).rejects.toThrow("64");
});

it("refuses server-side merges touching always-human paths, migrations, irreversible ops, or >100 files unless explicitly acknowledged", async () => {
  const gatedCases: Array<{
    name: string;
    snapshot: Record<string, unknown>;
    alwaysHumanPatterns?: readonly string[];
  }> = [
    {
      name: "built-in always-human AGENTS.md",
      snapshot: { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "AGENTS.md" }] } },
    },
    {
      name: "SQLite migration file",
      snapshot: { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "packages/sqlite-storage/migrations/042_token.sql" }] } },
    },
    {
      name: "irreversible purge script",
      snapshot: { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "scripts/purge-data.sh" }] } },
    },
    {
      name: "DROP TABLE in PR body",
      snapshot: {
        body: "Cleanup legacy table with DROP TABLE old_metrics.",
        files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/metrics.ts" }] },
      },
    },
    {
      name: "repo custom alwaysHuman pattern",
      snapshot: { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "config/prod/limits.toml" }] } },
      alwaysHumanPatterns: ["config/prod/**"],
    },
    {
      name: "truncated >100 changed files",
      snapshot: { files: { pageInfo: { hasNextPage: true }, nodes: [{ path: "src/a.ts" }] } },
    },
    { name: "unobserved changed files", snapshot: { files: null } },
  ];

  for (const testCase of gatedCases) {
    const ports = {
      ...setup(testCase.snapshot),
      ...(testCase.alwaysHumanPatterns
        ? { alwaysHumanPatterns: async () => testCase.alwaysHumanPatterns }
        : {}),
    };
    const refused = await performFactoryPullRequestAction("merge", request, ports);
    expect(refused, testCase.name).toMatchObject({ ok: false, code: "requires_ack" });
    expect(ports.merge, testCase.name).not.toHaveBeenCalled();
    expect(ports.invalidate, testCase.name).not.toHaveBeenCalled();

    const acked = await performFactoryPullRequestAction(
      "merge",
      { ...request, acknowledgeCantUndo: true },
      ports,
    );
    expect(acked, testCase.name).toEqual({
      ok: true,
      headOid: head,
      prNumber: 17,
      mergeCommitSha: "b".repeat(40),
    });
    expect(ports.merge, testCase.name).toHaveBeenCalledTimes(1);
  }
});
