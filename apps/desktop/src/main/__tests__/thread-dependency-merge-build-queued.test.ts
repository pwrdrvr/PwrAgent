import { describe, expect, it, vi } from "vitest";
import {
  MERGE_BUILD_SETTLE_MS,
  MERGE_BUILD_UNREADABLE_MS,
  MergeBuildReadCache,
  evaluateMergeBuildCondition,
  mergeMergeBuildCheck,
  readMergeBuild,
  readMergeBuildWorkflowDetails,
  type MergeBuildTarget,
} from "../app-server/thread-dependency-merge-builds";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { queuedBuild } from "./fixtures/merge-build-queued";

const sha = "a".repeat(40);
const target: MergeBuildTarget = {
  repository: { provider: "github", host: "github.com", owner: "example", repo: "app" },
  mergeCommitSha: sha, baseBranch: "main", mergedAt: 0,
};
const condition = { when: "merge_build", backend: "codex", threadId: "feature" } as const;
const pr = { condition, state: "satisfied" as const, reason: "PR merged", observedAt: 0 };
const { ci, assets, checks } = queuedBuild(sha);
const runsPath = `repos/example/app/actions/runs?head_sha=${sha}&per_page=100`;
const now = MERGE_BUILD_SETTLE_MS;

function forge(runs: unknown[], jobs: unknown[] = checks, statuses: unknown[] = []) {
  return vi.fn(async (_repo: ForgeRepository, path: string) => {
    if (path.includes("/check-runs?")) return { total_count: jobs.length, check_runs: jobs };
    if (path === runsPath) return { total_count: runs.length, workflow_runs: runs };
    if (path.includes("/status?")) return { statuses };
    if (path.endsWith("/branches/main")) return { commit: { sha } };
    throw new Error(`unexpected ${path}`);
  });
}

describe("queued GitHub Actions checks", () => {
  // The same merge decision must result whether GitHub finishes the jobs
  // or leaves them queued under the terminal workflow. An independent
  // workflow or commit status can still be genuinely unfinished.
  it.each([
    ["failure", "completed", "success", "failed"],
    ["timed_out", "completed", "success", "failed"],
    ["success", "completed", "success", "satisfied"],
    ["failure", "queued", "success", "waiting"],
    ["failure", "in_progress", "success", "waiting"],
    ["failure", "completed", "pending", "waiting"],
  ])("uses the owning run (%s), sibling (%s) and commit status (%s)", async (conclusion, sibling, state, expected) => {
    const jobs = checks.map((job) => job.id === 106 && sibling !== "completed"
      ? { ...job, status: sibling, conclusion: null } : job);
    const get = forge([{ ...ci, conclusion }, { ...assets, status: sibling }], jobs, [{ context: "external", state }]);
    const seen = await readMergeBuild(get, target, now);
    expect(evaluateMergeBuildCondition(condition, pr, seen, undefined, now).state).toBe(expected);
  });

  it("shares one SHA lookup across jobs, concurrent waits and failure enrichment, then refreshes", async () => {
    let clock = now;
    const runs = [assets, ci];
    const request = forge(runs);
    const get = new MergeBuildReadCache({ now: () => clock }).wrap(request);
    const read = () => readMergeBuild(get, target, clock);
    const [seen] = await Promise.all([read(), read(), read()]);
    const report = await readMergeBuildWorkflowDetails(get, target.repository, seen);
    expect(report).toMatchObject({
      checks: { failed: 1, passed: 2, queued: 0 },
      failedChecks: [{ workflowRun: { name: "CI", event: "push", url: "https://github.com/example/app/actions/runs/71" } }],
    });
    expect(request.mock.calls.filter(([, path]) => path === runsPath)).toHaveLength(1);

    clock += 60_000;
    runs[1] = { ...ci, status: "in_progress", run_attempt: 2 };
    expect(await read()).toMatchObject({ status: "running", checks: { queued: 4 } });
    expect(request.mock.calls.filter(([, path]) => path === runsPath)).toHaveLength(2);
  });

  it("waits through a rerun and ignores a superseded failure in either response order", async () => {
    const retry = { ...ci, run_attempt: 2 };
    for (const status of ["queued", "waiting", "in_progress", "pending"]) {
      const get = forge([{ ...retry, status, conclusion: null }, ci]);
      expect((await readMergeBuild(get, target, now)).status).toBe("running");
      expect(get.mock.calls.some(([, path]) => path.includes("/status?"))).toBe(false);
    }
    const success = { ...retry, conclusion: "success" };
    const earlier = { ...ci, id: 70, check_suite_id: 500, run_number: 11 };
    for (const runs of [[ci, success, earlier], [earlier, success, ci]]) {
      expect((await readMergeBuild(forge(runs), target, now)).conclusion).toBe("success");
    }
  });

  it("uses a suite without a run link and keeps a real job failure instead of duplicating it", async () => {
    const jobs = checks.map((job) => ({ ...job, html_url: `https://github.com/example/app/runs/${job.id}` }));
    expect((await readMergeBuild(forge([ci], jobs), target, now)).conclusion).toBe("failure");
    const failed = { ...jobs[0]!, conclusion: "failure" };
    const seen = await readMergeBuild(forge([ci], [failed, ...jobs.slice(1)]), target, now);
    expect(seen.failedChecks).toEqual([expect.objectContaining({ name: failed.name, url: failed.html_url })]);
  });

  it("leaves unrelated unfinished jobs alone and skips Actions during the settlement window", async () => {
    const external = { ...checks[1]!, app: { slug: "other" } };
    const get = forge([ci], [...checks, external]);
    const early = forge([ci]);
    expect((await readMergeBuild(get, target, now)).status).toBe("running");
    expect((await readMergeBuild(early, target, now - 1)).status).toBe("running");
    expect(get.mock.calls).toHaveLength(1);
    expect(early.mock.calls).toHaveLength(1);
  });

  it("follows cancellation to a descendant and reads that commit's own build", async () => {
    const head = "b".repeat(40);
    const cancelled = forge([{ ...ci, conclusion: "cancelled" }]);
    const seen = await readMergeBuild(async (repo, path) => {
      if (path.endsWith("/branches/main")) return { commit: { sha: head } };
      if (path.includes(`/compare/${sha}...${head}`)) return { status: "ahead" };
      if (path.includes(`/commits/${head}/check-runs?`)) return { check_runs: [{ status: "completed", conclusion: "failure" }] };
      return cancelled(repo, path);
    }, target, now);
    expect(seen).toMatchObject({ followedSha: head, follows: 1, conclusion: "failure" });
    expect(evaluateMergeBuildCondition(condition, pr, seen, undefined, now).state).toBe("waiting");
  });

  it.each([
    ["wrong SHA", { ...ci, head_sha: "b".repeat(40) }],
    ["wrong suite", { ...ci, check_suite_id: 999 }],
    ["conflicting run link", { ...ci, id: 999 }],
    ["missing attempt", { ...ci, run_attempt: null }],
    ["missing conclusion", { ...ci, conclusion: null }],
    ["unknown conclusion", { ...ci, conclusion: "unknown" }],
  ] as const)("retries inconsistent evidence (%s) without inferring an outcome", async (_label, run) => {
    await expect(readMergeBuild(forge([run]), target, now)).rejects.toThrow(/GitHub Actions/);
  });

  it("rejects stale attempts, ambiguous suites and a check on a different SHA", async () => {
    const job = checks[1]!;
    const old = { ...job, html_url: job.html_url.replace("/job/", "/attempts/1/job/") };
    await expect(readMergeBuild(forge([{ ...ci, run_attempt: 2 }], [old]), target, now)).rejects.toThrow(/match/);
    await expect(readMergeBuild(forge([ci, { ...ci, id: 73 }]), target, now)).rejects.toThrow(/match/);
    await expect(readMergeBuild(forge([ci], [{ ...job, head_sha: "c".repeat(40) }]), target, now)).rejects.toThrow(/match/);
  });

  it("retries a denied listing without treating the merge as gone or caching the error", async () => {
    const get = forge([ci]);
    let denied = true;
    const read = new MergeBuildReadCache().wrap(async (repo, path) => {
      if (path === runsPath && denied) throw Object.assign(new Error("unavailable"), { code: "not_found" });
      return get(repo, path);
    });
    const error = await readMergeBuild(read, target, now).catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toHaveProperty("code");
    denied = false;
    expect((await readMergeBuild(read, target, now)).conclusion).toBe("failure");
  });

  it("diagnoses a day of inconsistent evidence without calling the workflow a failure", async () => {
    const error = await readMergeBuild(forge([]), target, now).then(() => undefined, (e: Error) => e.message);
    expect(error).toMatch(/GitHub Actions/);
    const previous = { status: "unknown" as const, error, failingSince: now, checkedAt: now + MERGE_BUILD_UNREADABLE_MS - 60_000 };
    expect(evaluateMergeBuildCondition(condition, pr, previous, undefined, previous.checkedAt).state).toBe("waiting");
    const seen = mergeMergeBuildCheck(previous, { status: "unknown", error, checkedAt: now + MERGE_BUILD_UNREADABLE_MS });
    expect(evaluateMergeBuildCondition(condition, pr, seen, undefined, seen.checkedAt)).toMatchObject({
      state: "failed", reason: expect.stringContaining("could not be read for 24 hours"),
    });
    expect(seen.conclusion).toBeUndefined();
  });
});
