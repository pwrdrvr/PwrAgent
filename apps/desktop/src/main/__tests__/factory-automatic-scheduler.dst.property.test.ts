import fc from "fast-check";
import { expect, it } from "vitest";
import { createFactoryAutomaticScheduler, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

const sequence = ["investigate", "review", "rebase", "verify", "open_pr"];
const ids = (events: FactoryLaunchInput[]) => events.map((event) => event.step.id);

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

it("resumes the original repair on a new signed head without re-initiating review", async () => {
  const { ports, events, checkout, errors, item } = automaticFixture();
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
  before.request();
  await before.drain();
  before.dispose();
  expect(item().run?.running?.turnId).toBe("repair");
  checkout.headOid = "c".repeat(40);
  const after = createFactoryAutomaticScheduler(ports);
  after.request();
  await after.drain();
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
  await owner.approve(request);
  await expect(owner.approve(request)).rejects.toThrow("stale");
  expect(ids(events)).toEqual(sequence);
  expect(events.at(-1)?.approved).toBe(true);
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

it("observes every independent hold before claiming", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 1023 }), async (mask) => {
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
  }), { numRuns: dstRunCount(20) });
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
  let inspected = 0;
  ports.discover = async () => {
    discoveries++;
    return Array.from({ length: 16 }, (_, index) => {
      inspected++;
      return { ...held, threadId: String(index) };
    });
  };
  const owner = createFactoryAutomaticScheduler(ports);
  for (let event = 0; event < 16; event++) owner.request();
  await owner.drain();
  expect({ discoveries, inspected }).toEqual({ discoveries: 1, inspected: 16 });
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

it("an interrupted verification cannot strand a new base or certify it with the old receipt", async () => {
  const { ports, events, item, git } = automaticFixture();
  const firstBase = git.baseTipCommit;
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    if (input.step.kind !== "verify" || input.baseOid !== firstBase) return complete(input);
    await input.authorize();
    events.push(input);
    return { status: "running" };
  };
  const first = createFactoryAutomaticScheduler(ports);
  first.request();
  await first.drain();
  first.dispose();
  expect(item().run?.running?.stepId).toBe("verify");
  git.baseTipCommit = "f".repeat(40);
  const second = createFactoryAutomaticScheduler(ports);
  second.request();
  await second.drain();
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

it("refuses a replaced reservation after an async ownership read, including a forged review ID", async () => {
  const { ports, errors, events } = automaticFixture();
  const observed: string[] = [];
  let reserved = false;
  let owned = true;
  const setup = ports.owner.readSetup;
  ports.owner.readSetup = async (key) => {
    if (reserved) owned = false;
    return setup(key);
  };
  ports.owner.advance = async (input) => {
    reserved = true;
    for (const reservation of [
      { kind: "review", turnId: "not-this-claim" },
      { kind: "turn", turnId: `pending:${input.threadId}` },
    ] as const) {
      owned = true;
      const request = input.authorizeReserved!({ ...reservation, ownsReservation: () => owned });
      await expect(request).rejects.toThrow("reservation");
      observed.push(reservation.kind);
    }
    return { status: "blocked", reason: "Replaced" };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  expect(errors).toEqual([]);
  expect(events).toEqual([]);
  expect(observed).toEqual(["review", "turn"]);
});
