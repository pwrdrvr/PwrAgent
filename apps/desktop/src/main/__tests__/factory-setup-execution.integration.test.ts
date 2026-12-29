import { expect, it, vi } from "vitest";
import {
  approvableSetupGrants, awaitsSetupApproval, offeredSetupGrants, setupNeedsInput,
} from "@pwragent/shared/setup-proposal";
import { launchApproval } from "../../renderer/src/features/factory/factory-launch-policy";
import { StateDb } from "../state/state-db";
import { journeyLanding, documentPatch } from "./helpers/factory-journey-landing";
import { journeyOperator, missingInputs, reportedApproval } from "./helpers/factory-journey-operator";
import { journeyOwner } from "./helpers/factory-journey-owner";
import { journeyRepository } from "./helpers/factory-journey-project";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const value = (rows: { setting: string; value: unknown }[] | undefined, setting: string) =>
  rows?.find(row => row.setting === setting)?.value;

it("takes the reported setup from blocked to one ready PR and, only after its own approval, one merge", async () => {
  const { tempDir, dbPath } = createTempStateDb("setup-execution-");
  let db = StateDb.open(dbPath);
  let operator: ReturnType<typeof journeyOperator> | undefined;
  let runtime: ReturnType<ReturnType<typeof journeyOwner>["start"]> | undefined;
  try {
    const project = journeyRepository(tempDir, ["topic"], "tests");
    const { projectKey, base, git, remote } = project;
    const branch = project.branches[0]!;
    operator = journeyOperator(tempDir, projectKey, base, ["topic"], db);
    const { setup } = operator;
    const journey = journeyOwner(project, setup);
    const { events, observed, pulls } = journey;
    journey.controls.busy = false;
    runtime = journey.start(db);

    // The operator approves everything that can take effect. Semi-auto stays blocked.
    let proposal = await operator.propose();
    expect(approvableSetupGrants(proposal.plan)).toEqual(reportedApproval);
    proposal = await operator.approve(proposal, reportedApproval);
    expect(proposal.status).toBe("partial");
    expect(proposal.outcome?.remaining.every(row => row.grant === "semi_auto")).toBe(true);
    await runtime.wake();
    expect(events).toEqual([]);

    // Asking again cannot loop: nothing is approvable, and an unchanged refresh keeps the version.
    proposal = await operator.refresh(proposal);
    expect(awaitsSetupApproval(proposal)).toBe(false);
    expect(setupNeedsInput(proposal.plan)).toBe(true);
    expect(offeredSetupGrants(proposal.plan)).not.toContain("auto_merge_low");
    const { version } = proposal;
    for (let index = 0; index < 3; index++) proposal = await operator.refresh(proposal);
    expect(proposal.version).toBe(version);

    // Supplying the missing inputs grants nothing by itself.
    await operator.configure(missingInputs, true);
    await runtime.wake();
    expect(events).toEqual([]);
    proposal = await operator.refresh(proposal);
    expect(awaitsSetupApproval(proposal)).toBe(true);
    expect(approvableSetupGrants(proposal.plan)).toEqual(["semi_auto"]);
    expect(offeredSetupGrants(proposal.plan)).toContain("auto_merge_low");

    // Semi-auto alone runs the branch to one ready PR and leaves merging to the operator.
    proposal = await operator.approve(proposal, ["semi_auto"]);
    expect(proposal.status).toBe("applied");
    expect(value(proposal.outcome?.readback, "mergeAuthority")).toBe("observe");
    const restart = () => {
      runtime!.dispose();
      setup.dispose();
      db.close();
      db = StateDb.open(dbPath);
      operator!.reopen(db);
      runtime = journey.start(db);
    };
    await runtime.wake();
    expect(events).toEqual(["topic:investigate"]);
    restart();
    for (let index = 0; index < 5; index++) await runtime.wake();
    expect(events.map(event => event.slice("topic:".length))).toEqual(["investigate", "review", "repair", "fetch",
      "test", "lint", "typecheck", "lint:boundaries", "build", "push", "create", "attach", "observe"]);
    expect(pulls.size).toBe(1);
    expect(observed).toHaveLength(1);
    const publication = observed[0]!;
    const { headOid } = publication;
    expect(headOid).toBe(git(remote, "rev-parse", "refs/heads/topic"));
    expect(publication).toMatchObject({ projectKey, baseOid: base, reviewedHeadOid: headOid });
    expect(git(branch.worktreePath, "log", "--format=%G?", base + ".." + headOid)).toBe("G\nG\nG");

    // The gate reads the real change on the published head.
    const range = [base + ".." + headOid];
    const patches = git(branch.worktreePath, "diff", "--numstat", ...range).split("\n").map(row => {
      const [additions, deletions, path] = row.split("\t");
      return { path: path!, status: "modified" as const, additions: Number(additions), deletions: Number(deletions),
        patch: git(branch.worktreePath, "diff", ...range, "--", path!) };
    });
    expect(patches.map(file => file.path)).toEqual(["tests/check.cjs", "tests/count.cjs"]);
    const landing = journeyLanding(setup.read, { ...publication, reviewedHeadOid: headOid }, patches);
    const { merges, requests } = landing.forge;
    const deliver = landing.start(db);
    expect(await deliver()).toMatchObject({ recommendation: "merge", assessment: { band: "low" } });
    expect(merges).toEqual([]);

    // The merge permission is a separate request with a separate approval.
    let merge = await operator.propose();
    expect(approvableSetupGrants(merge.plan)).toEqual([]);
    expect(offeredSetupGrants(merge.plan)).toContain("auto_merge_low");
    merge = await operator.approve(merge, ["auto_merge_low"]);
    expect(merge.status).toBe("applied");
    expect(value(merge.outcome?.readback, "mergeAuthority")).toBe("auto_low");
    await Promise.all([deliver(), deliver()]);
    expect((await deliver())?.status).toBe("merged");
    restart();
    expect(value((await operator.status(merge.id)).outcome?.readback, "mergeAuthority")).toBe("auto_low");
    expect((await landing.start(db)())?.status).toBe("merged");
    for (let index = 0; index < 2; index++) await runtime.wake();
    expect(merges).toEqual([headOid + "/" + base]);
    expect(requests).toEqual([base]);
    expect(pulls.size).toBe(1);
    expect(events.filter(event => event === "topic:create" || event === "topic:push")).toHaveLength(2);
  } finally {
    runtime?.dispose();
    operator?.setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
  }
}, 90_000);

const projectKey = "directory:/test/orchard";
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const moved = "c".repeat(40);

type Case = {
  name: string;
  optIn?: false;
  reason: string;
  change(state: {
    forge: ReturnType<typeof journeyLanding>["forge"]; operator: ReturnType<typeof journeyOperator>;
  }): unknown;
  patch?: typeof documentPatch;
  /** Restores what the gate asked for, on the same publication. */
  resolve?(forge: ReturnType<typeof journeyLanding>["forge"]): void;
};
const approval = (commitOid: string) => ({ actor: "reviewer", actorKind: "human" as const, source: "github" as const, commitOid, approvedAt: 1 });

const cases: Case[] = [
  { name: "observation only", optIn: false, change: () => {}, reason: "Observation only." },
  { name: "no required checks", reason: "No required checks are configured",
    change: ({ forge }) => { forge.overrides = { requiredChecks: [] }; }, resolve: forge => { forge.overrides = {}; } },
  { name: "an unreadable check list", reason: "Unable to verify required checks",
    change: ({ forge }) => { forge.overrides = { requiredChecks: undefined }; }, resolve: forge => { forge.overrides = {}; } },
  { name: "a required check that has not passed", reason: "Waiting for required check Test",
    change: ({ forge }) => { forge.overrides = { successfulChecks: ["Lint", "Build", "Desktop E2E"] }; },
    resolve: forge => { forge.overrides = {}; } },
  { name: "a stale head", reason: "independent review covering ccccccc", change: ({ forge }) => { forge.live.headOid = moved; } },
  { name: "a stale base", reason: "independent review covering aaaaaaa", change: ({ forge }) => { forge.live.baseOid = moved; } },
  { name: "missing model data", reason: "The decision is missing", change: ({ forge }) => { forge.answered = false; } },
  { name: "missing human approvals", reason: "0/1 human approvals",
    change: ({ forge }) => {
      forge.policy.seats.byBand.low = 1;
      forge.overrides = { approvals: [approval(moved)] };
    },
    resolve: forge => { forge.overrides = { approvals: [approval(headOid)] }; } },
  { name: "a protected path", reason: "touches sensitive path", change: () => {},
    patch: [{ path: "src/auth/login.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n+allow()" }] },
  { name: "a code change", reason: "medium risk · 0/1 human approvals", change: () => {},
    patch: [{ path: "src/boxes.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n+count()" }] },
  { name: "a revoked opt-in", reason: "Observation only.",
    change: ({ operator }) => operator.configure({ mergeAuthority: "observe" }) },
  { name: "paused automation", reason: "Verify the project, selected decision model and spending authority.", change: ({ operator }) => operator.configure({ paused: true }) },
  { name: "an excluded thread", reason: "Verify the project, selected decision model and spending authority.",
    change: ({ operator }) => operator.configure({ excludedThreadRefs: operator.setup.refs }) },
  { name: "an opt-in revoked at dispatch", reason: "Observation only.",
    change: ({ forge, operator }) => {
      forge.beforeMerge = async () => { await operator.configure({ mergeAuthority: "observe" }); };
    } },
];

const publicationFor = ({ setup }: ReturnType<typeof journeyOperator>) => ({
  projectKey, repository: "sample/orchard", prNumber: 1, prUrl: "https://github.com/sample/orchard/pull/1",
  threadId: "topic", threadRef: setup.refs[0]!, threadBackend: "codex", headOid, reviewedHeadOid: headOid, baseOid,
});

async function grantLowRiskMerge(operator: ReturnType<typeof journeyOperator>, optIn = true) {
  await operator.approve(await operator.propose(), reportedApproval);
  await operator.configure(missingInputs, true);
  const granted = await operator.approve(await operator.propose(), optIn ? ["semi_auto", "auto_merge_low"] : ["semi_auto"]);
  expect(granted.status).toBe("applied");
  expect(value(granted.outcome?.readback, "mergeAuthority")).toBe(optIn ? "auto_low" : "observe");
}

it.each(cases)("holds an approved low-risk merge for $name through redelivery and restart", async test => {
  const { tempDir, dbPath } = createTempStateDb("setup-held-");
  let db = StateDb.open(dbPath);
  const operator = journeyOperator(tempDir, projectKey, baseOid, ["topic"], db);
  try {
    await grantLowRiskMerge(operator, test.optIn);
    const landing = journeyLanding(operator.setup.read, publicationFor(operator), test.patch);
    const { forge } = landing;
    await test.change({ forge, operator });
    let deliver = landing.start(db);
    const restart = () => {
      operator.setup.dispose();
      db.close();
      db = StateDb.open(dbPath);
      operator.reopen(db);
      deliver = landing.start(db);
    };
    const gate = await deliver();
    expect(gate?.reason).toContain(test.reason);
    expect(gate?.status).not.toBe("merged");
    await deliver();
    expect(forge.merges).toEqual([]);
    if (test.resolve) {
      test.resolve(forge);
      const resolved = await deliver();
      expect(resolved?.status, resolved?.reason).toBe("merged");
    }
    const merges = test.resolve ? [headOid + "/" + baseOid] : [];
    restart();
    await deliver();
    expect((await deliver())?.status === "merged").toBe(!!test.resolve);
    expect(forge.merges).toEqual(merges);
    expect(forge.requests.length).toBeLessThanOrEqual(1);
  } finally {
    operator.setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("asks for a person instead of buying a second decision when the owner restarts before merging", async () => {
  const { tempDir, dbPath } = createTempStateDb("setup-restart-");
  let db = StateDb.open(dbPath);
  const operator = journeyOperator(tempDir, projectKey, baseOid, ["topic"], db);
  try {
    await grantLowRiskMerge(operator);
    const landing = journeyLanding(operator.setup.read, publicationFor(operator));
    const { forge } = landing;
    forge.overrides = { successfulChecks: [] };
    expect((await landing.start(db)())?.status).toBe("waiting_review_and_ci");
    operator.setup.dispose();
    db.close();
    db = StateDb.open(dbPath);
    operator.reopen(db);
    forge.overrides = {};
    const deliver = landing.start(db);
    for (let index = 0; index < 2; index++) {
      expect(await deliver()).toMatchObject({
        status: "waiting_review_and_ci", reason: "This assessment was already claimed. Inspect the prior decision and use human review.",
      });
    }
    expect(forge).toMatchObject({ requests: [baseOid], merges: [] });
  } finally {
    operator.setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

// The reported request: one approval for every step, with a coding maximum that fits the daily limit but not a whole branch.
it.each(["the next UTC day", "a raised limit"] as const)(
  "finishes a branch that ran out of its daily limit during review after %s", async (until) => {
    const { tempDir, dbPath } = createTempStateDb("setup-daily-limit-");
    const db = StateDb.open(dbPath);
    let operator: ReturnType<typeof journeyOperator> | undefined;
    let runtime: ReturnType<ReturnType<typeof journeyOwner>["start"]> | undefined;
    try {
      const project = journeyRepository(tempDir, ["topic"], "tests");
      operator = journeyOperator(tempDir, project.projectKey, project.base, ["topic"], db);
      const { setup } = operator;
      const { models } = missingInputs;
      const proposal = await operator.propose({ models, dailyUsd: 5, semiAuto: true });
      expect(proposal.plan.prerequisites).toEqual([]);
      const applied = await operator.approve(proposal,
        [...proposal.plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
        { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 2 });
      expect(applied.status).toBe("applied");
      const journey = journeyOwner(project, setup);
      journey.controls.busy = false;
      runtime = journey.start(db);
      for (let index = 0; index < 4; index++) await runtime.wake();
      expect(journey.events).toEqual(["topic:investigate", "topic:review"]);
      const waiting = runtime.store.get("codex", "topic")!;
      expect(waiting.failed).toBeUndefined();
      expect(waiting.heldUntil! % 86_400_000).toBe(0);
      expect(waiting.heldUntil).toBeGreaterThan(Date.now());
      const notes = waiting.log!.filter(({ detail }) => detail?.startsWith("Needs $"));
      // Further observations neither retry nor write while the thread waits.
      expect(notes).toHaveLength(1);
      // The stored note names the refused step and keeps its whole reason, advice included.
      expect(notes[0]).toMatchObject({ stepId: "review", detail: expect.stringMatching(
        /^Needs \$2\.00; \$\d\.\d\d left of \$5\.00 \(Project setup\)\. Held until 00:00 UTC, or raise the daily limit in Project setup, then resume\.$/) });

      if (until === "a raised limit") {
        await operator.configure({ spendUsd: 10 });
        // Resume for this thread.
        const { heldUntil: _, ...resumed } = waiting;
        expect(runtime.store.compareAndSet(waiting, resumed)).toBe(true);
      } else {
        vi.useFakeTimers({ toFake: ["Date"], now: waiting.heldUntil! + 1 });
        runtime.dispose();
        runtime = journey.start(db);
      }
      for (let index = 0; index < 5; index++) await runtime.wake();
      expect(journey.events.slice(2, 3)).toEqual(["topic:repair"]);
      expect(journey.events.at(-1)).toBe("topic:observe");
      expect(journey.pulls.size).toBe(1);
    } finally {
      vi.useRealTimers();
      runtime?.dispose();
      operator?.setup.dispose();
      db.close();
      removeTempStateDbDir(tempDir);
    }
  }, 60_000);

it("retries an interrupted turn when the operator asks, under the same daily limit, and finishes the branch", async () => {
  const { tempDir, dbPath } = createTempStateDb("setup-retry-turn-");
  const db = StateDb.open(dbPath);
  let operator: ReturnType<typeof journeyOperator> | undefined;
  let runtime: ReturnType<ReturnType<typeof journeyOwner>["start"]> | undefined;
  try {
    const project = journeyRepository(tempDir, ["topic"], "tests");
    operator = journeyOperator(tempDir, project.projectKey, project.base, ["topic"], db);
    const proposal = await operator.propose({ models: missingInputs.models, dailyUsd: 5, semiAuto: true });
    await operator.approve(proposal, [...proposal.plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
      { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 1 });
    const journey = journeyOwner(project, operator.setup, { interrupted: "topic" });
    journey.controls.busy = false;
    runtime = journey.start(db);
    for (let index = 0; index < 4; index++) await runtime.wake();
    // A failed turn never starts again on its own.
    expect(journey.events).toEqual(["topic:investigate"]);
    const consent = launchApproval(await runtime.item("topic"))!;
    expect(consent.label).toMatch(/^Retry Investigate/);
    await expect(runtime.approve({ projectKey: project.projectKey, backend: "codex", threadId: "topic", ...consent.request }))
      .resolves.toEqual({ ok: true, action: "step_started" });
    for (let index = 0; index < 5; index++) await runtime.wake();
    expect(journey.events.slice(0, 4)).toEqual(["topic:investigate", "topic:investigate", "topic:review", "topic:repair"]);
    expect(journey.pulls.size).toBe(1);
    // The interrupted turn keeps its reservation. The retry paid for its own.
    expect(db.raw.prepare("SELECT sum(micros) FROM factory_launch_days").pluck().get()).toBe(4_000_000);
  } finally {
    runtime?.dispose();
    operator?.setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
  }
}, 60_000);
