import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { createFactoryRecoveryAdmission, FACTORY_RECOVERY_ADMISSION_MS } from "../factory/factory-recovery-admission";

const project = "directory:/fixture/project";
const thread = "pwragent://thread?backend=codex&threadId=repair";

it("explains exactly the setups that recovery refuses", async () => {
  // One bit per rule. A set bit breaks that rule.
  const breaks: ((setup: FactoryProjectSetupSnapshot) => void)[] = [
    (setup) => { setup.tracked = false; },
    (setup) => { setup.owner.instanceId = ""; },
    (setup) => { setup.ownership.complete = false; },
    (setup) => { setup.automation.paused = true; },
    (setup) => { setup.automation.spendUsd = Number.NaN; },
    (setup) => { setup.eligibleThreadRefs = []; },
    (setup) => { setup.automation.excludedThreadRefs = [thread]; },
    (setup) => { setup.automation.mode = "observe"; },
    (setup) => { setup.localPolicy = { autopilotMode: "observe" }; },
    (setup) => { setup.effectiveMode = "observe"; },
    (setup) => { setup.plan.holds = ["Select an explicit repair model."]; },
    (setup) => { setup.assignment.attestedPlanDigest = "other"; },
  ];
  let setup!: FactoryProjectSetupSnapshot;
  const authority = factoryLaunchAuthority({
    readSetup: async () => setup, leaseHeld: () => true, primaryRepository: async () => undefined,
    store: {} as Parameters<typeof factoryLaunchAuthority>[0]["store"],
  });
  const wrong: string[] = [];
  for (let mask = 0; mask < 2 ** breaks.length; mask++) {
    setup = {
      projectKey: project, tracked: true, owner: { instanceId: "local", label: "Fixture" },
      ownership: { complete: true, warnings: [] }, eligibleThreadRefs: [thread], effectiveMode: "semi_auto",
      localPolicy: { autopilotMode: "semi_auto" }, plan: { digest: "plan", summaries: [], holds: [] },
      assignment: { workflowId: "pr-late", attestedPlanDigest: "plan" },
      automation: { mode: "live", paused: false, excludedThreadRefs: [], spendUsd: 5 },
    } as unknown as FactoryProjectSetupSnapshot;
    breaks.forEach((apply, bit) => { if (mask & (1 << bit)) apply(setup); });
    const admitted = Boolean(await authority.readAutomation(project, thread));
    const hold = (await authority.readRecoveryHolds(project))!(thread);
    if (admitted !== (mask === 0) || Boolean(hold) !== (mask !== 0)) wrong.push(`${mask}: ${admitted} ${hold}`);
  }
  expect(wrong).toEqual([]);
});

it("knows nothing while another process owns Factory, including when it takes over during the read", async () => {
  let held = false;
  const readSetup = vi.fn(async () => {
    held = false;
    return { ownership: { warnings: [] } } as unknown as FactoryProjectSetupSnapshot;
  });
  const { readRecoveryHolds } = factoryLaunchAuthority({
    readSetup, leaseHeld: () => held, primaryRepository: async () => undefined,
    store: {} as Parameters<typeof factoryLaunchAuthority>[0]["store"],
  });
  expect(await readRecoveryHolds(project)).toBeUndefined();
  expect(readSetup).not.toHaveBeenCalled();
  held = true;
  expect(await readRecoveryHolds(project)).toBeUndefined();
  expect(readSetup).toHaveBeenCalledOnce();
});

type World = { hold: string | undefined; owned: boolean; fails: boolean; settings: object };
const unreadable = "Cannot read this project's Factory setup.";
const idle = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };

function harness(world: World) {
  let time = 1_000_000;
  /** What each window shows for each thread. */
  const windows = [new Map<string, string | undefined>(), new Map<string, string | undefined>()];
  const read = vi.fn(async (): Promise<(() => string | undefined) | undefined> => {
    if (world.fails) throw new Error("setup unavailable");
    const { hold } = world;
    return () => hold;
  });
  const changed = vi.fn((threadRefs: string[]) => {
    // A window lists again when it is told to, as the renderer does.
    for (const shown of windows) for (const ref of threadRefs) if (shown.has(ref)) shown.set(ref, admission.show(project)(ref));
  });
  const owns = vi.fn(() => world.owned);
  const admission = createFactoryRecoveryAdmission({
    read, owns, changed, settings: () => world.settings, failed: vi.fn(), now: () => time,
  });
  return {
    admission, read, owns, changed, windows, time: () => time, wait: (ms: number) => { time += ms; },
    open: (index: number, ref: string) => { windows[index].set(ref, admission.show(project)(ref)); },
    held: (ref: string) => admission.holds(project)(ref),
    /** The operator saved Factory settings, which tells every window. */
    save() {
      world.settings = {};
      for (const shown of windows) changed([...shown.keys()]);
    },
  };
}

it("answers from a reading less than a minute old under the current settings and lease, and never leaves a window behind it", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(
    fc.record({ kind: fc.constant("world" as const), hold: fc.constantFrom(undefined, "a", "b"), owned: fc.boolean(), fails: fc.boolean() }),
    fc.record({ kind: fc.constant("save" as const) }),
    fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(-3_600_000, -1, 1, 20_000, 59_999, FACTORY_RECOVERY_ADMISSION_MS) }),
    fc.record({ kind: fc.constant("refresh" as const), refused: fc.boolean() }),
    fc.record({ kind: fc.constant("show" as const), index: fc.nat(1), ref: fc.constantFrom("one", "two") }),
  ), { maxLength: 30 }), async (steps) => {
    const world: World = { hold: undefined, owned: true, fails: false, settings: {} };
    const { admission, read, windows, wait, time, open, held, save } = harness(world);
    // The reading a correct cache would hold, kept separately from the implementation.
    let reading: { hold: string | undefined; at: number; settings: object } | undefined;
    let reads = 0;
    const refresh = (refused = false) => {
      const age = reading ? time() - reading.at : -1;
      if (world.owned && reading?.settings === world.settings && !refused && age >= 0 && age < FACTORY_RECOVERY_ADMISSION_MS) return;
      if (world.owned) reads++;
      reading = world.owned ? { hold: world.fails ? unreadable : world.hold, at: time(), settings: world.settings } : undefined;
    };
    for (const step of steps) {
      if (step.kind === "world") Object.assign(world, { hold: step.hold, owned: step.owned, fails: step.fails });
      else if (step.kind === "wait") wait(step.ms);
      else if (step.kind === "save") {
        save();
        if (windows.some(({ size }) => size)) refresh();
      } else if (step.kind === "show") {
        open(step.index, step.ref);
        refresh();
      } else {
        await admission.refresh(project, step.refused);
        refresh(step.refused);
      }
      await idle();
      expect(read).toHaveBeenCalledTimes(reads);
      const answer = world.owned && reading?.settings === world.settings ? reading.hold : undefined;
      expect(held("one")).toBe(answer);
      if (step.kind === "world" || step.kind === "wait") continue;
      for (const shown of windows) for (const value of shown.values()) expect(value).toBe(answer);
    }
  }), { numRuns: 100 });
});

it("corrects a window after a later window was given another answer", async () => {
  const world: World = { hold: "a", owned: true, fails: false, settings: {} };
  const { admission, windows, open } = harness(world);
  await admission.refresh(project);
  open(0, "one");
  expect(windows[0].get("one")).toBe("a");
  // The second window hides the first one's stale answer from a cache that remembers only the last.
  world.owned = false;
  open(1, "one");
  await idle();
  expect(windows.map((shown) => shown.get("one"))).toEqual([undefined, undefined]);
});

it("shares one read among concurrent callers and one more among those refused while it ran", async () => {
  const world: World = { hold: "a", owned: true, fails: false, settings: {} };
  const { admission, read, held } = harness(world);
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(() => "old"); }));
  const first = Array.from({ length: 5 }, () => admission.refresh(project));
  const refused = Array.from({ length: 5 }, () => admission.refresh(project, true));
  finish();
  await Promise.all([...first, ...refused]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(held("one")).toBe("a");
});

it("reads again when settings change while a read is running, even for the caller that started it", async () => {
  const world: World = { hold: "new", owned: true, fails: false, settings: {} };
  const { admission, read, held } = harness(world);
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(() => "old"); }));
  const running = admission.refresh(project);
  world.settings = {};
  finish();
  await running;
  expect(read).toHaveBeenCalledTimes(2);
  expect(held("one")).toBe("new");
});

it("tells only the threads whose answer changed, after one ownership read for a whole list", async () => {
  const world: World = { hold: undefined, owned: true, fails: false, settings: {} };
  const { admission, read, owns, changed, wait } = harness(world);
  const refs = Array.from({ length: 200 }, (_, index) => `thread ${index}`);
  let held = refs.slice(0, 150);
  read.mockImplementation(async () => (ref?: string) => held.includes(ref!) ? "a" : undefined);
  await admission.refresh(project);
  owns.mockClear();
  const answer = admission.show(project);
  for (const ref of refs) answer(ref);
  // One for the list and one for the refresh it asked for.
  expect(owns).toHaveBeenCalledTimes(2);
  held = refs.slice(0, 149);
  wait(FACTORY_RECOVERY_ADMISSION_MS);
  await admission.refresh(project);
  expect(changed.mock.calls).toEqual([[["thread 149"]]]);
});
