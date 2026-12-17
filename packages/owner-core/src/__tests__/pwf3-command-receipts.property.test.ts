import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { DurableRequestReceipt } from "../durable-turn-request-storage";
import {
  CommandReceipts, commandHash, type CommandReceiptStore, type CommandWork, type StoredCommand,
} from "../pwf3-command-receipts";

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

function fixture() {
  const rows = new Map<string, StoredCommand>();
  const legacy = new Map<string, DurableRequestReceipt>();
  const events: Receipt[] = [];
  let active = false;
  let seq = 8n;
  let epoch = 7n;
  let time = 100;
  const store: CommandReceiptStore = {
    transaction(run) {
      expect(active).toBe(false);
      active = true;
      try { return run(); } finally { active = false; }
    },
    read: key => structuredClone(rows.get(key)),
    readLegacy: (scope, id) => legacy.get(scope)?.id === id ? legacy.get(scope) : undefined,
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
      for (const [key, row] of rows) if (row.receipt.expiresAtMs <= now) rows.delete(key);
    },
  };
  const open = () => new CommandReceipts("owner", store, encode, () => time);
  return {
    engine: open(), open, rows, events, legacy,
    advance(ms: number) { time += ms; },
    restart() { epoch++; seq = 0n; return open(); },
  };
}

const dispatched = async () => ({ state: "dispatched" } as const);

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
