import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ViewerInterests } from "@pwragent/federation/pwf3-client/interests";
import { ViewerRoute } from "@pwragent/federation/pwf3-client/session";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { tuple } from "../../../../../packages/federation/relay/viewer";
import { ConnectFeed, ConnectReaders } from "../federation/connect-feed";
import { dstRunCount } from "./helpers/dst-kit";

const { EVENT_BATCH, SUB_OPEN, SUB_CLOSE, SUB_ACK } = Pwf3FrameType.EventStream;
const thread = { threadId: "same", backend: "codex" };
const resume = { epoch: 1n, seq: 0n };
const schedule = fc.constantFrom("a", "b", "tick", "old", "duplicate", "gap", "revoke", "back", "late", "close");

function screen() {
  let last = 0;
  const slots = new Set<number>();
  const count: number[] = [];
  const inbox: string[] = [];
  const interests = new ViewerInterests({
    owner: "a", grants: () => 3n, next: () => ++last, features: () => 0x51a0n,
    send(type, body) {
      const id = Number(body.get(1));
      if (type === SUB_OPEN) slots.add(id);
      if (type === SUB_CLOSE) slots.delete(id);
      count.push(slots.size);
    },
  });
  const views: AbortController[] = [];
  function select(owner: string) {
    const view = new AbortController();
    views.push(view);
    interests.watch({
      topic: "thread", scope: thread, resume,
      ...(owner !== "a" && { route: { destination: owner, path: ["phone"], effectiveScopeMask: 3n } }),
    }, 3n, view.signal, {
      ready() {},
      apply(_, cursor) { inbox.push(owner + "@" + cursor.seq); },
      reset(reason) { inbox.push(owner + "!" + reason); },
    });
    interests.receive(last, SUB_ACK, tuple(last, tuple(1, 0)));
  }
  function deliver(id: number, seq: number) {
    const item = tuple("msg", "assistant", "x", "local", 0);
    interests.receive(id, EVENT_BATCH, tuple(id, seq - 1, seq, [tuple("turn", [item])], undefined, 1));
  }
  return { interests, slots, count, views, select, deliver, inbox };
}

function play(events: readonly string[]) {
  const { interests, slots, count, views, select, deliver, inbox } = screen();
  // Independent screen model. Exactly one selected owner, exactly one
  // contiguous sequence for this incarnation, no buffered off-screen text.
  let chosen = "", selected = 0, rows = 0;
  const expected: string[] = [];
  for (const event of events) {
    switch (event) {
      case "a": case "b":
        chosen = event;
        rows = 0;
        selected++;
        select(chosen);
        break;
      case "tick":
        deliver(selected, rows + 1);
        if (chosen) expected.push(chosen + "@" + ++rows);
        break;
      case "old":
        deliver(selected - 1, rows + 1);
        break;
      case "duplicate":
        if (rows) deliver(selected, rows);
        break;
      case "gap":
        deliver(selected, rows + 2);
        if (chosen) expected.push(chosen + "!" + E.ERR_CURSOR_EXPIRED);
        chosen = "";
        break;
      case "revoke":
        interests.narrow(1n);
        if (chosen) expected.push(chosen + "!" + E.ERR_SCOPE_DENIED);
        chosen = "";
        break;
      case "back":
        views.at(-1)?.abort();
        chosen = "";
        break;
      case "late":
        views.at(-2)?.abort();
        break;
      case "close":
        views.forEach(view => view.abort());
        chosen = "";
        break;
    }
    expect([...slots]).toEqual(chosen ? [selected] : []);
    expect(inbox).toEqual(expected);
  }
  views.forEach(view => view.abort());
  expect(Math.max(0, ...count)).toBeLessThanOrEqual(1);
  expect(slots.size).toBe(0);
}

it("releases the prior feed before a new owner, even when the old screen lingers", () => {
  play(["a", "tick", "b", "late", "old", "tick", "a", "old", "tick", "duplicate", "gap", "tick", "a", "revoke", "tick"]);
});

it("commits only contiguous applied text from the current owner incarnation", () => {
  fc.assert(fc.property(fc.array(schedule, { minLength: 2, maxLength: 36 }), play), { numRuns: dstRunCount(20) });
});

it("fences a replaced gateway and a hidden screen during notification", () => {
  const route = new ViewerRoute<string>();
  const signal = new AbortController();
  const paints: string[] = [];
  route.observe(signal.signal, state => {
    if (state.kind === "ready" && state.viewer === "old") route.publish({ kind: "removed" });
  });
  route.observe(signal.signal, state => paints.push(state.kind === "ready" ? state.viewer : state.kind));
  route.publish({ kind: "ready", viewer: "old" });
  route.publish({ kind: "ready", viewer: "new" });
  route.publish({ kind: "ready", viewer: "new" });
  signal.abort();
  route.publish({ kind: "offline" });
  expect(paints).toEqual(["connecting", "removed", "new"]);
});

it("reclaims an abandoned cut and accounts for no unrelated owner work", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const readers = new ConnectReaders();
    const session = { localId: "owner", peer: "phone" } as Session;
    const key = JSON.stringify(["codex", "same"]);
    const feed = new ConnectFeed(session, undefined, readers);
    feed.select(thread);
    feed.follow(new Set());
    const peers: ConnectFeed[] = [];
    for (let i = 0; i < 8; i++) {
      const other = new ConnectFeed(session, undefined, readers);
      other.select({ ...thread, threadId: String(i) });
      other.follow(new Set());
      Object.defineProperty(other, "thread", { get() { throw new Error("Scanned unrelated feed"); } });
      peers.push(other);
    }
    for (let n = 0; n < 16; n++) readers.deliver(key, { id: "m", kind: "message", offset: n, added: "x" });
    expect(feed.log.current.seq).toBe(16n);
    expect(peers.map(peer => peer.log.current.seq)).toEqual(Array(8).fill(0n));
    expect(vi.getTimerCount()).toBe(9);
    vi.advanceTimersByTime(30000);
    expect(readers.interested(key)).toBe(false);
    expect(feed.log.current.seq).toBe(0n);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
