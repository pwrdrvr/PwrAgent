import fc from "fast-check";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadActivityDetail, AppServerThreadEntry, AppServerThreadMessage, AppServerThreadMessageEntry, AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { validatePwf3Request, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectFeed } from "../federation/connect-feed";
import type { HistoryPosition } from "../federation/connect-history";
import { ConnectLive } from "../federation/connect-live";
import { ConnectPictures } from "../federation/connect-pictures";
import { readConnectHistory, type ConnectThreadOwner } from "../federation/connect-threads";

const threadId = "one", backend = "codex";
type Page = Map<number, DetCbor>;
const list = (value: DetCbor | undefined) => (value ?? []) as Map<number, DetCbor>[];
const steps = (id: string, details: Partial<AppServerThreadActivityDetail>[]): AppServerThreadEntry => ({
  type: "activity", id, summary: "Ran tools", details: details.map((detail, i) => ({ id: id + i, kind: "command", label: "Run " + i, ...detail })),
});
const said = (id: string, role: "user" | "assistant", text: string, extra = {}): AppServerThreadMessageEntry => ({ type: "message", id, role, text, ...extra });

/** One owner with one phone on one thread, through the shipped history read and feed. */
function owner(replay: (request: { before?: string; limit?: number }) => Partial<AppServerThreadReplay> | Promise<Partial<AppServerThreadReplay>>, scheduler?: fc.Scheduler) {
  let emit: (event: AgentEvent) => void = () => {};
  let grants = 3n;
  const detach = vi.fn(() => { emit = () => {}; });
  const live = new ConnectLive(listener => { emit = listener; return detach; }, () => 5000);
  const feed = new ConnectFeed({ localId: "owner", peer: "phone" } as Session);
  const stop = live.follow({ interested: thread => feed.thread === thread, deliver: (_thread, piece) => feed.push(piece), stepped: () => feed.stepped() });
  const port = {
    live,
    index: async () => {
      if (scheduler) await scheduler.schedule(Promise.resolve(), "inventory");
      return { threads: [{ id: threadId, source: backend, threadStatus: "active" }], directories: [] };
    },
    read: async (request: { before?: string; limit?: number }) => {
      const answer = await replay(request), entries = answer.entries ?? [];
      return { replay: { entries, messages: entries.filter(entry => entry.type === "message") as AppServerThreadMessage[],
        pagination: { supportsPagination: true, hasPreviousPage: false }, ...answer } };
    },
  } as unknown as ConnectThreadOwner;
  const pictures = new ConnectPictures({ describe: async (_thread, messages) => messages, read: async () => { throw new Error("none"); } });
  const call = async (params: Page) => {
    validatePwf3Request("thread.history", params);
    let page: Page | undefined;
    await readConnectHistory(port, record(params), feed, { owner: "owner", receipts: "phone", allows: mask => (grants & mask) === mask },
      new AbortController().signal, sent => { page = sent; }, pictures);
    const size = encodeCbor(page!).length;
    validatePwf3Response("thread.history", params, page!);
    return { page: page!, size };
  };
  const target = tuple(threadId, backend);
  return {
    feed, live, stop, detach,
    grant: (next: bigint) => { grants = next; },
    notify: (method: string, params: object) => emit({ backend, notification: { method, params: { threadId, ...params } } } as AgentEvent),
    read: (before?: string, limit = 10) => call(tuple(target, limit, before).set(7, true).set(9, true).set(10, true)),
    steps: async (message: string) => (await call(tuple(target, 1, message).set(11, true))).page.get(7) as Page,
  };
}

const pageText = (page: Page) => Object.fromEntries(list(page.get(1)).flatMap(turn =>
  list(turn.get(2)).map(row => {
    const id = row.get(1), text = row.get(3);
    if (typeof id !== "string" || typeof text !== "string") throw new Error("Expected a text row");
    return [id, text] as const;
  })));

it.each(["reasoning", "agentMessage"])("continues at byte 11 after a parallel %s completes without writing", async type => {
  const o = owner(() => ({ entries: [] }));
  const pushes = vi.spyOn(o.feed, "push");
  try {
    o.notify("turn/started", { turnId: "A" });
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "a", delta: "Alpha 🎯 " });
    expect(pageText((await o.read()).page)).toEqual({ a: "Alpha 🎯 " });
    const params = { turnId: "B", item: { id: "b", type } };
    o.notify("turn/started", { turnId: "B" });
    o.notify("item/started", params);
    o.notify("item/completed", params);
    o.notify("turn/completed", { turnId: "B" });
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "a", delta: "Omega" });
    expect([pageText((await o.read()).page), pushes.mock.calls.map(([piece]) => piece.offset)])
      .toEqual([{ a: "Alpha 🎯 Omega" }, [0, 11]]);
  } finally {
    o.stop();
  }
});

it("restores both writers and their finished messages on reconnect before history catches up", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    const write = (id: string, delta: string) => o.notify("item/agentMessage/delta", { turnId: id[0], itemId: id, delta });
    const finish = (id: string) => o.notify("item/completed", { turnId: id[0], item: { id, type: "agentMessage" } });
    for (const turnId of ["A", "B"]) o.notify("turn/started", { turnId });
    write("A1", "Alpha");
    write("B1", "Beta");
    expect(pageText((await o.read()).page)).toEqual({ A1: "Alpha", B1: "Beta" });
    o.feed.close();
    write("A1", "🎯");
    finish("B1");
    finish("A1");
    write("B2", "two");
    write("A2", "one");
    finish("B1");
    const restored = pageText((await o.read()).page);
    expect(restored).toEqual({ A1: "Alpha🎯", A2: "one", B1: "Beta", B2: "two" });
    expect(Object.keys(restored)).toEqual(["A1", "B1", "B2", "A2"]);
    o.notify("turn/cancelled", { turnId: "B" });
    write("A2", "!");
    expect(pageText((await o.read()).page)).toEqual({ A1: "Alpha🎯", A2: "one!" });
  } finally {
    o.stop();
  }
});

function replayItems(feed: ConnectFeed, cursor: ConnectFeed["log"]["current"]) {
  const replay = feed.log.replay(cursor);
  if (!replay.ok) throw new Error("Unexpected feed reset");
  return replay.value.flatMap(({ event }) =>
    (event as { items: { itemId: string; content: string; offset: number }[] }).items
      .map(({ itemId, content, offset }) => [itemId, content, offset]));
}

// An idle turn proves nothing about a different producer already writing
// when the listener attached, even if it is the only turn we observed.
it.each(["agentMessage", "reasoning"])("rejects unseen %s tails before and between A's items", async type => {
  const o = owner(() => ({ entries: [] }));
  const method = type === "agentMessage" ? "item/agentMessage/delta" : "item/reasoning/textDelta";
  try {
    o.notify("turn/started", { turnId: "A" });
    await o.read();
    for (const id of ["first", "next"]) {
      const cursor = o.feed.log.current;
      o.notify(method, { itemId: "b-" + id, delta: "tail", contentIndex: 0 });
      const item = { id, type: "agentMessage" };
      o.notify("item/started", { turnId: "A", item });
      o.notify("item/agentMessage/delta", { turnId: "A", itemId: id, delta: "Omega" });
      o.notify("item/completed", { turnId: "A", item });
      expect(replayItems(o.feed, cursor)).toEqual([[id, "Omega", 0]]);
      expect(pageText((await o.read()).page)).toEqual({ [id]: "Omega" });
    }
  } finally {
    o.stop();
  }
});

it.each(["completed", "cancelled", "failed"])("retires the anonymous item on a named turn/%s after late attach", async terminal => {
  const o = owner(() => ({ entries: [] }));
  const message = (id: string) => {
    const item = { id, type: "agentMessage" };
    o.notify("item/started", { item });
    o.notify("item/agentMessage/delta", { itemId: id, delta: id });
    o.notify("item/completed", { item });
  };
  try {
    message("prior");
    expect(pageText((await o.read()).page)).toEqual({ prior: "prior" });
    o.notify("turn/" + terminal, { turnId: "A" });
    const after = pageText((await o.read()).page);
    const cursor = o.feed.log.current;
    o.notify("turn/started", { turnId: "B" });
    message("next");
    expect([after, pageText((await o.read()).page), replayItems(o.feed, cursor)])
      .toEqual([{}, { next: "next" }, [["next", "next", 0]]]);
  } finally {
    o.stop();
  }
});

it("retires the finished anonymous writer when overlapping named turns drain", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    const item = { id: "old", type: "agentMessage" };
    o.notify("item/started", { item });
    o.notify("item/agentMessage/delta", { itemId: item.id, delta: "Prior" });
    o.notify("item/completed", { item });
    o.notify("turn/started", { turnId: "review" });
    o.notify("turn/completed", { turnId: "answer" });
    o.notify("turn/completed", { turnId: "review" });
    expect(pageText((await o.read()).page)).toEqual({});
  } finally {
    o.stop();
  }
});

it("preserves an anonymous answer still streaming when its named sibling finishes", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    o.notify("item/started", { item: { id: "answer", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { itemId: "answer", delta: "Alpha" });
    o.notify("turn/started", { turnId: "review" });
    o.notify("turn/completed", { turnId: "review" });
    o.notify("item/agentMessage/delta", { itemId: "answer", delta: " Omega" });
    expect(pageText((await o.read()).page)).toEqual({ answer: "Alpha Omega" });
  } finally {
    o.stop();
  }
});

it("accepts a real anonymous start after missed items evict the previous completion", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    o.notify("turn/started", { turnId: "A" });
    const prior = { id: "prior", type: "agentMessage" };
    o.notify("item/started", { item: prior });
    o.notify("item/completed", { item: prior });
    await o.read();
    const cursor = o.feed.log.current;
    for (let i = 0; i < 513; i++) o.notify("item/agentMessage/delta", { itemId: "late-" + i, delta: "tail" });
    const item = { id: "next", type: "agentMessage" };
    o.notify("item/started", { item });
    o.notify("item/agentMessage/delta", { itemId: item.id, delta: "Next" });
    o.notify("item/completed", { item });
    expect(replayItems(o.feed, cursor)).toEqual([["next", "Next", 0]]);
  } finally {
    o.stop();
  }
});

it("does not use an anonymous completion to authorize another unseen item", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    await o.read();
    const cursor = o.feed.log.current;
    o.notify("item/completed", { item: { id: "b1", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { itemId: "b1", delta: "late" });
    o.notify("item/agentMessage/delta", { itemId: "b0", delta: "tail" });
    o.notify("item/agentMessage/delta", { itemId: "b0", delta: "語" });
    expect([pageText((await o.read()).page), replayItems(o.feed, cursor)]).toEqual([{}, []]);
  } finally {
    o.stop();
  }
});

// The producer has already written a prefix for each partial item below.
// None of their starts reached this listener. Race their tails and completions
// with a page read while zero, one or several unrelated writers are idle.
it("requires an item's own beginning across scheduled idle gaps", async () => {
  const partial = fc.record({
    thinking: fc.boolean(), named: fc.boolean(), ended: fc.boolean(),
    completion: fc.constantFrom("before", "after", "lost"),
  });
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(0, 1, 3), fc.boolean(),
    fc.array(partial, { minLength: 2, maxLength: 6, size: "max" }), async (scheduler, writers, between, partials) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = createSimulatedClock();
      const o = owner(() => scheduler.schedule(Promise.resolve({ entries: [] }), "history"), scheduler);
      const settle = async <T>(work: Promise<T>) => {
        let done = false;
        const result = work.finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        return result;
      };
      try {
        for (let i = 0; i < writers; i++) o.notify("turn/started", { turnId: "A" + i });
        if (between && writers) {
          o.notify("item/agentMessage/delta", { turnId: "A0", itemId: "prior", delta: "First" });
          o.notify("item/completed", { turnId: "A0", item: { id: "prior", type: "agentMessage" } });
        }
        const expected = between && writers ? { prior: "First" } : {};
        expect(pageText((await settle(o.read())).page)).toEqual(expected);
        const cursor = o.feed.log.current;
        const late = partials.map(async ({ thinking, named, ended, completion }, i) => {
          const id = "b" + i, turnId = "B" + i;
          const item = { id, type: thinking ? "reasoning" : "agentMessage" };
          if (ended) {
            o.notify("turn/started", { turnId });
            o.notify("turn/cancelled", { turnId });
          }
          const finish = () => o.notify("item/completed", { item });
          if (completion === "before") finish();
          for (const delta of ["tail", "語"]) {
            await scheduler.schedule(Promise.resolve(), id);
            o.notify(thinking ? "item/reasoning/textDelta" : "item/agentMessage/delta",
              { itemId: id, turnId: named ? turnId : undefined, delta, contentIndex: 0 });
            const start = clock.monotonic();
            clock.advance(125);
            vi.advanceTimersByTime(clock.monotonic() - start);
          }
          if (completion === "after") finish();
        });
        const [snapshot] = await settle(Promise.all([o.read(), ...late] as const));
        expect(pageText(snapshot.page)).toEqual(expected);
        expect(replayItems(o.feed, cursor)).toEqual([]);
        expect(pageText((await settle(o.read())).page)).toEqual(expected);
      } finally {
        o.stop();
        clock.restore();
        vi.useRealTimers();
      }
    }), { numRuns: dstRunCount(5) });
});

// B was already writing before the owner attached. Only A's beginning is known.
it("keeps byte 11 for A when a different active producer sends an untagged tail", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    o.notify("turn/started", { turnId: "A" });
    o.notify("item/started", { turnId: "A", item: { id: "a", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "a", delta: "Alpha 🎯 " });
    expect(pageText((await o.read()).page)).toEqual({ a: "Alpha 🎯 " });
    const cursor = o.feed.log.current;
    o.notify("item/agentMessage/delta", { itemId: "b", delta: "tail" });
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "a", delta: "Omega" });
    expect([pageText((await o.read()).page), replayItems(o.feed, cursor)])
      .toEqual([{ a: "Alpha 🎯 Omega" }, [["a", "Omega", 11]]]);
  } finally {
    o.stop();
  }
});

it("never lets an unrelated untagged start replace a known item's beginning", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    o.notify("turn/started", { turnId: "A" });
    o.notify("item/started", { turnId: "A", item: { id: "a", type: "agentMessage" } });
    await o.read();
    const cursor = o.feed.log.current;
    o.notify("item/started", { item: { id: "b", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { itemId: "b", delta: "other" });
    o.notify("item/agentMessage/delta", { itemId: "a", delta: "one" });
    o.notify("item/completed", { item: { id: "b", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { itemId: "a", delta: "two" });
    expect(pageText((await o.read()).page)).toEqual({ a: "onetwo" });
    expect(replayItems(o.feed, cursor)).toEqual([["a", "onetwo", 0]]);
  } finally {
    o.stop();
  }
});

// Producers keep their identity even if the observer missed their starts or
// the transport omitted turnId. B's last delta can trail its terminal events.
it("delivers only A's continuation while a sibling's unobserved prefix waits for history", async () => {
  const scenario = fc.record({
    lifecycle: fc.constantFrom("active", "completed", "cancelled"),
    listed: fc.boolean(), taggedA: fc.boolean(), taggedB: fc.boolean(),
    completion: fc.constantFrom("before", "after", "none"),
    extra: fc.array(fc.constantFrom("Ω", "語", "🎯"), { minLength: 1, maxLength: 5 }),
  });
  await fc.assert(fc.asyncProperty(scenario, async ({ lifecycle, listed, taggedA, taggedB, completion, extra }) => {
    vi.useFakeTimers();
    let reads = 0;
    const o = owner(() => {
      reads++;
      return { entries: listed ? [said("b", "assistant", "Earlier tail")] : [] };
    });
    const delta = (producer: "A" | "B", tagged: boolean, text: string) =>
      o.notify("item/agentMessage/delta", { turnId: tagged ? producer : undefined, itemId: producer.toLowerCase(), delta: text });
    const finish = () => o.notify("item/completed", { item: { id: "b", type: "agentMessage" } });
    try {
      o.notify("turn/started", { turnId: "A" });
      delta("A", true, "🎯");
      if (lifecycle !== "active") {
        o.notify("turn/started", { turnId: "B" });
        delta("B", true, "Earlier ");
        o.notify("turn/" + lifecycle, { turnId: "B" });
      }
      await o.read();
      const cursor = o.feed.log.current;
      if (completion === "before") finish();
      delta("B", taggedB, "tail");
      if (completion === "after") finish();
      let answer = "🎯";
      const expected = extra.map(text => {
        delta("A", taggedA, text);
        vi.advanceTimersByTime(125);
        const offset = Buffer.byteLength(answer);
        answer += text;
        return ["a", text, offset];
      });
      expect(replayItems(o.feed, cursor)).toEqual(expected);
      expect(pageText((await o.read()).page)).toEqual(listed ? { a: answer, b: "Earlier tail" } : { a: answer });
      expect(reads).toBe(2);
    } finally {
      o.stop();
      vi.useRealTimers();
    }
  }), { numRuns: dstRunCount(5) });
});

it.each([false, true])("streams successive untagged items after their own starts (turn observed=%s)", async observed => {
  const o = owner(() => ({ entries: [] }));
  try {
    if (observed) o.notify("turn/started", { turnId: "A" });
    await o.read();
    const cursor = o.feed.log.current;
    const prompt = { id: "prompt", type: "userMessage" };
    o.notify("item/started", { turnId: observed ? "A" : undefined, item: prompt });
    o.notify("item/completed", { turnId: observed ? "A" : undefined, item: prompt });
    for (const id of ["a", "next"]) {
      const item = { id, type: "agentMessage" };
      o.notify("item/started", { item });
      o.notify("item/agentMessage/delta", { itemId: id, delta: "語" });
      o.notify("item/agentMessage/delta", { itemId: id, delta: "!" });
      o.notify("item/completed", { item });
    }
    expect(replayItems(o.feed, cursor)).toEqual([["a", "語!", 0], ["next", "語!", 0]]);
  } finally {
    o.stop();
  }
});

it("does not use a stale pending start to publish another turn's suffix", async () => {
  const o = owner(() => ({ entries: [said("b", "assistant", "Whole answer")] }));
  try {
    await o.read();
    const cursor = o.feed.log.current;
    o.notify("turn/started", { turnId: "pending:thread" });
    o.notify("turn/started", { turnId: "A" });
    o.notify("turn/completed", { turnId: "A" });
    o.notify("item/agentMessage/delta", { turnId: "B", itemId: "b", delta: "answer" });
    expect(pageText((await o.read()).page)).toEqual({ b: "Whole answer" });
    expect(replayItems(o.feed, cursor)).toEqual([]);
  } finally {
    o.stop();
  }
});

it("defers ambiguous untagged text to history even after only one possible writer remains", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    await o.read();
    const cursor = o.feed.log.current;
    for (const turnId of ["A", "B"]) o.notify("turn/started", { turnId });
    o.notify("item/started", { item: { id: "b", type: "agentMessage" } });
    o.notify("item/agentMessage/delta", { itemId: "b", delta: "cancelled" });
    o.notify("turn/cancelled", { turnId: "B" });
    o.notify("item/agentMessage/delta", { itemId: "b", delta: " late" });
    const during = pageText((await o.read()).page);
    o.notify("turn/completed", { turnId: "A" });
    expect([during, pageText((await o.read()).page), replayItems(o.feed, cursor)]).toEqual([{}, {}, []]);
  } finally {
    o.stop();
  }
});

it("clears a completed tool that started without a turn ID before the refresh timer", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [] }));
  try {
    await o.read();
    const epoch = o.feed.log.current.epoch;
    const item = { id: "call", type: "commandExecution", command: "ls" };
    o.notify("item/started", { item });
    o.notify("item/completed", { turnId: "A", item });
    vi.advanceTimersByTime(300);
    expect([o.live.read(JSON.stringify([backend, threadId])).running, o.feed.log.current.epoch]).toEqual([[], epoch]);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

it("suppresses both omitted rows until a page seeds their offsets", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [] }));
  const write = (delta: string) => {
    for (const turnId of ["A", "B", "C"]) o.notify("item/agentMessage/delta", { turnId, itemId: turnId, delta });
    vi.advanceTimersByTime(120);
  };
  try {
    for (const turnId of ["A", "B", "C"]) o.notify("turn/started", { turnId });
    write("🎯");
    expect(pageText((await o.read(undefined, 1)).page)).toEqual({ C: "🎯" });
    const first = o.feed.log.current;
    write("!");
    expect(replayItems(o.feed, first)).toEqual([["C", "!", 4]]);
    expect(pageText((await o.read()).page)).toEqual({ A: "🎯!", B: "🎯!", C: "🎯!" });
    const next = o.feed.log.current;
    write("?");
    expect(replayItems(o.feed, next)).toEqual([["A", "?", 5], ["B", "?", 5], ["C", "?", 5]]);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

it.each(["thinking", "message"])("suppresses displaced thinking until a refresh after a fresh %s", async kind => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [] }));
  const write = (turnId: string, delta: string) => {
    o.notify(turnId === "B" && kind === "message" ? "item/agentMessage/delta" : "item/reasoning/textDelta",
      { turnId, itemId: turnId, delta, contentIndex: 0 });
    vi.advanceTimersByTime(120);
  };
  try {
    for (const turnId of ["A", "B"]) o.notify("turn/started", { turnId });
    write("A", "one");
    expect(pageText((await o.read()).page)).toEqual({ "thinking-0-A": "one" });
    const cursor = o.feed.log.current;
    write("B", "two");
    write("A", "!");
    write("B", "?");
    const id = kind === "thinking" ? "thinking-0-B" : "B";
    expect(replayItems(o.feed, cursor)).toEqual([[id, "two", 0], [id, "?", 3]]);
    o.notify("turn/completed", { turnId: "B" });
    expect(pageText((await o.read()).page)).toEqual({ "thinking-0-A": "one!" });
    const next = o.feed.log.current;
    write("A", "🌙");
    expect(replayItems(o.feed, next)).toEqual([["thinking-0-A", "🌙", 4]]);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

it("publishes earlier dirty rows before a later completion, in refreshed page order", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [] }));
  try {
    await o.read();
    const cursor = o.feed.log.current;
    for (const turnId of ["B", "A"]) o.notify("turn/started", { turnId });
    for (const turnId of ["A", "B"]) o.notify("item/agentMessage/delta", { turnId, itemId: turnId, delta: turnId });
    o.notify("item/completed", { turnId: "B", item: { id: "B", type: "agentMessage" } });
    vi.advanceTimersByTime(120);
    const pushed = replayItems(o.feed, cursor).map(([id]) => id);
    expect([pushed, Object.keys(pageText((await o.read()).page))]).toEqual([["A", "B"], ["A", "B"]]);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

// Shrunk schedule: B writes first, then its duplicated item completion
// straddles A's last delta. Cancelling B must leave A's pending flush due.
it("flushes an unsent suffix after a duplicate completion and cancellation beside it", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [] }));
  try {
    for (const turnId of ["B", "A"]) {
      o.notify("turn/started", { turnId });
      o.notify("item/agentMessage/delta", { turnId, itemId: turnId, delta: "🎯" });
    }
    await o.read();
    const cursor = o.feed.log.current;
    const finish = () => o.notify("item/completed", { turnId: "B", item: { id: "B", type: "agentMessage" } });
    finish();
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "A", delta: "Ω" });
    finish();
    o.notify("turn/cancelled", { turnId: "B" });
    vi.advanceTimersByTime(150);
    expect(replayItems(o.feed, cursor)).toEqual([["A", "Ω", 4]]);
    expect(pageText((await o.read()).page)).toEqual({ A: "🎯Ω" });
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

it("never treats a missed pending turn as proof of its own prefix", async () => {
  const o = owner(() => ({ entries: [said("a", "assistant", "Unseen. end")] }));
  const pushes = vi.spyOn(o.feed, "push");
  try {
    o.feed.select({ backend, threadId });
    o.notify("item/agentMessage/delta", { turnId: "pending:1", itemId: "a", delta: "end" });
    expect(pageText((await o.read()).page)).toEqual({ a: "Unseen. end" });
    expect(pushes).not.toHaveBeenCalled();
  } finally {
    o.stop();
  }
});

it("continues a pending writer after the provider names its turn", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    o.notify("turn/started", { turnId: "pending:1" });
    o.notify("item/agentMessage/delta", { turnId: "pending:1", itemId: "a", delta: "start" });
    await o.read();
    o.notify("turn/started", { turnId: "A" });
    o.notify("item/agentMessage/delta", { turnId: "A", itemId: "a", delta: " end" });
    o.notify("turn/completed", { turnId: "pending:1" });
    expect(pageText((await o.read()).page)).toEqual({ a: "start end" });
  } finally {
    o.stop();
  }
});

it("keeps active prefixes at the writer limit and leaves overflow to history", async () => {
  const o = owner(() => ({ entries: [] }));
  try {
    for (let i = 0; i < 9; i++) {
      const turnId = String(i);
      o.notify("turn/started", { turnId });
      o.notify("item/agentMessage/delta", { turnId, itemId: turnId, delta: "start" });
    }
    expect(Object.keys(pageText((await o.read()).page))).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
    o.notify("turn/completed", { turnId: "7" });
    for (const turnId of ["0", "8"]) o.notify("item/agentMessage/delta", { turnId, itemId: turnId, delta: " end" });
    const page = pageText((await o.read()).page);
    expect([page["0"], page["8"]]).toEqual(["start end", undefined]);
  } finally {
    o.stop();
  }
});

// Each producer writes in order. History captures a possibly stale prefix while the
// two streams race its reply. Only terminal notifications can be lost or replayed.
it("keeps each push contiguous across scheduled reads, lost completions and reconnects", async () => {
  const chunks = fc.array(fc.constantFrom("🎯", "a", "語", " é"), { minLength: 1, maxLength: 8, size: "max" });
  await fc.assert(fc.asyncProperty(fc.scheduler(), chunks, chunks, fc.boolean(), fc.nat(), fc.boolean(),
    async (scheduler, a, b, missed, pick, lose) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const clock = createSimulatedClock();
      let flushed = clock.monotonic();
      const sent = { A: "", B: "" };
      const pushed = { A: "", B: "" };
      const prefix = missed ? "Unseen. " : "";
      let reads = 0;
      const o = owner(() => {
        reads++;
        return scheduler.schedule(Promise.resolve({ entries: [said("A", "assistant", prefix + sent.A)] }), "history");
      }, scheduler);
      const pushes = vi.spyOn(o.feed, "push");
      const delta = (id: "A" | "B", text: string) => {
        sent[id] += text;
        o.notify("item/agentMessage/delta", { turnId: id, itemId: id, delta: text });
      };
      try {
        if (!missed) o.notify("turn/started", { turnId: "A" });
        o.notify("turn/started", { turnId: "B" });
        o.feed.select({ backend, threadId });
        const write = async (id: "A" | "B", parts: string[]) => {
          for (const part of parts) {
            await scheduler.schedule(Promise.resolve(), id);
            delta(id, part);
            clock.advance(125);
            vi.advanceTimersByTime(clock.monotonic() - flushed);
            flushed = clock.monotonic();
          }
        };
        const race = Promise.all([write("A", a), write("B", b), o.read()]);
        let done = false;
        void race.then(() => { done = true; }, () => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        const [, , { page }] = await race;
        for (const [id, text] of Object.entries(pageText(page))) {
          const truth = id === "A" ? prefix + a.join("") : b.join("");
          expect(truth.startsWith(text)).toBe(true);
        }
        o.feed.close();
        clock.jump(-1000);
        const completions = new SimulatedEnvelopeQueue<string>();
        completions.enqueue("item/completed");
        completions.enqueue("turn/cancelled");
        if (lose) completions.drop(pick);
        const deliver = (method: string) => o.notify(method, { turnId: "B", item: { id: "B", type: "agentMessage" } });
        deliver(completions.peek(pick)!);
        delta("A", "Ω");
        while (completions.size) deliver(completions.take(pick)!);
        done = false;
        const fresh = o.read().finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        expect(pageText((await fresh).page).A).toBe(prefix + sent.A);
        for (const [{ id, offset, added }] of pushes.mock.calls) {
          const item = id as "A" | "B";
          expect(offset).toBe(Buffer.byteLength(pushed[item]));
          pushed[item] += added;
        }
        expect(pushed).toEqual({ A: missed ? "" : a.join("") + "Ω", B: b.join("") });
        expect(reads).toBe(2);
        o.stop();
        expect(o.detach).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        o.stop();
        clock.restore();
        vi.useRealTimers();
      }
    }), { numRuns: dstRunCount(5) });
});

type Write = { kind: "write"; what: "message" | "thinking"; piece: string };
type Command = Write | { kind: "wait" | "next" | "tool" | "toolDone" | "reviewed" } | { kind: "turn"; id: string }
  | { kind: "read"; during: Write[]; lag: number };
/** `joined`: when this owner began to follow the turn, which can be inside a text. `announces`: some providers never say that a text begins or ends. `late`: a finished message reaches history after the next one. */
type Scenario = [provider: { joined: "start" | "inside" | "between"; announces: boolean; late: boolean }, commands: Command[]];

async function replayTurn([{ joined, announces, late }, commands]: Scenario) {
  vi.useFakeTimers();
  let item = 0, tool = 0, current: { id: string; what: "message" | "thinking"; text: string; missed: boolean } | undefined;
  let finished: { id: string; text: string; missed: boolean } | undefined;
  const history: AppServerThreadEntry[] = [said("ask", "user", "Go", { createdAt: 1000 })];
  let unlisted: AppServerThreadEntry | undefined;
  let during: (() => void) | undefined, lag = 0;
  const o = owner(async () => {
    const entries = [...history];
    if (current?.what === "message") entries.push(said(current.id, "assistant", current.text.slice(0, Math.floor(current.text.length * lag))));
    during?.();
    return { entries };
  });
  try {
    if (joined === "start") o.notify("turn/started", { turn: { id: "turn" } });
    let known = joined !== "inside";
    const type = (what: "message" | "thinking") => what === "message" ? "agentMessage" : "reasoning";
    const finish = () => {
      if (!current) return;
      const { id, what, text, missed } = current;
      if (what === "message") {
        if (unlisted) history.push(unlisted);
        unlisted = said(id, "assistant", text);
        if (!late) {
          history.push(unlisted);
          unlisted = undefined;
        }
        finished = { id, text, missed };
      }
      if (announces) o.notify("item/completed", { turnId: "turn", item: { id, type: type(what) } });
      current = undefined;
    };
    const write = (what: "message" | "thinking", text: string) => {
      if (current?.what !== what) {
        finish();
        // Between texts, only a provider that announces the next one says that it is whole.
        current = { id: "item-" + ++item, what, text: known ? "" : "Unseen. ", missed: !known || joined === "between" && !announces && item === 1 };
        if (known && announces) o.notify("item/started", { turnId: "turn", item: { id: current.id, type: type(what) } });
      }
      known = true;
      current!.text += text;
      o.notify(what === "message" ? "item/agentMessage/delta" : "item/reasoning/textDelta",
        { turnId: "turn", itemId: current!.id, delta: text, contentIndex: 0 });
    };
    // Half of a pair at the end can still be on its way.
    const complete = (text: string) => [text.toWellFormed(), text.replace(/[\ud800-\udbff]$/, "").toWellFormed()];
    // What the phone holds: its page, then every pushed change after its cursor.
    let held = new Map<string, string>(), cursor: { epoch: bigint; seq: bigint } | undefined;
    const follow = () => {
      if (!cursor) return;
      const updates = o.feed.log.replay(cursor);
      if (!updates.ok) return void (cursor = undefined);
      for (const { event, epoch, seq } of updates.value) {
        for (const row of (event as { items: { itemId: string; content: string; offset: number }[] }).items) {
          const text = held.get(row.itemId) ?? "";
          expect(row.offset, "a push continues the text before it").toBe(Buffer.byteLength(text));
          held.set(row.itemId, text + row.content);
        }
        cursor = { epoch, seq };
      }
    };
    for (const command of commands) {
      if (command.kind === "write") write(command.what, command.piece);
      else if (command.kind === "next") finish();
      else if (command.kind === "wait") await vi.advanceTimersByTimeAsync(200);
      // Tools run beside a text, and a review can start a turn of its own on this thread.
      else if (command.kind === "tool") o.notify("item/started", { turnId: "turn", item: { id: "tool-" + ++tool, type: "commandExecution", command: "ls" } });
      else if (command.kind === "toolDone") o.notify("item/completed", { turnId: "turn", item: { id: "tool-" + tool, type: "commandExecution", command: "ls" } });
      // Its end says nothing of the turn beside it.
      else if (command.kind === "reviewed") o.notify("turn/completed", { turnId: "review", turn: { id: "review", status: "completed" } });
      else if (command.kind === "turn") {
        // A turn starts before its text, so an owner that missed the start of one never hears it later.
        if (command.id !== "review" && joined !== "start") continue;
        o.notify("turn/started", { turn: { id: command.id } });
      } else if (command.kind === "read") {
        during = () => { for (const { what, piece } of command.during) write(what, piece); };
        lag = command.lag;
        const { page } = await o.read();
        during = undefined;
        held = new Map();
        for (const turn of list(page.get(1))) for (const row of list(turn.get(2))) {
          held.set(row.get(1) as string, (held.get(row.get(1) as string) ?? "") + String(row.get(3)));
        }
        const at = page.get(4) as Page;
        cursor = { epoch: BigInt(at.get(1) as bigint), seq: BigInt(at.get(2) as bigint) };
        // A finished message stays, though history does not list it yet. A page has room for both.
        if (finished && !finished.missed && finished.text.length + (current?.text.length ?? 0) < 10000) {
          expect(complete(finished.text), "a finished message").toContain(held.get(finished.id) ?? "");
        }
      }
      follow();
      // Never text without its beginning, or in another order.
      const shown = current?.what === "message" && held.get(current.id)?.toWellFormed().replace(/\ufffd$/, "");
      if (shown) expect(current!.text.toWellFormed().startsWith(shown)).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(200);
    follow();
    if (cursor && current?.what === "message" && !current.missed && current.text.length <= 16000) {
      expect(complete(current.text)).toContain(held.get(current.id) ?? "");
    }
    // Its end was pushed too, though the next text may have come at once.
    const last = finished && held.get(finished.id);
    if (cursor && last !== undefined && !finished!.missed && finished!.text.length <= 16000) {
      expect(complete(finished!.text)).toContain(last);
    }
  } finally {
    o.stop();
    vi.useRealTimers();
  }
}

const say = (piece: string): Write => ({ kind: "write", what: "message", piece });
const think = (piece: string): Write => ({ kind: "write", what: "thinking", piece });
const look = (during: Write[] = [], lag = 0): Command => ({ kind: "read", during, lag });
it.each<[string, Scenario]>([
  // Nothing was live, but text had been sent.
  ["thinking fills a row and ends during a read", [{ joined: "inside", announces: true, late: false }, [
    look([say("a")]), think("a"), { kind: "wait" }, look([think("a"), think("語".repeat(9000)), say("\ud83d")])]]],
  // The tool made the thread known, but not the beginning of its message.
  ["a tool starts beside a message whose beginning was missed", [{ joined: "inside", announces: true, late: false }, [
    { kind: "tool" }, say("a"), look()]]],
  ["this owner joins before a message begins", [{ joined: "between", announces: true, late: false }, [
    { kind: "tool" }, say("a"), look()]]],
  // Grok's own turn replaces the pending one, and a review starts beside a turn.
  ["only a review starts beside a message whose beginning was missed", [{ joined: "inside", announces: false, late: false }, [
    { kind: "turn", id: "review" }, say("a"), look()]]],
  ["another turn starts in the middle of a message", [{ joined: "start", announces: true, late: false }, [
    say("a"), { kind: "turn", id: "review" }, say("b"), look()]]],
  ["a review beside it ends in the middle of a message", [{ joined: "start", announces: false, late: false }, [
    { kind: "turn", id: "review" }, say("a"), { kind: "reviewed" }, say("b"), look()]]],
  ["a message ends before history lists it", [{ joined: "start", announces: true, late: true }, [
    say("a"), look(), { kind: "next" }, look()]]],
  ["history lists a message, but not the finished one before it", [{ joined: "start", announces: false, late: true }, [
    say("語".repeat(9000)), think("a"), say("語".repeat(9000)), look()]]],
  ["thinking follows a message at once", [{ joined: "start", announces: false, late: false }, [
    say("a"), look(), say("b"), think("c")]]],
])("follows a running turn when %s", (_name, scenario) => replayTurn(scenario));

// The provider writes while the owner reads, and its history lags by any amount.
it("gives a phone exactly the text of a running turn, however reads, pushes and the provider interleave", async () => {
  const piece = fc.constantFrom("a", "語", "😀", "\ud83d", "\ude00", "\n\n", "word ".repeat(30), "x".repeat(1500), "語".repeat(9000));
  const write = fc.record({ kind: fc.constant("write" as const), what: fc.constantFrom("message" as const, "thinking" as const), piece });
  const command: fc.Arbitrary<Command> = fc.oneof(
    { weight: 6, arbitrary: write },
    { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("wait" as const, "next" as const, "tool" as const, "toolDone" as const, "reviewed" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("turn" as const), id: fc.constantFrom("turn", "pending:1", "review") }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("read" as const), during: fc.array(write, { maxLength: 3 }), lag: fc.double({ min: 0, max: 1, noNaN: true }) }) },
  );
  await fc.assert(fc.asyncProperty(fc.tuple(
    fc.record({ joined: fc.constantFrom("start" as const, "inside" as const, "between" as const), announces: fc.boolean(), late: fc.boolean() }), fc.array(command, { maxLength: 30 }),
  ), replayTurn), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
});

const status = fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const);
it("counts every step once, before the message that follows it, and gives back the same steps", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(
      fc.record({ kind: fc.constant("said" as const), size: fc.constantFrom(1, 40, 15000, 40000) }),
      fc.record({ kind: fc.constant("did" as const), details: fc.array(fc.record({ status, output: fc.constantFrom(0, 10, 9000) }), { minLength: 1, maxLength: 60 }) }),
      fc.record({ kind: fc.constant("thought" as const) }),
      fc.record({ kind: fc.constant("noticed" as const) }),
    ), { maxLength: 14 }),
    async script => {
      const entries: AppServerThreadEntry[] = [], expected = new Map<string, number>();
      let waiting = 0, total = 0;
      for (const [i, act] of script.entries()) {
        const id = "e" + i;
        if (act.kind === "said") {
          entries.push(said(id, i % 2 ? "assistant" : "user", "語".repeat(act.size), { createdAt: 1000 + i }));
          if (waiting) expected.set(id, waiting);
          waiting = 0;
        } else if (act.kind === "did") {
          entries.push(steps(id, act.details.map(({ status, output }) => ({ status, label: "/private/secret " + "語".repeat(200),
            command: { displayCommand: "run", output: "語".repeat(output) } } as Partial<AppServerThreadActivityDetail>))));
          waiting += act.details.length;
          total += act.details.length;
        } else if (act.kind === "thought") {
          entries.push({ type: "reasoning", id, summary: ["**Why**"], content: [] });
          waiting++;
          total++;
        } else entries.push(steps(id, []));
      }
      const o = owner(() => ({ entries }));
      const found = new Map<string, number>();
      let before: string | undefined, tail = 0, pages = 0;
      do {
        const { page, size } = await o.read(before);
        expect(size).toBeLessThan(65536 - 512);
        for (const row of list(page.get(1)).flatMap(turn => list(turn.get(2)))) {
          const counted = row.get(8) as Page | undefined;
          if (counted) found.set(row.get(1) as string, Number(counted.get(1)));
        }
        const activity = page.get(6) as Page | undefined;
        if (!before) tail = Number((activity?.get(2) as Page | undefined)?.get(1) ?? 0);
        else expect(activity).toBeUndefined();
        before = page.get(2) as string | undefined;
        // A cached page keeps numbers. Labels and output are read again when asked for.
        const kept = JSON.stringify((o.feed as unknown as { head?: HistoryPosition; earlier?: HistoryPosition }), (_key, value) =>
          typeof value === "bigint" ? String(value) : value instanceof Map ? [...value] : value);
        expect(kept).not.toContain("/private/");
        expect(++pages).toBeLessThan(200);
      } while (before);
      expect(found).toEqual(expected);
      expect([...found.values()].reduce((sum, n) => sum + n, tail)).toBe(total);
      for (const [id, n] of expected) {
        const reply = await o.steps(id);
        expect(list(reply.get(1)).length + Number(reply.get(2) ?? 0)).toBe(n);
        expect(encodeCbor(reply).length).toBeLessThan(65536 - 512);
      }
      o.stop();
    }), { numRuns: 60 });
});

it("says when each message was written, when the turn began and what runs now", async () => {
  const running = { turn: { id: "t", status: "in_progress" as const, startedAt: 2000 } };
  const o = owner(() => ({ entries: [
    said("ask", "user", "Go", { createdAt: 1000 }),
    steps("did", [{ status: "completed", startedAtMs: 2100, completedAtMs: 2900 }, { status: "failed", startedAtMs: 2900, completedAtMs: 4000 }]),
    said("note", "assistant", "Looking", { startedAtMs: 4000, completedAtMs: 4100, ...running }),
  ] }));
  o.notify("turn/started", { turn: { id: "t" } });
  o.notify("item/started", { item: { id: "call", type: "commandExecution", command: "pnpm test\n--all" }, startedAtMs: 4500 });
  const { page } = await o.read();
  expect(list(page.get(1)).map(turn => { const [row] = list(turn.get(2)); return [row!.get(7), row!.get(8)]; }))
    .toEqual([[1000, undefined], [4100, tuple(2, 1, 2100, 4000)]]);
  expect(page.get(6)).toEqual(tuple(2000, tuple(1, undefined, 4500), [tuple("command", "pnpm test", "in_progress", 4500)]));
  o.notify("item/completed", { item: { id: "call", type: "commandExecution" } });
  expect((await o.read()).page.get(6)).toEqual(tuple(2000));
  o.stop();
});

it("shows a call as running until its own turn ends", async () => {
  const o = owner(() => ({ entries: [said("ask", "user", "Go")] }));
  const running = async () => list(((await o.read()).page.get(6) as Page | undefined)?.get(3)).map(row => row.get(2));
  const end = (id: string) => o.notify("turn/completed", { turnId: id, turn: { id, status: "completed" } });
  o.notify("turn/started", { turn: { id: "turn" } });
  o.notify("item/started", { turnId: "turn", item: { id: "call", type: "commandExecution", command: "pnpm test" } });
  o.notify("turn/started", { turn: { id: "review" } });
  end("review");
  expect(await running()).toEqual(["pnpm test"]);
  end("turn");
  expect(await running()).toEqual([]);
  o.stop();
});

it("refuses the steps of a message without access, or without a page that holds it", async () => {
  const o = owner(() => ({ entries: [steps("did", [{}]), said("answer", "assistant", "Done")] }));
  await o.read();
  await expect(o.steps("elsewhere")).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  o.grant(1n);
  await expect(o.steps("answer")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  o.stop();
});

it("counts the bytes of a long answer once, however many pushes carry it", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [said("ask", "user", "Go")] }));
  try {
    o.notify("turn/started", { turn: { id: "turn" } });
    o.notify("item/started", { item: { id: "long", type: "agentMessage" } });
    await o.read();
    const counted = vi.spyOn(Buffer, "byteLength");
    for (let i = 0; i < 160; i++) {
      o.notify("item/agentMessage/delta", { itemId: "long", delta: "x".repeat(100) });
      await vi.advanceTimersByTimeAsync(120);
    }
    const units = counted.mock.calls.reduce((sum, [text]) => sum + (text as string).length, 0);
    counted.mockRestore();
    expect(o.feed.log.current.seq).toBe(160n);
    // Counting the text before each push came to 1.27 million.
    expect(units).toBeLessThan(20_000);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});

it("asks for one new page per burst of tool calls, and for none that already ended", async () => {
  vi.useFakeTimers();
  const o = owner(() => ({ entries: [said("ask", "user", "Go")] }));
  try {
    const call = (id: number) => ({ item: { id: "call-" + id, type: "commandExecution", command: "ls" } });
    const epoch = () => o.feed.log.current.epoch;
    // A phone that never read what a turn does has nothing to refresh.
    o.feed.select({ threadId, backend });
    const unread = epoch();
    o.notify("item/started", call(0));
    await vi.advanceTimersByTimeAsync(300);
    expect(epoch()).toBe(unread);
    await o.read();
    const first = epoch();
    for (let i = 1; i <= 200; i++) o.notify("item/started", call(i));
    await vi.advanceTimersByTimeAsync(300);
    expect(epoch()).toBe(first + 1n);
    for (let i = 0; i <= 200; i++) o.notify("item/completed", call(i));
    for (let i = 201; i <= 400; i++) {
      o.notify("item/started", call(i));
      o.notify("item/completed", call(i));
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(epoch()).toBe(first + 1n);
  } finally {
    o.stop();
    vi.useRealTimers();
  }
});
