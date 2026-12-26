import type fc from "fast-check";
import { createRecoveryCi } from "../../factory-recovery-ci";
import type {
  FactoryRecoveryAutomation, FactoryRecoveryEvent, RecoveryDeps, RecoveryStore,
} from "../../factory-launch-recovery";

export function fixture(scheduler?: fc.Scheduler) {
  const event: FactoryRecoveryEvent = {
    backend: "codex", threadId: "owner", threadRef: "owner-ref", projectKey: "directory:/test",
    canAdmit: async () => true, claimWorkspace: async () => true,
    pr: {
      org: "example", repo: "test", number: 1, title: "Fixture", provider: "github.com",
      url: "https://github.com/example/test/pull/1", state: "failing", lifecycleState: "open",
      reviewState: "ready_for_review", checkState: "failing", mergeState: "mergeable",
      headSha: "a".repeat(40), baseSha: "b".repeat(40), headRefName: "topic", baseRefName: "main", commitShas: [],
    },
  };
  const automation: FactoryRecoveryAutomation = {
    mode: "live", paused: false, excludedThreadRefs: [], repairAuthority: "auto_push",
    planDigest: "plan", spendUsd: 3, turnMaxUsd: 1, models: { repair: "strong", decision: "jev-test" },
  };
  const candidate = "c".repeat(40);
  const rows = new Map<string, string>();
  const store: RecoveryStore = {
    read: id => rows.get(id),
    replace: (id, prior, next, alias) => {
      if (rows.get(id) !== prior || (alias && rows.has(alias))) return false;
      rows.set(id, next);
      if (alias) rows.set(alias, next);
      return true;
    },
  };
  const effects: string[] = [];
  const schedule = async (label: string) => { if (scheduler) await scheduler.schedule(Promise.resolve(), label); };
  let cause: "transient" | "regression" | "shared" | "unknown" | "repeat" = "transient";
  const deps: RecoveryDeps = {
    store, now: Date.now, costs: () => automation,
    readAutomation: async () => { await schedule("grants"); return automation; },
    check: async () => schedule("remote"),
    directory: async () => "/test",
    idle: () => true,
    validateModel: async () => {},
    ci: {
      inspect: async () => {
        effects.push("inspect");
        await schedule("read");
        return { runId: 1, baseRunId: 2, attempt: 1, jobs: [], outcome: cause };
      },
      retry: async (_event, _run, authorize, dispatch) => { await authorize(); dispatch(); effects.push("retry"); },
      observe: async () => { await schedule("result"); return "failed"; },
    },
    classify: async ({ reserved, authorize }) => {
      await authorize();
      reserved("jev-test", 0.01);
      return { answers: [{ choice: cause }] };
    },
    reserveSpend: async () => async () => {},
    repair: async (owner, _cwd, _evidence, model, authorize, admitRecovery) => {
      await admitRecovery();
      await authorize();
      effects.push("repair/" + owner.threadId + "/" + model);
      await schedule("terminal");
      return candidate;
    },
    verify: async input => {
      await input.authorize();
      effects.push("verify/" + input.headOid);
      await schedule("lint");
    },
    push: async input => {
      await input.authorize();
      effects.push("push/" + input.expectedRemoteOid + "/" + input.headOid);
    },
    conflict: async input => {
      effects.push("conflict");
      await input.recovery!.verify("/detached", candidate);
      return "ok";
    },
    report: (_event, row) => effects.push("report/" + row.phase),
  };
  return { deps, effects, event, candidate, automation, set: (value: typeof cause) => { cause = value; } };
}

export function forge(message = "The runner has received a shutdown signal", revision?: { head: string; base: string }) {
  const f = fixture();
  if (revision) {
    f.event.pr.headSha = revision.head;
    f.event.pr.baseSha = revision.base;
  }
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
