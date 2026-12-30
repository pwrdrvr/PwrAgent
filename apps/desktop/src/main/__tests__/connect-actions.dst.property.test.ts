import { memoryActionReceipts } from "./helpers/connect-receipts";
import { createHash, randomUUID } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { expect, it } from "vitest";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { actionRefusal, ConnectActions, type ConnectActionsPort } from "../federation/connect-actions";
import type { ConnectCaller } from "../federation/connect-threads";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const owner = "owner";

function dispatch(tag: "thread.create" | "todo.action", id: string, target: DetCbor, input: DetCbor) {
  const hash = createHash("sha256").update(encodeCbor(tuple(tag, owner, undefined, undefined, undefined, target, input))).digest();
  return record(tuple(tag, owner, id, Date.now(), hash, target, input));
}
const create = (id: string, title = "0") =>
  dispatch("thread.create", id, tuple(owner), tuple("codex", "scratch", undefined, title));

// One phone attested by two gateways, and a second phone. The namespace is
// what keeps their receipts apart.
const callers = ["phone:a@studio", "phone:a@laptop", "phone:b@studio"];

type Step =
  | { kind: "send"; caller: number; request: number; fails: boolean }
  | { kind: "access"; caller: number; allowed: boolean }
  | { kind: "run"; steps: number };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), caller: fc.nat(2), request: fc.nat(1), fails: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("access" as const), caller: fc.nat(2), allowed: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 4 }) }) },
);

/**
 * The owner promises that one request starts at most one thread, that every
 * answer to it names that thread, and that nothing starts without access.
 */
async function replay(s: fc.Scheduler, steps: Step[]) {
  const allowed = callers.map(() => true);
  const started: string[] = [];
  // Which attempt reaches the provider is only known there, so failure is a
  // property of the provider's next start and not of a request.
  const failures: boolean[] = [];
  let unauthorized = 0;
  const port = {
    index: () => s.schedule(Promise.resolve({ threads: [], directories: [] }), "index"),
    canonicalReview: async () => undefined,
    backends: () => s.schedule(Promise.resolve([{ id: "codex", label: "Codex" }]), "backends"),
    // The title names the caller, so the provider can tell who is starting.
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async ({ title }: { title?: string }) => async () => {
      if (!allowed[Number(title)]) unauthorized++;
      const fails = failures.shift() ?? false;
      await s.schedule(Promise.resolve(), "start");
      if (fails) throw new Error("Provider refused");
      const threadId = "thread-" + started.length;
      started.push(threadId);
      return { backend: "codex", threadId, executionMode: "default" };
    },
  } as unknown as ConnectActionsPort;
  const actions = new ConnectActions(port, () => {});
  const caller = (index: number): ConnectCaller => ({ owner, receipts: callers[index]!, allows: () => allowed[index]! });
  const ids = callers.map(() => [randomUUID(), randomUUID()]);
  const answers = new Map<string, Set<string>>();
  const pending: Promise<void>[] = [];
  let settled = 0;
  const send = (index: number, request: number) => {
    const key = index + "/" + request;
    pending.push(actions.command("thread.create", true, create(ids[index]![request]!, String(index)), caller(index)).then(receipt => {
      const names = answers.get(key) ?? new Set<string>();
      names.add(String(record(receipt.get(9)).get(1)));
      answers.set(key, names);
    }, () => {}).finally(() => { settled++; }));
  };
  for (const entry of steps) {
    if (entry.kind === "send") {
      failures.push(entry.fails);
      send(entry.caller, entry.request);
    } else if (entry.kind === "access") allowed[entry.caller] = entry.allowed;
    else for (let i = 0; i < entry.steps && s.count(); i++) await s.waitOne();
  }
  await drainSchedulerUntil(s, () => settled === pending.length);
  // A phone that lost every answer asks again with the same request.
  failures.length = 0;
  allowed.fill(true);
  // Revocation can hide a successful start from every waiter. Recover by
  // lookup first, without submitting any request whose start was refused.
  for (const [index, requests] of ids.entries()) {
    for (const [request, id] of requests.entries()) {
      const page = await actions.command("thread.create", false, record(tuple("thread.create", owner, id, tuple(owner))),
        caller(index)).catch(() => undefined);
      if (!page) continue;
      const key = index + "/" + request;
      const names = answers.get(key) ?? new Set<string>();
      names.add(String(record(page.get(9)).get(1)));
      answers.set(key, names);
    }
  }
  const before = started.length;
  const known = answers.size;
  for (const key of [...answers.keys()]) send(Number(key.split("/")[0]), Number(key.split("/")[1]));
  await drainSchedulerUntil(s, () => settled === pending.length);
  expect(started).toHaveLength(before);
  expect(unauthorized).toBe(0);
  expect(answers.size).toBe(known);
  const named = [...answers.values()].map(names => [...names]);
  // One answer per request, and one request per started thread.
  expect(named.every(names => names.length === 1)).toBe(true);
  expect(named.flat().sort()).toEqual([...started].sort());
}

it("starts one thread per request in every order of retries, failures and access changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { minLength: 1, maxLength: 14, size: "max" }), replay),
    { numRuns: dstRunCount(20) });
});

it.each([
  { pressure: "same phone", count: 128, source: () => callers[0]! },
  { pressure: "another phone", count: 200, source: () => callers[2]! },
  { pressure: "many phones", count: 65, source: (i: number) => "phone:other-" + i },
])("keeps the first live receipt under pressure from $pressure", async ({ count, source }) => {
  let started = 0;
  const { counts, actionReceipts } = memoryActionReceipts();
  const actions = new ConnectActions({
    index: async () => ({ threads: [], directories: [] }), canonicalReview: async () => undefined,
    backends: () => [{ id: "codex", label: "Codex" }],
    actionReceipts,
    prepareThread: async () => async () => ({ backend: "codex", threadId: "thread-" + ++started, executionMode: "default" }),
  } as unknown as ConnectActionsPort, () => {});
  const from = (receipts: string): ConnectCaller => ({ owner, receipts, allows: () => true });
  const id = randomUUID();
  const request = create(id);
  const first = await actions.command("thread.create", true, request, from(callers[0]!));
  for (let i = 0; i < count; i++) await actions.command("thread.create", true, create(randomUUID()), from(source(i)));
  const again = await actions.command("thread.create", true, request, from(callers[0]!));
  expect(record(again.get(9)).get(1)).toBe(record(first.get(9)).get(1));
  expect(started).toBe(count + 1);
  expect(counts).toEqual({ reads: 3 * (count + 1) + 1, writes: 2 * (count + 1) });
});

const requestId = "00000000-0000-4000-8000-000000000001";
const todoTarget = (thread = "local") => tuple("thread", tuple(thread, "codex"));
const action = (card: string, thread?: string) =>
  dispatch("todo.action", requestId, todoTarget(thread), tuple(card, new Uint8Array(16), "start_review"));
const lookup = (thread?: string) => record(tuple("todo.action", owner, requestId, todoTarget(thread)));

function cards(runAction: (args: { id: string }) => Promise<{ updatedAt: number }>, scheduler?: fc.Scheduler) {
  const memory = memoryActionReceipts();
  const port = {
    actionReceipts: memory.actionReceipts,
    index: async () => {
      if (scheduler) await scheduler.schedule(Promise.resolve(), "owner index");
      return { threads: [{ id: "local", source: "codex" }] };
    },
    todos: { runAction },
  } as unknown as ConnectActionsPort;
  return { ...memory, open: (monotonic?: () => number) => new ConnectActions(port, () => {}, monotonic) };
}

it.each([
  ["conflict", E.ERR_CONFLICT],
  ["not_found", E.ERR_RESOURCE_NOT_FOUND],
  ["invalid_arguments", E.ERR_INVALID_REQUEST],
] as const)("replays the terminal %s refusal after settlement and restart without the original text", async (reason, code) => {
  let effects = 0;
  const { open, counts, records } = cards(async () => {
    effects++;
    throw new ThreadTodoError(reason, "Card already updated");
  });
  const caller = { owner, receipts: callers[0]!, allows: () => true };
  const request = action("card");
  const dispatch = (handler: ConnectActions) => handler.command("todo.action", true, request, caller).catch(actionRefusal);
  const live = open();
  expect(await dispatch(live)).toEqual({ code, message: "Card already updated" });
  expect(await dispatch(live)).toEqual({ code });
  expect(await open().command("todo.action", false, lookup(), caller).catch(actionRefusal)).toEqual({ code });
  expect(await dispatch(open())).toEqual({ code });
  expect([...records.values()][0]?.receipt).toMatchObject({ state: "completed", outcome: "failed" });
  expect({ effects, writes: counts.writes }).toEqual({ effects: 1, writes: 2 });
});

it("recovers the admitted to-do target while another target waits for inventory", async () => {
  const { actionReceipts, counts } = memoryActionReceipts();
  const gate = Promise.withResolvers<void>();
  const effects: string[] = [];
  const open = (slow: boolean) => new ConnectActions({
    actionReceipts,
    index: async () => {
      if (slow) await gate.promise;
      return { threads: ["local", "other"].map(id => ({ id, source: "codex" })) };
    },
    todos: { runAction: async ({ threadId }: { threadId: string }) => {
      effects.push(threadId);
      return { updatedAt: 42 };
    } },
  } as unknown as ConnectActionsPort, () => {});
  const caller = { owner, receipts: callers[0]!, allows: () => true };
  const slow = open(true);
  const first = slow.command("todo.action", true, action("card", "other"), caller).catch(actionRefusal);
  const request = action("card");
  const winner = await open(false).command("todo.action", true, request, caller);
  const read = await slow.command("todo.action", false, lookup(), caller).then(encodeCbor, actionRefusal);
  const retry = slow.command("todo.action", true, request, caller).then(encodeCbor, actionRefusal);
  gate.resolve();
  expect(await first).toEqual({ code: E.ERR_CONFLICT });
  expect([read, await retry]).toEqual([encodeCbor(winner), encodeCbor(winner)]);
  expect(effects).toEqual(["local"]);
  expect(counts.writes).toBe(2);
});

it("keeps the claim between an effect and its lost completion, and after restart", async () => {
  let effects = 0;
  const reached = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { open } = cards(async () => {
    effects++;
    reached.resolve();
    if (effects === 1) await finish.promise;
    throw new Error("lost after effect");
  });
  let allowed = true;
  const caller = { owner, receipts: callers[0]!, allows: () => allowed };
  const request = action("card");
  const first = open().command("todo.action", true, request, caller);
  await reached.promise;
  await expect(open().command("todo.action", true, request, caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  finish.resolve();
  await expect(first).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  await expect(open().command("todo.action", false, lookup(), caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  await expect(open().command("todo.action", true, action("other"), caller)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await expect(open().command("todo.action", false, lookup("other"), caller)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  allowed = false;
  await expect(open().command("todo.action", false, lookup(), caller)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(effects).toBe(1);
});

it("withholds a late completion after revocation, then recovers on a fresh connection", async () => {
  let allowed = true;
  const caller = { owner, receipts: callers[0]!, allows: () => allowed };
  const { open, counts } = cards(async () => {
    allowed = false;
    return { updatedAt: 12 };
  });
  await expect(open().command("todo.action", true, action("card"), caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  await expect(open().command("todo.action", false, lookup(), caller)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  allowed = true;
  expect((await open().command("todo.action", false, lookup(), caller)).get(4)).toBe("completed");
  expect(counts.writes).toBe(2);
});

it("refuses stale or future requests and stops admitting new work at capacity without losing results", async () => {
  const clock = createSimulatedClock();
  try {
    let effects = 0;
    const { open, store } = cards(async () => ({ updatedAt: ++effects }));
    const caller = { owner, receipts: callers[0]!, allows: () => true };
    const dispatch = (request: ReturnType<typeof action>, receipts = caller.receipts) =>
      open(clock.monotonic).command("todo.action", true, request, { ...caller, receipts });
    const first = action("card");
    clock.advance(3_600_000);
    await expect(dispatch(first)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    const fresh = action("card");
    clock.jump(-300_001);
    await expect(dispatch(fresh)).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
    clock.jump(300_001);
    store.saveConnectWindow({ hour: Math.floor(clock.now() / 3_600_000), count: 4095, prunedThrough: 0 });
    const receipt = await dispatch(fresh);
    await expect(dispatch(fresh, callers[1])).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
    expect(encodeCbor(await dispatch(fresh))).toEqual(encodeCbor(receipt));
    expect(effects).toBe(1);
  } finally {
    clock.restore();
  }
});

const operation = fc.record({
  kind: fc.constantFrom("send", "send", "duplicate", "drop", "disconnect", "reconnect", "step", "advance", "jump"),
  pick: fc.nat(5),
});

type Operation = typeof operation extends fc.Arbitrary<infer T> ? T : never;

async function redeliver(s: fc.Scheduler, ops: Operation[]) {
  const clock = createSimulatedClock();
  try {
    // All three principals use the same UUID. Each names its own card, so the
    // independent effect ledger sees which principal actually reached dispatch.
    const effects: string[] = [];
    const { open, counts } = cards(async ({ id }) => {
      effects.push(id);
      await s.schedule(Promise.resolve(), "review completion");
      return { updatedAt: 1 + Number(id) };
    }, s);
    const queue = new SimulatedEnvelopeQueue<number>();
    const requests = callers.map((_, i) => action(String(i)));
    const links = callers.map(() => ({ live: true }));
    let handler = open(clock.monotonic);
    let issued = 0, settled = 0;
    const answers: { caller: number; revision: number }[] = [];
    const send = (id: number) => {
      const link = links[id]!;
      const caller = { owner, receipts: callers[id]!, allows: () => link.live };
      issued++;
      void handler.command("todo.action", true, requests[id]!, caller).then(async page => {
        await s.schedule(Promise.resolve(), "wire response");
        if (link.live) answers.push({
          caller: id, revision: Number(Buffer.from(record(page.get(9)).get(1) as Uint8Array).readBigUInt64BE()),
        });
      }, () => {}).finally(() => { settled++; });
    };
    callers.forEach((_, i) => queue.enqueue(i));
    for (const { kind, pick } of ops) {
      const id = pick % callers.length;
      if (kind === "send") queue.enqueue(id);
      if (kind === "drop") queue.drop(pick);
      if (kind === "disconnect") links[id]!.live = false;
      if (kind === "reconnect") {
        links[id] = { live: true };
        handler = open(clock.monotonic);
      }
      if (kind === "jump") clock.jump(pick % 2 ? -1_000 : 1_000);
      if (kind === "advance") clock.advance(pick * 4_000);
      if (kind === "step" && s.count()) await s.waitOne();
      const packet = kind === "duplicate" ? queue.peek(pick) : kind === "send" ? queue.take(pick) : undefined;
      if (packet !== undefined && links[packet]!.live) send(packet);
    }
    await drainSchedulerUntil(s, () => issued === settled);
    // Reconnect, lose every response, and retry all original requests at a
    // cold owner. Even dropped packets must eventually make one effect each.
    for (let round = 0; round < 2; round++) {
      const before = answers.length;
      handler = open(clock.monotonic);
      callers.forEach((_, id) => {
        links[id] = { live: true };
        send(id);
      });
      await drainSchedulerUntil(s, () => issued === settled);
      expect(answers).toHaveLength(before + callers.length);
    }
    expect(effects.sort()).toEqual(["0", "1", "2"]);
    expect(answers.map(row => row.revision)).toEqual(answers.map(row => row.caller + 1));
    expect(counts.writes).toBe(6);
    expect(counts.reads).toBeLessThanOrEqual(3 * issued);
  } finally {
    clock.restore();
  }
}

it("matches the owner ledger across packet loss, link replacement and reordered effects", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(operation, { minLength: 8, maxLength: 24, size: "max" }), redeliver),
    { numRuns: dstRunCount(8) });
});

it.each(["success", "failure"])("recovers the winning claim after late preparation %s", async outcome => {
  const waiting = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const { actionReceipts } = memoryActionReceipts();
  let effects = 0;
  const open = (slow: boolean) => new ConnectActions({
    actionReceipts,
    backends: () => [{ id: "codex", label: "Codex" }],
    prepareThread: async () => {
      reached.resolve();
      if (slow) {
        await waiting.promise;
        if (outcome === "failure") throw new Error("Provider is no longer available");
      }
      return async () => ({ backend: "codex", threadId: "thread-" + ++effects, executionMode: "default" });
    },
  } as unknown as ConnectActionsPort, () => {});
  const caller = { owner, receipts: callers[0]!, allows: () => true };
  const request = create(requestId);
  const late = open(true).command("thread.create", true, request, caller);
  await reached.promise;
  const replacement = await open(false).command("thread.create", true, request, caller);
  waiting.resolve();
  expect(encodeCbor(await late)).toEqual(encodeCbor(replacement));
  expect(effects).toBe(1);
});

it("keeps receipt storage errors retryable without leaking diagnostics or repeating a start", async () => {
  const { actionReceipts, store } = memoryActionReceipts();
  let effects = 0;
  const handler = new ConnectActions({
    actionReceipts,
    backends: () => [{ id: "codex", label: "Codex" }],
    prepareThread: async () => async () => ({ backend: "codex", threadId: "t" + ++effects, executionMode: "default" }),
  } as unknown as ConnectActionsPort, () => {});
  const caller = { owner, receipts: callers[0]!, allows: () => true };
  const start = () => handler.command("thread.create", true, create(requestId), caller).then(page => encodeCbor(page), actionRefusal);
  const { read, transaction } = store;
  const broken = () => { throw new Error("private SQLite failure"); };
  store.transaction = broken;
  expect(await start()).toEqual({ code: E.ERR_STORAGE_IO });
  store.transaction = transaction;
  const lost = await start();
  store.read = broken;
  expect(await start()).toEqual({ code: E.ERR_STORAGE_IO });
  const query = record(tuple("thread.create", owner, requestId, tuple(owner)));
  expect(await handler.command("thread.create", false, query, caller).catch(actionRefusal)).toEqual({ code: E.ERR_STORAGE_IO });
  store.read = read;
  expect(await start()).toEqual(lost);
  expect(effects).toBe(1);
});
