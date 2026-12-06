import { expect, it, vi } from "vitest";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { readFactoryHeadlessOutcomes } from "../factory/factory-headless-inventory";
import { startFactoryInventoryScheduler } from "../factory/factory-inventory-scheduler";

it.each([1, 2, 4])("syncs each eligible project once across overlapping ticks at scale %i", async (n) => {
  let lease = false;
  const projects = Array.from({ length: n * 4 }, (_, i) => ({
    key: String(i), label: "A", path: "/a", tracked: i % 4 !== 3,
  }));
  const list = vi.fn(async () => projects);
  const mode = vi.fn(async (key: string) => (["observe", "semi_auto", "off"] as const)[Number(key) % 4]!);
  const sync = vi.fn(async () => {});
  const scheduler = startFactoryInventoryScheduler({ leaseHeld: () => lease, list, mode, sync, failed: (err) => { throw err; } });
  try {
    await scheduler.tick();
    expect(list).not.toHaveBeenCalled();
    lease = true;
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(mode).toHaveBeenCalledTimes(n * 3);
    expect(sync).toHaveBeenCalledTimes(n * 2);
    mode.mockImplementationOnce(async () => { lease = false; return "observe"; });
    await scheduler.tick();
    expect(sync).toHaveBeenCalledTimes(n * 2);
  } finally { scheduler.stop(); }
});

it("checks only missing tracked PRs, validates repository identity and coalesces default-branch reads", async () => {
  const inventory: FactoryProjectProjection = {
    projectKey: "directory:/repo", authority: { source: "local_owner_github", observedAt: 1 },
    repository: { host: "github.com", owner: "org", name: "repo", id: "R" },
    inventory: "observed", truncated: true, pullRequests: [],
  };
  const run = (prNumber: number, id = "R") => ({
    repository: "org/repo", source: { kind: "manual_pr", repositoryId: id }, title: String(prNumber),
    prUrl: `https://github.com/org/repo/pull/${prNumber}`, prNumber, prLifecycle: "open",
  }) as FactoryRun;
  const oid = "a".repeat(40);
  const response = { data: { repository: { id: "R",
    pr1: { number: 1, state: "MERGED", mergeCommit: { oid } },
    pr2: { number: 2, state: "OPEN" },
    pr3: { number: 3, state: "CLOSED" },
    defaultBranchRef: { target: { history: { nodes: [{ oid, messageHeadline: "Revert #1", messageBody: "Details" }] } } },
  } } };
  const read = vi.fn(async () => response);
  expect(await readFactoryHeadlessOutcomes(inventory, [run(4, "OLD")], read)).toEqual({ terminal: [], commits: [] });
  expect(read).not.toHaveBeenCalled();
  const outcomes = await readFactoryHeadlessOutcomes(inventory, [run(1), run(2), run(3), run(4, "OLD")], read);
  expect(read).toHaveBeenCalledTimes(1);
  expect(outcomes.terminal.map((pr) => [pr.prNumber, pr.lifecycle, pr.mergeCommitOid])).toEqual([
    [1, "merged", oid], [3, "closed", undefined],
  ]);
  expect(outcomes.commits).toEqual([{ oid, subject: "Revert #1", body: "Details" }]);
  response.data.repository.id = "REPLACED";
  await expect(readFactoryHeadlessOutcomes(inventory, [run(1)], read)).rejects.toThrow(/verify/);
});

it("tolerates per-PR NOT_FOUND errors for deleted/transferred PRs while throwing on fatal GraphQL errors", async () => {
  const inventory: FactoryProjectProjection = {
    projectKey: "directory:/repo", authority: { source: "local_owner_github", observedAt: 1 },
    repository: { host: "github.com", owner: "org", name: "repo", id: "R" },
    inventory: "observed", truncated: true, pullRequests: [],
  };
  const run = (prNumber: number) => ({
    repository: "org/repo", source: { kind: "manual_pr", repositoryId: "R" }, title: String(prNumber),
    prUrl: `https://github.com/org/repo/pull/${prNumber}`, prNumber, prLifecycle: "open",
  }) as FactoryRun;
  const oid = "d".repeat(40);
  const partialRead = vi.fn(async () => ({
    errors: [{ type: "NOT_FOUND", path: ["repository", "pr99"], message: "Could not resolve to a PullRequest with the number of 99." }],
    data: {
      repository: {
        id: "R",
        pr99: null,
        pr10: { number: 10, state: "MERGED", mergeCommit: { oid } },
        defaultBranchRef: { target: { history: { nodes: [{ oid, messageHeadline: "Revert #10", messageBody: "" }] } } },
      },
    },
  }));
  const outcomes = await readFactoryHeadlessOutcomes(inventory, [run(99), run(10)], partialRead);
  expect(outcomes.terminal).toEqual([expect.objectContaining({ prNumber: 10, lifecycle: "merged", mergeCommitOid: oid })]);
  expect(outcomes.commits).toEqual([{ oid, subject: "Revert #10", body: "" }]);

  const fatalRead = vi.fn(async () => ({
    errors: [{ type: "FORBIDDEN", path: ["repository", "pr10"], message: "Resource not accessible" }],
    data: { repository: { id: "R", pr10: null } },
  }));
  await expect(readFactoryHeadlessOutcomes(inventory, [run(10)], fatalRead)).rejects.toThrow(/verify/);
});
