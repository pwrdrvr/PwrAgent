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

function harness(world: World) {
  let time = 1_000_000;
  const shown = new Map<string, string | undefined>();
  const read = vi.fn(async () => {
    if (world.fails) throw new Error("setup unavailable");
    const { hold, owned } = world;
    return owned ? () => hold : undefined;
  });
  const admission = createFactoryRecoveryAdmission({
    read, settings: () => world.settings, failed: vi.fn(), now: () => time,
    // A window lists again when it is told to, as the renderer does.
    changed: () => { for (const ref of shown.keys()) shown.set(ref, admission.hold(project, ref)); },
  });
  return { admission, read, shown, wait: (ms: number) => { time += ms; }, time: () => time };
}

it("answers from a reading less than a minute old under the current settings, and never leaves a window behind it", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(
    fc.record({ kind: fc.constant("world" as const), hold: fc.constantFrom(undefined, "a", "b"), owned: fc.boolean(), fails: fc.boolean() }),
    fc.record({ kind: fc.constant("settings" as const) }),
    fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1, 20_000, 59_999, FACTORY_RECOVERY_ADMISSION_MS) }),
    fc.record({ kind: fc.constant("refresh" as const), refused: fc.boolean() }),
    fc.record({ kind: fc.constant("show" as const), ref: fc.constantFrom("one", "two") }),
  ), { maxLength: 30 }), async (steps) => {
    const world: World = { hold: undefined, owned: true, fails: false, settings: {} };
    const { admission, read, shown, wait, time } = harness(world);
    // The reading a correct cache would hold, kept separately from the implementation.
    let answer: string | undefined;
    let good: { at: number; settings: object } | undefined;
    for (const step of steps) {
      if (step.kind === "world") Object.assign(world, { hold: step.hold, owned: step.owned, fails: step.fails });
      else if (step.kind === "settings") world.settings = {};
      else if (step.kind === "wait") wait(step.ms);
      else if (step.kind === "show") shown.set(step.ref, admission.hold(project, step.ref));
      else {
        const reusable = good && good.settings === world.settings
          && (step.refused ? good.at >= time() : time() - good.at < FACTORY_RECOVERY_ADMISSION_MS);
        const before = read.mock.calls.length;
        await admission.refresh(project, step.refused);
        expect(read.mock.calls.length - before).toBe(reusable ? 0 : 1);
        if (!reusable) {
          if (!world.fails) answer = world.owned ? world.hold : undefined;
          good = world.fails || world.owned ? { at: time(), settings: world.settings } : undefined;
        }
      }
      expect(admission.hold(project, "one")).toBe(answer);
      for (const value of shown.values()) expect(value).toBe(answer);
    }
  }), { numRuns: 100 });
});

it("shares one read among concurrent callers and one more among those refused while it ran", async () => {
  const world: World = { hold: "a", owned: true, fails: false, settings: {} };
  const { admission, read, wait } = harness(world);
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(() => "old"); }));
  const first = Array.from({ length: 5 }, () => admission.refresh(project));
  wait(1);
  const refused = Array.from({ length: 5 }, () => admission.refresh(project, true));
  finish();
  await Promise.all([...first, ...refused]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(admission.hold(project, "one")).toBe("a");
});

it("reads again when settings change while a read is running", async () => {
  const world: World = { hold: "new", owned: true, fails: false, settings: {} };
  const { admission, read } = harness(world);
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(() => "old"); }));
  const running = admission.refresh(project);
  world.settings = {};
  const later = admission.refresh(project);
  finish();
  await Promise.all([running, later]);
  expect(admission.hold(project, "one")).toBe("new");
});
