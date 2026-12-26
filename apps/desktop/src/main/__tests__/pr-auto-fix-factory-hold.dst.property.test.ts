import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { live, liveFactory, observeOwner, plan, threadRef, toml, useConfig } from "./helpers/auto-fix-factory";
import { autoFixFixture } from "./helpers/auto-fix-owner";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const MINUTE = 60_000;
/** How long a reading can answer: a minute on a clock that a run may set back by a few milliseconds. */
const READING = MINUTE + 1_000;
const otherAccount = "e".repeat(64);
/** What the operator last saved for the project. */
const policies = {
  confirmed: toml({ ...live, costs: plan }),
  "confirmed on another account": toml({ ...live, costs: otherAccount }),
  unconfirmed: toml(live),
  observe: toml({ ...live, automation: "observe" }),
  untracked: toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }),
};
type Policy = keyof typeof policies;
type Owner = { account: string; answers: boolean; eligible: boolean; readable: boolean };
type Step =
  | { kind: "owner" } & Owner
  | { kind: "lease"; held: boolean }
  | { kind: "save"; policy: Policy }
  | { kind: "wait"; ms: number }
  | { kind: "set clock back"; ms: number }
  | { kind: "poll" | "fire" | "status" | "open a window" }
  | { kind: "run"; tasks: number };
type Scenario = { conflict: boolean; start: Policy; steps: Step[] };

const steps: fc.Arbitrary<Step> = fc.oneof(
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("owner" as const), account: fc.constantFrom(plan, plan, otherAccount),
    answers: fc.constantFrom(true, true, false), eligible: fc.constantFrom(true, true, false), readable: fc.constantFrom(true, true, false),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("lease" as const), held: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("save" as const), policy: fc.constantFrom(...Object.keys(policies) as Policy[]) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1, 30_000, MINUTE) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("set clock back" as const), ms: fc.constantFrom(1, 60 * MINUTE) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("poll" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("fire" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("status" as const, "open a window" as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("run" as const), tasks: fc.integer({ min: 1, max: 6 }) }) },
);
const scenarios: fc.Arbitrary<Scenario> = fc.record({
  conflict: fc.boolean(), start: fc.constantFrom(...Object.keys(policies) as Policy[]),
  steps: fc.array(steps, { minLength: 1, maxLength: 24, size: "max" }),
});

/** What the saved settings and the owner's state promise a new failure, with every reason that is true. */
function promised(policy: Policy, owner: Owner, leaseHeld: boolean): { route: "ordinary" | "retry" | "recovery" | "held"; reasons: string[] } {
  if (policy === "untracked") return { route: "ordinary", reasons: [] };
  if (policy === "observe") return { route: "held", reasons: ["observe mode"] };
  if (!leaseHeld) return { route: "retry", reasons: [] };
  const confirmed = { confirmed: plan, "confirmed on another account": otherAccount, unconfirmed: undefined }[policy];
  const reasons = !owner.readable ? ["Cannot read this project's Factory setup"] : [
    ...owner.answers ? [] : ["Workshop did not answer"],
    ...owner.eligible ? [] : ["not the project's checkout"],
    ...owner.account === confirmed ? [] : ["confirm the current model costs"],
  ];
  return { route: reasons.length ? "held" : "recovery", reasons };
}

/**
 * One owner under a generated schedule. The coordinator, store, authority and
 * recovery engine are real. Setup, stack and attachment reads finish when the
 * scheduler says so, while settings, accounts, peers, the lease and the clock move.
 */
async function harness() {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, registry, identity, pr, root, stack, attachment } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  let runs = 0;
  let epoch = Date.now();

  // The countdown's own timer fires a dispatch that no caller waits for.
  let operate!: (run: () => Promise<unknown>) => Promise<unknown>;
  const dispatch = coordinator["dispatchPending"].bind(coordinator);
  coordinator["dispatchPending"] = async (...args) => { await operate(async () => await dispatch(...args)); };

  return async ({ conflict, start, steps }: Scenario, scheduler: fc.Scheduler): Promise<string[]> => {
    // Runs share one owner, so later runs start later and with no claims. The
    // operator's own reset keeps a claim whose push outcome is unknown.
    store["stateDb"].raw.exec("DELETE FROM pr_auto_dispatch_claims; DELETE FROM pr_auto_dispatch_incidents;");
    const clock = createSimulatedClock(epoch += 24 * 60 * MINUTE);
    const problems = new Set<string>();
    const operations = new Map<Promise<unknown>, number>();
    /** Time that really passed. Setting the clock back does not rewind it. */
    let elapsed = 0;
    const seam = async () => { await scheduler.schedule(Promise.resolve(), "owner read"); };
    operate = (run) => {
      const operation: Promise<unknown> = run().catch((error: unknown) => { problems.add(`threw: ${String(error)}`); })
        .finally(() => operations.delete(operation));
      operations.set(operation, elapsed);
      return operation;
    };
    const settle = async () => {
      await drainSchedulerUntil(scheduler, () => operations.size === 0, 4_000);
      // A countdown that is already due starts on the next timer turn.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (operations.size) await settle();
    };

    // A claim belongs to one head, so every run repairs its own.
    pr.headSha = createHash("sha1").update(`run ${++runs}`).digest("hex");
    Object.assign(pr, conflict
      ? { state: "passing", checkState: "passing", mergeState: "conflicting" }
      : { state: "failing", checkState: "failing", mergeState: "mergeable" },
    { headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40) });
    await store.setThreadPullRequests({ ...identity, prs: [pr] });
    await coordinator.resetForOperator(identity);
    for (const mock of [wake, activity]) mock.mockClear();
    stack.mockImplementation(async () => { await seam(); return undefined; });
    attachment.mockImplementation(async () => { await seam(); return true; });

    let policy = start;
    let owner: Owner = { account: plan, answers: true, eligible: true, readable: true };
    let settingsVersion = 0;
    const { state } = liveFactory(service, seam);
    type Moment = ReturnType<typeof promised> & { from: number; to: number; settings: number };
    const history: Moment[] = [];
    const observe = () => {
      const last = history.at(-1);
      if (last) last.to = elapsed;
      history.push({ ...promised(policy, owner, state.leaseHeld), from: elapsed, to: Infinity, settings: settingsVersion });
    };
    const save = (next: Policy) => {
      policy = next;
      settingsVersion++;
      useConfig(root, policies[next]);
      observe();
      // Owner services do this for every saved Factory change.
      service.refreshPrAutoFixStates();
    };
    const change = (next: Owner) => {
      owner = next;
      state.digest = next.account;
      state.refs = next.eligible ? [threadRef] : [];
      state.ownership = next.answers ? { complete: true, warnings: [] } : { complete: false, warnings: ["Workshop did not answer."] };
      state.unreadable = !next.readable;
      observe();
    };
    /** Anything a running operation could have seen. A saved change ends every reading of the older settings. */
    const visible = () => {
      const started = Math.min(elapsed, ...operations.values());
      const settings = new Set(history.filter((moment) => moment.to >= started).map((moment) => moment.settings));
      return history.filter((moment) => settings.has(moment.settings) && moment.to >= started - READING);
    };
    activity.mockImplementation(({ message }) => {
      if (/PR Late recovery held/.test(message) && !visible().some(({ reasons }) => reasons.some((reason) => message.includes(reason)))) {
        problems.add("reported a reason that was not true");
      }
      if (/^PR Late · /.test(message) && !visible().some(({ route }) => route === "recovery")) {
        problems.add("claimed a head that no setup admitted");
      }
      if (/Interrupted conflict publication/.test(message)) problems.add("reported an interruption that never happened");
    });
    wake.mockImplementation(async () => {
      if (!visible().some(({ route }) => route === "ordinary")) problems.add("woke the thread in a project Factory repairs");
      return { status: "started", turnId: "repair-turn" } as Awaited<ReturnType<typeof registry.submitTurnIfIdle>>;
    });

    // Each window lists again whenever it is told to, and keeps its newest answer.
    const windows: { shown?: string; list(): Promise<void> }[] = [];
    const openWindow = () => {
      let lists = 0;
      const view: (typeof windows)[number] = {
        async list() {
          const sequence = ++lists;
          const [row] = await service["listThreadPrAutoFixStates"](identity);
          if (sequence === lists) view.shown = row?.hold;
        },
      };
      windows.push(view);
      void operate(view.list);
    };
    const publish = vi.spyOn(registry, "publishLocalEvent").mockImplementation(async ({ notification }) => {
      if (notification.method === "thread/prWatches/updated") for (const { list } of windows) void operate(list);
    });
    const pending = async () => await store.getThreadPrAutoDispatchPending(identity);
    const fire = async () => {
      const record = await pending();
      if (record) await coordinator.sendPendingNow({ ...identity, fingerprint: record.pending.fingerprint });
    };
    const handled = () => wake.mock.calls.length + (service["launchRecovery"]!.receipt(pr) ? 1 : 0);

    try {
      save(start);
      openWindow();
      for (const step of steps) {
        if (step.kind === "owner") change(step);
        else if (step.kind === "lease") { state.leaseHeld = step.held; observe(); }
        else if (step.kind === "save") save(step.policy);
        else if (step.kind === "wait") { clock.advance(step.ms); elapsed += step.ms; }
        else if (step.kind === "set clock back") clock.jump(-step.ms);
        else if (step.kind === "poll") void operate(poll);
        else if (step.kind === "fire") void operate(fire);
        else if (step.kind === "open a window") openWindow();
        else if (step.kind === "status") void operate(async () => await service.getThreadPullRequestAutomationStatus(identity, identity));
        else if (step.kind === "run") for (let task = 0; task < step.tasks && scheduler.count(); task++) await scheduler.waitOne();
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (handled() > 1) problems.add("repaired one head twice");
      }

      const settleAfter = async (run: () => Promise<unknown>) => { void operate(run); await settle(); };
      await settle();
      clock.advance(READING);
      elapsed += READING;
      await settleAfter(poll);
      const { route, reasons } = history.at(-1)!;
      let status: string | undefined;
      await settleAfter(async () => {
        status = (await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold;
      });
      const waiting = Boolean(await pending());
      if (route === "held" ? !reasons.some((reason) => status?.includes(reason)) : status !== undefined) problems.add("status disagrees with the setup");
      if (windows.some(({ shown }) => shown !== status)) problems.add("the window shows an old hold");
      if (route === "held" && waiting) problems.add("a repair counts down under a hold");
      if (route !== "held" && !waiting && !handled()) problems.add("nothing will repair this head");
      const spent = -activity.mock.calls.reduce((total, [event]) => total + (event.budget === "repair" ? event.delta ?? 0 : 0), 0);
      if (spent !== handled()) problems.add("the repair budget does not match the repairs");

      // Everything recovers and the operator confirms. The head must still be repairable, once.
      change({ account: plan, answers: true, eligible: true, readable: true });
      state.leaseHeld = true;
      save("confirmed");
      await settleAfter(poll);
      await settleAfter(fire);
      if (handled() !== 1) problems.add(handled() ? "repaired one head twice" : "a recovered head was never repaired");
    } finally {
      await settle();
      await coordinator.resetForOperator(identity);
      publish.mockRestore();
      clock.restore();
    }
    return [...problems];
  };
}

it("keeps one repair, one true reason and one budget under any schedule", async () => {
  const replay = await harness();
  await fc.assert(fc.asyncProperty(scenarios, fc.scheduler(), async (scenario, scheduler) => {
    expect(await replay(scenario, scheduler)).toEqual([]);
  }), { numRuns: dstRunCount(10) });
});
