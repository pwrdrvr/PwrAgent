import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "thread-1" } as const;
const key = buildThreadIdentityKey(thread.backend, thread.threadId);
const modes = ["default", "auto", "full-access"] as const;
const sandboxes: Record<string, "full-access" | "limited"> = { "danger-full-access": "full-access" };
type Step = { set: ThreadExecutionMode } | { queue: ThreadExecutionMode } | "cancel" | "reply" | "finish";
type Options = { overlap?: boolean; refuse?: readonly boolean[] };

/** One operator who waits for each answer, while Codex answers and ends turns at any point. */
async function replay(initial: ThreadExecutionMode, steps: readonly Step[], scheduler: fc.Scheduler,
  { overlap = false, refuse = [] }: Options = {}) {
  const codex = new MockBackendClient({ initializeResult: { methods: ["thread/resume"] } });
  const overlayStore = createOverlayStoreMock({ executionMode: initial });
  const registry = createDesktopBackendRegistry({ codexClient: codex, overlayStore });
  let calls = 0;
  const setPermissions = codex.setThreadPermissions.bind(codex);
  vi.spyOn(codex, "setThreadPermissions").mockImplementation(async params => {
    const refused = refuse[calls++];
    await scheduler.schedule(Promise.resolve(), "codex permissions");
    if (refused) throw new Error("Codex refused");
    return setPermissions(params);
  });
  let turns = 0;
  let active: string | undefined;
  const ran: string[] = [];
  vi.spyOn(codex, "startTurn").mockImplementation(async params => {
    await scheduler.schedule(Promise.resolve(), "codex start");
    active = "turn-" + ++turns;
    ran.push(sandboxes[params.sandbox!] ?? "limited");
    return { threadId: thread.threadId, turnId: active };
  });
  // A window's row: it learns about access only from events.
  const row: { applied: ThreadExecutionMode; pending?: ThreadExecutionMode } = { applied: initial };
  const log: string[] = [];
  registry.onEvent(({ notification }: AgentEvent) => {
    if (notification.method === "thread/executionMode/updated") row.applied = notification.params.executionMode as ThreadExecutionMode;
    else if (notification.method === "thread/executionMode/queued") row.pending = notification.params.queuedExecutionMode as ThreadExecutionMode;
    else if (notification.method === "thread/executionMode/queueCleared") row.pending = undefined;
    else return;
    log.push(notification.method.slice("thread/executionMode/".length));
  });
  const background: Promise<unknown>[] = [];
  async function settle<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const end = () => { done = true; };
    work.then(end, end);
    await drainSchedulerUntil(scheduler, () => done);
    return work;
  }
  async function quiet() {
    await settle(Promise.all(background.splice(0)));
    for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve));
    if (scheduler.count()) await quiet();
  }
  function finish() {
    if (!active) return;
    const turnId = active;
    active = undefined;
    background.push(scheduler.schedule(Promise.resolve(), "codex completed").then(() => codex.emit({
      method: "turn/completed", params: { threadId: thread.threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
    })));
  }
  // What the owner last told the operator the thread's access is or will be.
  let promised: ThreadExecutionMode = initial;
  if (overlap) {
    const answers = new Set<ThreadExecutionMode>([initial]);
    const starts: Promise<unknown>[] = [];
    try {
      for (const step of steps) {
        const note = (mode: ThreadExecutionMode) => { answers.add(mode); };
        if (step === "finish") finish();
        else if (step === "cancel") background.push(registry.cancelThreadExecutionModeQueue(thread).then(r => note(r.executionMode)));
        else if (step === "reply") starts.push(registry.startTurn({ ...thread, input: [{ type: "text", text: "go" }] }).catch(() => undefined));
        else if ("set" in step) background.push(registry.setThreadExecutionMode({ ...thread, executionMode: step.set }).then(r => note(r.executionMode), () => undefined));
        else if (active) background.push(registry.queueThreadExecutionMode({ ...thread, executionMode: step.queue }).then(r => note(r.queuedExecutionMode)));
        await new Promise<void>(resolve => setImmediate(resolve));
        if (scheduler.count()) await scheduler.waitOne();
      }
      background.push(...starts);
      await quiet();
      finish();
      await quiet();
      const pending = registry.getQueuedExecutionModesSnapshot()[key]?.mode;
      const applied = (await overlayStore.getThreadOverlayState(thread))?.executionMode ?? "default";
      expect({ row, answered: answers.has(applied), log }).toEqual({ row: { applied, pending }, answered: true, log });
    } finally {
      await registry.close();
    }
    return;
  }
  try {
    for (const [index, step] of steps.entries()) {
      if (step === "finish") finish();
      else if (step === "cancel") promised = (await settle(registry.cancelThreadExecutionModeQueue(thread))).executionMode;
      else if (step === "reply") {
        if (active) continue;
        await quiet();
        await settle(registry.startTurn({ ...thread, input: [{ type: "text", text: "go" }] }));
        expect({ index, ran: ran.at(-1) }).toEqual({ index, ran: promised === "full-access" ? "full-access" : "limited" });
      } else if ("set" in step) {
        promised = (await settle(registry.setThreadExecutionMode({ ...thread, executionMode: step.set }))).executionMode;
        expect({ index, promised }).toEqual({ index, promised: step.set });
      } else {
        // The remote command names the turn it waits for.
        if (!active) continue;
        promised = (await settle(registry.queueThreadExecutionMode({ ...thread, executionMode: step.queue }))).queuedExecutionMode;
      }
    }
    finish();
    await quiet();
    const pending = registry.getQueuedExecutionModesSnapshot()[key]?.mode;
    const applied = (await overlayStore.getThreadOverlayState(thread))?.executionMode ?? "default";
    expect({ settled: pending ?? applied, row, log }).toEqual({ settled: promised, row: { applied, pending }, log });
  } finally {
    await registry.close();
  }
}

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ set: fc.constantFrom(...modes) }), fc.record({ queue: fc.constantFrom(...modes) }),
  fc.constant("cancel" as const), fc.constant("reply" as const), fc.constant("finish" as const),
);

const initial = fc.constantFrom(...modes);
const steps = fc.array(step, { minLength: 2, maxLength: 12, size: "max" });

// Codex starts the reply, then the turn ends, then the applied level is saved.
// The cancel arrived while that change was being applied: the owner answered
// with the old level and then applied the new one.
it("never applies Full Access after a cancel reported the old access", () =>
  replay("default", ["reply", "finish", { set: "full-access" }, "cancel"], fc.schedulerFor([1, 2, 3])));

it("cancels the retry that a refused change leaves queued", () =>
  replay("default", ["reply", "finish", { set: "full-access" }, "cancel"], fc.schedulerFor([1, 2, 3]), { refuse: [true] }));

it("keeps every access answer true while turns end around it", async () => {
  await fc.assert(fc.asyncProperty(initial, steps, fc.scheduler(),
    (mode, list, scheduler) => replay(mode, ["reply", ...list], scheduler)), { numRuns: dstRunCount(3) });
}, process.env.MBT_RUNS ? 600_000 : undefined);

it("shows every window the owner's access after overlapping changes", async () => {
  await fc.assert(fc.asyncProperty(initial, steps, fc.array(fc.boolean(), { maxLength: 6 }), fc.scheduler(),
    (mode, list, refuse, scheduler) => replay(mode, ["reply", ...list], scheduler, { overlap: true, refuse })), { numRuns: dstRunCount(3) });
}, process.env.MBT_RUNS ? 600_000 : undefined);
