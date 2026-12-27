import fc from "fast-check";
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
function owner(replay: (request: { before?: string; limit?: number }) => Partial<AppServerThreadReplay> | Promise<Partial<AppServerThreadReplay>>) {
  let emit: (event: AgentEvent) => void = () => {};
  let grants = 3n;
  const live = new ConnectLive(listener => { emit = listener; return () => { emit = () => {}; }; }, () => 5000);
  const feed = new ConnectFeed({ localId: "owner", peer: "phone" } as Session);
  const stop = live.follow({ interested: thread => feed.thread === thread, deliver: (_thread, piece) => feed.push(piece) });
  const port = {
    live,
    index: async () => ({ threads: [{ id: threadId, source: backend, threadStatus: "active" }], directories: [] }),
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
    feed, live, stop,
    grant: (next: bigint) => { grants = next; },
    notify: (method: string, params: object) => emit({ backend, notification: { method, params: { threadId, ...params } } } as AgentEvent),
    read: (before?: string) => call(tuple(target, 10, before).set(7, true).set(9, true).set(10, true)),
    steps: async (message: string) => (await call(tuple(target, 1, message).set(11, true))).page.get(7) as Page,
  };
}

// The provider writes while the owner reads, and its history lags by any amount.
it("gives a phone exactly the text of a running turn, however reads, pushes and the provider interleave", async () => {
  const piece = fc.constantFrom("a", "語", "😀", "\ud83d", "\ude00", "\n\n", "word ".repeat(30), "x".repeat(1500), "語".repeat(9000));
  const write = fc.record({ kind: fc.constant("write" as const), what: fc.constantFrom("message" as const, "thinking" as const), piece });
  const step = fc.oneof(
    { weight: 6, arbitrary: write },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("next" as const) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("read" as const), during: fc.array(write, { maxLength: 3 }), lag: fc.double({ min: 0, max: 1, noNaN: true }) }) },
  );
  vi.useFakeTimers();
  try {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(step, { maxLength: 30 }), async (fromStart, steps) => {
      let item = 0, current: { id: string; what: "message" | "thinking"; text: string; missed: boolean } | undefined;
      const done: AppServerThreadEntry[] = [said("ask", "user", "Go", { createdAt: 1000 })];
      let during: (() => void) | undefined, lag = 0;
      const o = owner(async () => {
        const entries = [...done];
        if (current?.what === "message") entries.push(said(current.id, "assistant", current.text.slice(0, Math.floor(current.text.length * lag))));
        during?.();
        return { entries };
      });
      if (fromStart) o.notify("turn/started", { turn: { id: "turn" } });
      let known = fromStart;
      const write = (what: "message" | "thinking", text: string) => {
        if (current?.what !== what) {
          finish();
          // This owner can start to follow in the middle of an item.
          current = { id: "item-" + ++item, what, text: known ? "" : "Unseen. ", missed: !known };
        }
        known = true;
        current!.text += text;
        o.notify(what === "message" ? "item/agentMessage/delta" : "item/reasoning/textDelta", { itemId: current!.id, delta: text, contentIndex: 0 });
      };
      const finish = () => {
        if (!current) return;
        if (current.what === "message") done.push(said(current.id, "assistant", current.text));
        o.notify("item/completed", { item: { id: current.id, type: current.what } });
        current = undefined;
      };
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
      for (const command of steps) {
        if (command.kind === "write") write(command.what, command.piece);
        else if (command.kind === "next") finish();
        else if (command.kind === "wait") await vi.advanceTimersByTimeAsync(200);
        else {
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
        }
        follow();
        // Never text without its beginning, or in another order.
        const shown = current?.what === "message" && held.get(current.id)?.toWellFormed().replace(/\ufffd$/, "");
        if (shown) expect(current!.text.toWellFormed().startsWith(shown)).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(200);
      follow();
      const last = current as { id: string; what: string; text: string; missed: boolean } | undefined;
      if (cursor && last?.what === "message" && !last.missed && last.text.length <= 16000) {
        expect((held.get(last.id) ?? "").toWellFormed()).toBe(last.text.replace(/[\ud800-\udbff]$/, "").toWellFormed());
      }
      o.stop();
    }), { numRuns: 100, examples: [
      // Thinking filled a row and ended while the owner read. Nothing was live, but text had been sent.
      [false, [{ kind: "read", during: [{ kind: "write", what: "message", piece: "a" }], lag: 0 },
        { kind: "write", what: "thinking", piece: "a" }, { kind: "wait" },
        { kind: "read", lag: 0, during: [{ kind: "write", what: "thinking", piece: "a" }, { kind: "write", what: "thinking", piece: "語".repeat(9000) },
          { kind: "write", what: "message", piece: "\ud83d" }] }]],
    ] });
  } finally { vi.useRealTimers(); }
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

it("refuses the steps of a message without access, or without a page that holds it", async () => {
  const o = owner(() => ({ entries: [steps("did", [{}]), said("answer", "assistant", "Done")] }));
  await o.read();
  await expect(o.steps("elsewhere")).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  o.grant(1n);
  await expect(o.steps("answer")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  o.stop();
});
