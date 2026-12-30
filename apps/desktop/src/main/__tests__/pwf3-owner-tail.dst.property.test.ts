import { getEventListeners } from "node:events";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  compactWindowSummary,
  OwnerHistoryTail,
  replayTail,
  tailCandidate,
  type TailPosition,
  type TailRequest,
  type TailResult,
} from "@pwragent/owner-core/history-tail";
import { historySummaryBytes } from "@pwragent/shared/contracts/pwf3-history-window";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { ownerHistory } from "../app-server/owner-capabilities";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const target = { threadId: "thread", backend: "codex" } as const;
const request = { ...target, signal: new AbortController().signal, items: 4, bytes: 4096 };

function message(text: string, id = "answer"): AppServerThreadEntry {
  return { type: "message", text, id, role: "assistant", turn: { id: "turn", rootTurnId: "writer" } };
}

function page(result: TailResult) {
  if (result.kind !== "page") throw new Error(result.reason);
  return result;
}

// Reading successive holes must recover the original rows, even when a
// boundary falls inside a multi-byte character or next to an empty item.
function reconstruct(texts: string[], bytes: number, items: number) {
  const source = texts.map((text, i) => message(text, String(i)));
  let before: TailPosition | undefined;
  const pieces: { id: string; start: number; body: string }[] = [];
  let remaining = texts.reduce((n, text) => n + text.length, texts.length + 1);
  do {
    const result = page(replayTail({ ...request, items, bytes, before }, source));
    if (!remaining--) throw new Error("tail made no progress");
    expect(result.entries.length).toBeLessThanOrEqual(items);
    let actual = 0;
    for (const row of [...result.entries].reverse()) {
      if (row.type !== "message") throw new Error("message became a locator");
      expect(row.rootTurnId).toBe("writer");
      expect(row.text.isWellFormed()).toBe(true);
      actual += Buffer.byteLength(row.text);
      pieces.push({ id: row.id, start: row.start, body: row.text });
    }
    expect(actual).toBeLessThanOrEqual(bytes);
    expect(result.textBytes).toBe(actual);
    before = result.before;
  } while (before);
  const received: string[] = [];
  for (const { id, start, body } of pieces.reverse()) {
    const index = Number(id);
    if (index === received.length) received.push("");
    expect(index).toBe(received.length - 1);
    expect(received[index]!.length).toBe(start);
    received[index] += body;
  }
  expect(received).toEqual(texts);
}

it("keeps the open fragment stable across tiny appends to a giant UTF-8 row", () => {
  // An end-aligned suffix slides by one byte on every keystroke. Its
  // digest never validates the previous response as a reusable prefix.
  for (const prefix of ["x".repeat(16384), "中".repeat(17000), "x".repeat(16383) + "🪟"]) {
    const read = (suffix: string) =>
      page(replayTail({ ...request, bytes: 32768 }, [message(prefix + suffix)])).entries[0]!;
    expect(read("secondx").start).toBe(read("second").start);
    reconstruct([prefix + "secondx"], 32768, 8);
  }
});

it("pages across a surrogate pair and an empty message without a skipped byte", () =>
  reconstruct(["A🪟x⛄", "", "λ🪟λ"], 4, 2));

it("agrees with full source replay across item and byte limits", () => {
  const body = fc.array(fc.constantFrom(" ", "\n", "λ", "🪟", "中", "a"), { maxLength: 22, size: "max" }).map(a => a.join(""));
  fc.assert(fc.property(fc.array(body, { maxLength: 12, size: "max" }), fc.integer({ min: 4, max: 48 }),
    fc.integer({ min: 1, max: 6 }), reconstruct), { numRuns: dstRunCount(6) });
});

it("never walks an unselected prefix or expands activity details", () => {
  const entries: AppServerThreadEntry[] = [];
  Object.defineProperty(entries, 0, { get: () => { throw new Error("cold body read"); } });
  const details = new Proxy(new Array(100_000), { get: (list, key) => {
    if (key !== "length") throw new Error("eager activity");
    return list.length;
  } });
  entries.push(message("visible"), { type: "activity", summary: "tools", id: "call", details, turn: { id: "turn" } });
  const read = page(replayTail({ ...request, items: 2 }, entries));
  expect(read.entries).toMatchObject([{ id: "answer", text: "visible" }, { id: "call", type: "deferred", count: 100_000, summary: "tools" }]);
  expect(read.before?.index).toBe(1);
  expect(Object.isFrozen(read.entries[0])).toBe(true);
});

it("bounds deferred window summaries to single-line well-formed UTF-8 without touching reasoning content", () => {
  fc.assert(fc.property(
    fc.string({ minLength: 0, maxLength: 320 }),
    (raw) => {
      const summary = compactWindowSummary(raw);
      if (summary === undefined) {
        expect(raw.trim()).toBe("");
      } else {
        expect(summary.length).toBeGreaterThan(0);
        expect(summary.length).toBeLessThanOrEqual(historySummaryBytes);
        expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(historySummaryBytes);
        expect(summary.isWellFormed()).toBe(true);
        expect(summary).not.toMatch(/[\r\n]/);
      }
    },
  ));

  const content = new Proxy([] as string[], {
    get() {
      throw new Error("eager reasoning body read");
    },
  });
  const candidate = tailCandidate({
    type: "reasoning",
    id: "rs-1",
    summary: ["  Inspecting   idle echo latency  "],
    content,
    turn: { id: "turn-1" },
  });
  expect(candidate).toMatchObject({
    type: "deferred",
    kind: "reasoning",
    count: 1,
    summary: "Inspecting idle echo latency",
  });
});

it("rechecks the target of a partial row and refuses a replacement", () => {
  const before = page(replayTail({ ...request, bytes: 4 }, [message("old body")])).before!;
  expect(replayTail({ ...request, before }, [message("new body", "other")])).toEqual({ kind: "unavailable", reason: "changed" });
});

it("refuses to splice a partial row from a reused ID, an edited seam or a replacement writer", () => {
  const before = page(replayTail({ ...request, bytes: 4 }, [message("old body")])).before!;
  for (const replacement of [message("old edit"), message("old new body"),
    { ...message("old body"), turn: { id: "turn", rootTurnId: "replacement" } }]) {
    expect(replayTail({ ...request, before }, [replacement])).toEqual({ kind: "unavailable", reason: "changed" });
  }
});

it("does not count text parts as attachments or load an unselected media body", () => {
  const row = message(" visible ");
  if (row.type !== "message") throw new Error("message missing");
  const media = { type: "image" as const, get url(): string { throw new Error("unrequested image"); } };
  const text = { type: "text" as const, text: row.text };
  const result = page(replayTail(request, [{ ...row, parts: [text] }, { ...row, id: "with-file", parts: [text, media] }]));
  expect(result.entries[0]).not.toHaveProperty("attachments");
  expect(result.entries[1]).toHaveProperty("attachments", "deferred");
});

it("rejects a shifted replay boundary before returning a duplicate row", () => {
  const source = ["old", "mid", "now"].map(id => message(id, id));
  const before = page(replayTail({ ...request, items: 1 }, source)).before;
  expect(before).toBeDefined();
  const follow = { ...request, items: 1, before };
  expect(replayTail(follow, source.slice(1))).toMatchObject({ kind: "unavailable", reason: "changed" });
  expect(replayTail(follow, [...source.slice(0, 2), { ...source[2]!, turn: { id: "different" } }]))
    .toMatchObject({ kind: "unavailable", reason: "changed" });
  expect(page(replayTail(follow, [...source, message("later", "later")])).entries[0]!.id).toBe("mid");
});

it("does not turn malformed source text into a different answer", () => {
  expect(replayTail(request, [message("old\ud83d")])).toMatchObject({ kind: "unavailable", reason: "unsupported" });
});

async function compete(scheduler: fc.Scheduler, fate: "cancel" | "revoke" | "rewind") {
  const wait = (label: string) => scheduler.schedule(Promise.resolve(), label);
  const clock = createSimulatedClock();
  let changed = false, publishedBeforeChange = false;
  let physical: AbortSignal | undefined;
  const source = vi.fn(async (params: TailRequest) => {
    physical = params.signal;
    await wait("provider captures");
    const read = replayTail(params, [message("owner")]);
    await wait("provider returns");
    return read;
  });
  const registry = { readHistoryTail: source, readThread: vi.fn(() => { throw new Error("display hydration"); }) };
  const { tail } = ownerHistory(registry);
  const caller = new AbortController();
  const live = () => changed && fate === "rewind" ? "new" : "original";
  try {
    const first = tail.read({ ...request, signal: caller.signal }, () => changed && fate === "revoke" ? undefined : live());
    const second = tail.read(request, live);
    const alter = wait(fate).then(() => {
      clock.jump(-50);
      changed = true;
      if (fate === "cancel") caller.abort();
    });
    let done = false;
    const result = Promise.all([first.then(value => {
      publishedBeforeChange = !changed;
      return value;
    }, error => {
      if (!caller.signal.aborted || caller.signal.reason !== error) throw error;
      return undefined;
    }), second, alter]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [a, b] = await result;
    expect(source).toHaveBeenCalledOnce();
    expect(registry.readThread).not.toHaveBeenCalled();
    expect(physical?.aborted).toBe(false);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    if (fate !== "rewind" || publishedBeforeChange) expect(page(b).entries).toMatchObject([{ text: "owner" }]);
    if (publishedBeforeChange) expect(a).toBe(b);
    else if (fate === "cancel") expect(a).toBeUndefined();
    else expect(a).toMatchObject({ kind: "unavailable", reason: fate === "rewind" ? "changed" : "denied" });
  } finally {
    clock.restore();
  }
}

it.each(["cancel", "revoke", "rewind"] as const)("fences an in-flight %s without sharing authority", fate =>
  compete(fc.schedulerFor([1, 2, 3]), fate));

it("shares only immutable source work across readers through a change", () =>
  fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("cancel", "revoke", "rewind"), compete),
    { numRuns: dstRunCount(6) }));

it("makes denied and cold reads without starting a display load", async () => {
  const readHistoryTail = vi.fn(async () => replayTail(request, []));
  const owner = new OwnerHistoryTail({ readHistoryTail });
  expect(await owner.read(request, () => undefined)).toEqual({ kind: "unavailable", reason: "denied" });
  expect(readHistoryTail).not.toHaveBeenCalled();
  expect(await new OwnerHistoryTail({}).read(request, () => "ok")).toEqual({ kind: "unavailable", reason: "unsupported" });
});

it("detaches the last reader and never joins its abandoned source", async () => {
  const stopped = new AbortController();
  const late = Promise.withResolvers<TailResult>();
  let sourceSignal: AbortSignal | undefined;
  const owner = new OwnerHistoryTail({ async readHistoryTail(params) {
    if (sourceSignal) return replayTail(params, [message("replacement")]);
    sourceSignal = params.signal;
    return late.promise;
  } });
  const old = owner.read({ ...request, signal: stopped.signal }, () => "same");
  stopped.abort();
  await expect(old).rejects.toBe(stopped.signal.reason);
  expect(sourceSignal?.aborted).toBe(true);
  expect(page(await owner.read(request, () => "same")).entries).toMatchObject([{ text: "replacement" }]);
  late.resolve(replayTail(request, [message("old")]));
});
