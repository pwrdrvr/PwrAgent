import { memoryActionReceipts } from "./helpers/connect-receipts";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { lookupStagesField, receiptStagesField, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadStartupStage, ThreadStartupStageId } from "@pwragent/shared/contracts/agent";
import { changeThreadStartupStage, threadStartupStagesProgress } from "@pwragent/shared/thread-startup-stages";
import { createThreadDispatch, createThreadLookup } from "../../../../../packages/federation/relay/viewer";
import { actionRefusal, ConnectActions, startAnswerMs, type ConnectActionsPort } from "../federation/connect-actions";
import { createSimulatedClock, dstRunCount, type SimulatedClock } from "./helpers/dst-kit";

const owner = "studio";
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
type Args = Map<number, DetCbor>;

let clock: SimulatedClock;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  clock = createSimulatedClock();
});
afterEach(() => {
  vi.useRealTimers();
  clock.restore();
});
const turn = async () => { for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

type Op =
  | { kind: "dispatch" | "lookup"; id: number }
  /** Let one awaited step of any start go on. */
  | { kind: "step" }
  /** The computer finishes or fails a start that got as far as its setup. */
  | { kind: "settle"; at: number; ok: boolean }
  /** Time passes, or the clock alone is set back or forward. */
  | { kind: "wait" | "jump"; ms: number };

type Start = {
  state: "running" | "done" | "failed" | "skew" | "timeout";
  received: number;
  deadline: number;
  thread?: string;
};

async function replay(ops: readonly Op[], s: fc.Scheduler) {
  const created = clock.now();
  const requests = await Promise.all(ids.map(id => createThreadDispatch(owner, id, created, "codex", undefined, undefined, id, { access: "full-access" })));
  const starts = new Map<number, Start>();
  const setups: { start: Start; settle: (ok: boolean) => void }[] = [];
  let made = 0;
  const port = {
    // Each start awaits this before it creates anything.
    backends: s.scheduleFunction(async () => [{ id: "codex", label: "Codex" }]),
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: ({ title }: { title: string }) => new Promise((resolve, reject) => {
      const id = ids.indexOf(title);
      // Two at once would make two threads for one Start.
      const start = starts.get(id)!;
      expect(setups.some(setup => setup.start === start)).toBe(false);
      setups.push({ start, settle: ok => {
        setups.splice(setups.findIndex(setup => setup.start === start), 1);
        if (start.state === "running") {
          const skew = Math.max(created, start.received) - clock.now();
          start.state = !ok ? "failed" : skew > 300_000 ? "skew" : "done";
        }
        if (ok) resolve(async () => ({ backend: "codex", threadId: start.thread = "t" + ++made, executionMode: "full-access" }));
        else reject(new Error("The disk is full."));
      } });
    }),
  } as unknown as ConnectActionsPort;
  const actions = new ConnectActions(port, () => {}, clock.monotonic);
  const caller = { owner, receipts: "phone", allows: () => true };
  type Answer = { page?: Args; error?: ReturnType<typeof actionRefusal>; waited: number };
  const answers: { id: number; answer?: Answer; waited: number }[] = [];
  const ask = async (method: "command.dispatch" | "command.receipt", params: Args) => {
    try {
      const page = await actions.command("thread.create", method === "command.dispatch", params, caller) as Args;
      validatePwf3Response(method, params, page);
      return { page };
    } catch (error) { return { error: actionRefusal(error) }; }
  };
  const check = (id: number, { page, error }: Partial<Answer>) => {
    const start = starts.get(id);
    if (!start) return expect(error?.code).toBe(E.ERR_RESOURCE_NOT_FOUND);
    if (start.state === "timeout") return expect(error).toEqual({ code: E.ERR_DEADLINE_EXCEEDED });
    if (start.state === "skew") return expect(error).toEqual({ code: E.ERR_INVALID_REQUEST });
    if (start.state === "failed") return expect(error).toEqual({ code: E.ERR_INVALID_REQUEST, message: "The disk is full." });
    expect(error).toBeUndefined();
    expect(page!.get(4)).toBe(start.state === "running" ? "dispatching" : "completed");
    expect(page!.get(9) instanceof Map ? (page!.get(9) as Args).get(1) : undefined).toBe(start.thread);
  };

  for (const op of ops) {
    if (op.kind === "dispatch") {
      const start = starts.get(op.id);
      // Only a start that made no thread may run again.
      if (start?.state !== "running" && start?.state !== "done") {
        starts.set(op.id, { state: "running", received: clock.now(), deadline: clock.monotonic() + 30_000 });
      }
      const entry: typeof answers[number] = { id: op.id, waited: 0 };
      answers.push(entry);
      void ask("command.dispatch", requests[op.id]! as Args).then(answer => { entry.answer = { ...answer, waited: entry.waited }; });
    } else if (op.kind === "lookup") {
      check(op.id, await ask("command.receipt", createThreadLookup(owner, ids[op.id]!) as Args));
    } else if (op.kind === "step") {
      if (s.count()) await s.waitOne();
    } else if (op.kind === "settle") {
      setups[op.at % (setups.length || 1)]?.settle(op.ok);
    } else if ("ms" in op) {
      if (op.kind === "jump") {
        clock.jump(op.ms);
        continue;
      }
      clock.advance(op.ms);
      for (const start of starts.values()) {
        if (start.state === "running" && clock.monotonic() >= start.deadline) start.state = "timeout";
      }
      for (const entry of answers) if (!entry.answer) entry.waited += op.ms;
      vi.advanceTimersByTime(op.ms);
    }
    await turn();
    // No phone waits longer than that, whatever the computer is doing.
    for (const { answer, waited } of answers) if (!answer) expect(waited).toBeLessThan(startAnswerMs);
    for (const start of starts.values()) {
      if (start.state === "done") expect(setups.some(setup => setup.start === start)).toBe(false);
    }
  }
  while (s.count()) { await s.waitOne(); await turn(); }
  for (const setup of [...setups]) setup.settle(true);
  await turn();
  for (const { answer } of answers) expect(answer).toBeDefined();
  // Every phone that asks later learns how it ended, and each start made one thread at most.
  for (const id of ids.keys()) check(id, await ask("command.receipt", createThreadLookup(owner, ids[id]!) as Args));
  expect(made).toBe([...starts.values()].filter(({ state }) => state === "done").length);
}

const id = fc.nat(ids.length - 1);
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("dispatch" as const), id }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("lookup" as const), id }) },
  { weight: 3, arbitrary: fc.constant({ kind: "step" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("settle" as const), at: fc.nat(1), ok: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1000, startAnswerMs, 60_000) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("jump" as const), ms: fc.constantFrom(-60_000, 60_000) }) },
);

it("property: a slow start is answered in time, runs once, and always says how it ended", async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24, size: "max" }), fc.scheduler(), replay),
    { numRuns: dstRunCount(20) });
}, process.env.MBT_RUNS ? 120_000 : undefined);

const step: Op = { kind: "step" };
it("answers while the setup still runs, then with the thread", () => replay([
  { kind: "dispatch", id: 0 }, step, { kind: "wait", ms: startAnswerMs }, { kind: "lookup", id: 0 },
  { kind: "settle", at: 0, ok: true }, { kind: "lookup", id: 0 }, { kind: "dispatch", id: 0 },
], fc.sample(fc.scheduler(), 1)[0]!));

it("completes a receipt when the clock went back during the setup", () => replay([
  { kind: "dispatch", id: 0 }, step, { kind: "wait", ms: startAnswerMs }, { kind: "jump", ms: -60_000 }, { kind: "lookup", id: 0 },
  { kind: "settle", at: 0, ok: true }, { kind: "lookup", id: 0 },
], fc.sample(fc.scheduler(), 1)[0]!));

it("keeps why a start failed after its phone stopped waiting, and lets it try again", () => replay([
  { kind: "dispatch", id: 0 }, step, { kind: "wait", ms: startAnswerMs }, { kind: "settle", at: 0, ok: false }, { kind: "lookup", id: 0 },
  { kind: "dispatch", id: 0 }, { kind: "lookup", id: 0 }, step, { kind: "settle", at: 0, ok: true }, { kind: "lookup", id: 0 },
], fc.sample(fc.scheduler(), 1)[0]!));

type SlowOp =
  | { kind: "dispatch" | "step" }
  | { kind: "lookup"; ask: boolean }
  | { kind: "stage"; change: "begin" | "end" | "fail" | "skip"; id: ThreadStartupStageId }
  | { kind: "wait" | "jump"; ms: number }
  | { kind: "settle"; ok: boolean };

/** One start that says itself that it has a worktree or a setup to make. */
async function replaySlow(ops: readonly SlowOp[], s: fc.Scheduler) {
  let stages: ThreadStartupStage[] = [], state = "none" as "none" | "preparing" | "running" | "done" | "failed" | "timeout";
  let made = 0, deadline = 0, seen = 0;
  let settle: ((ok: boolean) => void) | undefined;
  const actions = new ConnectActions({
    backends: s.scheduleFunction(async () => [{ id: "codex", label: "Codex" }]),
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async () => Object.assign(() => new Promise((resolve, reject) => {
      state = "running";
      settle = ok => {
        settle = undefined;
        state = ok ? "done" : "failed";
        if (ok) resolve({ backend: "codex", threadId: "t" + ++made, executionMode: "default" });
        else reject(actionRefused());
      };
    }), { stages: () => stages }),
  } as unknown as ConnectActionsPort, () => {}, clock.monotonic);
  const caller = { owner, receipts: "phone", allows: () => true };
  const request = await createThreadDispatch(owner, ids[0]!, clock.now(), "codex", undefined, undefined, undefined, { access: "default" });
  const ask = async (method: "command.dispatch" | "command.receipt", params: Args) => {
    try {
      const page = await actions.command("thread.create", method === "command.dispatch", params, caller) as Args;
      validatePwf3Response(method, params, page);
      return page;
    } catch (error) { return actionRefusal(error); }
  };
  const answers: (Awaited<ReturnType<typeof ask>> | undefined)[] = [];
  let firstWaiter = 0;
  for (const op of ops) {
    if (op.kind === "dispatch") {
      if (state === "none" || state === "timeout") {
        // An earlier attempt may have timed out before this setup began.
        firstWaiter = answers.length;
        state = "preparing";
        deadline = clock.monotonic() + 30_000;
      }
      const index = answers.length;
      answers.push(undefined);
      void ask("command.dispatch", request as Args).then(reply => { answers[index] = reply; });
    } else if (op.kind === "step") {
      if (s.count()) await s.waitOne();
    } else if (op.kind === "stage") {
      if (state === "running") stages = changeThreadStartupStage(stages, op.id, op.change, clock.now());
    } else if (op.kind === "settle") {
      settle?.(op.ok);
    } else if (op.kind === "jump") {
      // The claim compares this computer's clock with the request's own time.
      if (state === "running") clock.jump(op.ms);
    } else if (op.kind === "wait") {
      clock.advance(op.ms);
      if (state === "preparing" && clock.monotonic() >= deadline) state = "timeout";
      vi.advanceTimersByTime(op.ms);
    }
    await turn();
    // Nobody waits for a start that is known to be slow. Its phone goes on at once.
    // Until then, one preparation timeout and one response timer cover all retries.
    if (state === "preparing") expect(vi.getTimerCount()).toBeLessThanOrEqual(2);
    if (state === "running") {
      for (const reply of answers.slice(firstWaiter)) {
        // Only a response validated against this dispatch reaches us as a map.
        expect(reply instanceof Map ? reply.get(4) : reply).toBe("dispatching");
      }
      expect(vi.getTimerCount()).toBe(0);
    }
    if (op.kind !== "lookup" || state === "none") continue;
    const lookup = createThreadLookup(owner, ids[0]!) as Args;
    if (op.ask) lookup.set(lookupStagesField, true);
    const found = await ask("command.receipt", lookup);
    if (!(found instanceof Map)) {
      expect({ state, found }).toEqual({ state: expect.stringMatching(/failed|timeout/), found: expect.anything() });
      continue;
    }
    expect(found.get(4)).toBe(state === "done" ? "completed" : "dispatching");
    const steps = found.get(receiptStagesField) as Args[] | undefined;
    if (!op.ask || state === "done") expect(steps).toBeUndefined();
    else {
      expect(steps!.map(step => [step.get(1), step.get(3) !== undefined, step.get(4)]))
        .toEqual(stages.map(({ id, endedAt, outcome }) => [id, endedAt !== undefined, outcome]));
      const progress = threadStartupStagesProgress(stages);
      expect(progress).toBeGreaterThanOrEqual(seen);
      seen = progress;
    }
  }
  while (s.count()) { await s.waitOne(); await turn(); }
  settle?.(true);
  await turn();
  expect(answers.every(reply => reply !== undefined)).toBe(true);
  expect(made).toBeLessThanOrEqual(1);
}
const actionRefused = () => new Error("The disk is full.");
const slowOp: fc.Arbitrary<SlowOp> = fc.oneof(
  fc.constant({ kind: "dispatch" as const }), { weight: 2, arbitrary: fc.constant({ kind: "step" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("lookup" as const), ask: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("stage" as const), change: fc.constantFrom("begin", "begin", "end", "fail", "skip"),
    id: fc.constantFrom("worktree", "setup", "provider") }) },
  fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1000, startAnswerMs, 60_000) }),
  fc.record({ kind: fc.constant("jump" as const), ms: fc.constantFrom(-60_000, 60_000) }),
  fc.record({ kind: fc.constant("settle" as const), ok: fc.boolean() }),
);

it("property: a start with a setup is answered at once, and tells its steps only to a phone that asks", async () => {
  await fc.assert(fc.asyncProperty(fc.array(slowOp, { maxLength: 24, size: "max" }).map(ops => [{ kind: "dispatch" } as const, ...ops]), fc.scheduler(), replaySlow),
    { numRuns: dstRunCount(20) });
}, process.env.MBT_RUNS ? 120_000 : undefined);

it("answers a lookup for the steps with its keys in order, before there are any", () => replaySlow([
  { kind: "dispatch" }, { kind: "lookup", ask: true },
], fc.sample(fc.scheduler(), 1)[0]!));

it("retires dispatch timers as soon as setup progress answers the retries", () => replaySlow([
  { kind: "dispatch" }, { kind: "dispatch" }, { kind: "step" }, { kind: "dispatch" },
], fc.sample(fc.scheduler(), 1)[0]!));

it("starts no more than eight threads at a time, and frees each place when it ends", async () => {
  const settle: ((ok: boolean) => void)[] = [];
  const actions = new ConnectActions({
    backends: async () => [{ id: "codex", label: "Codex" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: () => new Promise((resolve, reject) => settle.push(ok =>
      ok ? resolve(async () => ({ backend: "codex", threadId: "t" + settle.length, executionMode: "default" })) : reject(new Error("No")))),
  } as unknown as ConnectActionsPort, () => {});
  // Hashing can finish out of order. Dispatch in order so each settlement
  // below refers to the corresponding pending request.
  const requests = await Promise.all(Array.from({ length: 11 }, (_, n) => createThreadDispatch(owner,
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, Date.now(), "codex",
    undefined, undefined, undefined, { access: "default" })));
  const start = (n: number) => actions.command("thread.create", true, requests[n] as Args,
    { owner, receipts: "phone-" + n, allows: () => true }).then(page => page.get(4), actionRefusal);
  const running = Array.from({ length: 8 }, (_, n) => start(n));
  await turn();
  expect(settle).toHaveLength(8);
  expect(await start(8)).toEqual({ code: E.ERR_OVERLOADED_BUSY, message: "This computer is busy with other actions. Try again shortly." });
  settle[0]!(true);
  settle[1]!(false);
  await turn();
  expect(await running[0]).toBe("completed");
  void start(9);
  void start(10);
  await turn();
  expect(settle).toHaveLength(10);
});

it("frees stalled preparation slots after the deadline and fences late continuations", async () => {
  const gate = Promise.withResolvers<void>();
  let effects = 0;
  const actions = new ConnectActions({
    backends: () => [{ id: "codex", label: "Codex" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async ({ title }: { title: string }) => {
      if (title === "stalled") await gate.promise;
      return async () => ({ backend: "codex", threadId: "t" + ++effects, executionMode: "default" });
    },
  } as unknown as ConnectActionsPort, () => {}, clock.monotonic);
  const caller = { owner, receipts: "phone", allows: () => true };
  const requests = await Promise.all(Array.from({ length: 9 }, (_, i) =>
    createThreadDispatch(owner, crypto.randomUUID(), Date.now(), "codex", undefined, undefined,
      i < 8 ? "stalled" : "ready", { access: "default" })));
  const start = (args: typeof requests[number]) => actions.command("thread.create", true, args as Args, caller);
  const pending = requests.slice(0, 8).map(start);
  await turn();
  clock.advance(30_000);
  vi.advanceTimersByTime(30_000);
  await turn();
  for (const answer of await Promise.all(pending)) expect(answer.get(4)).toBe("dispatching");
  expect((await start(requests[8]!)).get(4)).toBe("completed");
  gate.resolve();
  await turn();
  expect(effects).toBe(1);
  const lookup = createThreadLookup(owner, requests[0]!.get(3) as string);
  expect(await actions.command("thread.create", false, lookup as Args, caller).catch(actionRefusal))
    .toEqual({ code: E.ERR_DEADLINE_EXCEEDED });
});

it.each([300_000, 300_001])("checks clock skew at claim after a %i ms rollback", ms => replay([
  { kind: "jump", ms: -ms }, { kind: "dispatch", id: 0 }, step,
  { kind: "settle", at: 0, ok: true }, { kind: "lookup", id: 0 },
], fc.sample(fc.scheduler(), 1)[0]!));

it.each(["same", "changed"])("uses the winning receipt during stalled preparation with %s input", async input => {
  const { actionReceipts, counts } = memoryActionReceipts();
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const effects: string[] = [];
  const open = (slow: boolean) => new ConnectActions({
    actionReceipts,
    backends: () => [{ id: "codex", label: "Codex" }],
    prepareThread: async ({ title }: { title: string }) => {
      if (slow) {
        reached.resolve();
        await gate.promise;
      }
      return async () => {
        effects.push(title);
        return { backend: "codex", threadId: title, executionMode: "default" };
      };
    },
  } as unknown as ConnectActionsPort, () => {}, clock.monotonic);
  const caller = { owner, receipts: "phone", allows: () => true };
  const request = async (title: string) => await createThreadDispatch(owner, ids[0]!, Date.now(),
    "codex", undefined, undefined, title, { access: "default" }) as Args;
  const slow = open(true);
  const first = slow.command("thread.create", true, await request(input === "same" ? "winner" : "other"), caller).catch(actionRefusal);
  await reached.promise;
  const winning = await request("winner");
  const receipt = await open(false).command("thread.create", true, winning, caller);
  // The winner's response is lost. The phone reaches the stalled handler again.
  const query = createThreadLookup(owner, ids[0]!) as Args;
  const lookup = await slow.command("thread.create", false, query, caller);
  const progress = await slow.command("thread.create", false, new Map(query).set(lookupStagesField, true), caller);
  const retry = slow.command("thread.create", true, winning, caller).catch(actionRefusal);
  clock.advance(startAnswerMs);
  vi.advanceTimersByTime(startAnswerMs);
  const answers = [lookup, progress, await retry, await first];
  gate.resolve();
  await turn();
  expect(effects).toEqual(["winner"]);
  expect(counts.writes).toBe(2);
  const expected = encodeCbor(receipt);
  expect(answers.map(answer => answer instanceof Map ? encodeCbor(answer) : answer))
    .toEqual([expected, expected, expected, input === "same" ? expected : { code: E.ERR_CONFLICT }]);
  // Two handlers preparing, one claim and completion, four answers and one late claim.
  expect(counts.reads).toBeLessThanOrEqual(9);
});

it.each(["timer", "preparation"])("recovers a live retry when the original session closes before the %s finishes", async outcome => {
  const { actionReceipts, counts } = memoryActionReceipts();
  const gate = Promise.withResolvers<void>();
  let effects = 0;
  const open = (slow: boolean) => new ConnectActions({
    actionReceipts,
    backends: () => [{ id: "codex", label: "Codex" }],
    prepareThread: async () => {
      if (slow) await gate.promise;
      return async () => ({ backend: "codex", threadId: "thread-" + ++effects, executionMode: "default" });
    },
  } as unknown as ConnectActionsPort, () => {}, clock.monotonic);
  let live = true;
  const caller = { owner, receipts: "phone", allows: () => true };
  const request = await createThreadDispatch(owner, ids[0]!, clock.now(), "codex", undefined, undefined,
    undefined, { access: "default" }) as Args;
  const slow = open(true);
  const first = slow.command("thread.create", true, request, { ...caller, allows: () => live }).catch(actionRefusal);
  await turn();
  live = false;
  const retry = slow.command("thread.create", true, request, caller).then(encodeCbor, actionRefusal);
  const winner = await open(false).command("thread.create", true, request, caller);
  const reads = counts.reads;
  if (outcome === "timer") {
    clock.advance(startAnswerMs);
    vi.advanceTimersByTime(startAnswerMs);
  }
  gate.resolve();
  await turn();
  expect(await retry).toEqual(encodeCbor(winner));
  expect(await first).toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(counts.reads - reads).toBe(1);
  expect(effects).toBe(1);
});

it("keeps an admitted start across the preparation timeout and answers with its eventual result", async () => {
  const gate = Promise.withResolvers<void>();
  let effects = 0;
  const actions = new ConnectActions({
    backends: () => [{ id: "codex", label: "Codex" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async () => async () => {
      effects++;
      await gate.promise;
      return { backend: "codex", threadId: "started", executionMode: "default" };
    },
  } as unknown as ConnectActionsPort, () => {}, clock.monotonic);
  const caller = { owner, receipts: "phone", allows: () => true };
  const request = await createThreadDispatch(owner, ids[0]!, Date.now(), "codex", undefined, undefined,
    undefined, { access: "default" }) as Args;
  const start = () => actions.command("thread.create", true, request, caller);
  const pending = start();
  await turn();
  expect(effects).toBe(1);
  clock.advance(30_001);
  vi.advanceTimersByTime(30_001);
  await turn();
  expect((await pending).get(4)).toBe("dispatching");
  const retry = start();
  gate.resolve();
  const receipt = await retry;
  expect((receipt.get(9) as Args).get(1)).toBe("started");
  expect(encodeCbor(await start())).toEqual(encodeCbor(receipt));
  expect(effects).toBe(1);
});
