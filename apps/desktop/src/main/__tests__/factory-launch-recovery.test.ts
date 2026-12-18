import { expect, it, vi } from "vitest";
import { fixture } from "./helpers/factory-recovery";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { createRecoveryCi } from "../factory-recovery-ci";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

it.each(["transient", "regression"] as const)("budgets the %s path through two WAL connections and replay", async cause => {
  const f = fixture();
  f.set(cause);
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("factory-recovery-");
  const one = StateDb.open(dbPath);
  const two = StateDb.open(dbPath);
  try {
    const first = createFactoryLaunchRecovery({ ...f.deps, store: createFactoryRecoveryStorage(one) });
    const restart = createFactoryLaunchRecovery({ ...f.deps, store: createFactoryRecoveryStorage(two) });
    const { writes } = await measureSqliteWrites(async () => {
      await Promise.all([first.handle(f.event), restart.handle(f.event)]);
      const next = cause === "transient" ? f.event : { ...f.event, pr: { ...f.event.pr, headSha: f.candidate } };
      await restart.handle(next);
      await restart.observe(next);
      await first.observe(next);
      expect(restart.receipt(next.pr)?.phase).toBe("held");
      expect(first.receipt(f.event.pr)?.counters.interventions).toBe(1);
    });
    expect(f.effects.filter(x => x === "inspect")).toHaveLength(1);
    expect(f.effects.filter(x => x === "report/held")).toHaveLength(1);
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-recovery-" + cause,
      note: "One PR Late " + cause + " with a repeated failure after restart. Duplicate deliveries do not write.",
      writes,
    });
  } finally {
    two.close();
    one.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

function forge(message = "The runner has received a shutdown signal") {
  const f = fixture();
  const head = { id: 1, name: "CI", status: "completed", conclusion: "failure", attempt: 1, event: "pull_request",
    branch: "topic", headSha: f.event.pr.headSha };
  const base = { ...head, id: 2, branch: "main", headSha: f.event.pr.baseSha, conclusion: "success", event: "push" };
  const jobs = [{ id: 11, name: "Lint", runId: 1, conclusion: "failure", failedSteps: [{ name: "install" }] }];
  const posts: string[] = [];
  const reads: string[] = [];
  f.deps.ci = createRecoveryCi({
    execute: async (name, _repo, args) => {
      reads.push(name + "/" + (args.runId ?? args.branch ?? ""));
      if (name === "list_ci_runs") return { runs: [args.headSha ? head : base], nextPage: null };
      if (name === "get_ci_run") return args.runId === 1 ? { run: head, jobs, failedJobs: jobs }
        : { run: base, jobs: [{ ...jobs[0], conclusion: base.conclusion }] };
      if (name === "get_commit_checks") return { failedChecks: [{ id: 11, kind: "check_run" }] };
      if (name === "read_ci_job_log") return { log: { text: message } };
      throw new Error(name);
    },
    requestGithub: async (_repo, req) => {
      await req.prepareDispatch!();
      posts.push(req.method + " " + req.path);
    },
  });
  return { ...f, head, base, posts, reads };
}

it("retries only failed jobs and dependents, then reads a new attempt on that exact head", async () => {
  const f = forge();
  const owner = createFactoryLaunchRecovery(f.deps);
  const row = await owner.handle(f.event);
  expect(row.phase).toBe("retry");
  expect(row.counters.failedJobRetries).toBe(1);
  expect((await owner.observe(f.event))?.phase).toBe("retry");
  f.head.attempt = 2;
  f.head.conclusion = "success";
  expect((await owner.observe(f.event))?.phase).toBe("passed");
  expect(f.posts).toEqual(["POST repos/example/test/actions/runs/1/rerun-failed-jobs"]);
  expect(JSON.stringify(row)).not.toContain("shutdown signal");
});

it.each(["base", "moved", "mixed", "unproven", "repeat", "different-workflow", "model"])(
  "requires exact base and provider evidence before a retry (%s)", async fault => {
    const f = forge(fault === "mixed" ? "AssertionError: The runner has received a shutdown signal"
      : fault === "unproven" ? "something timed out" : undefined);
    if (fault === "base") f.base.conclusion = "failure";
    if (fault === "moved") f.base.headSha = "f".repeat(40);
    if (fault === "repeat") f.head.attempt = 2;
    if (fault === "different-workflow") f.base.name = "Other";
    if (fault === "model") f.set("unknown");
    const receipt = await createFactoryLaunchRecovery(f.deps).handle(f.event);
    expect(receipt.phase).toBe("held");
    expect(f.posts).toHaveLength(0);
    expect(f.effects).toEqual(["report/held"]);
  },
);

it("coalesces a duplicate event burst without refetching logs, starting models or spending again", async () => {
  const f = forge();
  const owner = createFactoryLaunchRecovery(f.deps);
  const count = Number(process.env.MBT_RUNS ?? 16);
  await Promise.all(Array.from({ length: count }, () => owner.handle(f.event)));
  expect(f.posts).toHaveLength(1);
  expect(f.reads).toHaveLength(7);
  expect(owner.receipt(f.event.pr)?.models).toEqual(["jev-test"]);
});
