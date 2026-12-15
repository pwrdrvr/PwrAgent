import { EventEmitter } from "node:events";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AntigravityPlanStatus } from "../../shared/antigravity-plan";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../shared/antigravity-setup";
import { ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS, registerAntigravitySetupIpc } from "../shell/ipc/antigravity-setup";

// Model of the owner's Antigravity plan reading (setup IPC `check-plan`,
// sign-in `wait`, and `read`), driven through the real IPC handler with
// controllable plan probes. Promises:
// - At most one plan probe runs at a time (each starts an `agy` process).
// - Check plan (forced) answers from what Antigravity knew after the click,
//   never from a probe that began before it.
// - Settings re-reading a plan older than a later discovery (`notBefore`)
//   answers from knowledge taken after that discovery.
// - The owner keeps the freshest knowledge: a probe that began before a
//   sign-in finished cannot replace that sign-in's plan.

type Sender = { sender: EventEmitter; senderFrame: { parent: null } };
type Handler = (event: Sender, request: AntigravitySetupRequest) => Promise<AntigravitySetupResult>;

const mock = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: Handler) => void>(),
  start: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: { handle: mock.handle, removeHandler: vi.fn() },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
}));
vi.mock("../acp/antigravity-sign-in", () => ({
  AntigravitySignIn: class { start = mock.start; },
  ANTIGRAVITY_SIGN_IN_TIMEOUT_MS: 300_000,
}));
vi.mock("../acp/antigravity-managed-runtime", () => ({
  checkLatestAntigravityRelease: vi.fn(),
  installManagedAntigravityRuntime: vi.fn(),
  readManagedAntigravityStatus: vi.fn(async () => ({ status: "not-installed" })),
}));

afterEach(() => vi.resetAllMocks());

const launch = { backendId: "acp:antigravity" as const, command: "/example/agy",
  args: ["acp"], env: {}, distributionKind: "local" as const, registryId: "antigravity" };
const attemptId = "99999999-9999-4999-9999-999999999999";
const STATES = ["active", "selection-required", "personal-not-allowed"] as const;

type Op =
  | { kind: "check"; force: boolean }
  | { kind: "discover" }
  | { kind: "recheck" }
  | { kind: "finishProbe"; pick: number; state: (typeof STATES)[number] }
  | { kind: "signIn"; state: (typeof STATES)[number] }
  | { kind: "tick"; ms: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("check" as const), force: fc.boolean() }),
  fc.constant({ kind: "discover" as const }),
  fc.constant({ kind: "recheck" as const }),
  fc.record({ kind: fc.constant("finishProbe" as const), pick: fc.nat(3), state: fc.constantFrom(...STATES) }),
  fc.record({ kind: fc.constant("signIn" as const), state: fc.constantFrom(...STATES) }),
  fc.record({ kind: fc.constant("tick" as const), ms: fc.constantFrom(1, 60_000, ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS) }),
);

function plan(state: (typeof STATES)[number], checkedAt: number): AntigravityPlanStatus {
  return state === "active" ? { state, name: "Google AI Ultra", checkedAt } : { state, checkedAt };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function replay(ops: Op[]): Promise<void> {
  mock.handle.mockClear();
  let clock = 1_000;
  // When each plan object's knowledge was taken: a probe's start, a sign-in's finish.
  const knownAt = new WeakMap<AntigravityPlanStatus, number>();
  const probes: { startedAt: number; resolve: (plan: AntigravityPlanStatus) => void }[] = [];
  let running = 0;
  let maxRunning = 0;
  let freshest = -1;
  const checkPlan = vi.fn(async () => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    const done = Promise.withResolvers<AntigravityPlanStatus>();
    probes.push({ startedAt: clock, resolve: done.resolve });
    try {
      return await done.promise;
    } finally {
      running -= 1;
    }
  });
  const refresh = vi.fn(async (probeCapabilities: boolean) => probeCapabilities ? undefined : launch);
  const dispose = registerAntigravitySetupIpc({ refresh, checkPlan, now: () => clock });
  const call = mock.handle.mock.calls[0]![1];
  const owner = (): Sender => ({ sender: new EventEmitter(), senderFrame: { parent: null } });
  const forced: { requestedAt: number; result: Promise<AntigravitySetupResult> }[] = [];
  let discoveredAt = clock;
  try {
    for (const step of ops) {
      if (step.kind === "check") {
        const result = call(owner(), { action: "check-plan", force: step.force });
        if (step.force) forced.push({ requestedAt: clock, result });
        else void result;
      } else if (step.kind === "discover") {
        discoveredAt = clock;
      } else if (step.kind === "recheck") {
        const result = call(owner(), { action: "check-plan", force: true, notBefore: discoveredAt });
        forced.push({ requestedAt: discoveredAt, result });
      } else if (step.kind === "finishProbe") {
        const probe = probes.splice(step.pick % Math.max(probes.length, 1), 1)[0];
        if (!probe) continue; // Nothing is running.
        const reading = plan(step.state, clock);
        knownAt.set(reading, probe.startedAt);
        freshest = Math.max(freshest, probe.startedAt);
        probe.resolve(reading);
      } else if (step.kind === "signIn") {
        // Sign-in is refused while a plan check is starting; the model only
        // signs in when the owner accepts it, as the Settings button would.
        const signedIn = plan(step.state, clock);
        knownAt.set(signedIn, clock);
        mock.start.mockReturnValueOnce({
          ready: Promise.resolve(), completed: Promise.resolve("/example/agy"), submitCode: vi.fn(),
          plan: () => signedIn, cancel: vi.fn(async () => {}),
        });
        const window = owner();
        const started = await call(window, { action: "start", attemptId });
        if (!started.ok) continue;
        const waited = await call(window, { action: "wait", attemptId });
        expect(waited).toMatchObject({ ok: true });
        freshest = Math.max(freshest, clock);
      } else {
        clock += step.ms;
      }
      await settle();
      expect(maxRunning, "plan probes that ran at once").toBeLessThanOrEqual(1);
      const read = await call(owner(), { action: "read" });
      const held = read.ok ? read.plan : undefined;
      if (held) {
        expect({ step, knownAt: knownAt.get(held) }, "owner keeps the freshest plan")
          .toEqual({ step, knownAt: freshest });
      }
    }
    // Drain: finish every probe, including ones forced checks start late.
    for (let round = 0; round < 8 && probes.length; round += 1) {
      while (probes.length) {
        const probe = probes.shift()!;
        const reading = plan("active", clock);
        knownAt.set(reading, probe.startedAt);
        probe.resolve(reading);
      }
      await settle();
    }
    for (const { requestedAt, result } of forced) {
      const answer = await result;
      if (!answer.ok || !answer.plan) continue; // Refused while signing in.
      expect(knownAt.get(answer.plan), "a forced check answers from after its request")
        .toBeGreaterThanOrEqual(requestedAt);
    }
  } finally {
    dispose();
  }
}

const ops = fc.array(op, { minLength: 4, maxLength: 24, size: "max" });

// Shrunk counterexamples from the generated search.

// Two Check plan clicks while the first click's probe still ran: the second
// joined a probe that began before it, so a plan changed in `agy login`
// between the clicks came back unchanged.
it("answers a second Check plan click from a probe that starts after it", () => replay([
  { kind: "check", force: true }, { kind: "check", force: false },
  { kind: "tick", ms: 1 }, { kind: "tick", ms: 1 }, { kind: "check", force: true },
]));

// An automatic check's probe began, then the operator signed in to a
// Workspace account that still needs a plan; the older probe finished last
// and replaced the sign-in's plan with what Antigravity knew before it.
it("keeps a sign-in's plan when an older probe finishes after it", () => replay([
  { kind: "check", force: false }, { kind: "tick", ms: 1 },
  { kind: "signIn", state: "selection-required" },
  { kind: "finishProbe", pick: 0, state: "active" },
]));

// A sign-in's plan is read when its own session ends, before sign-in
// finishes. Settings compares that reading time with discovery; the owner
// must use the same time, or a re-check after a discovery in that gap gets
// the same "older" reading back and the Plan row stays blank.
it("answers a re-check from after a discovery that landed while sign-in finished", async () => {
  mock.handle.mockClear();
  let clock = 1_000;
  const signedIn: AntigravityPlanStatus = { state: "selection-required", checkedAt: 1_000 };
  const checkPlan = vi.fn(async (): Promise<AntigravityPlanStatus> => ({ state: "active", name: "Gemini Enterprise Standard", checkedAt: clock }));
  const refresh = vi.fn(async (probeCapabilities: boolean) => probeCapabilities ? undefined : launch);
  const dispose = registerAntigravitySetupIpc({ refresh, checkPlan, now: () => clock });
  const call = mock.handle.mock.calls[0]![1];
  const window: Sender = { sender: new EventEmitter(), senderFrame: { parent: null } };
  try {
    mock.start.mockReturnValueOnce({
      ready: Promise.resolve(), completed: Promise.resolve("/example/agy"), submitCode: vi.fn(),
      plan: () => signedIn, cancel: vi.fn(async () => {}),
    });
    await call(window, { action: "start", attemptId });
    clock = 1_005; // sign-in finishes after its session read the plan
    await call(window, { action: "wait", attemptId });
    const discoveredAt = 1_003; // discovery opened a session in between
    const answer = await call(window, { action: "check-plan", force: true, notBefore: discoveredAt });
    expect(answer.ok && answer.plan!.checkedAt).toBeGreaterThanOrEqual(discoveredAt);
  } finally {
    dispose();
  }
});

// Every open Settings window re-reads a stale refusal after the same
// discovery. They need knowledge newer than that discovery, not a probe per
// window: one probe serves the burst, and none runs once the owner has it.
it("serves a burst of stale re-checks from one probe, and the owner's newer reading from none", async () => {
  mock.handle.mockClear();
  let clock = 1_000;
  let probes = 0;
  const checkPlan = vi.fn(async (): Promise<AntigravityPlanStatus> => {
    probes += 1;
    clock += 3;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { state: "active", name: "Google AI Ultra", checkedAt: clock };
  });
  const refresh = vi.fn(async (probeCapabilities: boolean) => probeCapabilities ? undefined : launch);
  const dispose = registerAntigravitySetupIpc({ refresh, checkPlan, now: () => clock });
  const call = mock.handle.mock.calls[0]![1];
  const window = (): Sender => ({ sender: new EventEmitter(), senderFrame: { parent: null } });
  try {
    const discoveredAt = clock;
    const burst = Array.from({ length: 8 }, () => {
      clock += 1;
      return call(window(), { action: "check-plan", force: true, notBefore: discoveredAt });
    });
    for (const answer of await Promise.all(burst)) expect(answer).toMatchObject({ ok: true, plan: { state: "active" } });
    expect(probes).toBe(1);
    await call(window(), { action: "check-plan", force: true, notBefore: discoveredAt });
    expect(probes).toBe(1);
    // A click still reads again.
    clock += 1;
    await call(window(), { action: "check-plan", force: true });
    expect(probes).toBe(2);
  } finally {
    dispose();
  }
});

it("keeps one probe at a time, answers Check plan freshly, and never lets an older probe win", async () => {
  await fc.assert(fc.asyncProperty(ops, replay), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});
