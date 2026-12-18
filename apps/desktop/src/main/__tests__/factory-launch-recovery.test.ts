import { expect, it, vi } from "vitest";
import type { WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW } from "@pwragent/shared/contracts/settings";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { resolveConflict } from "../workflows/merge-conflict-runner";
import { createRecoveryClassifier } from "../factory-recovery-classifier";
import { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import { RecoveryTurnAdmissions } from "../app-server/recovery-turn-admissions";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { fixture } from "./helpers/factory-recovery";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { createRecoveryCi } from "../factory-recovery-ci";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

vi.mock("../scripts/script-runner", () => ({
  runScript: async () => ({ status: "succeeded", result: { approved: true } }),
}));

function conflictFixture(price = 0.01) {
  const f = fixture();
  f.event.pr.mergeState = "conflicting";
  const data: unknown[] = [];
  const store: WorkflowStore = {
    get: () => conflictGraph, write: value => String(data.push(value) - 1), read: key => data[Number(key)],
    save: () => {}, admitTurn: () => {},
  };
  f.deps.classify = async ({ definition, authorize, reserved }) => {
    await authorize();
    reserved("jev-test", price);
    const values = Array.isArray(definition.questions) && definition.questions.length === 3
      ? ["low", "mechanical", "tests"] : ["yes", "skip_mechanical"];
    return { answers: values.map(choice => ({ choice })), estimatedUsd: price };
  };
  f.deps.conflict = input => resolveConflict(store, {
    backend: "codex", threadId: "worker", turnId: "run",
  }, input, {
    cwd: "/temporary", telemetry: { files: ["src.ts"], lines: 1, hunks: 1, excerpt: "conflict" },
    continueRebase: async () => null, inspect: async () => "range",
    push: async ({ canAdmit, signal, verify, onPublishing }) => {
      await verify!("/temporary", f.candidate, signal);
      expect(await canAdmit()).toBe(true);
      onPublishing?.();
      f.effects.push("push");
      return { newHeadSha: f.candidate, localWorktreeSynced: true };
    },
  }, { ...DEFAULT_MERGE_CONFLICT_WORKFLOW, enabled: true }, {
    ready: async () => true, model: async () => ({ backend: "codex", model: "strong" }),
    render: async name => name, notice: () => {},
    turn: async (model, role) => {
      await input.recovery!.admitTurn(model.model, model.backend);
      f.effects.push(role);
      return "resolved";
    },
    invoke: async () => { throw new Error("unbound decision"); },
  }, new Map());
  return f;
}

it("counts priced recovery decisions against the conflict workflow ceiling", async () => {
  const f = conflictFixture(DEFAULT_MERGE_CONFLICT_WORKFLOW.thresholds.maxCostUsd + 0.01);
  const receipt = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(receipt?.phase).toBe("held");
  expect(f.effects).toEqual(["report/held"]);
});

it.each([undefined, "other"])("refuses a decision account mismatch before reservation (%s)", async actual => {
  const f = fixture();
  f.automation.models.decision = "gpt-6-luna";
  const reserve = vi.fn(async () => async () => {});
  const classify = createRecoveryClassifier({
    invoke: async (_actor, _request, signal, _progress, authority) => {
      await OpenAIDecisionsService.prototype["prepareFactoryDispatch"](
        authority!, "openai", "gpt-6-luna", actual, signal,
      );
      throw new Error("Should never reach the provider");
    },
  }, {
    hasOpenAIDecisionsApiKey: async () => true, hasDecisionApiKey: async () => false,
    resolveDecisionModelSettings: () => ({}), resolveOpenAIDecisionsSettings: () => ({ apiKeyId: "selected" }),
    resolveDecisionApiKey: vi.fn(), resolveOpenAIDecisionsApiKey: vi.fn(),
  }, reserve);
  await expect(classify({
    event: f.event, automation: f.automation, claimId: "1", authorize: async () => {},
    reserved: vi.fn(), definition: {}, input: {},
  })).rejects.toThrow(/account/);
  expect(reserve).not.toHaveBeenCalled();
});

it.each(["transient", "regression", "priced", "conflict"] as const)("budgets the %s path through two WAL connections and replay", async cause => {
  const f = cause === "conflict" ? conflictFixture() : fixture();
  if (cause === "priced") {
    const classify = f.deps.classify;
    f.deps.classify = async input => ({ ...await classify(input), estimatedUsd: 0.01 });
  }
  f.set(cause === "priced" || cause === "conflict" ? "regression" : cause);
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
    if (cause === "conflict") {
      expect(f.effects).toEqual(["low-risk-resolver", "verify/" + f.candidate, "push", "report/published", "report/held"]);
      expect(first.receipt(f.event.pr)?.counters).toMatchObject({ repairTurns: 1, estimatedUsd: 0.02, pushes: 1 });
    } else {
      expect(f.effects.filter(x => x === "inspect")).toHaveLength(1);
    }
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
  const head = { id: 1, workflowId: 10, pullRequests: [{ number: 1, headSha: f.event.pr.headSha,
    headRef: "topic", baseSha: f.event.pr.baseSha, baseRef: "main" }], name: "CI", status: "completed", conclusion: "failure", attempt: 1, event: "pull_request",
    branch: "topic", headSha: f.event.pr.headSha };
  const base = { ...head, id: 2, pullRequests: [], branch: "main", headSha: f.event.pr.baseSha, conclusion: "success", event: "push" };
  const jobs = [{ id: 11, name: "Lint", runId: 1, conclusion: "failure", failedSteps: [{ name: "install" }] }];
  const baseJobs = [{ ...jobs[0]!, id: 12, runId: 2, conclusion: "success" }];
  const posts: string[] = [];
  const reads: string[] = [];
  f.deps.ci = createRecoveryCi({
    execute: async (name, _repo, args) => {
      reads.push(name + "/" + (args.runId ?? args.branch ?? ""));
      if (name === "list_ci_runs") return { runs: [args.headSha ? head : base], nextPage: null };
      if (name === "get_ci_run") return args.runId === 1 ? { run: head, jobs, failedJobs: jobs }
        : { run: base, jobs: baseJobs.map(j => ({ ...j, conclusion: base.conclusion })) };
      if (name === "get_commit_checks") return { failedChecks: [{ id: 11, kind: "check_run" }] };
      if (name === "read_ci_job_log") return { log: { text: message } };
      throw new Error(name);
    },
    requestGithub: async (_repo, req) => {
      await req.prepareDispatch!();
      req.beforeDispatch?.();
      posts.push(req.method + " " + req.path);
    },
  });
  return { ...f, head, base, baseJobs, posts, reads };
}

it("retries only failed jobs and dependents, then reads a new attempt on that exact head", async () => {
  const f = forge();
  const owner = createFactoryLaunchRecovery(f.deps);
  const row = await owner.handle(f.event);
  expect(row?.phase).toBe("retry");
  expect(row?.counters.failedJobRetries).toBe(1);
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
    if (fault === "different-workflow") f.base.workflowId = 999;
    if (fault === "model") f.set("unknown");
    const receipt = await createFactoryLaunchRecovery(f.deps).handle(f.event);
    expect(receipt?.phase).toBe("held");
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

it.each(["retarget", "other PR", "name collision", "duplicate job", "missing PR"])(
  "does not spend or retry across mismatched CI identity (%s)", async fault => {
    const f = forge();
    if (fault === "retarget") f.head.pullRequests[0]!.baseSha = "9".repeat(40);
    if (fault === "other PR") f.head.pullRequests[0]!.number++;
    if (fault === "name collision") f.base.workflowId++;
    if (fault === "duplicate job") f.baseJobs.push({ ...f.baseJobs[0]!, id: 13 });
    if (fault === "missing PR") f.head.pullRequests.length = 0;
    const receipt = await createFactoryLaunchRecovery(f.deps).handle(f.event);
    expect(f.posts).toEqual([]);
    expect(receipt?.models).toEqual([]);
    expect(receipt?.phase).toBe("held");
  },
);

it("does not charge a retry when the fresh read or dispatch guard fails", async () => {
  const f = forge();
  f.deps.ci.retry = async () => { throw new Error("stale attempt"); };
  const row = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(row?.counters.failedJobRetries).toBe(0);
  expect(row?.phase).toBe("held");
});

it("stops once if a later check fails after attempt two passed", async () => {
  const f = forge();
  const owner = createFactoryLaunchRecovery(f.deps);
  await owner.handle(f.event);
  f.head.attempt = 2;
  f.head.conclusion = "success";
  f.event.pr.checkState = "passing";
  await owner.observe(f.event);
  f.event.pr.checkState = "failing";
  await owner.observe(f.event);
  await owner.observe(f.event);
  expect(f.effects.filter(s => s === "report/held")).toHaveLength(1);
  expect(f.posts).toHaveLength(1);
});

it.each(["model", "backend", "account", "thread", "match"])(
  "pins owner billing and consumes the final turn admission once (%s)", async fault => {
    const admissions = new RecoveryTurnAdmissions();
    const owner = { backend: "codex" as const, threadId: "owner", model: "chosen" };
    const reserve = vi.fn(async () => {});
    await admissions.submit(owner, reserve, async id => {
      const entry = { id, threadId: fault === "thread" ? "other" : "owner",
        backend: fault === "backend" ? "claude" as const : "codex" as const };
      const target = { model: fault === "model" ? "other" : "chosen",
        routedApiKeyId: fault === "account" ? "other" : undefined };
      if (fault === "match") await admissions.take(entry, target);
      else expect(() => admissions.take(entry, target)).toThrow(/recovery/i);
      expect(() => admissions.take({ ...owner, id }, owner)).toThrow(/recovery/i);
    });
    expect(reserve).toHaveBeenCalledTimes(fault === "match" ? 1 : 0);
  },
);

it("relinquishes a busy conflict branch before claiming the PR", async () => {
  const f = fixture();
  f.event.pr.mergeState = "conflicting";
  const claimWorkspace = vi.fn(async () => false);
  const peer = createFactoryLaunchRecovery({ ...f.deps, readAutomation: async () => undefined });
  await peer.handle({ ...f.event, claimWorkspace });
  expect(claimWorkspace).not.toHaveBeenCalled();
  const engine = createFactoryLaunchRecovery(f.deps);
  await engine.handle({ ...f.event, claimWorkspace });
  expect(claimWorkspace).toHaveBeenCalledOnce();
  expect(engine.receipt(f.event.pr)).toBeUndefined();
  expect(f.effects).toEqual([]);
});

it("charges both the initial resolver and the high-risk fallback exactly once across replay", async () => {
  const f = fixture();
  f.event.pr.mergeState = "conflicting";
  const charges: string[] = [];
  f.deps.reserveSpend = async request => {
    charges.push(request.kind + "/" + request.claimId);
    return async () => {};
  };
  f.deps.conflict = async input => {
    await input.recovery!.admitTurn("strong", "codex");
    await input.recovery!.admitTurn("strong", "codex", true);
    return null;
  };
  const receipt = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(charges).toEqual(["repair/" + receipt?.claimId + "/1", "fallback/" + receipt?.claimId + "/2"]);
  expect(receipt?.counters.repairTurns).toBe(2);
});

it.each(["ok", "retarget", "revoke", "lost", "denied"])(
  "checks the provider link and HTTP dispatch boundary using Forge (%s)", async fault => {
    const f = fixture();
    const { headSha, baseSha } = f.event.pr;
    const job = { id: 11, name: "Lint", run_id: 1, status: "completed", conclusion: "failure" };
    const head = { id: 1, workflow_id: 9, run_attempt: 1, event: "pull_request", head_sha: headSha,
      head_branch: "topic", status: "completed", conclusion: "failure",
      pull_requests: [{ number: 1, head: { ref: "topic", sha: headSha }, base: { ref: "main", sha: baseSha } }] };
    const base = { ...head, id: 2, head_sha: baseSha, head_branch: "main", event: "push",
      pull_requests: [], conclusion: "success" };
    let details = 0;
    const fetch = vi.fn(async () => {
      if (fault === "lost") throw new Error("ack lost");
      return Response.json({}, { status: fault === "denied" ? 403 : 201 });
    });
    f.deps.ci = createRecoveryCi(new ForgeCiClient({
      enabled: () => true, takeToken: () => true, gitlab: { readApi: vi.fn() }, fetch,
      githubToken: async () => {
        if (fault === "revoke") f.automation.paused = true;
        return "fixture-token";
      },
      read: async (_repo, path) => {
        if (path.includes("/runs?")) return { workflow_runs: [path.includes("branch=") ? base : head] };
        if (path.includes("/check-runs?")) return { check_runs: [job] };
        if (path.includes("/status?")) return { statuses: [] };
        if (path.endsWith("/logs")) return "The runner has received a shutdown signal";
        if (path.endsWith("/jobs/11")) return job;
        if (path.includes("/runs/1/jobs?")) return { jobs: [job] };
        if (path.includes("/runs/2/jobs?")) return { jobs: [{ ...job, id: 12, run_id: 2, conclusion: "success" }] };
        if (path.endsWith("/runs/2")) return base;
        if (path.endsWith("/runs/1")) {
          if (++details === 2 && fault === "retarget") head.pull_requests[0]!.base.sha = "f".repeat(40);
          return head;
        }
        throw new Error("unexpected route " + path);
      },
    }));
    const row = await createFactoryLaunchRecovery(f.deps).handle(f.event);
    const sent = !["revoke", "retarget"].includes(fault);
    expect(fetch).toHaveBeenCalledTimes(Number(sent));
    expect(row?.counters.failedJobRetries).toBe(Number(sent));
    expect(row?.phase).toBe(fault === "ok" || fault === "lost" ? "retry" : "held");
  },
);
