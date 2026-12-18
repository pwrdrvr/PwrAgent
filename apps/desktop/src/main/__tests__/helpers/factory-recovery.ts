import type fc from "fast-check";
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
    store, now: Date.now,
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
