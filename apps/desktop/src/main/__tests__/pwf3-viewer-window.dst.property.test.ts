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

const target = { threadId: "t", backend: "codex" } as const;
const identity = { profile: "local", owner: "owner", viewer: "viewer", grants: "read-1" };
const live = { snapshot: { epoch: 1n, seq: 42n }, working: true };
const size = 16384;
function message(id: string, text: string): AppServerThreadEntry {
  return { type: "message", role: "assistant", id, text, turn: { id: "turn", rootTurnId: "root", status: "in_progress" } };
}

function setup(source: AppServerThreadEntry[], capacity?: number) {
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
    const page = await index.open({ ...target, signal, items, bytes, before: request.before }, scope);
    if (page.kind !== "page") throw Error(page.reason);
    const reply = projectHistoryWindow(request, page, request.before ? undefined : live);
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
