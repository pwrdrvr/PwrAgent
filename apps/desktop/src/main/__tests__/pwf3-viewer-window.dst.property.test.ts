import fc from "fast-check";
import { expect, it } from "vitest";
import { ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { OwnerHistoryTail, replayTail } from "@pwragent/owner-core/history-tail";
import { OwnerTailIndex } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { windowBounds, windowRequest, windowReply, type WindowRequest } from "@pwragent/shared/contracts/pwf3-history-window";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { ClaudeTranscriptHistory } from "../claude/claude-transcript-history";

const target = { threadId: "t", backend: "codex" } as const;
const identity = { profile: "local", owner: "owner", viewer: "viewer", grants: "read-1" };
const live = { snapshot: { epoch: 1n, seq: 42n }, working: true };
const size = 16384;
function message(id: string, text: string): AppServerThreadEntry {
  return { type: "message", role: "assistant", id, text, turn: { id: "turn", rootTurnId: "root", status: "in_progress" } };
}

function setup(source: AppServerThreadEntry[], capacity?: number, pageSize = 16) {
  const cache = new ViewerHistory(capacity);
  const index = new OwnerTailIndex(new OwnerHistoryTail({ async readHistoryTail(request) {
    return replayTail(request, source);
  } }));
  const signal = new AbortController().signal;
  const scope = { session: signal, current: () => ({
    subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: "cut",
  }) };
  const answer = async (request: WindowRequest) => {
    const { items, bytes, record } = windowBounds(request.screen);
    const page = await index.open({ ...target, signal, items: Math.min(pageSize, items), bytes, before: request.before, at: request.at }, scope);
    if (page.kind !== "page") throw Error(page.reason);
    const reply = projectHistoryWindow(request, page, request.before || request.at ? undefined : live);
    expect(encodeCbor(encodeValue(windowRequest, request)).byteLength).toBeLessThan(8192);
    expect(encodeCbor(encodeValue(windowReply, reply)).byteLength + 256).toBeLessThanOrEqual(record);
    return reply;
  };
  const load = async (screen: WindowRequest["screen"], before?: string) => {
    const pending = cache.prepare(identity, target, screen, before, () => true);
    const reply = await answer(pending.request);
    const verified = await pending.verify(reply);
    expect(verified.commit()).toBe(true);
    const bytes = reply.entries.reduce((n, row) => n + (row.type === "message" ? Buffer.byteLength(row.body ?? "") : 0), 0);
    const text = verified.page.entries.map(row => row.type === "message" ? row.text : "").join("");
    expect(reply.snapshot).toEqual(before ? undefined : live.snapshot);
    return { bytes, text, reply };
  };
  return { index, cache, answer, load };
}

it("reuses both parts of the first screen after their page hints expire", async () => {
  const rows = Array.from({ length: 256 }, (_, i) => message(String(i), "older"));
  rows.push(message("newest", "x".repeat(size) + "!"));
  // One row per owner page keeps text below budget while evicting both
  // the live page and the continuation before its one-byte tail.
  const { cache, load } = setup(rows, undefined, 1);
  let page = await load("compact");
  while (page.reply.before) page = await load("compact", page.reply.before);
  expect(cache.pressure()).toMatchObject({ pages: 256, pieces: 258 });
  const live = await load("compact");
  const earlier = await load("compact", live.reply.before!);
  expect([live.bytes, earlier.bytes]).toEqual([0, 0]);
  expect(earlier.text + live.text).toBe("x".repeat(size) + "!");
});

it.each(["compact", "wide"] as const)("revalidates edited membership, partial text and disjoint holes on %s", async screen => {
  const rows = [message("27", "saved"), message("103", "a".repeat(4 * size))];
  const { load } = setup(rows);
  let next: string | undefined, result = "";
  do {
    const { text, reply } = await load(screen, next);
    result = text + result;
    next = reply.before;
  } while (next);
  expect(result).toBe("saved" + "a".repeat(4 * size));
  rows[1] = message("103", "a".repeat(4 * size) + "b".repeat(size));
  let fresh = await load(screen);
  expect(fresh.bytes).toBe(size);
  expect(fresh.text === "b".repeat(size)).toBe(true);
  expect((await load(screen)).bytes).toBe(0);
  let repeated = 0;
  while (fresh.reply.before) {
    fresh = await load(screen, fresh.reply.before);
    repeated += fresh.bytes;
  }
  expect(repeated).toBe(0);
  rows[0] = message("27", "fixed");
  let changed = await load(screen);
  let sent = changed.bytes;
  while (changed.reply.before) {
    changed = await load(screen, changed.reply.before);
    sent += changed.bytes;
  }
  expect(sent).toBe(5);
  rows.pop();
  const rewound = await load(screen);
  expect(rewound.text).toBe("fixed");
  expect(rewound.reply.before).toBeUndefined();
});

it("admits a verified prefix only at a UTF-8 boundary and rechecks the result before commit", async () => {
  const source = [message("103", "abc🪟")];
  const { load, cache, answer } = setup(source);
  expect((await load("compact")).bytes).toBe(7);
  source[0] = message("103", "abc🪟λ");
  expect((await load("compact")).bytes).toBe(2);
  source[0] = message("103", "abc🪟λZ");
  const read = cache.prepare(identity, target, "compact", undefined, () => true);
  const reply = await answer(read.request);
  const item = reply.entries[0]!;
  if (item.type !== "message") throw Error();
  await expect(read.verify({ ...reply, entries: [{ ...item, body: "X" }] })).rejects.toThrow("Unverified");
  await expect(read.verify({ ...reply, snapshot: undefined })).rejects.toThrow("inconsistent");
  const staged = await read.verify(reply);
  cache.clear();
  expect(staged.commit()).toBe(false);
  expect(cache.pressure().bytes).toBe(0);
  expect((await load("compact")).bytes).toBe(10);
});

it("asks for bytes lost on eviction or scope change even with an unchanged cut", async () => {
  const source = [message("a", "aaaa"), message("b", "bbbb")];
  const { cache, load } = setup(source, 4);
  expect((await load("wide")).bytes).toBe(8);
  expect((await load("wide")).bytes).toBe(4);
  expect(cache.pressure()).toMatchObject({ bytes: 4, pieces: 1 });
  for (const changed of [{ viewer: "new" }, { grants: "limited" }, { owner: "other" }, { profile: "another" }]) {
    expect(cache.prepare({ ...identity, ...changed }, target, "wide", undefined, () => true).request.coverage).toBeUndefined();
  }
  expect(cache.pressure().views).toBe(4);
});

it("budgets metadata and body together at maximum identifier size", async () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({
    ...message(String(i).padStart(512, "i"), "x".repeat(6144)),
    turn: { id: "t".repeat(512), rootTurnId: "r".repeat(512), status: "in_progress" as const },
  }));
  const { load } = setup(rows);
  for (const screen of ["wide", "compact"] as const) {
    expect((await load(screen)).bytes).toBeGreaterThan(0);
    expect((await load(screen)).bytes).toBe(0);
  }
});

async function retirement(scheduler: fc.Scheduler, fate: "clear" | "route" | "newer") {
  const cache = new ViewerHistory();
  let current = true, changed = false, accepted = false;
  const read = cache.prepare(identity, target, "wide", undefined, () => current);
  const { answer } = setup([message("first", "content")]);
  const reply = await answer(read.request);
  const staged = await read.verify(reply);
  const run = scheduler.schedule(Promise.resolve(), "install").then(() => {
    accepted = staged.commit();
    expect(accepted).toBe(!changed);
  });
  const retire = scheduler.schedule(Promise.resolve(), "replace").then(() => {
    changed = true;
    if (fate === "route") current = false;
    else if (fate === "clear") cache.clear();
    else cache.prepare(identity, target, "wide", undefined, () => true);
  });
  let done = false;
  const result = Promise.all([run, retire]).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  await result;
  expect(cache.pressure().bytes).toBe(accepted && fate !== "clear" ? 7 : 0);
}

it("never commits a replaced selection after asynchronous validation", () =>
  fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("clear", "route", "newer"), retirement),
    { numRuns: dstRunCount(6) }));

it.each(["compact", "wide"] as const)("rechecks the requested sparse interval without publishing another head (%s)", async screen => {
  const rows = Array.from({ length: 103 }, (_, i) => message(String(i + 1), "text " + (i + 1)));
  const { cache, answer, load } = setup(rows, undefined, 1);
  const held = new Set<number>();
  let wanted: { id: string; turnId: string; rootTurnId?: string; key: string } | undefined;
  // Recreate a sparse view by saving only the authorized intervals we
  // visited. A point read may never infer membership from its neighbours.
  const all = rows.splice(0);
  for (let i = 1; i <= 103; i++) {
    rows.push(i === 103 ? message("103", "a".repeat(4 * size)) : all[i - 1]!);
    if (i === 26 || i >= 28 && i <= 56 || i === 101 || i === 102) continue;
    if (i !== 103) {
      const current = await load(screen);
      const entry = current.reply.entries.at(-1)!;
      if (entry.type !== "message") throw Error();
      for (const item of current.reply.entries) held.add(Number(item.id));
      if (i === 27) wanted = { id: entry.id, turnId: entry.turnId, rootTurnId: entry.rootTurnId, key: entry.key };
    } else {
      let part = await load(screen);
      for (let i = 0; i < 3; i++) part = await load(screen, part.reply.before);
      for (const item of part.reply.entries) held.add(Number(item.id));
    }
  }
  if (!wanted) throw Error();
  rows[102] = message("103", "a".repeat(4 * size) + "b".repeat(size));
  expect((await load(screen)).bytes).toBe(size);
  const point = () => cache.prepare(identity, target, screen, undefined, () => true, wanted);
  const pending = point();
  const reply = await answer(pending.request);
  expect(reply.snapshot).toBeUndefined();
  expect(reply.entries).toMatchObject([{ id: "27", kept: 7 }]);
  const decoded = await pending.verify(reply);
  expect(decoded.commit()).toBe(true);
  expect(decoded.page.entries).toMatchObject([{ id: "27", text: "text 27" }]);
  expect((await load(screen)).reply.kind).toBe("unchanged");
  rows[26] = message("27", "rewritten");
  const edit = point();
  const changed = await answer(edit.request);
  expect(changed.entries).toMatchObject([{ id: "27", body: "rewritten" }]);
  const late = await edit.verify(changed);
  rows.splice(100);
  rows.splice(79, 1);
  const after = await load(screen);
  expect(after.reply.entries.at(-1)?.id).toBe("100");
  expect(late.commit()).toBe(false);
  rows.splice(26, 1);
  await expect(answer(point().request)).rejects.toThrow("changed");
  expect([...held].filter(i => i === 26 || i === 101 || i === 102 || i >= 28 && i <= 56)).toEqual([]);
});

it("visits one requested item across a thousand disjoint ranges and an owner index restart", async () => {
  const source = new ClaudeTranscriptHistory();
  const signal = new AbortController().signal;
  const cache = new ViewerHistory();
  const thread = { ...target, backend: "claude" } as const;
  const scope = { session: signal, current: () => ({
    subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: "cut",
  }) };
  let visits = 0, calls = 0, largest = 0, offered = 0;
  const owner = () => new OwnerTailIndex(new OwnerHistoryTail({ async readHistoryTail(request) {
    calls++;
    return source.tail(request, [], () => undefined, entry => { visits++; return entry; });
  } }));
  let index = owner();
  const read = async (focus?: { id: string; turnId: string; rootTurnId?: string; key: string }) => {
    const pending = cache.prepare(identity, thread, "wide", undefined, () => true, focus);
    const { request } = pending;
    largest = Math.max(largest, encodeCbor(encodeValue(windowRequest, request)).byteLength);
    offered = Math.max(offered, request.coverage?.length ?? 0);
    const page = await index.open({ ...thread, signal, items: 1, bytes: size, at: request.at }, scope);
    if (page.kind !== "page") throw Error(page.reason);
    const reply = projectHistoryWindow(request, page, focus ? undefined : live);
    const result = await pending.verify(reply);
    if (!result.commit()) throw Error("stale");
    const [row] = result.page.entries;
    if (row?.type !== "message") throw Error("missing row");
    return row;
  };
  const saved = [];
  for (let i = 0; i < 1000; i++) {
    source.apply([message("hidden-" + i, "gap"), message(String(i), "saved " + i)]);
    saved.push(await read());
  }
  expect(cache.pressure()).toMatchObject({ views: 1, pieces: 1000 });
  expect(cache.pressure().pages).toBeLessThanOrEqual(256);
  expect(index.pressure().pieces).toBeLessThanOrEqual(256);
  expect(offered).toBe(32);
  expect(largest).toBeLessThan(8192);
  index = owner();
  for (const range of [1, 2, 4]) {
    visits = calls = 0;
    for (const row of saved.slice(27, 27 + range)) {
      const next = await read(row);
      expect(next.text).toBe(row.text);
      expect(next.body).toBeUndefined();
    }
    expect({ visits, calls }).toEqual({ visits: range, calls: range });
  }
  expect(largest).toBeLessThan(8192);
});
