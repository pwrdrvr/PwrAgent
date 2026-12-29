import fc from "fast-check";
import { expect, it } from "vitest";
import { ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import { OwnerHistoryTail, replayTail } from "@pwragent/owner-core/history-tail";
import { OwnerTailIndex } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { historyClaimLimit, historyPieceSize as piece, windowBounds, type WindowReply, type WindowRequest } from "@pwragent/shared/contracts/pwf3-history-window";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 \
//   --silent=false --reporter=verbose pwf3-viewer-reuse
const measure = it.runIf(process.env.PWRAGENT_MEASURE_HISTORY === "1");
const live = { snapshot: { epoch: 1n, seq: 42n }, working: true };
type View = { owner: string; thread: string; screen: WindowRequest["screen"] };
const view = (i: number, owner = "a", screen: View["screen"] = "wide"): View => ({ owner, thread: "t" + i, screen });

// One real owner projection serves every thread. The source list is the
// independent replay. Message identifiers never repeat across threads, so
// a claim that crossed from another view would be visible by its key.
function world(perView?: number) {
  const cache = new ViewerHistory(perView);
  const sources = new Map<string, AppServerThreadEntry[]>();
  const grants = new Map<string, number>();
  const signal = new AbortController().signal;
  const index = new OwnerTailIndex(new OwnerHistoryTail({ async readHistoryTail(request) {
    return replayTail(request, sources.get(request.threadId) ?? []);
  } }));
  const scope = { session: signal, current: () => ({
    subject: "viewer", generation: "one", projection: "transcript" as const, revision: "cut",
  }) };
  const thread = (v: View) => v.owner + "/" + v.thread;
  const rows = (id: string) => sources.get(id) ?? sources.set(id, []).get(id)!;
  const grant = (owner: string) => grants.get(owner) ?? 0;
  const id = (v: View) => JSON.stringify([v.owner, grant(v.owner), v.thread, v.screen]);
  const identity = (v: View) => ({ profile: "local", viewer: "viewer", owner: v.owner, grants: "read-" + grant(v.owner) });
  const held = new Map<string, Set<string>>();
  let serial = 0;
  const add = (v: View, size: number) => {
    const n = ++serial;
    rows(thread(v)).push({ type: "message", role: "assistant", id: thread(v) + "#" + n,
      text: (n + " ").padEnd(size, String.fromCharCode(97 + n % 26)),
      turn: { id: "turn", rootTurnId: "root", status: "in_progress" } });
  };
  function begin(v: View, before?: string) {
    const granted = grant(v.owner);
    const key = id(v);
    const pending = cache.prepare(identity(v), { threadId: thread(v), backend: "codex" }, v.screen, before,
      () => grant(v.owner) === granted);
    // Only this view's own verified pieces may be offered for it.
    for (const claim of pending.request.coverage ?? []) expect(held.get(key)?.has(claim.key)).toBe(true);
    expect(pending.request.coverage?.length ?? 0).toBeLessThanOrEqual(historyClaimLimit);
    return { ...pending, key, v };
  }
  async function answer(request: WindowRequest) {
    const { items, bytes } = windowBounds(request.screen);
    const text = new Map(rows(request.thread.threadId).map(row => [row.id, row.type === "message" ? row.text : ""]));
    const page = await index.open({ threadId: request.thread.threadId, backend: "codex", signal, items, bytes,
      before: request.before, at: request.at }, scope);
    if (page.kind !== "page") throw Error(page.reason);
    return { reply: projectHistoryWindow(request, page, request.before || request.at ? undefined : live), text };
  }
  const sent = (reply: WindowReply) => reply.entries.reduce((n, row) =>
    n + (row.type === "message" ? Buffer.byteLength(row.body ?? "") : 0), 0);
  async function settle(read: ReturnType<typeof begin>, { reply, text }: Awaited<ReturnType<typeof answer>>) {
    const verified = await read.verify(reply);
    const window = new Map<string, string>();
    for (const row of verified.page.entries) {
      if (row.type !== "message") continue;
      // Every delivered piece is the owner's own text at that offset.
      const full = text.get(row.id)!, end = full.length - row.trailingBytes;
      expect(row.text === full.slice(end - row.bytes, end)).toBe(true);
      window.set(row.id + ":" + row.trailingBytes, row.text);
    }
    return { reply, window, bytes: sent(reply), commit() {
      if (!verified.commit()) return false;
      const keys = held.get(read.key) ?? held.set(read.key, new Set()).get(read.key)!;
      for (const row of reply.entries) if (row.type === "message") keys.add(row.key);
      return true;
    } };
  }
  async function open(v: View, before?: string) {
    const read = begin(v, before);
    const result = await settle(read, await answer(read.request));
    expect(result.commit()).toBe(true);
    return result;
  }
  // Follow every earlier page, as an operator scrolling to the start would.
  async function drain(v: View) {
    let page = await open(v), bytes = page.bytes;
    while (page.reply.before) bytes += (page = await open(v, page.reply.before)).bytes;
    return bytes;
  }
  function bounded() {
    const cap = perView ?? 2 * 1024 * 1024;
    const now = cache.pressure();
    expect(now.bytes).toBeLessThanOrEqual(4 * cap);
    expect(now.pieces).toBeLessThanOrEqual(4 * 2048);
    expect(now.pages).toBeLessThanOrEqual(4 * 256);
    expect(now.positions).toBeLessThanOrEqual(4 * 128);
    expect(now.views).toBeLessThanOrEqual(4 * cap / Math.min(piece, cap));
    return now;
  }
  return { cache, rows, thread, grants, grant, id, identity, add, begin, answer, settle, open, drain, bounded, held };
}

async function cycle(views: number, size = piece, perView?: number) {
  const w = world(perView);
  const all = Array.from({ length: views }, (_, i) => view(i));
  for (const v of all) w.add(v, size);
  const passes: number[] = [];
  for (let pass = 0; pass < 2; pass++) {
    let bytes = 0;
    for (const v of all) bytes += (await w.open(v)).bytes;
    passes.push(bytes);
  }
  w.bounded();
  return passes;
}

// Before this rule a fifth thread displaced the first, so cycling through
// five resent every body: 81,920 bytes here, and 131,072 at eight.
it.each([1, 4, 5, 8, 16, 32])("reopens %i unchanged views without a body", async views => {
  expect(await cycle(views)).toEqual([views * piece, 0]);
});

it("holds as many views as the bytes allow and no more", async () => {
  // 64 KiB a view gives 256 KiB in all, or sixteen one-piece views.
  const w = world(4 * piece);
  for (let i = 0; i < 40; i++) {
    w.add(view(i), 8);
    await w.open(view(i));
    expect(w.bounded().views).toBe(Math.min(i + 1, 16));
  }
  // The sixteen most recent survive. The one before them was displaced.
  expect((await w.open(view(24))).bytes).toBe(0);
  expect((await w.open(view(23))).bytes).toBe(8);
  // An unanswered request is charged too, so refusals cannot pile up.
  for (let i = 100; i < 140; i++) w.begin(view(i));
  expect(w.bounded().views).toBe(16);
});

it("makes room when a page lands, not only when a view opens", async () => {
  // Five three-piece views leave one piece free. Opening a sixth fits.
  // Its first page does not, and the oldest view leaves at that commit.
  const w = world(4 * piece);
  for (let i = 0; i < 6; i++) {
    for (let n = 0; n < 3; n++) w.add(view(i), piece);
    const read = w.begin(view(i));
    expect(w.bounded().views).toBe(i + 1);
    const staged = await w.settle(read, await w.answer(read.request));
    expect(staged.commit()).toBe(true);
    expect(w.bounded().views).toBe(Math.min(i + 1, 5));
  }
  expect(w.bounded().bytes).toBe(15 * piece);
});

it("counts saved positions against the same four-view ceiling", async () => {
  // Bytes alone never fill here. Each read of a thread longer than a
  // screen saves one position, up to 128 for a view and 512 in all.
  const w = world();
  for (let i = 0; i < 5; i++) {
    for (let n = 0; n < 9; n++) w.add(view(i, "a", "compact"), 1);
    for (let n = 0; n < 128; n++) await w.open(view(i, "a", "compact"));
    expect(w.bounded()).toMatchObject({ positions: Math.min(i + 1, 4) * 128, views: Math.min(i + 1, 4) });
  }
});

it("drops whole views oldest first once the shared bytes run out", async () => {
  const w = world(16 * piece);
  const full = async (i: number, messages: number) => {
    for (let n = 0; n < messages; n++) w.add(view(i), piece);
    return w.drain(view(i));
  };
  // Eight half-full views fill the allowance exactly. All eight reopen free.
  for (let i = 0; i < 8; i++) expect(await full(i, 8)).toBe(8 * piece);
  expect(w.bounded().bytes).toBe(64 * piece);
  for (let i = 0; i < 8; i++) expect(await w.drain(view(i))).toBe(0);
  // A ninth displaces only the least recently opened one.
  expect(await full(8, 8)).toBe(8 * piece);
  expect(w.bounded()).toMatchObject({ bytes: 64 * piece, views: 8 });
  for (let i = 1; i <= 8; i++) expect(await w.drain(view(i))).toBe(0);
  expect(await w.drain(view(0))).toBe(8 * piece);
  // Four full views are the most that fit, exactly as with four slots.
  const large = world(16 * piece);
  for (let i = 0; i < 5; i++) {
    for (let n = 0; n < 20; n++) large.add(view(i), piece);
    expect(await large.drain(view(i))).toBe(20 * piece);
    expect(large.bounded().bytes).toBe(Math.min(i + 1, 4) * 16 * piece);
  }
});

it("keeps two owners apart and forgets only the one that was revoked", async () => {
  const w = world();
  const all = ["a", "b"].flatMap(owner => Array.from({ length: 4 }, (_, i) => view(i, owner)));
  for (const v of all) w.add(v, piece);
  for (const v of all) expect((await w.open(v)).bytes).toBe(piece);
  for (const v of all) expect((await w.open(v)).bytes).toBe(0);
  const late = w.begin(all[0]!);
  const staged = await w.settle(late, await w.answer(late.request));
  w.cache.retire(scope => scope.owner === "a");
  expect(staged.commit()).toBe(false);
  expect(w.cache.pressure()).toMatchObject({ bytes: 4 * piece, views: 4 });
  for (const v of all) {
    const read = w.begin(v);
    expect(read.request.known === undefined).toBe(v.owner === "a");
    expect(read.request.coverage === undefined).toBe(v.owner === "a");
    expect((await w.settle(read, await w.answer(read.request))).bytes).toBe(v.owner === "a" ? piece : 0);
  }
});

type Step =
  | { kind: "open"; view: number }
  | { kind: "append" | "edit" | "rewind"; view: number; size: number }
  | { kind: "retire" | "regrant" | "interrupt"; owner: number }
  | { kind: "clear" };
const owners = ["a", "b"];
const sizes = fc.constantFrom(8, 4096, piece, 40000);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 12, arbitrary: fc.record({ kind: fc.constant("open" as const), view: fc.nat(11) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("append" as const, "edit" as const, "rewind" as const),
    view: fc.nat(11), size: sizes }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("retire" as const, "regrant" as const, "interrupt" as const),
    owner: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "clear" as const }) },
);
const pick = (i: number) => view(i % 6, owners[Math.floor(i / 6) % 2], i % 3 ? "wide" : "compact");

// The reference is the four-slot rule this replaced. Whatever it would
// still hold must reopen for no more than the pieces that changed. While
// everything opened so far fits the shared bytes, that holds for every
// view. The oracle never asks the store what it kept.
async function replay(steps: readonly Step[], perView = 8 * piece) {
  const w = world(perView);
  const floor = Math.min(piece, perView);
  let recent: string[] = [], overflowed = false, reused = 0;
  const windows = new Map<string, Map<string, string>>();
  const charge = new Map<string, Set<string>>();
  const forget = (gone: (key: string) => boolean) => {
    recent = recent.filter(key => !gone(key));
    for (const key of [...windows.keys()]) if (gone(key)) windows.delete(key);
    for (const key of [...charge.keys()]) if (gone(key)) charge.delete(key);
    for (const key of [...w.held.keys()]) if (gone(key)) w.held.delete(key);
  };
  for (const item of steps) {
    if (item.kind === "open") {
      const v = pick(item.view), key = w.id(v);
      const before = windows.get(key);
      const kept = recent.slice(-4).includes(key) || !overflowed;
      const result = await w.open(v);
      if (before && kept) {
        let changed = 0;
        for (const [slot, text] of result.window) if (before.get(slot) !== text) changed += text.length;
        expect(result.bytes).toBeLessThanOrEqual(changed);
        if (!changed) reused++;
      }
      recent = [...recent.filter(other => other !== key), key];
      windows.set(key, result.window);
      const seen = charge.get(key) ?? charge.set(key, new Set()).get(key)!;
      for (const [slot, text] of result.window) seen.add(slot + text);
      // An upper bound on what each view can hold, taken from the replay.
      let total = 0;
      for (const set of charge.values()) {
        let bytes = 0;
        for (const entry of set) bytes += entry.length;
        total += Math.max(Math.min(bytes, perView), floor);
      }
      overflowed ||= total > 4 * perView;
    } else if (item.kind === "clear") {
      w.cache.clear();
      forget(() => true);
      overflowed = false;
      expect(w.cache.pressure()).toEqual({ bytes: 0, pieces: 0, pages: 0, positions: 0, views: 0 });
    } else if ("owner" in item) {
      const owner = owners[item.owner]!;
      if (item.kind === "interrupt") w.cache.interrupt(owner);
      else {
        // A changed grant reaches the store the way both clients send it.
        if (item.kind === "regrant") w.grants.set(owner, w.grant(owner) + 1);
        w.cache.retire(scope => scope.owner === owner);
        forget(key => JSON.parse(key)[0] === owner);
      }
    } else {
      const v = pick(item.view), list = w.rows(w.thread(v));
      if (item.kind === "append") w.add(v, item.size);
      else if (item.kind === "rewind") list.pop();
      else if (list.length) {
        const row = list[list.length - 1]!;
        if (row.type === "message") list[list.length - 1] = { ...row, text: "!" + row.text.slice(1) };
      }
    }
    w.bounded();
  }
  return reused;
}

// Five threads read in turn, then again. The four-slot rule resent all five.
it("reuses a fifth view that four slots displaced", async () => {
  const steps: Step[] = [0, 1, 2, 4, 5].map(i => ({ kind: "append", view: i, size: piece }));
  for (let pass = 0; pass < 2; pass++) for (const i of [0, 1, 2, 4, 5]) steps.push({ kind: "open", view: i });
  expect(await replay(steps)).toBe(5);
});

it("never reuses less than four slots did, within the same bytes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 12, maxLength: 48, size: "max" }),
    fc.constantFrom(8 * piece, 2 * 1024 * 1024), async (steps, perView) => { await replay(steps, perView); }),
  { numRuns: dstRunCount(5) });
});

type Fault = { kind: "retire" | "regrant" | "interrupt"; owner: number } | { kind: "clear" } | { kind: "again"; read: number };
const fault: fc.Arbitrary<Fault> = fc.oneof(
  fc.record({ kind: fc.constantFrom("retire" as const, "regrant" as const, "interrupt" as const), owner: fc.nat(1) }),
  fc.constant({ kind: "clear" as const }),
  fc.record({ kind: fc.constant("again" as const), read: fc.nat(9) }),
);

// Every read pauses before the owner answers and again before it commits.
// Revocation, a new grant, a stream reset, a clear and a newer selection
// land anywhere in between, and other views' commits can displace it.
async function race(scheduler: fc.Scheduler, views: number[], faults: Fault[], warm: boolean) {
  const w = world(2 * piece);
  const distinct = [...new Set(views)];
  for (const i of distinct) {
    w.add(pick(i), piece);
    if (warm) await w.open(pick(i));
  }
  let clock = 0, pending = views.length + faults.length;
  const fences: { at: number; hits: (v: View, key: string) => boolean }[] = [];
  const outcomes: boolean[] = [];
  const failures: unknown[] = [];
  const finish = (task: Promise<unknown>) => void task.catch(error => failures.push(error)).finally(() => { pending--; });
  for (const i of views) {
    const v = pick(i), read = w.begin(v), started = ++clock;
    fences.push({ at: started, hits: (_, key) => key === read.key });
    finish(scheduler.schedule(Promise.resolve(), "answer " + i)
      .then(() => w.answer(read.request))
      .then(async reply => {
        const staged = await w.settle(read, reply).catch(() => undefined);
        await scheduler.schedule(Promise.resolve(), "commit " + i);
        const fenced = fences.some(fence => fence.at > started && fence.hits(v, read.key));
        const committed = staged?.commit() ?? false;
        // A fenced read never installs. With four views or fewer nothing
        // is displaced, so every other read must install.
        if (fenced) expect(committed).toBe(false);
        else if (distinct.length <= 4) expect(committed).toBe(true);
        outcomes.push(committed);
        w.bounded();
      }));
  }
  for (const item of faults) {
    finish(scheduler.schedule(Promise.resolve(), item.kind).then(() => {
      const at = ++clock;
      if (item.kind === "clear") {
        w.cache.clear();
        w.held.clear();
        fences.push({ at, hits: () => true });
      } else if (item.kind === "again") {
        const v = pick(views[item.read % views.length]!);
        const key = w.begin(v).key;
        fences.push({ at, hits: (_, other) => other === key });
      } else {
        const owner = owners[item.owner]!;
        fences.push({ at, hits: v => v.owner === owner });
        if (item.kind === "interrupt") return w.cache.interrupt(owner);
        const before = w.grant(owner);
        if (item.kind === "regrant") w.grants.set(owner, before + 1);
        w.cache.retire(scope => scope.owner === owner);
        for (const key of [...w.held.keys()]) if (JSON.parse(key)[0] === owner) w.held.delete(key);
      }
      w.bounded();
    }));
  }
  await drainSchedulerUntil(scheduler, () => pending === 0, 20000);
  if (failures.length) throw failures[0];
  // Whatever happened, each thread still opens to the owner's text, and
  // the four most recently opened reopen without a body.
  for (const i of distinct) await w.open(pick(i));
  for (const i of distinct.slice(-4)) expect((await w.open(pick(i))).bytes).toBe(0);
  w.bounded();
  return outcomes;
}

it("fences a read that lost its view or its grant while it was in flight", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.nat(11), { minLength: 2, maxLength: 10 }),
    fc.array(fault, { maxLength: 4 }), fc.boolean(), async (scheduler, views, faults, warm) => {
      await race(scheduler, views, faults, warm);
    }), { numRuns: dstRunCount(6) });
});

// Default limits, so the totals are the shipped ones. Each view holds
// 1 MiB after its earlier pages are read. Eight fit in 8 MiB.
measure("reports reuse under the shipped 8 MiB allowance", async () => {
  const w = world();
  const report: Record<string, unknown>[] = [];
  for (let i = 0; i < 9; i++) for (let n = 0; n < 64; n++) w.add(view(i), piece);
  for (const views of [8, 9]) {
    for (const pass of ["first", "second"]) {
      let sent = 0;
      for (let i = 0; i < views; i++) sent += await w.drain(view(i));
      report.push({ opened: views, pass, sent, ...w.bounded() });
    }
  }
  console.log(JSON.stringify(report));
  // The ninth megabyte displaces one view. Cycling in order through one
  // view more than fits then misses every time, as five did with four slots.
  expect(report.map(row => row.sent)).toEqual([8 << 20, 0, 1 << 20, 9 << 20]);
});
