import fc from "fast-check";
import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import { createFactoryStoppedTurns } from "../factory/factory-stopped-turns";
import { expect, it } from "vitest";
import type { FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { createFactoryAutomaticScheduler, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { factoryLaunchStages } from "../factory-launch-owner";
import { runFactoryChecks } from "../factory/factory-launch-verify";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

const sequence = ["investigate", "review", "rebase", "verify", "open_pr"];
const ids = (events: FactoryLaunchInput[]) => events.map((event) => event.step.id);

it.each(["dispose", "pause"])("stops verification on scheduler %s during checkout confirmation", async reason => {
  const { ports, item } = automaticFixture();
  const owner = createFactoryAutomaticScheduler(ports);
  const advance = ports.owner.advance;
  let confirmations = 0;
  let starts = 0;
  ports.owner.advance = async input => {
    if (input.step.kind !== "verify") return advance(input);
    await runFactoryChecks(input, {
      prepare: async () => ({
        commands: [["test"]],
        async confirm() {
          confirmations++;
          if (reason === "dispose") owner.dispose();
          else {
            const run = item().run!;
            ports.store.compareAndSet(run, { ...run, heldUntil: 10000 });
          }
        },
      }),
      async run() { starts++; return { exitCode: 0, stdout: "", stderr: "" }; },
    }, () => {}).catch(() => {});
    return { status: "blocked", reason: "interrupted" };
  };
  owner.request();
  await owner.drain();
  owner.dispose();
  expect({ confirmations, starts }).toEqual({ confirmations: 1, starts: 0 });
});

it("runs the saved gates in order, and only once across duplicate observations and restart", async () => {
  const { ports, errors, events } = automaticFixture();
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  owner.request();
  await owner.drain();
  owner.dispose();
  const restart = createFactoryAutomaticScheduler(ports);
  restart.request();
  await restart.drain();
  expect(errors).toEqual([]);
  expect(ids(events)).toEqual(sequence);
});

it.each([false, true])("resumes the original repair on a new signed head before applying Commit pause=%s", async (pause) => {
  const { ports, events, checkout, errors, item, setup, identity, projectKey } = automaticFixture();
  if (pause) setup.workflow.steps.find((step) => step.id === "commit")!.gate = "pause";
  const proceed = () => ({ ...identity, projectKey, stepId: "commit", override: "continue_gate" as const,
    approval: { headOid: item().headOid!, baseOid: item().git.baseTipCommit!, policyKey: item().policyKey! } });
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "review") return complete(input);
    if (!input.resume) {
      await input.authorize();
      events.push(input);
      return { status: "running", turnId: "repair" };
    }
    expect(input.claimId).toBe(events[1]!.claimId);
    const proof = await complete(input);
    if (proof.status !== "completed") throw new Error("Expected review receipt");
    return { ...proof, investigation: { ...proof.evidence, stepId: "investigate" } };
  };
  const before = createFactoryAutomaticScheduler(ports);
  if (pause) await before.approve(proceed());
  else before.request();
  await before.drain();
  before.dispose();
  expect(item().run?.running?.turnId).toBe("repair");
  checkout.headOid = "c".repeat(40);
  const after = createFactoryAutomaticScheduler(ports);
  after.request();
  await after.drain();
  if (pause) {
    expect(item().run?.running).toBeUndefined();
    expect(item().run?.done.map((step) => step.stepId)).toEqual(["investigate", "review"]);
    expect(item().disposition.pausedAfter?.step.id).toBe("commit");
    await after.approve(proceed());
    await after.drain();
  }
  expect(errors).toEqual([]);
  expect(ids(events.filter((input) => !input.resume))).toEqual(sequence);
  expect(item().run?.done.every((receipt) => receipt.headOid === checkout.headOid)).toBe(true);
});

it("a base-only refresh repeats review and refresh before verification", async () => {
  const { ports, events, git } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    const receipt = await complete(input);
    if (input.step.kind === "rebase" && receipt.status === "completed") {
      git.baseTipCommit = "d".repeat(40);
      receipt.evidence.baseOid = git.baseTipCommit;
    }
    return receipt;
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual([...sequence.slice(0, 3), ...sequence]);
});

it("only an exact operator decision opens a ready PR under ask authority", async () => {
  const { ports, events, item, identity, projectKey } = automaticFixture("ask");
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual(sequence.slice(0, -1));
  const current = item();
  const approval = { headOid: current.headOid!, baseOid: current.git.baseTipCommit!, policyKey: current.policyKey! };
  const request = { ...identity, projectKey, stepId: "open_pr", approval };
  await expect(owner.approve({ ...request, instanceId: "peer" })).rejects.toThrow("local");
  for (const key of Object.keys(approval)) {
    await expect(owner.approve({ ...request, approval: { ...approval, [key]: "stale" } })).rejects.toThrow("stale");
  }
  await expect(owner.approve(request)).resolves.toEqual({ ok: true, action: "opened_pr" });
  await expect(owner.approve(request)).rejects.toThrow("stale");
  expect(ids(events)).toEqual(sequence);
  expect(events.at(-1)?.approved).toBe(true);
});

it.each(["failed", "interrupted", "cancelled"] as const)("never accepts a stopped turn as part of Retry Verify (%s)", async status => {
  for (const known of [false, true]) {
    const { ports, item, identity, projectKey, activity } = automaticFixture();
    const complete = ports.owner.advance;
    let starts = 0;
    ports.owner.advance = async input => {
      if (input.step.kind !== "verify") return complete(input);
      starts++;
      return { status: "blocked", reason: "Verify failed" };
    };
    const scheduler = createFactoryAutomaticScheduler(ports);
    scheduler.request();
    await scheduler.drain();
    const failed = item().run!.failed!;
    const approval = { headOid: failed.headOid!, baseOid: failed.baseOid!, policyKey: failed.policyKey! };
    const request = { ...identity, projectKey, stepId: "verify", approval, verifyRetry: { ...approval, failedAt: failed.at } };
    const turns = createFactoryStoppedTurns();
    const turnId = "later";
    let latestTurnId = turnId;
    if (known) {
      turns.observe(identity.threadId, turnId, status);
      activity.stoppedTurn = turns.waiting(identity.threadId);
      expect(factoryVerifyRecovery(item())?.retry).toBeUndefined();
      expect(item().disposition.stoppedTurn?.turnId).toBe(turnId);
    }
    ports.confirm = async (row, selection) => {
      const decision = turns.decide(identity.threadId, row.run, selection, {
        working: false, latestTurnId, latestStatus: status,
      });
      if (!decision.ready) throw new Error("Review the stopped turn.");
    };
    ports.acceptStoppedTurn = (_, id) => {
      turns.accept(identity.threadId, id);
      activity.stoppedTurn = turns.waiting(identity.threadId);
    };
    await expect(scheduler.approve(request)).rejects.toThrow();
    activity.stoppedTurn = turns.waiting(identity.threadId);
    expect(activity.stoppedTurn?.turnId).toBe(turnId);
    const consent = { ...identity, projectKey, stepId: "verify", approval: { ...approval, stoppedTurnId: turnId } };
    await expect(scheduler.approve({ ...consent, approval: { ...approval, stoppedTurnId: "older" } })).rejects.toThrow();
    expect(turns.waiting(identity.threadId)?.turnId).toBe(turnId);
    await expect(scheduler.approve(consent)).resolves.toMatchObject({ action: "turn_accepted" });
    await scheduler.drain();
    expect(starts).toBe(1);
    expect(factoryVerifyRecovery(item())?.retry?.verifyRetry).toEqual(request.verifyRetry);
    latestTurnId = "newer";
    await expect(scheduler.approve(request)).rejects.toThrow("stopped turn");
    activity.stoppedTurn = turns.waiting(identity.threadId);
    expect(activity.stoppedTurn?.turnId).toBe("newer");
    await expect(scheduler.approve(consent)).rejects.toThrow();
    await scheduler.approve({ ...consent, approval: { ...approval, stoppedTurnId: latestTurnId } });
    expect(starts).toBe(1);
    await expect(scheduler.approve(request)).resolves.toMatchObject({ action: "verifying" });
    await scheduler.drain();
    expect(starts).toBe(2);
    scheduler.dispose();
  }
});

it("binds a Verify retry to one failed attempt, even when a later attempt fails at the same range", async () => {
  const { ports, item, identity, projectKey, activity } = automaticFixture("ask");
  const complete = ports.owner.advance;
  let attempts = 0;
  ports.owner.advance = async input => {
    if (input.step.kind !== "verify") return complete(input);
    attempts++;
    return attempts < 3 ? { status: "blocked", reason: "Verify failed" } : complete(input);
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const { headOid, baseOid, policyKey, at } = item().run!.failed!;
  const approval = { headOid: headOid!, baseOid: baseOid!, policyKey: policyKey! };
  const request = { ...identity, projectKey, stepId: "verify", approval, verifyRetry: { ...approval, failedAt: at } };
  activity.agentRunning = true;
  await expect(owner.approve(request)).rejects.toThrow();
  activity.agentRunning = false;
  for (const field of ["headOid", "baseOid", "policyKey"]) {
    const stale = { ...approval, [field]: "f".repeat(approval.headOid.length) };
    await expect(owner.approve({ ...request, approval: stale, verifyRetry: { ...stale, failedAt: at } }))
      .rejects.toThrow(/changed/);
  }
  expect(attempts).toBe(1);
  // Keep the clock frozen across both failures.
  await Promise.allSettled([owner.approve(request), owner.approve(request)]);
  await owner.drain();
  expect(attempts).toBe(2);
  await expect(owner.approve(request)).rejects.toThrow(/stale|changed/);
  expect(attempts).toBe(2);
  const fresh = { ...request, verifyRetry: { ...approval, failedAt: item().run!.failed!.at } };
  await expect(owner.approve(fresh)).resolves.toEqual({ ok: true, action: "verifying" });
  await owner.drain();
  expect(attempts).toBe(3);
  expect(item().run?.failed).toBeUndefined();
  expect(item().disposition.nextStep?.step.kind).toBe("open_pr");
  owner.dispose();
});

it("admits only the displayed Verify once across competing viewers and changing grants", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (s, revoke) => {
    const { ports, item, identity, projectKey, setup } = automaticFixture("ask");
    const complete = ports.owner.advance;
    ports.owner.advance = input => input.step.kind === "verify"
      ? Promise.resolve({ status: "blocked", reason: "Check failed" }) : complete(input);
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    const failed = item().run!.failed!;
    const approval = { headOid: failed.headOid!, baseOid: failed.baseOid!, policyKey: failed.policyKey! };
    const request = { ...identity, projectKey, stepId: "verify", approval, verifyRetry: { ...approval, failedAt: failed.at } };
    let live = true;
    let starts = 0;
    ports.ready = () => live;
    ports.discover = () => s.schedule(Promise.resolve([item()]), "read");
    ports.owner.readSetup = () => s.schedule(Promise.resolve(structuredClone(setup)), "setup");
    ports.confirm = () => s.schedule(Promise.resolve(), "checkout");
    let unauthorized = false;
    ports.owner.advance = async () => {
      if (!live) unauthorized = true;
      starts++;
      return { status: "blocked", reason: "Still failing" };
    };
    const change = s.schedule(Promise.resolve(), "role change").then(() => { live = !revoke; });
    let done = false;
    const end = Promise.allSettled([change, owner.approve(request), owner.approve(request)])
      .then(() => owner.drain()).then(() => { done = true; });
    await drainSchedulerUntil(s, () => done);
    await end;
    expect(unauthorized).toBe(false);
    expect(starts).toBeLessThanOrEqual(1);
    if (!revoke) expect(starts).toBe(1);
    owner.dispose();
  }), { numRuns: dstRunCount(8) });
});

it("a failed verification persists across wakes and never opens a PR", async () => {
  const { ports, events, item } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => input.step.kind === "verify"
    ? { status: "blocked", reason: "Lint failed" } : complete(input);
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  owner.request();
  await owner.drain();
  expect(item().run?.failed?.reason).toBe("Lint failed");
  expect(ids(events)).toEqual(sequence.slice(0, 3));
});

it.each(["observe", "off"] as const)("lowering to %s during a pending claim blocks dispatch and restart", async (mode) => {
  const { ports, setup } = automaticFixture();
  let attempts = 0;
  let dispatched = 0;
  ports.owner.advance = async (input) => {
    attempts++;
    setup.localPolicy = { autopilotMode: mode };
    setup.effectiveMode = mode;
    await input.authorize();
    dispatched++;
    return { status: "running" };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  owner.dispose();
  const restart = createFactoryAutomaticScheduler(ports);
  restart.request();
  await restart.drain();
  restart.dispose();
  expect(setup.automation.mode).toBe("live");
  expect({ attempts, dispatched }).toEqual({ attempts: 1, dispatched: 0 });
});

it("observes every independent hold before claiming", async () => {
  const check = async (mask: number) => {
    const { ports, setup, activity, git, events, item } = automaticFixture();
    activity.agentRunning = Boolean(mask & 1);
    setup.automation.paused = Boolean(mask & 2);
    if (mask & 4) setup.automation.excludedThreadRefs.push(item().threadRef);
    setup.ownership.complete = !(mask & 8);
    if (mask & 16) setup.automation.mode = "observe";
    if (mask & 32) git.dirtyFiles = 1;
    if (mask & 64) git.baseAheadCommitCount = 0;
    if (mask & 128) setup.automation.spendUsd = 0;
    if (mask & 256) setup.plan.digest = "changed";
    if (mask & 512) setup.localPolicy = { autopilotMode: "observe" };
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    expect(ids(events)).toEqual(mask === 0 ? sequence : []);
    expect(Boolean(item().run)).toBe(mask === 0);
  };
  await check(0);
  for (let bit = 1; bit <= 512; bit *= 2) await check(bit);
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 1023 }), check), { numRuns: dstRunCount(20) });
});

it("two simultaneous owners can initiate at most once and a live hold dominates every late authorization", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (s, revoke) => {
    const { ports, setup, item, errors } = automaticFixture();
    const initial = item();
    let initiated = 0;
    let effects = 0;
    let live = true;
    ports.discover = () => s.schedule(Promise.resolve([initial]), "snapshot");
    ports.owner.readSetup = () => s.schedule(Promise.resolve(structuredClone(setup)), "setup");
    ports.confirm = () => s.schedule(Promise.resolve(), "activity");
    ports.ready = () => live;
    ports.owner.advance = async (input) => {
      if (!input.resume) initiated++;
      await s.schedule(Promise.resolve(), "effect");
      await input.authorize();
      if (live) effects++;
      else throw new Error("Stale authority");
      return { status: "running" };
    };
    const owners = [createFactoryAutomaticScheduler(ports), createFactoryAutomaticScheduler(ports)];
    const hold = s.schedule(Promise.resolve(), "lease change").then(() => { live = !revoke; });
    for (const owner of owners) owner.request();
    let done = false;
    const drained = Promise.all([...owners.map((owner) => owner.drain()), hold]).then(() => { done = true; });
    await drainSchedulerUntil(s, () => done);
    await drained;
    expect(initiated).toBeLessThanOrEqual(1);
    expect(effects).toBeLessThanOrEqual(initiated);
    expect(errors.map(String)).not.toContain("Error: Stale authority");
    if (!revoke) expect(effects).toBe(1);
  }), { numRuns: dstRunCount(12) });
});

it("a burst of duplicate observations pays for one discovery, including the last worktree", async () => {
  const { ports, item } = automaticFixture();
  const held = { ...item(), agentRunning: true };
  let discoveries = 0;
  const admitted: string[] = [];
  ports.owner.advance = async (input) => {
    await input.authorize();
    admitted.push(input.threadId);
    return { status: "running" };
  };
  ports.discover = async () => {
    discoveries++;
    return [...Array.from({ length: 15 }, (_, index) => ({
      ...held, key: `thread:codex:${index}` as const, threadId: String(index),
    })), item()];
  };
  const owner = createFactoryAutomaticScheduler(ports);
  for (let event = 0; event < 16; event++) owner.request();
  await owner.drain();
  expect(discoveries).toBe(1);
  expect(admitted).toEqual(["ordinary"]);
});

it("an operator hold saved during a handoff survives the late acknowledgement", async () => {
  const { ports, item, events } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    const result = await complete(input);
    const running = item().run!;
    ports.store.compareAndSet(running, { ...running, heldUntil: 999 });
    return result;
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual(["investigate"]);
  expect(item().run).toMatchObject({ heldUntil: 999, done: [] });
});

it("a lost publication acknowledgement resumes one claim only on the next observation", async () => {
  const { ports, events, item } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "open_pr" || input.resume) return complete(input);
    await input.authorize();
    events.push(input);
    return { status: "running" };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual(sequence);
  const claimId = item().run?.running?.claim?.claimId;
  owner.dispose();
  const restarted = createFactoryAutomaticScheduler(ports);
  restarted.request();
  await restarted.drain();
  expect(events.at(-1)).toMatchObject({ resume: true, claimId });
  expect(ids(events.filter((event) => !event.resume))).toEqual(sequence);
});

it("admits an explicitly attested zero turn cost and holds unknown or invalid bounds", async () => {
  for (const turnMaxUsd of [0, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { setup, ports, events } = automaticFixture();
    setup.automation.turnMaxUsd = turnMaxUsd;
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    expect(ids(events)).toEqual(turnMaxUsd === 0 ? sequence : []);
  }
});

it.each([false, true])("an interrupted verification cannot strand a new base or certify it with the old receipt (pause=%s)", async (pause) => {
  const { ports, events, item, git, setup, projectKey, identity } = automaticFixture();
  if (pause) setup.workflow.steps.find((step) => step.id === "commit")!.gate = "pause";
  const proceed = () => ({ ...identity, projectKey, stepId: "commit", override: "continue_gate" as const,
    approval: { headOid: item().headOid!, baseOid: item().git.baseTipCommit!, policyKey: item().policyKey! } });
  const firstBase = git.baseTipCommit;
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "verify" || input.baseOid !== firstBase) return complete(input);
    await input.authorize();
    events.push(input);
    return { status: "running" };
  };
  const first = createFactoryAutomaticScheduler(ports);
  if (pause) await first.approve(proceed());
  else first.request();
  await first.drain();
  first.dispose();
  expect(item().run?.running?.stepId).toBe("verify");
  git.baseTipCommit = "f".repeat(40);
  const second = createFactoryAutomaticScheduler(ports);
  second.request();
  await second.drain();
  if (pause) {
    expect(item().run?.running).toBeUndefined();
    expect(ids(events)).toEqual(sequence.slice(0, -1));
    await second.approve(proceed());
    await second.drain();
  }
  expect(ids(events)).toEqual([...sequence.slice(0, -1), ...sequence]);
  expect(item().run?.done.every((receipt) => receipt.baseOid === git.baseTipCommit)).toBe(true);
});

it.each(["review", "verify"])("replaces a stale %s receipt on the same range before publication", async (step) => {
  const { ports, events, item } = automaticFixture("ask");
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const prior = item().run!;
  const stale = structuredClone(prior);
  const receipt = stale.done.find((entry) => entry.stepId === step)!;
  if (step === "review") delete receipt.reviewId;
  else delete receipt.verification;
  expect(ports.store.compareAndSet(prior, stale)).toBe(true);
  expect(item().disposition.nextStep).toMatchObject({ stale: true, step: { id: step } });
  events.length = 0;
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual(step === "review" ? ["review", "rebase", "verify"] : ["verify"]);
  expect(item().disposition.nextStep?.step.kind).toBe("open_pr");
});

it.each(["setup", "checkout"])("refuses a replaced reservation across the %s await and rejects a forged review ID", async (phase) => {
  const { ports, errors, events } = automaticFixture();
  const complete = ports.owner.advance;
  let owned = true;
  let replacing = false;
  const setup = ports.owner.readSetup;
  ports.owner.readSetup = async (key) => {
    if (replacing && phase === "setup") owned = false;
    return setup(key);
  };
  ports.confirm = async () => {
    if (replacing && phase === "checkout") owned = false;
  };
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "review") return complete(input);
    const reservation = { kind: "review" as const, turnId: input.claimId, ownsReservation: () => owned };
    await expect(input.authorizeReserved!({ ...reservation, turnId: "wrong" })).rejects.toThrow("reservation");
    await input.authorizeReserved!(reservation);
    await input.authorizeReserved!({ ...reservation, kind: "turn", turnId: `pending:${input.threadId}` });
    replacing = true;
    await expect(input.authorizeReserved!(reservation)).rejects.toThrow("reservation");
    return { status: "blocked", reason: "Replaced" };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(errors).toEqual([]);
  expect(ids(events)).toEqual(["investigate"]);
});

it("does not adopt a hold written between the claim CAS and its readback", async () => {
  const { ports, item, events } = automaticFixture();
  const write = ports.store.compareAndSet;
  ports.store.compareAndSet = (expected, next) => {
    if (!write(expected, next)) return false;
    write(next, { ...next, heldUntil: 999 });
    return true;
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(item().run?.heldUntil).toBe(999);
  expect(events).toHaveLength(0);
});

it.each(["base", "policy"])("reconciles an obsolete review after a %s change without authorizing a new effect", async (change) => {
  const { ports, item, git, setup, events, errors } = automaticFixture();
  const complete = ports.owner.advance;
  let original: string | undefined;
  let settled = false;
  const reads: string[] = [];
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "review") return complete(input);
    if (!original) {
      original = input.claimId;
      return { status: "running", turnId: "first" };
    }
    if (input.claimId !== original) return complete(input);
    expect(input.resume && input.reconcileOnly).toBe(true);
    await expect(input.authorize()).rejects.toThrow();
    reads.push(input.claimId);
    return settled ? { status: "blocked", reason: "Old turn finished" } : { status: "running" };
  };
  const wake = async () => {
    const owner = createFactoryAutomaticScheduler(ports);
    owner.request();
    await owner.drain();
    owner.dispose();
  };
  await wake();
  if (change === "base") git.baseTipCommit = "f".repeat(40);
  else setup.assignment.attestedPlanDigest = setup.plan.digest = "changed";
  await wake();
  expect(item().run?.running?.claim?.claimId).toBe(original);
  settled = true;
  await wake();
  expect(errors).toEqual([]);
  expect(reads).toEqual([original, original]);
  expect(ids(events)).toEqual(["investigate", ...sequence]);
});

it.each(sequence)("only a pinned operator retry restarts a known failed %s", async (stepId) => {
  const { ports, item, identity, projectKey, events } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => input.step.id === stepId ? { status: "blocked", reason: "Transient" } : complete(input);
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const current = item();
  const approval = { policyKey: current.policyKey!, headOid: current.headOid!, baseOid: current.git.baseTipCommit! };
  const request = { ...identity, projectKey, approval, stepId };
  ports.owner.advance = complete;
  owner.request();
  await owner.drain();
  expect(item().run?.failed?.stepId).toBe(stepId);
  await expect(owner.approve({ ...request, approval: { ...approval, baseOid: "other" } })).rejects.toThrow("stale");
  await expect(owner.approve(request)).resolves.toMatchObject({
    action: stepId === "open_pr" ? "opened_pr" : stepId === "verify" ? "verified_locally" : "step_started",
  });
  owner.request();
  await owner.drain();
  expect(ids(events)).toEqual(sequence);
  expect(item().run?.failed).toBeUndefined();
});

it("holds a retry at the daily limit and reports why instead of reporting success", async () => {
  const { ports, item, identity, projectKey } = automaticFixture();
  ports.owner.advance = async () => ({ status: "blocked", reason: "Transient" });
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const current = item();
  const approval = { policyKey: current.policyKey!, headOid: current.headOid!, baseOid: current.git.baseTipCommit! };
  ports.owner.advance = async () => ({ status: "deferred", reason: "Daily limit", until: 999 });
  await expect(owner.approve({ ...identity, projectKey, approval, stepId: "investigate" })).rejects.toThrow("Daily limit");
  expect(item().run).toMatchObject({ heldUntil: 999 });
  expect(item().run?.running).toBeUndefined();
  expect(item().run?.failed).toBeUndefined();
});

it.each([
  { pending: true, receipt: {} },
  { pending: false, receipt: { prNumber: 88 } },
  { pending: false, receipt: { prUrl: "https://example.com/pull/88" } },
])("reports only confirmed publisher metadata for $receipt, pending $pending", async ({ pending, receipt }) => {
  const { ports, item, identity, projectKey } = automaticFixture("ask");
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const current = item();
  const approval = { policyKey: current.policyKey!, headOid: current.headOid!, baseOid: current.git.baseTipCommit! };
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => pending ? { status: "running" } : { ...await complete(input), ...receipt };
  await expect(owner.approve({ ...identity, projectKey, approval, stepId: "open_pr" })).resolves.toEqual({
    ok: true, action: pending ? "opening_pr" : "opened_pr", ...receipt,
  });
});

it("only an exact current paused gate may be resumed, including a synthesized Commit checkpoint", async () => {
  const { ports, item, identity, projectKey, setup } = automaticFixture();
  const current = item();
  const approval = { policyKey: current.policyKey!, headOid: current.headOid!, baseOid: current.git.baseTipCommit! };
  const request = { ...identity, projectKey, approval, stepId: "commit", override: "continue_gate" as const };
  const owner = createFactoryAutomaticScheduler(ports);
  await expect(owner.approve(request)).rejects.toThrow("stale");
  setup.workflow.steps.find((step) => step.id === "commit")!.gate = "pause";
  await expect(owner.approve(request)).rejects.toThrow("stale");
  expect(item().disposition.pausedAfter?.step.id).toBe("commit");
  const updated = { ...request, approval: { ...approval, policyKey: item().policyKey! } };
  await expect(owner.approve(updated)).resolves.toEqual({ ok: true, action: "gate_resumed" });
  await owner.drain();
  expect(item().run?.resumedGates).toEqual([{ stepId: "commit", ...updated.approval, at: 100 }]);
  await expect(owner.approve(updated)).rejects.toThrow("stale");
});

it("retains the first approved publication on receipt-only recovery after the branch base moves", async () => {
  const { ports, git, item, identity, projectKey, errors, events } = automaticFixture("ask");
  const complete = ports.owner.advance;
  let delivered = false;
  let claimId: string | undefined;
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "open_pr") return complete(input);
    if (!claimId) {
      await input.authorize();
      claimId = input.claimId;
      return { status: "running" };
    }
    expect(input.resume && input.reconcileOnly).toBe(true);
    await expect(input.authorize()).rejects.toThrow();
    const claim = input.item.run!.running!.claim!;
    expect(claim).toMatchObject({ claimId, approved: true, projectKey });
    if (!delivered) return { status: "running" };
    return {
      status: "completed", prNumber: 88, prUrl: "https://example.com/pull/88",
      evidence: { stepId: "open_pr", at: 101, policyKey: claim.policyKey, headOid: claim.headOid, baseOid: claim.baseOid },
    };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const current = item();
  const approval = { policyKey: current.policyKey!, headOid: current.headOid!, baseOid: current.git.baseTipCommit! };
  const request = { ...identity, projectKey, stepId: "open_pr", approval };
  await expect(owner.approve(request)).resolves.toEqual({ ok: true, action: "opening_pr" });
  await expect(owner.approve(request)).rejects.toThrow("stale");
  git.baseTipCommit = "f".repeat(40);
  owner.request();
  await owner.drain();
  expect(item().run?.running?.claim?.claimId).toBe(claimId);
  delivered = true;
  ports.discover = async () => item().run?.running ? [item()] : [];
  owner.request();
  await owner.drain();
  expect(errors).toEqual([]);
  expect(item().run?.running).toBeUndefined();
  expect(item().run?.done.at(-1)).toMatchObject({ ...approval, stepId: "open_pr", prNumber: 88, prUrl: "https://example.com/pull/88" });
  expect(ids(events)).toEqual(sequence.slice(0, -1));
});

it.each(["investigate", "review"])("rejects a %s completion without a provider turn, including after restart", async (id) => {
  const { ports, events, item, errors } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    const result = await complete(input);
    if (input.step.id === id && result.status === "completed") delete result.evidence.turnId;
    return result;
  };
  for (let i = 0; i < 2; i++) {
    const scheduler = createFactoryAutomaticScheduler(ports);
    scheduler.request();
    await scheduler.drain();
    scheduler.dispose();
  }
  expect(errors).toEqual([]);
  expect(ids(events)).toEqual(sequence.slice(0, sequence.indexOf(id) + 1));
  expect(item().run?.failed?.stepId).toBe(id);
});

it.each(["investigate", "review"])("a saved %s placeholder cannot carry later receipts through restart", async (id) => {
  const { ports, events, item } = automaticFixture("ask");
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  owner.dispose();
  const prior = item().run!;
  const stale = structuredClone(prior);
  stale.done.find((step) => step.stepId === id)!.turnId = "pending:" + prior.threadId;
  expect(ports.store.compareAndSet(prior, stale)).toBe(true);
  expect(item().disposition.nextStep).toMatchObject({ stale: true, step: { id } });
  events.length = 0;
  const restart = createFactoryAutomaticScheduler(ports);
  restart.request();
  await restart.drain();
  expect(ids(events)).toEqual(sequence.slice(sequence.indexOf(id), -1));
});

it("rechecks independent review evidence after refresh and before starting local commands", async () => {
  const { ports, events, errors, item } = automaticFixture();
  const stages = {
    ...ports.owner,
    async validate() { throw new Error("Managed review was dismissed during refresh."); },
  };
  ports.owner = factoryLaunchStages(ports.owner.readSetup, stages, stages, stages);
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(errors).toEqual([]);
  expect(ids(events)).toEqual(["investigate", "review", "rebase"]);
  expect(item().run?.failed).toMatchObject({ stepId: "verify", reason: expect.stringContaining("dismissed") });
});

// An interrupted effect owns its claim, not the validity of earlier receipts.
// Losing a prerequisite must never let a replay jump over the current gate.
async function replayInterruptedStep(step: string, missing: string, duplicates: number) {
  const { ports, events, errors, item } = automaticFixture();
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => input.step.id === step ? { status: "running" } : complete(input);
  const before = createFactoryAutomaticScheduler(ports);
  before.request();
  await before.drain();
  before.dispose();
  const initial = item().run!;
  expect(initial.running?.stepId).toBe(step);
  const damaged = structuredClone(initial);
  damaged.done = damaged.done.filter((row) => row.stepId !== missing);
  expect(ports.store.compareAndSet(initial, damaged)).toBe(true);
  events.length = 0;
  ports.owner.advance = async (input) => {
    if (input.reconcileOnly) {
      await expect(input.authorize()).rejects.toThrow();
      return { status: "running" };
    }
    return complete(input);
  };
  const after = createFactoryAutomaticScheduler(ports);
  for (let i = 0; i < duplicates; i++) after.request();
  await after.drain();
  after.dispose();
  expect(errors).toEqual([]);
  // The verifier is read-only and can be retired. An uncertain publication
  // or rewrite must be reconciled before any replacement effects.
  expect(ids(events)).toEqual(step === "verify" ? sequence.slice(sequence.indexOf(missing)) : []);
  if (step !== "verify") expect(item().run?.running).toEqual(initial.running);
}

it("a lost review at restart invalidates an interrupted verifier", () => replayInterruptedStep("verify", "review", 2));
it("an interrupted publisher cannot resume without successful checks", () => replayInterruptedStep("open_pr", "verify", 2));
it("an interrupted rebase cannot resume without its review", () => replayInterruptedStep("rebase", "review", 2));
it("an interrupted review cannot start repairs without investigation", () => replayInterruptedStep("review", "investigate", 1));
it("a single wake cannot rebase without investigation", () => replayInterruptedStep("rebase", "investigate", 1));

it("preserves the prefix of required evidence through restart and duplicate wakes", async () => {
  const pair = fc.constantFrom("review", "rebase", "verify", "open_pr").chain((step) =>
    fc.tuple(fc.constant(step), fc.constantFrom(...sequence.slice(0, sequence.indexOf(step)))));
  await fc.assert(fc.asyncProperty(pair, fc.integer({ min: 1, max: 32 }),
    ([step, missing], duplicates) => replayInterruptedStep(step, missing, duplicates)), { numRuns: dstRunCount(5) });
});

it.each([10, 20, 40])("spends nothing on %i branches that wait for the daily limit until it resets", async (count) => {
  const { ports, item, setup } = automaticFixture();
  const DAY = 86_400_000;
  let now = 100;
  ports.now = () => now;
  const rows = new Map<string, FactoryWorkflowRun>();
  const work = { setups: 0, checks: 0, offers: 0, writes: 0 };
  const threads = Array.from({ length: count }, (_, index) => ({ threadId: "t" + index, threadRef: "ref" + index, key: `thread:codex:t${index}` as const }));
  setup.eligibleThreadRefs = threads.map((thread) => thread.threadRef);
  ports.discover = async () => threads.map((thread) => {
    const run = rows.get(thread.threadId);
    return { ...item(), ...thread, run: structuredClone(run) };
  });
  ports.store = {
    get: (_backend, threadId) => structuredClone(rows.get(threadId)),
    compareAndSet: (_expected, next) => { work.writes++; rows.set(next.threadId, structuredClone(next)); return true; },
  };
  const readSetup = ports.owner.readSetup;
  ports.owner.readSetup = async (project) => { work.setups++; return readSetup(project); };
  ports.confirm = async () => { work.checks++; };
  ports.owner.advance = async () => { work.offers++; return { status: "deferred", reason: "Daily limit", until: DAY }; };
  const owner = createFactoryAutomaticScheduler(ports);
  const sweep = async () => { owner.request(); await owner.drain(); };
  await sweep();
  // One refused offer each: claim it, then record why it waits.
  const once = { setups: count, checks: count, offers: count, writes: 2 * count };
  expect(work).toEqual(once);
  for (let minute = 0; minute < 60; minute++) await sweep();
  expect(work).toEqual(once);
  now = DAY;
  await sweep();
  expect(work.offers).toBe(2 * count);
});

it("Start after a stopped turn isn't stale while an earlier check is still running", async () => {
  const { ports, events, activity, item, identity, projectKey } = automaticFixture();
  activity.stoppedTurn = { turnId: "mine", status: "interrupted" };
  ports.acceptStoppedTurn = () => { activity.stoppedTurn = undefined; };
  let refuse!: () => void;
  const checking = new Promise<void>((resolve) => {
    ports.confirm = () => new Promise<void>((_, reject) => {
      refuse = () => reject(new Error("The operator's turn was stopped."));
      ports.confirm = async () => {};
      resolve();
    });
  });
  ports.failed = () => {};
  const scheduler = createFactoryAutomaticScheduler(ports);
  scheduler.request();
  await checking;
  const { headOid, policyKey, git } = item();
  await expect(scheduler.approve({ ...identity, projectKey, stepId: "investigate",
    approval: { headOid: headOid!, baseOid: git.baseTipCommit!, policyKey: policyKey! } })).resolves.toEqual({ ok: true, action: "step_started" });
  expect(events).toEqual([]);
  refuse();
  await scheduler.drain();
  expect(events[0]?.step.id).toBe("investigate");
  scheduler.dispose();
});

it.each([5, 10, 20])("checks %i threads behind a stopped turn once, not on every refresh", async (count) => {
  const { ports, activity, setup, item } = automaticFixture();
  activity.stoppedTurn = { turnId: "mine", status: "interrupted" };
  let now = 0;
  let lastActivityAt = 1;
  ports.now = () => now;
  const threads = Array.from({ length: count }, (_, index) => ({ threadId: "t" + index, threadRef: "ref" + index, key: `thread:codex:t${index}` as const }));
  setup.eligibleThreadRefs = threads.map((thread) => thread.threadRef);
  ports.discover = async () => threads.map((thread) => ({ ...item(), ...thread, run: undefined, lastActivityAt }));
  const work = { setups: 0, checks: 0 };
  const readSetup = ports.owner.readSetup;
  ports.owner.readSetup = async (project) => { work.setups++; return readSetup(project); };
  ports.confirm = async () => { work.checks++; throw new Error("The operator's turn was stopped."); };
  ports.failed = () => {};
  const owner = createFactoryAutomaticScheduler(ports);
  const minutes = async (total: number) => {
    for (let minute = 0; minute < total; minute++) { now += 60_000; owner.request(); await owner.drain(); }
  };
  await minutes(9);
  expect(work).toEqual({ setups: count, checks: count });
  // Another process can run a turn whose event this one never sees.
  lastActivityAt++;
  await minutes(1);
  expect(work).toEqual({ setups: 2 * count, checks: 2 * count });
  await minutes(60);
  expect(work).toEqual({ setups: 8 * count, checks: 8 * count });
  owner.dispose();
});

it("an operator retry supplies one-call forge consent even when the configured gate is automatic", async () => {
  const { ports, item, identity, projectKey } = automaticFixture();
  const complete = ports.owner.advance;
  const approvals: boolean[] = [];
  ports.owner.advance = async input => {
    if (input.step.kind === "open_pr") {
      approvals.push(Boolean(input.approved));
      if (!input.approved) return { status: "blocked", reason: "Operator approval required" };
    }
    return complete(input);
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  const current = item();
  expect(current.run?.failed?.stepId).toBe("open_pr");
  await owner.approve({ ...identity, projectKey, stepId: "open_pr", approval: {
    headOid: current.headOid!, baseOid: current.git.baseTipCommit!, policyKey: current.policyKey!,
  } });
  expect(approvals).toEqual([false, true]);
  owner.dispose();
});

it("reports denied admission only on its range and clears it when the plan is approved", async () => {
  const { ports, item, setup, checkout, events } = automaticFixture();
  setup.plan.holds.push("Confirm model accounts");
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(owner.lastDenial(item())).toBe("Confirm model accounts");
  expect(events).toHaveLength(0);
  checkout.headOid = "b".repeat(40);
  expect(owner.lastDenial(item())).toBeUndefined();
  checkout.headOid = "a".repeat(40);
  setup.plan.holds = [];
  owner.request();
  await owner.drain();
  expect(events.length).toBeGreaterThan(0);
  expect(owner.lastDenial(item())).toBeUndefined();
  owner.dispose();
});
