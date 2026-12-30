import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it } from "vitest";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { ViewerInterests } from "@pwragent/federation/pwf3-client/interests";
import type { ViewerOperations } from "@pwragent/federation/pwf3-client/operations";
import { ViewerTerminals } from "@pwragent/federation/pwf3-client/terminal-streams";
import { tuple } from "../../../../../packages/federation/relay/viewer";
import { dstRunCount } from "./helpers/dst-kit";

const thread = { threadId: "working", backend: "codex" } as const;
const size = { columns: 80, rows: 24 };
const { PTY_DATA, PTY_RESET, PTY_RESIZE } = Pwf3FrameType.RealtimeIo;
const { SUB_ACK, SUB_OPEN } = Pwf3FrameType.EventStream;

// A manually clocked transport. Both owners intentionally use the same
// terminal id and lease. The only reliable discriminator is the granted stream.
function wire() {
  let next = 0;
  const interests = new ViewerInterests({
    owner: "gateway", grants: () => 71n,
    next: () => ++next,
    features: () => 0x51a0n,
    send(type, request) {
      const id = Number(request.get(1));
      if (type === SUB_OPEN) queueMicrotask(() => interests.receive(id, SUB_ACK, tuple(id, tuple(1n, 0n))));
    },
  });
  const sent: { id: number; type: number; size: number }[] = [];
  const returned = new Map<number, number>();
  const viewer = new ViewerTerminals({
    interests,
    error: code => Object.assign(new Error(String(code)), { code }),
    send(type, id, bytes, valid) {
      if (valid()) sent.push({ id, type, size: bytes.length });
    },
    credit(id, bytes) { returned.set(id, (returned.get(id) ?? 0) + bytes); },
  });
  const attach = async (peer: string, options: {
    detach?: Promise<void>; stateId?: string; threadId?: string; stall?: Promise<void>;
  } = {}) => {
    const sessionId = "shell";
    const session = { ...size, sessionId, lease: "first", outputSeq: 3n,
      thread };
    const client = {
      peer,
      async command(request: Dispatch) {
        if (request.tag === "pty.detach") await options.detach;
        return { tag: request.tag, outcome: "completed", result: session };
      },
      async read(query: DomainRead) {
        if (query.tag === "pty.state") return {
          typedState: { sessionId: options.stateId ?? sessionId, state: "attached" }, snapshot: { epoch: 1n, seq: 0n },
        };
        return { session: { ...session, thread: { ...thread, threadId: options.threadId ?? thread.threadId } },
          screen: Uint8Array.of(3), reset: true };
      },
    } as ViewerOperations;
    const draws: number[] = [], ends: string[] = [];
    const abort = new AbortController();
    let id = -1;
    const handle = await viewer.attach(client, thread, size, {
      async write(bytes, snapshot) {
        draws.push(bytes[0]!);
        if (!snapshot) await options.stall;
      },
      ended: ({ state }) => { ends.push(state); },
    }, abort.signal, { async reserve(streamId) { return id = streamId; } });
    function frame(sequence: number) {
      const message = Buffer.alloc(9, sequence);
      message.writeBigUInt64BE(BigInt(sequence));
      viewer.receive(id, PTY_DATA, message);
    }
    return { handle, id, draws, ends, frame, abort, credit: () => returned.get(id) ?? 0 };
  };
  return { viewer, sent, attach };
}

it("cancels partial and queued inputs without aborting an intentional detach", async () => {
  const { attach, sent, viewer } = wire();
  const detach = Promise.withResolvers<void>();
  const { handle, id } = await attach("owner", { detach: detach.promise });
  const writing = Promise.allSettled([
    handle.input(new Uint8Array(32768)),
    handle.resize({ ...size, columns: 92 }),
    handle.input(Uint8Array.of(13)),
  ]);
  await setImmediate();
  viewer.credit(id, 16399);
  await setImmediate();
  expect(sent).toEqual([{ type: PTY_DATA, id, size: 16384 }]);
  viewer.credit(id, 1);
  await setImmediate();
  expect(sent).toHaveLength(2);
  let cancelled = false;
  void writing.then(() => { cancelled = true; });
  const ending = handle.detach().then(() => true, () => false);
  viewer.credit(id, 16400);
  await setImmediate();
  const beforeConfirmation = cancelled;
  detach.resolve();
  expect(beforeConfirmation).toBe(true);
  expect(await ending).toBe(true);
  expect((await writing).slice(1).map(write => write.status)).toEqual(["rejected", "rejected"]);
  expect(sent.map(frame => frame.type)).toEqual([PTY_DATA, PTY_DATA, PTY_RESET]);
});

it("bounds pending operations independently of byte credit", async () => {
  const { attach, sent } = wire();
  const { handle, abort } = await attach("owner");
  const pending = Promise.allSettled(Array.from({ length: 256 }, () => handle.input(Uint8Array.of(1))));
  const last = handle.resize(size).catch(error => error);
  await setImmediate();
  abort.abort();
  expect(await last).toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect((await pending).every(p => p.status === "rejected")).toBe(true);
  expect(sent.some(frame => frame.type === PTY_RESIZE)).toBe(false);
});

it.each(["stateId", "threadId"])("rejects a different terminal or thread (%s) before publishing its state", async field => {
  await expect(wire().attach("owner", { [field]: "wrong" })).rejects.toMatchObject({ code: E.ERR_PROTOCOL_VIOLATION });
});

it("releases a stalled display exactly once on cancellation and ignores late completion", async () => {
  const { attach } = wire();
  const stall = Promise.withResolvers<void>();
  const screen = await attach("owner", { stall: stall.promise });
  screen.frame(4);
  screen.frame(5);
  await setImmediate();
  expect(screen.credit()).toBe(0);
  screen.abort.abort();
  expect(screen.credit()).toBe(50);
  stall.resolve();
  await setImmediate();
  expect(screen.credit()).toBe(50);
  expect(screen.draws).toEqual([3, 4]);
});

it("follows per-attachment sequence, terminal lifetime and exact credit across two owners", async () => {
  const step = fc.tuple(fc.boolean(), fc.constantFrom("next", "repeat", "older", "gap", "cancel", "renew", "reset", "narrow"));
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 26 }), async actions => {
    const { attach, viewer } = wire();
    const fresh = async (name: string) => ({
      view: await attach(name), seq: 3, expected: [3], live: true, paid: 0, ends: 0,
    });
    const a = await fresh("a"), b = await fresh("b");
    const all = [a, b];
    for (const [first, action] of actions) {
      const entry = first ? a : b;
      const { view } = entry;
      if (action === "renew") {
        view.abort.abort();
        Object.assign(entry, await fresh(first ? "a" : "b"));
        view.frame(4);
        viewer.credit(view.id, 3);
      } else if (action === "cancel") {
        view.abort.abort();
        entry.live = false;
      } else if (action === "narrow" || action === "reset") {
        if (action === "narrow") viewer.narrow();
        else {
          viewer.receive(view.id, PTY_RESET, new Uint8Array());
          entry.paid += 16;
        }
        for (const item of action === "reset" ? [entry] : all) {
          if (item.live) item.ends++;
          item.live = false;
        }
      } else {
        const seq = entry.seq + ({ older: -1, repeat: 0, next: 1, gap: 2 })[action];
        view.frame(seq);
        entry.paid += 25;
        if (entry.live && action === "gap") {
          entry.ends++;
          entry.live = false;
        }
        if (entry.live && action === "next") entry.expected.push(++entry.seq);
      }
      await setImmediate();
      for (const item of all) {
        expect([item.view.draws, item.view.ends.length, item.view.credit()]).toEqual([item.expected, item.ends, item.paid]);
      }
    }
    a.view.abort.abort();
    b.view.abort.abort();
  }), { numRuns: dstRunCount(20) });
});
