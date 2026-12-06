import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import {
  appendProjectChangelogFile,
  createFactoryAutopilotPostMerge,
  writeRevertEvalCaseToCohortFile,
} from "../factory/factory-autopilot-post-merge";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function setupHarness(mode: "enforce" | "observe" | "semi_auto") {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-post-merge-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  const changelogPath = path.join(dir, "CHANGELOG.md");
  const cohortPath = path.join(dir, "evals", "managed-review", "cohorts", "factory-reverts.json");
  await writeFile(changelogPath, "# Changelog\n\n## Unreleased\n\n- Prior entry (#10)\n", "utf8");
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  let clock = 1_790_000_000_000;
  const store = new SqliteFactoryAutopilotStore(db);
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = {
    ...basePolicy,
    autopilot: { ...basePolicy.autopilot, mode },
  };
  return { engine, policy, changelogPath, cohortPath, nextTick: () => ++clock };
}

describe("Factory Autopilot Slice 6 after-merge workflow", () => {
  it("notifies requester, appends CHANGELOG.md idempotently, watches main for reverts, and exports a managed-review eval case", async () => {
    const { engine, policy, changelogPath, cohortPath, nextTick } = await setupHarness("enforce");
    const projectKey = "directory:/example/aster";
    const headA = "1".repeat(40);
    const baseOid = "9".repeat(40);
    const mergeOid = "5".repeat(40);
    const revertOid = "6".repeat(40);

    const notifyRequester = vi.fn(async (_input: { run: unknown; message: string }) => true);
    const notifyRevert = vi.fn(async () => {});

    const postMerge = createFactoryAutopilotPostMerge(engine, {
      notifyRequester,
      appendChangelog: async ({ entry, prNumber }) =>
        await appendProjectChangelogFile(changelogPath, entry, prNumber),
      recordRevertEvalCase: async ({ run, evalCase }) =>
        await writeRevertEvalCaseToCohortFile(cohortPath, evalCase, run.repository, "2026-11-28T21:00:00Z"),
      notifyRevert,
      now: nextTick,
    });

    // 1. PR attaches and then merges on main.
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 610,
      title: "Fix queue stall on reconnect",
      url: "https://github.com/northwind-labs/Aster/pull/610",
      policy,
      headOid: headA,
      baseOid,
      changedFiles: ["packages/owner-core/src/queue.ts"],
      checksState: "passed",
    });

    const merged = engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 610,
      prUrl: "https://github.com/northwind-labs/Aster/pull/610",
      headOid: headA,
      baseOid,
      mergeCommitOid: mergeOid,
      lifecycle: "merged",
      at: nextTick(),
    });
    await postMerge.handleTransition(merged);

    expect(notifyRequester).toHaveBeenCalledTimes(1);
    expect(notifyRequester.mock.calls[0]?.[0]?.message).toContain("#610");
    expect(notifyRequester.mock.calls[0]?.[0]?.message).toContain(mergeOid.slice(0, 7));

    const changelogAfter = await readFile(changelogPath, "utf8");
    expect(changelogAfter).toContain("- Fix queue stall on reconnect ([#610](https://github.com/northwind-labs/Aster/pull/610))");

    const afterPostMerge = engine.readRun(projectKey, attached.run.id);
    expect(afterPostMerge?.postMerge?.requesterNotifiedAt).toBeDefined();
    expect(afterPostMerge?.postMerge?.changelogAppendedAt).toBeDefined();

    // 2. Unrelated main commits do not trigger revert detection.
    const unrelated = await postMerge.observeMainCommits({
      projectKey,
      commits: [{ oid: "7".repeat(40), subject: "docs: update README (#611)" }],
    });
    expect(unrelated).toHaveLength(0);

    // 3. A revert commit lands on main -> run moves to Needs you + eval cohort JSON written!
    const reverts = await postMerge.observeMainCommits({
      projectKey,
      commits: [{
        oid: revertOid,
        subject: 'Revert "Fix queue stall on reconnect" (#610)',
        body: `This reverts commit ${mergeOid}.`,
      }],
    });
    expect(reverts).toHaveLength(1);
    expect(notifyRevert).toHaveBeenCalledTimes(1);

    const updated = engine.readRun(projectKey, attached.run.id);
    expect(updated?.status).toBe("needs_you");
    expect(updated?.blockerKind).toBe("reverted");
    expect(updated?.postMerge?.revertCommitOid).toBe(revertOid);
    expect(updated?.postMerge?.evalCaseId).toBe(`pr610-revert-${revertOid.slice(0, 7)}`);

    const cohort = JSON.parse(await readFile(cohortPath, "utf8")) as {
      schemaVersion: number;
      name: string;
      caseCount: number;
      cases: Array<{ id: string; pr: number; revertCommit: string; baseline: { baseCommit: string; headCommit: string } }>;
    };
    expect(cohort.schemaVersion).toBe(1);
    expect(cohort.name).toBe("factory-reverts");
    expect(cohort.caseCount).toBe(1);
    expect(cohort.cases[0]).toMatchObject({
      id: `pr610-revert-${revertOid.slice(0, 7)}`,
      pr: 610,
      revertCommit: revertOid,
      baseline: { baseCommit: baseOid, headCommit: headA },
    });

    // 4. Observing the same revert commit again is a complete no-op.
    const repeat = await postMerge.observeMainCommits({
      projectKey,
      commits: [{
        oid: revertOid,
        subject: 'Revert "Fix queue stall on reconnect" (#610)',
        body: `This reverts commit ${mergeOid}.`,
      }],
    });
    expect(repeat).toHaveLength(0);
  });

  it.each(["observe", "semi_auto"] as const)("routes %s merge and revert notifications without editing the repository", async (mode) => {
    const { engine, policy, changelogPath, nextTick } = await setupHarness(mode);
    const projectKey = "directory:/example/aster";
    const headA = "1".repeat(40);
    const mergeOid = "5".repeat(40);
    const revertOid = "6".repeat(40);

    const notifyRequester = vi.fn(async () => true);
    const notifyRevert = vi.fn(async () => {});
    const appendChangelog = vi.fn(async () => true);
    const recordRevertEvalCase = vi.fn(async () => ({ evalCaseId: "should-not-run" }));

    const postMerge = createFactoryAutopilotPostMerge(engine, {
      notifyRequester, notifyRevert,
      appendChangelog,
      recordRevertEvalCase,
      now: nextTick,
    });

    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "northwind-labs/Aster",
      prNumber: 612,
      title: "Observe post-merge only",
      url: "https://github.com/northwind-labs/Aster/pull/612",
      policy,
      headOid: headA,
      checksState: "passed",
    });

    const merged = engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 612,
      prUrl: "https://github.com/northwind-labs/Aster/pull/612",
      headOid: headA,
      mergeCommitOid: mergeOid,
      lifecycle: "merged",
      at: nextTick(),
    });
    await postMerge.handleTransition(merged);
    await postMerge.observeMainCommits({
      projectKey,
      repository: { slug: "northwind-labs/Aster", id: "repo-A" },
      commits: [{ oid: revertOid, subject: 'Revert "Observe post-merge only" (#612)', body: `This reverts commit ${mergeOid}.` }],
    });

    expect(notifyRequester).toHaveBeenCalledTimes(mode === "observe" ? 0 : 1);
    expect(notifyRevert).toHaveBeenCalledTimes(mode === "observe" ? 0 : 1);
    expect(appendChangelog).not.toHaveBeenCalled();
    expect(recordRevertEvalCase).not.toHaveBeenCalled();
    const changelogContent = await readFile(changelogPath, "utf8");
    expect(changelogContent).not.toContain("#612");

    const snapshot = engine.readProjectSnapshot({ projectKey, policy, policyWarnings: [] });
    expect(snapshot.observeEntries.filter((entry) => entry.step === "post_merge")).toHaveLength(mode === "observe" ? 2 : 0);
  });
});
