import { inspect } from "node:util";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { DurableRequestReceipt } from "../durable-turn-request-storage";
import {
  CommandError, CommandReceipts, commandHash, type CommandProgress, type CommandReceiptStore, type CommandWork, type ReplyDrift, type StoredCommand,
} from "../pwf3-command-receipts";

it("identifies a failed PWF3 read even after IPC drops the numeric field", () => {
  for (const code of [E.ERR_CONFLICT, E.ERR_CURSOR_EXPIRED, E.ERR_DEADLINE_EXCEEDED, E.ERR_OVERLOADED_BUSY]) {
    const error = new CommandError(code);
    expect(error.code).toBe(code);
    expect(error.message).toBe(`PWF3 request failed (${code})`);
    expect(new CommandError(code, "Owner changed").message).toBe("Owner changed");
  }
});

const caller = { authenticatedOrigin: "phone", callerNamespace: "phone:device-key", grants: 7n };
const target = { backend: "codex", threadId: "t" };
const lookup = {
  tag: "turn.queue", owner: "owner", requestId: "id", target, callerScope: caller.callerNamespace,
} satisfies Lookup;
const week = 7 * 86400000;

// Deterministic test codec for this subset. Desktop tests exercise the
// canonical CBOR adapter against an independently constructed digest.
function encode(value: DetCbor) {
  return new TextEncoder().encode(JSON.stringify(value, (_, v) => v instanceof Map ? [...v] : v));
}

async function command(input = "one", requestId = "id") {
  const request = {
    ...lookup, requestId, typedInput: { input }, createdAtMs: 100n, payloadHash: new Uint8Array(32),
  } satisfies Dispatch;
  return { ...request, payloadHash: await commandHash(request, encode) };
}

function fixture(crashAfter?: Receipt["state"], onReplyDrift?: (tag: Receipt["tag"], drift: ReplyDrift) => void) {
  const rows = new Map<string, StoredCommand>();
  const legacy = new Map<string, DurableRequestReceipt>();
  const events: Receipt[] = [];
  const pruning = { passes: 0, visited: 0 };
  let active = false;
  let seq = 8n;
  let epoch = 7n;
  let time = 100;
  const store: CommandReceiptStore = {
    transaction(run) {
      expect(active).toBe(false);
      active = true;
      try {
        const result = run();
        if (crashAfter && events.at(-1)?.state === crashAfter) {
          crashAfter = undefined;
          throw new Error("crash after commit");
        }
        return result;
      } finally {
        active = false;
      }
    },
    read: key => structuredClone(rows.get(key)),
    readLegacy: (scope, id) => legacy.get(scope)?.id === id ? legacy.get(scope) : undefined,
    writeLegacy: (scope, row) => { legacy.set(scope, row); },
    snapshot() {
      expect(active).toBe(true);
      return { epoch, seq };
    },
    advance() {
      expect(active).toBe(true);
      return { epoch, seq: ++seq };
    },
    write(key, record) {
      expect(active).toBe(true);
      events.push(structuredClone(record.receipt));
      rows.set(key, structuredClone(record));
    },
    pruneExpired(now) {
      pruning.passes++;
      pruning.visited += rows.size;
      let earliest: bigint | undefined;
      for (const [key, { receipt }] of rows) {
        if (receipt.expiresAtMs <= now) rows.delete(key);
        else if (earliest === undefined || receipt.expiresAtMs < earliest) earliest = receipt.expiresAtMs;
      }
      return earliest;
    },
  };
  const open = () => new CommandReceipts("owner", store, encode, () => time, onReplyDrift);
  return {
    engine: open(), open, rows, events, legacy, pruning,
    advance(ms: number) { time += ms; },
    restart() { epoch++; seq = 0n; return open(); },
  };
}

const dispatched = async () => ({ state: "dispatched" } as const);

it("requires the authenticated command owner and every explicit phone target to agree before journal lookup", () => {
  const { engine } = fixture();
  const addresses = ["owner", "pairing", "other"];
  for (const callerNamespace of [undefined, "delegated"]) {
    const actor = { authenticatedOrigin: "phone:one", pairedCommandHost: "pairing", callerNamespace, grants: 79n };
    for (const owner of addresses) {
      const base = { owner, requestId: "missing", callerScope: callerNamespace };
      const check = (key: Lookup, expected: string) => {
        const allowed = key.owner === expected && (!("owner" in key.target) || key.target.owner === expected);
        expect(() => engine.lookup(actor, key)).toThrow(new CommandError(allowed ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_SCOPE_DENIED));
      };
      const direct = callerNamespace === undefined ? "pairing" : "owner";
      for (const address of addresses) {
        check({ ...base, tag: "pty.open", target: { owner: address } }, direct);
        check({ ...base, tag: "operator.respond", target: {
          owner: address, operatorAction: "decide", thread: target, itemKind: "request",
        } }, direct);
        check({ ...base, tag: "operator.respond", target: { owner: address, operatorAction: "dismiss" } }, "owner");
      }
      for (const tag of ["pty.detach", "pty.reattach", "pty.close", "pty.resize", "pty.rename"] as const) {
        check({ ...base, tag, target: { sessionId: "shell" } }, tag === "pty.resize" || tag === "pty.rename" ? "owner" : direct);
      }
    }
  }
});

it("keeps the desktop journal key while binding only a direct Git merge to its pairing host", async () => {
  const { engine, rows } = fixture();
  const phone = { authenticatedOrigin: "phone:one", pairedCommandHost: "pairing", grants: 55n };
  const key = { tag: "git.merge", owner: "pairing", requestId: "id", target: { gitThread: target, url: "https://example.org/pr/1" } } as const;
  const input = { ...key, createdAtMs: 100n, payloadHash: new Uint8Array(32), typedInput: {
    method: "squash", expected: { head: "a", base: "b", sourceBranch: "work", targetBranch: "main", queue: false },
  } } satisfies Dispatch;
  const payloadHash = await commandHash(input, encode);
  const result = await engine.dispatch(phone, { ...input, payloadHash }, dispatched);
  expect(result).toMatchObject({ owner: "pairing", payloadHash });
  expect([...rows.keys()].map(id => JSON.parse(id)[0])).toEqual(["owner"]);
  expect(engine.lookup(phone, key)).toEqual(result);
  expect(() => engine.lookup({ ...phone, pairedCommandHost: "other" }, { ...key, owner: "other" }))
    .toThrow(new CommandError(E.ERR_CONFLICT));
  expect(() => engine.lookup(phone, { ...key, owner: "owner" })).toThrow(new CommandError(E.ERR_SCOPE_DENIED));
  expect(() => engine.lookup(phone, { tag: "turn.queue", owner: "pairing", requestId: "id", target }))
    .toThrow(new CommandError(E.ERR_SCOPE_DENIED));
  expect(() => engine.lookup({ ...phone, callerNamespace: "routed" }, { ...key, callerScope: "routed" }))
    .toThrow(new CommandError(E.ERR_SCOPE_DENIED));
});

it("resumes only an unclaimed admission with its original work ID across two owners", async () => {
  const f = fixture("accepted");
  const input = await command();
  const run = vi.fn(dispatched);
  await expect(f.engine.dispatch(caller, input, run)).rejects.toThrow("crash after commit");
  const reopened = f.restart();
  const admission = reopened.lookup(caller, lookup);
  expect(admission.state).toBe("accepted");
  await expect(reopened.dispatch(caller, await command("changed"), run)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await Promise.all([reopened, f.open()].map(owner => owner.dispatch(caller, input, run)));
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workId: admission.queueEntryId }), input);
  expect(f.events.map(r => r.state)).toEqual(["accepted", "dispatching", "dispatched"]);
});

it("retains a queued start as accepted without making it claimable again", async () => {
  const f = fixture();
  const input: Dispatch = { ...await command(), tag: "turn.start", typedInput: { input: "go", queuePolicy: "queue" } };
  input.payloadHash = await commandHash(input, encode);
  const queue = vi.fn(async (_work: CommandWork) => ({ state: "accepted" } as const));
  const receipt = await f.engine.dispatch(caller, input, queue);
  expect(receipt.state).toBe("accepted");
  expect([...f.rows.values()][0].queued).toBe(true);
  const owner = f.open();
  expect(await owner.dispatch(caller, input, queue)).toEqual(receipt);
  expect(queue).toHaveBeenCalledTimes(1);
  const work = queue.mock.calls[0][0];
  expect(owner.update(work, { state: "dispatched", result: { turnId: "started" } }).state).toBe("dispatched");
  expect(owner.update(work, { state: "accepted" }).state).toBe("dispatched");
});

it("marks a stale claim uncertain exactly once and permits later proof without redispatch", async () => {
  const f = fixture("dispatching");
  const input = await command();
  const run = vi.fn(dispatched);
  await expect(f.engine.dispatch(caller, input, run)).rejects.toThrow("crash after commit");
  const reopened = f.restart();
  f.advance(299999);
  expect(reopened.lookup(caller, lookup).state).toBe("dispatching");
  f.advance(1);
  const stale = await reopened.dispatch(caller, input, run);
  expect(stale).toMatchObject({ state: "uncertain", snapshot: { epoch: 8n, seq: 1n } });
  expect(reopened.lookup(caller, lookup)).toEqual(stale);
  expect(run).not.toHaveBeenCalled();
  const [key, record] = [...f.rows][0];
  expect(reopened.update({ key, workId: record.workId }, { state: "dispatched" }).state).toBe("dispatched");
});

it("reconciles a stale in-process retry even when the original provider call has not returned", async () => {
  const f = fixture();
  const input = await command();
  let release!: () => void;
  let enter!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const run = vi.fn(async () => {
    enter();
    await gate;
    return dispatched();
  });
  const job = f.engine.dispatch(caller, input, run);
  await started;
  f.advance(300000);
  try {
    expect((await f.engine.dispatch(caller, input, run)).state).toBe("uncertain");
  } finally {
    release();
  }
  expect((await job).state).toBe("dispatched");
  expect(run).toHaveBeenCalledTimes(1);
});

it("keeps a live reviewed start dispatching while the owner prepares the worktree", async () => {
  const f = fixture();
  const context = { ...caller, grants: 8n };
  const key = { ...lookup, tag: "todo.action", target: { kind: "thread", thread: target } } satisfies Lookup;
  const input: Dispatch = { ...key, createdAtMs: 100n, payloadHash: new Uint8Array(32), typedInput: {
    itemId: "card", revision: new Uint8Array(16), actionId: "start_thread",
    start: { model: "sol", program: "daybreakBlue", promptHash: new Uint8Array(32), executionMode: "inherit" },
  } };
  input.payloadHash = await commandHash(input, encode);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  const job = f.engine.dispatch(context, input, async () => {
    enter();
    await finish;
    return { state: "completed", outcome: "completed" };
  });
  await entered;
  try {
    f.advance(300001);
    expect(f.engine.lookup(context, key).state).toBe("dispatching");
  } finally {
    release();
    await job;
  }
  expect(f.engine.lookup(context, key).state).toBe("completed");
});

it("coalesces across paths and fences conflicts while the effect is pending", async () => {
  const { engine, open, events } = fixture();
  let enter!: (work: CommandWork) => void;
  let release!: () => void;
  const entered = new Promise<CommandWork>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const run = vi.fn(async (work: CommandWork) => {
    enter(work);
    await gate;
    return dispatched();
  });
  const first = await command();
  const job = engine.dispatch(caller, first, run);
  const work = await entered;
  const duplicate = engine.dispatch(caller, first, run);
  expect(open().lookup(caller, lookup)).toMatchObject({ state: "dispatching", queueEntryId: work.queueEntryId });
  expect(await open().dispatch(caller, first, run)).toMatchObject({ state: "dispatching" });
  for (const conflict of [
    await command("two"), { ...first, typedInput: { input: "forged" } },
    { ...first, target: { ...target, backend: "claude" } },
    { ...first, tag: "turn.start", typedInput: { input: "one", queuePolicy: "queue" } } as const,
  ]) {
    await expect(engine.dispatch(caller, conflict, run)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  }
  release();
  expect(await duplicate).toEqual(await job);
  expect(run).toHaveBeenCalledTimes(1);
  expect(events.map(e => [e.state, e.snapshot])).toEqual([
    ["accepted", { epoch: 7n, seq: 9n }], ["dispatching", { epoch: 7n, seq: 10n }],
    ["dispatched", { epoch: 7n, seq: 11n }],
  ]);
  expect(events.every(e => e.queueEntryId === work.workId)).toBe(true);
});

it("preserves terminal evidence across late acknowledgments and new log epochs", async () => {
  const { engine, restart, events } = fixture();
  const request = await command();
  const result = await engine.dispatch(caller, request, async work => {
    engine.update(work, { state: "completed", outcome: "cancelled" });
    return dispatched();
  });
  expect(result).toMatchObject({ state: "completed", outcome: "cancelled", snapshot: { epoch: 7n, seq: 11n } });
  const reopened = restart();
  expect(reopened.lookup(caller, lookup)).toEqual({ ...result, snapshot: { epoch: 8n, seq: 0n } });
  const run = vi.fn(dispatched);
  await reopened.dispatch(caller, request, run);
  expect(run).not.toHaveBeenCalled();
  expect(events).toHaveLength(3);
});

it("rejects a false hash before reservation and detects changed input after restart", async () => {
  const f = fixture();
  const request = await command();
  const forged = { ...request, typedInput: { input: "different" } };
  await expect(f.engine.dispatch(caller, forged, dispatched)).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  expect(f.events).toHaveLength(0);
  await f.engine.dispatch(caller, request, dispatched);
  const reopened = f.restart();
  await expect(reopened.dispatch(caller, forged, dispatched)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(() => reopened.lookup(caller, { ...lookup, target: { ...target, threadId: "other" } }))
    .toThrow(expect.objectContaining({ code: E.ERR_CONFLICT }));
});

it("never repeats ambiguous work and prunes at exactly seven days", async () => {
  const f = fixture();
  const request = await command();
  const run = vi.fn(async () => { throw new Error("lost response"); });
  const result = await f.engine.dispatch(caller, request, run);
  expect(result.state).toBe("uncertain");
  f.advance(week - 1);
  expect(await f.open().dispatch(caller, request, run)).toEqual(result);
  f.advance(1);
  expect(() => f.engine.lookup(caller, lookup)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  await expect(f.engine.dispatch(caller, request, run)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(run).toHaveBeenCalledTimes(1);
  await f.engine.dispatch(caller, { ...await command("two", "new"), createdAtMs: BigInt(100 + week) }, dispatched);
  expect([...f.rows.values()].map(r => r.receipt.requestId)).toEqual(["new"]);
});

it("reads pre-cutover phone start and steer IDs without recomputing or replacing either hash", async () => {
  const f = fixture();
  const scope = JSON.stringify(["federation", "phone", "phone:device-key"]);
  const old = {
    version: 1, ownerInstanceId: "owner", id: "id", backend: "codex", threadId: "t", payloadHash: "ab".repeat(32),
    state: "dispatched", acceptedAt: 1, updatedAt: 2, expiresAt: week, queueEntryId: "old",
  } as const;
  f.legacy.set(scope, old);
  f.legacy.set(JSON.stringify(["steerTurn", scope]), { ...old, operation: "steerTurn", queueEntryId: "steer" });
  for (const tag of ["turn.start", "turn.steer"] as const) {
    expect(f.engine.lookup(caller, { ...lookup, tag })).toMatchObject({
      tag, payloadHash: new Uint8Array(32).fill(0xab), queueEntryId: tag === "turn.start" ? "old" : "steer",
    });
  }
  await expect(f.engine.dispatch(caller, await command(), dispatched)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(f.rows.size).toBe(0);
  const forged: Dispatch = {
    ...lookup, tag: "turn.start", createdAtMs: 1n, payloadHash: new Uint8Array(32).fill(0xab),
    typedInput: { input: "different", queuePolicy: "reject" },
  };
  await expect(f.engine.dispatch(caller, forged, dispatched)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("reconciles a legacy claim in its original inbox and advances the command cursor", () => {
  const f = fixture();
  const scope = JSON.stringify(["federation", "phone", "phone:device-key"]);
  f.legacy.set(scope, {
    version: 1, ownerInstanceId: "owner", id: "id", backend: "codex", threadId: "t", payloadHash: "ab".repeat(32),
    state: "dispatching", acceptedAt: 1, updatedAt: 100, expiresAt: week, queueEntryId: "old",
  });
  f.advance(300000);
  expect(f.engine.lookup(caller, { ...lookup, tag: "turn.start" })).toMatchObject({
    state: "uncertain", snapshot: { epoch: 7n, seq: 9n },
  });
  expect(f.legacy.get(scope)?.state).toBe("uncertain");
});

it("models one effect per authenticated tuple across reloads and retries", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    device: fc.boolean(), origin: fc.boolean(), reload: fc.boolean(), change: fc.boolean(), id: fc.boolean(),
  }), { minLength: 3, maxLength: 12, size: "max" }), async steps => {
    const f = fixture();
    let engine = f.engine;
    const seen = new Map<string, boolean>();
    const run = vi.fn(dispatched);
    for (const step of steps) {
      if (step.reload) engine = f.restart();
      const principal = {
        grants: 7n,
        authenticatedOrigin: step.origin ? "a" : "a:b", callerNamespace: step.device ? "phone:device-a" : "phone:device-b",
      };
      const request = {
        ...await command(step.change ? "two" : "one", String(step.id)), callerScope: principal.callerNamespace,
      };
      const key = [step.origin, step.device, step.id].join("/");
      const result = engine.dispatch(principal, request, run);
      if (seen.has(key) && seen.get(key) !== step.change) {
        await expect(result).rejects.toMatchObject({ code: E.ERR_CONFLICT });
      } else {
        seen.set(key, step.change);
        expect((await result).state).toBe("dispatched");
      }
      expect(run).toHaveBeenCalledTimes(seen.size);
    }
  }), { numRuns: 10 });
});

async function burst(retained: number, incoming: number) {
  const f = fixture();
  const input = await command();
  for (let i = 0; i < retained; i++) {
    await f.engine.dispatch(caller, { ...input, requestId: "old-" + i }, dispatched);
  }
  const cold = f.restart();
  f.pruning.passes = f.pruning.visited = 0;
  for (let i = 0; i < incoming; i++) {
    await cold.dispatch(caller, { ...input, requestId: "new-" + i }, dispatched);
  }
  return f.pruning;
}

it("does not sweep retained receipts on every admission in a burst", async () => {
  expect(await burst(8, 8)).toEqual({ passes: 1, visited: 8 });
});

it("brings pruning forward when a delayed submission expires inside the sweep window", async () => {
  const f = fixture();
  const request = await command();
  f.advance(week - 1);
  const fresh = { ...request, createdAtMs: BigInt(week + 99) };
  await f.engine.dispatch(caller, { ...fresh, requestId: "first" }, dispatched);
  await f.engine.dispatch(caller, request, dispatched);
  expect(f.pruning.passes).toBe(1);
  f.advance(1);
  await f.engine.dispatch(caller, { ...fresh, requestId: "last" }, dispatched);
  expect(f.pruning.passes).toBe(2);
  expect([...f.rows.values()].map(r => r.receipt.requestId)).toEqual(["first", "last"]);
});

type QueueEvent = "start" | "terminal" | "restart" | "ack" | "read";

async function replayQueue(steps: QueueEvent[]) {
  const f = fixture();
  const input: Dispatch = { ...await command(), tag: "turn.start", typedInput: { input: "go", queuePolicy: "queue" } };
  input.payloadHash = await commandHash(input, encode);
  let owner = f.engine;
  let started = false;
  let finished = false;
  const turn = { turnId: "provider-turn" };
  const run = vi.fn(async (work: CommandWork) => {
    for (const event of steps) {
      if (event === "restart") owner = f.open();
      if (event === "terminal") {
        finished = true;
        owner.update(work, { state: "completed", outcome: "completed" });
      }
      if (event === "start" || event === "ack") {
        started = true;
        owner.update(work, { state: "dispatched", result: turn });
      }
      const current = owner.lookup(caller, { ...lookup, tag: "turn.start" });
      expect(current.state).toBe(finished ? "completed" : started ? "dispatched" : "dispatching");
      expect(current.result).toEqual(started ? turn : undefined);
      // Admission and claim, then one event per new fact. Replays are reads.
      expect(f.events).toHaveLength(2 + Number(finished) + Number(started));
    }
    return { state: "dispatched" as const, result: turn };
  });
  const receipt = await f.engine.dispatch(caller, input, run);
  expect(receipt.state).toBe(finished ? "completed" : "dispatched");
  expect(receipt.result).toEqual(turn);
  expect((await f.restart().dispatch(caller, input, run)).result).toEqual(turn);
  expect(f.events).toHaveLength(3 + Number(finished));
  expect(run).toHaveBeenCalledTimes(1);
}

it("keeps the provider turn ID when terminal proof beats the start acknowledgment", () => replayQueue(["terminal"]));

it("enriches terminal proof when the queue start arrives late", () => replayQueue(["terminal", "start"]));

it("preserves both start and terminal evidence across redelivery and reload", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<QueueEvent>("start", "terminal", "read", "restart", "ack"),
    { minLength: 1, maxLength: 12, size: "max" }), replayQueue), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// The owner's local result, and what may reach the wire. Every one of them
// comes from an effect that finished, except the last.
const created = { backend: "claude", threadId: "new", executionMode: "auto" };
const cyclic: Record<string, unknown> = { ...created };
cyclic.linkedDirectory = cyclic;
const replies = {
  clean: { result: created, wire: created, state: "completed" },
  extraField: { result: { ...created, local: { secret: "private" } }, wire: created, state: "completed", drift: { dropped: ["local"] } },
  newValue: { result: { ...created, executionMode: "private" }, state: "completed", drift: { dropped: [], lost: "executionMode" } },
  cyclicField: { result: cyclic, wire: created, state: "completed", drift: { dropped: ["linkedDirectory"] } },
  unreadable: { result: { ...created, get threadId() { throw new TypeError("private"); } }, state: "completed", drift: { dropped: [], lost: "result" } },
  threw: { state: "uncertain" },
} as const;
type LaunchStep = "dispatch" | "lookup" | "restart" | "step";

// Retries, lookups and owner restarts race one creation. Whatever its result
// looks like, the creation runs once, no caller sees it fail, and every later
// answer agrees with what the owner did.
async function replayLaunch(scheduler: fc.Scheduler, kind: keyof typeof replies, reporterFails: boolean, steps: LaunchStep[]) {
  const reply: { result?: unknown; wire?: unknown; state: Receipt["state"]; drift?: object } = replies[kind];
  const drifts: ReplyDrift[] = [];
  const f = fixture(undefined, (_tag, drift) => {
    drifts.push(drift);
    if (reporterFails) throw new Error("reporter");
  });
  const launch = { tag: "thread.create", owner: "owner", requestId: "id", target: { owner: "owner" }, callerScope: caller.callerNamespace } as const;
  const input: Dispatch = { ...launch, typedInput: { backend: "claude" }, createdAtMs: 100n, payloadHash: new Uint8Array(32) };
  input.payloadHash = await commandHash(input, encode);
  const principal = { ...caller, grants: 8191n };
  let owner = f.engine;
  let settled = 0;
  const run = vi.fn(async () => {
    await scheduler.schedule(Promise.resolve(), "effect");
    if (kind === "threw") throw new Error("provider");
    return { state: "completed", outcome: "completed", result: reply.result } as CommandProgress;
  });
  const calls: Promise<Receipt | Error>[] = [];
  const dispatch = () => {
    calls.push(owner.dispatch(principal, input, run).catch((error: Error) => error).finally(() => settled++));
  };
  const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });
  dispatch();
  for (const step of steps) {
    if (step === "dispatch") dispatch();
    else if (step === "restart") owner = f.open();
    else if (step === "step" && scheduler.count()) await scheduler.waitOne();
    else if (step === "lookup" && f.rows.size) owner.lookup(principal, launch);
    await turn();
  }
  for (let i = 0; i < 2000 && settled < calls.length; i++) {
    if (scheduler.count()) await scheduler.waitOne();
    await turn();
  }
  dispatch();
  for (const answer of await Promise.all(calls)) expect(answer).not.toBeInstanceOf(Error);
  const final = f.open().lookup(principal, launch);
  expect(final).toMatchObject({ state: reply.state, ...(reply.state === "completed" && { outcome: "completed" }) });
  expect(final.result).toEqual(reply.wire);
  expect(await calls.at(-1)).toEqual(final);
  expect(run).toHaveBeenCalledTimes(1);
  expect(f.events.map(event => event.state)).toEqual(["accepted", "dispatching", reply.state]);
  expect(drifts).toEqual(reply.drift ? [expect.objectContaining(reply.drift)] : []);
  expect(inspect(f.events, { depth: 20 })).not.toContain("private");
}

it.each(Object.keys(replies) as (keyof typeof replies)[])("keeps a finished creation whose local result is %s", kind =>
  replayLaunch(fc.schedulerFor([1]), kind, true, []));

it("never fails, repeats or misreports a creation while retries and restarts race it", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(...Object.keys(replies) as (keyof typeof replies)[]), fc.boolean(),
    fc.array(fc.constantFrom<LaunchStep>("dispatch", "lookup", "restart", "step"), { maxLength: 12, size: "max" }), replayLaunch),
  { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("publishes a start queue identity only after the owner confirms enqueue, including crash recovery", async () => {
  const f = fixture("accepted");
  const request: Dispatch = { ...await command(), tag: "turn.start", typedInput: { input: "join", joinRunning: true, queuePolicy: "queue" } };
  request.payloadHash = await commandHash(request, encode);
  const key = { ...lookup, tag: "turn.start" as const };
  const enqueue = vi.fn(async (_work: CommandWork) => ({ state: "accepted" } as const));
  await expect(f.engine.dispatch(caller, request, enqueue)).rejects.toThrow("crash after commit");
  expect(enqueue).not.toHaveBeenCalled();
  const reopened = f.restart();
  const saved = [...f.rows.values()][0]!;
  expect(f.events[0]?.queueEntryId).toBeUndefined();
  // A previous binary wrote its internal work ID on initial acceptance.
  saved.receipt.queueEntryId = saved.workId;
  const admission = reopened.lookup(caller, key);
  expect(admission.state).toBe("accepted");
  expect(admission.queueEntryId).toBeUndefined();
  const queued = await reopened.dispatch(caller, request, enqueue);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workId: saved.workId }), request);
  expect(queued).toMatchObject({ state: "accepted", queueEntryId: saved.workId });
  expect(reopened.lookup(caller, key).queueEntryId).toBe(saved.workId);
});
