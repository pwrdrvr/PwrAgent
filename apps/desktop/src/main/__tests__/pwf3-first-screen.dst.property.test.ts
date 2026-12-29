import fc from "fast-check";
import { expect, it } from "vitest";
import { ViewerHistory, type VerifiedWindow } from "@pwragent/federation/pwf3-client/history";
import { fillHistoryScreen } from "@pwragent/federation/pwf3-client/history-screen";
import { OwnerHistoryTail, replayTail } from "@pwragent/owner-core/history-tail";
import { OwnerTailIndex } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { historyPieceSize as piece, windowBounds, type WindowRequest } from "@pwragent/shared/contracts/pwf3-history-window";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// The shipping owner index, projection and viewer store, without a link.
// The rows themselves are the oracle. Nothing here reads a piece boundary
// from the code under test.
type Screen = WindowRequest["screen"];
const thread = { threadId: "t", backend: "codex" } as const;
const answer = (text: string, id = "answer"): AppServerThreadEntry =>
  ({ type: "message", role: "assistant", id, text, turn: { id: "turn", status: "in_progress" } });
const prompt: AppServerThreadEntry = { type: "message", role: "user", id: "prompt", text: "question", turn: { id: "turn" } };

function bench(screen: Screen, rows: AppServerThreadEntry[], gate: () => Promise<void> = async () => {}) {
  const state = { revision: 0, granted: true, providerReads: 0, requests: 0, sent: 0, answeredAfterRevoke: false };
  const windows = new OwnerTailIndex(new OwnerHistoryTail({ async readHistoryTail(request) {
    state.providerReads++;
    await gate();
    return replayTail(request, rows);
  } }));
  const cache = new ViewerHistory();
  const session = new AbortController().signal;
  const scope = { session, current: () => state.granted
    ? { subject: "viewer", generation: "route", projection: "text" as const, revision: String(state.revision) } : undefined };
  const { items, bytes } = windowBounds(screen);
  async function open(before?: string): Promise<VerifiedWindow> {
    const pending = cache.prepare({ profile: "p", viewer: "v", owner: "o", grants: "3" }, thread, screen, before, () => true);
    state.requests++;
    const page = await windows.open({ ...thread, items, bytes, before, signal: new AbortController().signal }, scope);
    if (!state.granted) state.answeredAfterRevoke = true;
    if (page.kind !== "page") {
      throw Object.assign(new Error(page.reason), { code: page.reason === "denied" ? E.ERR_SCOPE_DENIED : E.ERR_CURSOR_EXPIRED });
    }
    const reply = projectHistoryWindow(pending.request, page, before ? undefined : { snapshot: { epoch: 1n, seq: 1n } });
    for (const item of reply.entries) if (item.type === "message") state.sent += Buffer.byteLength(item.body ?? "");
    const verified = await pending.verify(reply);
    if (!verified.commit()) throw Object.assign(new Error("stale"), { code: E.ERR_CURSOR_EXPIRED });
    return verified.page;
  }
  return { state, windows, open, first: async () => fillHistoryScreen(await open(), open) };
}

const utf8 = (text: string) => Buffer.byteLength(text);
const shown = (page: VerifiedWindow, id = "answer") =>
  page.entries.flatMap(item => item.type === "message" && item.id === id ? [item] : []);

// What a first screen promises, stated against the full text alone.
function checkScreen(page: VerifiedWindow, screen: Screen, text: string) {
  const parts = shown(page);
  const body = parts.map(item => item.text).join("");
  const size = utf8(body);
  // The newest bytes, with no gap inside the message.
  expect(Buffer.from(text).subarray(utf8(text) - size).equals(Buffer.from(body))).toBe(true);
  // All of it, or one whole piece. A split character can cost three bytes.
  if (size < utf8(text)) expect(size).toBeGreaterThanOrEqual(piece - 3);
  // Only the tail keeps the provider's item. Every piece has its own key.
  expect(parts.map(item => item.trailingBytes === 0)).toEqual(parts.map((_, i) => i === parts.length - 1));
  expect(new Set(parts.map(item => item.key)).size).toBe(parts.length);
  expect(parts.every(item => item.bytes <= piece)).toBe(true);
  const bounds = windowBounds(screen);
  const total = page.entries.reduce((sum, item) => sum + (item.type === "message" ? item.bytes : 0), 0);
  expect(total).toBeLessThanOrEqual(bounds.bytes);
  expect(page.entries.length).toBeLessThanOrEqual(bounds.items);
  return size;
}

// Follow the owner's own handles to the start. Every byte arrives once.
async function replay(open: (before?: string) => Promise<VerifiedWindow>, first: VerifiedWindow, rows: AppServerThreadEntry[]) {
  const pages = [first];
  while (pages[0]!.before) {
    pages.unshift(await open(pages[0]!.before));
    if (pages.length > 64) throw new Error("history made no progress");
  }
  const texts = new Map<string, string>();
  for (const item of pages.flatMap(page => page.entries)) {
    if (item.type === "message") texts.set(item.id, (texts.get(item.id) ?? "") + item.text);
  }
  expect([...texts]).toEqual(rows.map(row => [row.id, row.type === "message" ? row.text : ""]));
}

const edges = [1, 2, 3].flatMap(n => [n * piece - 1, n * piece, n * piece + 1]);
it.each(edges.flatMap(length => (["compact", "wide"] as const).map(screen => [length, screen] as const)))(
  "shows a whole piece of a newest message of %i ASCII bytes on a %s screen", async (length, screen) => {
    const text = "a".repeat(length - 1) + "Z";
    const rows = [prompt, answer(text)];
    const { first, open, state } = bench(screen, rows);
    const page = await first();
    const size = checkScreen(page, screen, text);
    // One byte past a boundary is the case that used to show a single letter.
    expect(size).toBe(length <= piece ? length : length % piece === 0 ? piece : piece + length % piece);
    expect(state.requests).toBe(length <= piece || length % piece === 0 ? 1 : 2);
    // A cold screen sends exactly what it shows, the prompt included.
    expect(state.sent).toBe(page.entries.reduce((sum, item) => sum + (item.type === "message" ? item.bytes : 0), 0));
    if (length <= piece) expect(page.entries.map(item => item.id)).toEqual(["prompt", "answer"]);
    await replay(open, page, rows);
  });

// A boundary can fall inside a character, and a block of wide text ends
// in a short piece of its own.
it.each([
  ["a two-byte character on the seam", "a".repeat(piece - 1) + "é" + "Z"],
  ["a three-byte character on the seam", "a".repeat(piece - 1) + "中" + "Z"],
  ["a surrogate pair across the seam", "a".repeat(piece - 1) + "💬" + "Z"],
  ["a short piece before a short tail", "a".repeat(piece - 1) + "é" + "Z".repeat(piece) + "!"],
  ["wide text ending one unit past a block", "中".repeat(piece) + "Z"],
  ["pairs ending one unit past a block", "💬".repeat(piece / 2) + "Z"],
])("shows a whole piece with %s", async (_, text) => {
  for (const screen of ["compact", "wide"] as const) {
    const rows = [prompt, answer(text)];
    const { first, open, state } = bench(screen, rows);
    const page = await first();
    checkScreen(page, screen, text);
    expect(state.requests).toBeLessThanOrEqual(3);
    await replay(open, page, rows);
  }
});

const glyph = fc.constantFrom("a", "é", "中", "💬");
// ASCII up to the first boundary, any character across it, then text of
// one width that ends within two units of a later boundary.
const edgeText = fc.record({
  lead: fc.integer({ min: -2, max: 1 }), seam: glyph, fill: glyph,
  pieces: fc.integer({ min: 1, max: 3 }), delta: fc.integer({ min: -2, max: 2 }),
}).map(({ lead, seam, fill, pieces, delta }) => {
  const start = "a".repeat(piece + lead) + seam;
  const rest = Math.max(0, pieces * piece + delta - start.length);
  return start + fill.repeat(Math.floor(rest / fill.length)) + "Z".repeat(rest % fill.length);
});

it("agrees with the full text at every boundary, width and screen", async () => {
  await fc.assert(fc.asyncProperty(edgeText, fc.constantFrom<Screen>("compact", "wide"), fc.boolean(), async (text, screen, asked) => {
    const rows = asked ? [prompt, answer(text)] : [answer(text)];
    const { first, open, state } = bench(screen, rows);
    const page = await first();
    checkScreen(page, screen, text);
    expect(state.requests).toBeLessThanOrEqual(3);
    await replay(open, page, rows);
  }), { numRuns: dstRunCount(12) });
});

// Model: the byte ranges of the answer that this viewer already holds. A
// read may send only the bytes on its screen outside those ranges.
type Step = { kind: "append"; text: string } | { kind: "rewind"; keep: number };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("append" as const),
    text: fc.tuple(glyph, fc.constantFrom(1, 2, 700, piece - 1, piece, piece + 1)).map(([g, n]) => g.repeat(n)) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("rewind" as const), keep: fc.integer({ min: 0, max: 2 * piece }) }) });

it("sends each byte of a growing message once, and keeps its screen whole", async () => {
  await fc.assert(fc.asyncProperty(edgeText, fc.constantFrom<Screen>("compact", "wide"),
    fc.array(step, { minLength: 2, maxLength: 6 }), async (start, screen, steps) => {
      let text = start;
      const rows = [prompt, answer(text)];
      const { first, state } = bench(screen, rows);
      let held: [number, number][] = [];
      let exact = true, asked = false;
      async function read() {
        const sent = state.sent;
        const page = await first();
        const size = checkScreen(page, screen, text);
        const end = utf8(text), from = end - size;
        const overlap = held.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, end) - Math.max(a, from)), 0);
        let expected = size - overlap;
        if (!asked && page.entries.some(item => item.id === "prompt")) {
          asked = true;
          expected += utf8("question");
        }
        // Never more than the model lacks. A piece from before a rewind can
        // still verify at the same place, so only then may it be less.
        if (exact) expect(state.sent - sent).toBe(expected);
        else expect(state.sent - sent).toBeLessThanOrEqual(expected);
        // The screen is one range. Keep the model's ranges disjoint.
        held = [...held.flatMap(([a, b]): [number, number][] => b <= from ? [[a, b]] : a < from ? [[a, from]] : []), [from, end]];
      }
      await read();
      for (const next of steps) {
        if (next.kind === "append") text += next.text;
        else {
          // A new cut of the same item, on a character boundary.
          text = Array.from(text).slice(0, next.keep).join("") + "edited";
          state.revision++;
          held = [];
          exact = asked = false;
          expect(text.isWellFormed()).toBe(true);
        }
        rows[1] = answer(text);
        await read();
      }
      // An unchanged reopen sends nothing.
      const sent = state.sent;
      await first();
      expect(state.sent).toBe(sent);
    }), { numRuns: dstRunCount(10) });
});

// Found by the model above at 400 runs. The tail of the first cut is one
// byte at the same place as the tail of the regrown message, and it is a
// true prefix of it. Reusing that byte is correct, so the model allows it.
it("reuses a verified byte that survives a rewind at the same place", async () => {
  const rows = [answer("a".repeat(piece + 1))];
  const { first, state } = bench("compact", rows);
  await first();
  state.revision++;
  rows[0] = answer("edited");
  await first();
  const text = "edited" + "a".repeat(piece);
  rows[0] = answer(text);
  const sent = state.sent;
  const page = await first();
  checkScreen(page, "compact", text);
  expect(shown(page).map(item => [item.bytes, item.kept ?? 0])).toEqual([[piece, 6], [6, 1]]);
  expect(state.sent - sent).toBe(piece - 6 + 5);
});

// One read of a first screen against one change at the owner, in every
// order of the provider's answers and the change.
it("never joins pieces of two cuts or hides a withdrawn grant", async () => {
  const change = fc.constantFrom("append", "rewind", "revoke", "none");
  await fc.assert(fc.asyncProperty(fc.scheduler(), edgeText, change, fc.constantFrom<Screen>("compact", "wide"), async (s, text, kind, screen) => {
    const rows = [answer(text)];
    const { first, state } = bench(screen, rows, () => s.schedule(Promise.resolve()));
    const cuts = [text];
    let changed = false, done = false;
    const mutation = kind === "none" ? Promise.resolve() : s.schedule(Promise.resolve()).then(() => {
      changed = true;
      if (kind === "revoke") state.granted = false;
      else {
        const next = kind === "append" ? text + "more" : Array.from(text).slice(0, piece / 2).join("") + "edited";
        if (kind === "rewind") state.revision++;
        cuts.push(next);
        rows[0] = answer(next);
      }
    });
    let before = false;
    const result = (async () => {
      before = changed;
      return first();
    })().then(page => ({ page }), (error: { code?: unknown }) => ({ error }));
    void Promise.all([result, mutation]).finally(() => { done = true; });
    await drainSchedulerUntil(s, () => done);
    const outcome = await result;
    // Only a refusal may end the read, and no refusal may be swallowed.
    if ("error" in outcome) expect(outcome.error.code).toBe(state.answeredAfterRevoke ? E.ERR_SCOPE_DENIED : E.ERR_CURSOR_EXPIRED);
    else {
      expect(state.answeredAfterRevoke).toBe(false);
      const body = shown(outcome.page).map(item => item.text).join("");
      const cut = cuts.find(value => value.endsWith(body) && utf8(body) > 0);
      expect(cut).toBeDefined();
      // An undisturbed read is whole. A disturbed one may stop at its tail.
      if (!changed || before) checkScreen(outcome.page, screen, cuts.at(-1)!);
    }
    expect(state.requests).toBeLessThanOrEqual(3);
  }), { numRuns: dstRunCount(20) });
});

it("refuses a first screen whose grant ends between its two requests", async () => {
  const rows = [prompt, answer("a".repeat(piece) + "Z")];
  let reads = 0;
  const { first, state } = bench("wide", rows, async () => { if (++reads === 2) state.granted = false; });
  await expect(first()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(state.requests).toBe(2);
});

it("keeps the tail when the message changes between its two requests", async () => {
  const text = "a".repeat(piece) + "Z";
  const rows = [answer(text)];
  let reads = 0;
  const { first, state } = bench("wide", rows, async () => {
    if (++reads !== 2) return;
    rows[0] = answer("edited");
    state.revision++;
  });
  const page = await first();
  expect(shown(page).map(item => item.text)).toEqual(["Z"]);
  expect(page.before).toBeTruthy();
});

// The work for a first screen depends on the screen, not on the message
// or the transcript above it.
it.each([1, 64, 1024])("reads two pieces of a message of %i pieces and one byte", async pieces => {
  const text = "a".repeat(pieces * piece) + "Z";
  const older = Array.from({ length: 512 }, (_, i) => answer("row " + i, "old" + i));
  const { first, state, windows } = bench("compact", [...older, answer(text)]);
  const page = await first();
  expect(checkScreen(page, "compact", text)).toBe(piece + 1);
  expect(state).toMatchObject({ providerReads: 2, requests: 2 });
  const { hashedBytes, materialized } = windows.pressure();
  // Only a one-piece message leaves room on the screen for older rows.
  if (pieces > 1) expect({ hashedBytes, materialized, sent: state.sent }).toEqual({ hashedBytes: piece + 1, materialized: 2, sent: piece + 1 });
  else expect(materialized).toBeLessThanOrEqual(windowBounds("compact").items);
});
