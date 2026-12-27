import { memoryActionReceipts } from "./helpers/connect-receipts";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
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

type Start = { state: "running" | "done" | "failed"; thread?: string; runs: number };

async function replay(ops: readonly Op[], s: fc.Scheduler) {
  const requests = await Promise.all(ids.map(id => createThreadDispatch(owner, id, Date.now(), "codex", undefined, undefined, id, { access: "full-access" })));
  const starts = new Map<number, Start>();
  const setups: { id: number; settle: (ok: boolean) => void }[] = [];
  let made = 0;
  const port = {
    // Each start awaits this before it creates anything.
    backends: s.scheduleFunction(async () => [{ id: "codex", label: "Codex" }]),
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: ({ title }: { title: string }) => new Promise((resolve, reject) => {
      const id = ids.indexOf(title);
      // Two at once would make two threads for one Start.
      expect(setups.some(setup => setup.id === id)).toBe(false);
      const start = starts.get(id)!;
      start.runs++;
      setups.push({ id, settle: ok => {
        setups.splice(setups.findIndex(setup => setup.id === id), 1);
        start.state = ok ? "done" : "failed";
        if (ok) resolve(async () => ({ backend: "codex", threadId: start.thread = "t" + ++made, executionMode: "full-access" }));
        else reject(new Error("The disk is full."));
      } });
    }),
  } as unknown as ConnectActionsPort;
  const actions = new ConnectActions(port, () => {});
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
    if (start.state === "failed") return expect(error).toEqual({ code: E.ERR_INVALID_REQUEST, message: "The disk is full." });
    expect(error).toBeUndefined();
    expect(page!.get(4)).toBe(start.state === "running" ? "dispatching" : "completed");
    expect(page!.get(9) instanceof Map ? (page!.get(9) as Args).get(1) : undefined).toBe(start.thread);
  };

  for (const op of ops) {
    if (op.kind === "dispatch") {
      const start = starts.get(op.id);
      // Only a start that made no thread may run again.
      if (!start || start.state === "failed") starts.set(op.id, { state: "running", runs: start?.runs ?? 0 });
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
      clock.jump(op.ms);
      if (op.kind === "jump") continue;
      for (const entry of answers) if (!entry.answer) entry.waited += op.ms;
      vi.advanceTimersByTime(op.ms);
    }
    await turn();
    // No phone waits longer than that, whatever the computer is doing.
    for (const { answer, waited } of answers) if (!answer) expect(waited).toBeLessThan(startAnswerMs);
    for (const [id, start] of starts) {
      if (start.state === "done") expect(setups.some(setup => setup.id === id)).toBe(false);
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

it("starts no more than eight threads at a time, and frees each place when it ends", async () => {
  const settle: ((ok: boolean) => void)[] = [];
  const actions = new ConnectActions({
    backends: async () => [{ id: "codex", label: "Codex" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: () => new Promise((resolve, reject) => settle.push(ok =>
      ok ? resolve(async () => ({ backend: "codex", threadId: "t" + settle.length, executionMode: "default" })) : reject(new Error("No")))),
  } as unknown as ConnectActionsPort, () => {});
  const start = async (n: number) => actions.command("thread.create", true, await createThreadDispatch(owner,
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, Date.now(), "codex", undefined, undefined, undefined, { access: "default" }) as never,
    { owner, receipts: "phone-" + n, allows: () => true }).then(page => page.get(4), actionRefusal);
  // Each request is hashed first. A ninth sent before then would take a place.
  const reached = async (count: number) => {
    while (settle.length < count) await turn();
    expect(settle).toHaveLength(count);
  };
  const running = Array.from({ length: 8 }, (_, n) => start(n));
  await reached(8);
  expect(await start(8)).toEqual({ code: E.ERR_OVERLOADED_BUSY, message: "This computer is already starting 8 threads. Try again when one is ready." });
  settle[0]!(true);
  settle[1]!(false);
  await turn();
  expect(await running[0]).toBe("completed");
  void start(9);
  void start(10);
  await reached(10);
});
