import fc from "fast-check";
import { expect, it } from "vitest";
import { ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import { fillHistoryScreen } from "@pwragent/federation/pwf3-client/history-screen";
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
  function begin(v: View, before?: string, focus?: ReturnType<ViewerHistory["focus"]>) {
    const granted = grant(v.owner);
    const key = id(v);
    const pending = cache.prepare(identity(v), { threadId: thread(v), backend: "codex" }, v.screen, before,
      () => grant(v.owner) === granted, focus);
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
    return { reply, window, page: verified.page, bytes: sent(reply), commit() {
      if (!verified.commit()) return false;
      // An accepted page never displaces the selection that carried it.
      expect(read.current()).toBe(true);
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
  // The newest screen as both clients read it: the head, then the piece
  // before a short tail, then one more look at the selection.
  async function screen(v: View, pause: (step: string) => Promise<unknown> = async () => {}, last = () => {}) {
    const read = begin(v);
    const expired = () => new Error("expired");
    await pause("answer");
    const head = await settle(read, await answer(read.request)).catch(() => { throw expired(); });
    await pause("commit");
    if (!head.commit()) throw expired();
    const page = await fillHistoryScreen(head.page, v.screen, async handle => {
      const part = begin(v, handle);
      await pause("earlier");
      const next = await settle(part, await answer(part.request)).catch(() => { throw expired(); });
      if (!next.commit()) throw expired();
      return next.page;
    });
    last();
    if (!read.current()) throw expired();
    return { read, page };
  }
  // Follow every earlier page, as an operator scrolling to the start would.
  async function drain(v: View, head?: (bytes: number) => void) {
    let page = await open(v), bytes = page.bytes;
    head?.(bytes);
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
  // One saved message, checked again on its own. A piece of a longer
  // message has no address of its own and is skipped.
  const point = (v: View, keys: readonly string[]) => {
    for (const key of keys) {
      const focus = cache.focus(identity(v), { threadId: thread(v), backend: "codex" }, v.screen, key);
      if (focus) return begin(v, undefined, focus);
    }
  };
  return { cache, rows, thread, grants, grant, id, identity, add, begin, point, answer, settle, open, screen, drain, bounded, held };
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

it("opens and reopens unrelated threads without recounting the store", async () => {
  const w = world();
  let recounts = 0;
  const count = w.cache.pressure.bind(w.cache);
  w.cache.pressure = () => { recounts++; return count(); };
  for (let i = 0; i < 16; i++) w.add(view(i), 32);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 16; i++) expect((await w.open(view(i))).bytes).toBe(pass ? 0 : 32);
  }
  expect(recounts).toBe(0);
  expect(count()).toMatchObject({ views: 16, bytes: 512 });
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

it("reclaims old handle hints without losing first screens", async () => {
  // Bytes alone never fill here. Each read that leaves text above its
  // screen saves one position, up to 128 for a view and 512 in all. A
  // message one byte past a piece does that with a single entry.
  const w = world();
  for (let i = 0; i < 5; i++) {
    w.add(view(i, "a", "compact"), piece + 1);
    for (let n = 0; n < 128; n++) await w.open(view(i, "a", "compact"));
    expect(w.bounded()).toMatchObject({ positions: Math.min(i + 1, 4) * 128, views: i + 1 });
  }
  for (let i = 0; i < 5; i++) expect((await w.open(view(i, "a", "compact"))).bytes).toBe(0);
});

it("revalidates a short last piece and its preceding text under gap pressure", async () => {
  const w = world(8 * piece);
  for (let i = 0; i < 9; i++) {
    const v = view(i);
    w.add(v, 4 * piece + 1);
    await w.drain(v);
  }
  for (let i = 0; i < 9; i++) {
    const screen = await w.screen(view(i));
    expect(screen.page.entries.map(row => row.type === "message" && row.kept)).toEqual([piece, 1]);
  }
  w.bounded();
});

it("keeps all nine first screens when earlier pages exceed the shared budget", async () => {
  const w = world(16 * piece);
  const full = async (i: number, messages: number) => {
    for (let n = 0; n < messages; n++) w.add(view(i), piece);
    return w.drain(view(i));
  };
  // Eight half-full views fill the allowance exactly. All eight reopen free.
  for (let i = 0; i < 8; i++) expect(await full(i, 8)).toBe(8 * piece);
  expect(w.bounded().bytes).toBe(64 * piece);
  for (let i = 0; i < 8; i++) expect(await w.drain(view(i))).toBe(0);
  // A ninth puts us one view over the byte allowance. Walking the same
  // views again must not turn that deficit into nine complete downloads.
  expect(await full(8, 8)).toBe(8 * piece);
  expect(w.bounded()).toMatchObject({ bytes: 64 * piece, views: 9 });
  for (let pass = 0; pass < 2; pass++) {
    let resent = 0;
    for (let i = 0; i < 9; i++) {
      resent += await w.drain(view(i), bytes => expect(bytes).toBe(0));
      w.bounded();
    }
    expect(resent).toBeLessThanOrEqual(18 * piece);
  }
});

it("bounds five oversized views to the same four full views", async () => {
  const large = world(16 * piece);
  for (let i = 0; i < 5; i++) {
    for (let n = 0; n < 20; n++) large.add(view(i), piece);
    expect(await large.drain(view(i))).toBe(20 * piece);
    expect(large.bounded().bytes).toBe(Math.min(i + 1, 4) * 16 * piece);
  }
});

it("never displaces a thread with its own page", async () => {
  // Five threads fill all but one piece. A sixth is requested, the five
  // refresh while it is in flight, and its three pieces then arrive. The
  // sixth was opened least recently, and it is the one being read.
  const w = world(4 * piece);
  for (let i = 0; i <= 5; i++) for (let n = 0; n < 3; n++) w.add(view(i), piece);
  for (let i = 1; i <= 5; i++) await w.open(view(i));
  const read = w.begin(view(0));
  for (let i = 1; i <= 5; i++) w.begin(view(i));
  const staged = await w.settle(read, await w.answer(read.request));
  expect(staged.commit()).toBe(true);
  expect(w.bounded()).toMatchObject({ bytes: 15 * piece, views: 5 });
  expect((await w.open(view(0))).bytes).toBe(0);
  // The same on a first screen that needs the piece before a short tail.
  const long = world(4 * piece);
  for (let i = 1; i <= 5; i++) {
    for (let n = 0; n < 3; n++) long.add(view(i), piece);
    await long.open(view(i));
  }
  long.add(view(0), 2 * piece + 1);
  const shown = await long.screen(view(0), async step => {
    if (step === "answer") for (let i = 1; i <= 5; i++) long.begin(view(i));
  });
  expect(shown.page.entries.map(row => row.type === "message" && row.bytes)).toEqual([piece, 1]);
  long.bounded();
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
  | { kind: "open" | "earlier" | "point"; view: number }
  | { kind: "append" | "edit" | "rewind"; view: number; size: number }
  | { kind: "retire" | "regrant" | "interrupt"; owner: number }
  | { kind: "clear" };
const owners = ["a", "b"];
const sizes = fc.constantFrom(8, 4096, piece, piece, 40000, 40000);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 12, arbitrary: fc.record({ kind: fc.constant("open" as const), view: fc.nat(11) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constantFrom("earlier" as const, "point" as const), view: fc.nat(11) }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constantFrom("append" as const, "append" as const, "append" as const,
    "edit" as const, "rewind" as const), view: fc.nat(11), size: sizes }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("retire" as const, "regrant" as const, "interrupt" as const),
    owner: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "clear" as const }) },
);
const place = (i: number) => view(i % 6, owners[Math.floor(i / 6) % 2], i % 3 ? "wide" : "compact");

// The reference is the four-slot rule this replaced. Whatever it would
// still hold must reopen for no more than the pieces that changed. While
// everything opened so far fits the shared bytes, that holds for every
// view. The oracle never asks the store what it kept.
async function replay(steps: readonly Step[], perView = 6 * piece) {
  const w = world(perView);
  // A view never trims its own newest screen: six pieces wide, two compact.
  const pick = (i: number): View => perView < 6 * piece ? { ...place(i), screen: "compact" } : place(i);
  const floor = Math.min(piece, perView);
  let recent: string[] = [], overflowed = false, reused = 0;
  const windows = new Map<string, Map<string, string>>();
  const charge = new Map<string, Set<string>>();
  const heads = new Map<string, { before?: string; keys: string[]; version: number }>();
  const versions = new Map<string, number>();
  const pages = new Map<string, string>();
  const version = (v: View) => versions.get(w.thread(v)) ?? 0;
  const weigh = (set: Iterable<string>) => {
    let bytes = 0;
    for (const entry of set) bytes += entry.length;
    return bytes;
  };
  // An upper bound on what each view can hold, taken from the replay. Every
  // page counts, whichever read brought it.
  const keep = (key: string, window: Map<string, string>) => {
    const seen = charge.get(key) ?? charge.set(key, new Set()).get(key)!;
    for (const [slot, text] of window) seen.add(slot + text);
    let total = 0;
    for (const set of charge.values()) total += Math.max(Math.min(weigh(set), perView), floor);
    overflowed ||= total > 4 * perView;
  };
  // Whether the reference still holds a view as it is read again. One it
  // displaced starts over with nothing, so what was read before no longer
  // counts. Its four slots are kept as they were, so a view that left them
  // does not return when the views that displaced it are revoked. A view that
  // passed its own allowance trimmed itself, under either rule.
  const touch = (key: string) => {
    const kept = recent.includes(key) || !overflowed;
    if (!kept) windows.delete(key);
    recent = [...recent.filter(other => other !== key), key].slice(-4);
    return kept && weigh(charge.get(key) ?? []) <= perView;
  };
  const forget = (gone: (key: string) => boolean) => {
    recent = recent.filter(key => !gone(key));
    for (const key of [...heads.keys()]) if (gone(key)) heads.delete(key);
    for (const key of [...windows.keys()]) if (gone(key)) windows.delete(key);
    for (const key of [...charge.keys()]) if (gone(key)) charge.delete(key);
    for (const key of [...w.held.keys()]) if (gone(key)) w.held.delete(key);
  };
  for (const item of steps) {
    if (item.kind === "open") {
      const v = pick(item.view), key = w.id(v);
      const kept = touch(key), before = windows.get(key);
      const result = await w.open(v);
      if (before && kept) {
        let changed = 0;
        for (const [slot, text] of result.window) if (before.get(slot) !== text) changed += text.length;
        expect(result.bytes).toBeLessThanOrEqual(changed);
        if (!changed) reused++;
      }
      windows.set(key, result.window);
      heads.set(key, { before: result.reply.before, version: version(v),
        keys: result.reply.entries.flatMap(row => row.type === "message" ? [row.key] : []) });
      keep(key, result.window);
    } else if (item.kind === "earlier" || item.kind === "point") {
      // An explicit gap or one saved message, from the last head read.
      const v = pick(item.view), key = w.id(v), head = heads.get(key);
      if (!head) continue;
      const same = head.version === version(v);
      const read = item.kind === "earlier" ? head.before && w.begin(v, head.before) : w.point(v, head.keys);
      if (!read) continue;
      const kept = touch(key);
      const reply = await w.answer(read.request).catch(() => undefined);
      // Only a thread that changed since its head was read may refuse.
      if (!reply) {
        expect(same).toBe(false);
        continue;
      }
      const result = await w.settle(read, reply);
      expect(result.commit()).toBe(true);
      const place = item.kind + head.before + "@" + head.version;
      // A held message checks for nothing. So does a gap read twice, while
      // the view kept everything it was sent.
      if (same && item.kind === "point") expect(result.bytes).toBe(0);
      if (same && kept && pages.get(key) === place) expect(result.bytes).toBe(0);
      pages.set(key, place);
      keep(key, result.window);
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
      versions.set(w.thread(v), version(v) + 1);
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

// Eight one-piece views fill the small allowance exactly. The earlier page of
// the long thread then passes it, so the oldest view leaves and is sent again.
// The reference once missed that, because it only added up after a head read.
it("counts an earlier page toward the shared bytes", async () => {
  const steps: Step[] = [{ kind: "append", view: 7, size: 40000 }, { kind: "append", view: 0, size: 8 }];
  for (const i of [0, 7, 3, 8, 1, 2, 4, 5]) steps.push({ kind: "open", view: i });
  steps.push({ kind: "earlier", view: 7 }, { kind: "append", view: 0, size: 8 }, { kind: "open", view: 0 });
  expect(await replay(steps, 2 * piece)).toBe(0);
});

// The long thread is read while a ninth view displaces it. Its earlier page
// then comes back alone, so its newest screen is sent again in both rules.
it("expects nothing of a view the reference displaced", async () => {
  const steps: Step[] = [{ kind: "append", view: 7, size: 40000 }];
  for (const i of [7, 0, 9, 3, 8, 1, 2, 4, 5]) steps.push({ kind: "open", view: i });
  steps.push({ kind: "earlier", view: 7 }, { kind: "open", view: 7 }, { kind: "earlier", view: 7 }, { kind: "open", view: 7 });
  expect(await replay(steps, 2 * piece)).toBe(1);
});

// The first view leaves when the ninth opens. Revoking the other owner's
// views afterwards does not bring it back.
it("expects nothing of a displaced view after the others were revoked", async () => {
  const steps: Step[] = [{ kind: "append", view: 7, size: 8 }];
  for (const i of [7, 4, 5, 1, 0, 3, 8, 6, 2]) steps.push({ kind: "open", view: i });
  steps.push({ kind: "retire", owner: 0 }, { kind: "open", view: 0 }, { kind: "open", view: 7 }, { kind: "open", view: 7 });
  expect(await replay(steps, 2 * piece)).toBe(1);
});

// Two pieces is all the small allowance gives one view. The earlier page
// takes it past that, so the view trims itself as it always did.
it("expects nothing of a view that passed its own allowance", async () => {
  const steps: Step[] = [piece, piece, 8].map(size => ({ kind: "append", view: 0, size }));
  steps.push({ kind: "open", view: 0 }, { kind: "earlier", view: 0 }, { kind: "open", view: 0 });
  expect(await replay(steps, 2 * piece)).toBe(0);
  expect(await replay(steps)).toBe(1);
});

it("never reuses less than four slots did, within the same bytes", async () => {
  // The small allowance is eight pieces, so five two-piece phone screens
  // already pass it and the four-slot reference takes over.
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 12, maxLength: 64, size: "max" }),
    fc.constantFrom(2 * piece, 6 * piece, 2 * 1024 * 1024), async (steps, perView) => { await replay(steps, perView); }),
  { numRuns: dstRunCount(5) });
});

type Fault = { kind: "retire" | "regrant" | "interrupt"; owner: number } | { kind: "clear" } | { kind: "again"; read: number };
const fault: fc.Arbitrary<Fault> = fc.oneof(
  fc.record({ kind: fc.constantFrom("retire" as const, "regrant" as const, "interrupt" as const), owner: fc.nat(1) }),
  fc.constant({ kind: "clear" as const }),
  fc.record({ kind: fc.constant("again" as const), read: fc.nat(9) }),
);

// Every read is the whole client sequence. It pauses before the owner
// answers, before it commits and before the piece ahead of a short tail.
// Revocation, a new grant, a stream reset, a clear and a newer selection
// land anywhere in between, and other views' commits can displace it.
async function race(scheduler: fc.Scheduler, views: number[], faults: Fault[], warm: boolean) {
  const cap = 2 * piece;
  const w = world(cap);
  const distinct = [...new Set(views)];
  let charged = 0;
  for (const i of distinct) {
    // Some threads end one byte past a piece and need the second read.
    const size = i % 4 === 1 ? piece + 1 : piece;
    w.add(place(i), size);
    charged += Math.max(size, piece);
    if (warm) await w.screen(place(i));
  }
  let clock = 0, pending = views.length + faults.length;
  const fences: { at: number; hits: (v: View, key: string) => boolean }[] = [];
  const failures: unknown[] = [];
  const finish = (task: Promise<unknown>) => void task.catch(error => failures.push(error)).finally(() => { pending--; });
  for (const i of views) {
    const v = place(i), key = w.id(v), started = ++clock;
    let ended = 0;
    const read = w.screen(v, step => scheduler.schedule(Promise.resolve(), step + " " + i), () => { ended = clock; });
    fences.push({ at: started, hits: (_, other) => other === key });
    finish(read.then(() => true, error => {
      if (!(error instanceof Error) || error.message !== "expired") throw error;
      return false;
    }).then(shown => {
      const since = fences.filter(fence => fence.at > started && fence.hits(v, key));
      // A fenced read never reaches the screen. While every thread fits
      // the shared bytes, nothing else may stop one.
      if (shown) expect(since.filter(fence => fence.at <= ended)).toEqual([]);
      else if (charged <= 4 * cap) expect(since.length).toBeGreaterThan(0);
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
        const v = place(views[item.read % views.length]!);
        const key = w.begin(v).key;
        fences.push({ at, hits: (_, other) => other === key });
      } else {
        const owner = owners[item.owner]!;
        fences.push({ at, hits: v => v.owner === owner });
        if (item.kind === "interrupt") return w.cache.interrupt(owner);
        if (item.kind === "regrant") w.grants.set(owner, w.grant(owner) + 1);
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
  for (const i of distinct) await w.screen(place(i));
  for (const i of distinct.slice(-4)) expect((await w.open(place(i))).bytes).toBe(0);
  w.bounded();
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
  expect(report.slice(0, 3).map(row => row.sent)).toEqual([8 << 20, 0, 1 << 20]);
  // Budget three times the 1 MiB deficit for a full sequential scan.
  expect(report[3]!.sent).toBeLessThanOrEqual(3 << 20);
});
