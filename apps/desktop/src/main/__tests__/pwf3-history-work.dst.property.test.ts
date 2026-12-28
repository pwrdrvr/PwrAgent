import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { HistoryProjection } from "../app-server/pwf3-history-projection";
import { createDesktopHistoryAdapter } from "../federation/pwf3-desktop-history-adapter";
import { fillHistoryTurn } from "../federation/pwf3-history-search-rpc";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { threadId: "private-thread", backend: "codex" } as const;
const request = { thread, limit: 1 };
const signal = new AbortController().signal;

function message(id: string, text: string, turn = "private-turn"): AppServerThreadEntry {
  return { type: "message", role: "assistant", text, id, turn: { id: turn } };
}

function fixture(entries: AppServerThreadEntry[], wait?: () => Promise<void>, cap = 2) {
  resetPwf3Telemetry();
  let reads = 0;
  const owner = createDesktopHistoryAdapter({
    registry: { async readThread() {
      reads++;
      await wait?.();
      return { ...thread, fetchedAt: 0, replay: {
        entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
      } };
    } },
    cursor: () => ({ epoch: 1n, seq: 1n }),
    visible: () => true,
  });
  return {
    projection: new HistoryProjection(owner("private-viewer")!.capture, undefined, cap),
    reads: () => reads,
  };
}

it("separates an oversized requested row from an unrequested lookbehind and from a refused page", async () => {
  const huge = message("private-item", "x".repeat(16 * 1024 * 1024), "prior");
  const { projection } = fixture([huge, message("latest", "🙂")]);
  const recent = await projection.read(request, signal);
  expect(recent).toMatchObject({ ok: true, value: { earlierTurnId: "private-turn" } });
  expect(snapshotPwf3Telemetry().history).toEqual({
    "provider.calls": 1, "provider.rows": 2, "head.pages": 1, "head.textBytes": 4,
  });
  const prior = await projection.read({ ...request, beforeTurnId: "private-turn" }, signal);
  expect(prior).toMatchObject({ ok: false, error: { code: E.ERR_ITEM_TOO_LARGE } });
  expect(snapshotPwf3Telemetry().history).toEqual({
    "provider.calls": 2, "provider.rows": 4, "head.pages": 1, "head.textBytes": 4, "tooLarge.raw": 1,
  });
});

it("attributes only the selected pieces of a split turn to each page, including multibyte text", async () => {
  const texts = ["α", "a", "🙂", "bé", "private-text"];
  const { projection, reads } = fixture(texts.map((s, i) => message(String(i), s)));
  const page = await projection.read(request, signal);
  if (!page.ok) throw new Error("missing first page");
  const first = snapshotPwf3Telemetry();
  const full = await fillHistoryTurn(page.value, page.value.turns[0]!,
    gapCursor => projection.read({ ...request, gapCursor }, signal));
  expect(full.ok && full.value.map(i => i.content)).toEqual(texts);
  expect(reads()).toBe(1);
  const totals = snapshotPwf3Telemetry();
  expect(totals.history).toMatchObject({
    "provider.calls": 1, "provider.rows": 5, "head.pages": 1, "head.textBytes": 14,
    "gap.pages": 2, "gap.textBytes": 8,
  });
  expect(JSON.stringify(totals)).not.toContain("private");
  expect(first.history).not.toHaveProperty("gap.pages");
  resetPwf3Telemetry();
  expect(snapshotPwf3Telemetry().history).toEqual({});
});

it("does not charge the latest page for an earlier turn that only partially fit", async () => {
  const body = "x".repeat(128 * 1024);
  const { projection } = fixture([message("a", body, "older"), message("b", body)], undefined, 8);
  const first = await projection.read({ thread, limit: 2 }, signal);
  expect(first).toMatchObject({ ok: true, value: { earlierTurnId: "private-turn" } });
  const next = await projection.read({ ...request, beforeTurnId: "private-turn" }, signal);
  expect(next).toMatchObject({ ok: true, value: { turns: [{ turnId: "older" }] } });
  expect(snapshotPwf3Telemetry().history).toMatchObject({
    "head.pages": 1, "head.textBytes": body.length, "earlier.pages": 1, "earlier.textBytes": body.length,
  });
});

it("accounts for one shared provider read and only the readers that survived cancellation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 8 }), async (scheduler, count) => {
    const { projection, reads } = fixture([message("private-item", "private-text")],
      () => scheduler.schedule(Promise.resolve(), "provider"));
    const readers = Array.from({ length: count }, () => new AbortController());
    const pages = [...readers.map(reader => projection.read(request, reader.signal)), projection.read(request, signal)];
    const stops = readers.map(reader => scheduler.schedule(Promise.resolve(), "abort").then(() => reader.abort()));
    let done = false;
    const all = Promise.all([Promise.all(pages), Promise.all(stops)]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [results] = await all;
    expect(reads()).toBe(1);
    expect(results.at(-1)?.ok).toBe(true);
    for (const result of results) {
      if (result.ok) expect(result.value.turns[0]?.items[0]?.content).toBe("private-text");
      else expect(result.error.code).toBe(E.ERR_CANCELLED);
    }
    const published = results.filter(r => r.ok).length;
    expect(snapshotPwf3Telemetry().historyTiming).toMatchObject({
      "capture.started": 1, "capture.finished": 1, "snapshot.started": 1, "snapshot.finished": 1,
    });
    expect(snapshotPwf3Telemetry().history).toMatchObject({
      "provider.calls": 1, "provider.rows": 1, "head.pages": published, "head.textBytes": 12 * published,
    });
  }), { numRuns: dstRunCount(6) });
});

it("times physical attempts including refusals without recording diagnostics", async () => {
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    let failed = false;
    const { projection } = fixture([message("a", "private-text")], async () => {
      now += failed ? 7.5 : 3.25;
      if (!failed) {
        failed = true;
        throw Object.assign(new Error("private-refusal"), { code: E.ERR_OVERLOADED_BUSY });
      }
    });
    expect(await projection.read(request, signal)).toMatchObject({ ok: false, error: { code: E.ERR_OVERLOADED_BUSY } });
    expect(await projection.read(request, signal)).toMatchObject({ ok: true });
    expect(snapshotPwf3Telemetry().historyTiming).toEqual({
      "capture.started": 2, "capture.finished": 2, "capture.totalUs": 10750, "capture.maxUs": 7500,
      "snapshot.started": 2, "snapshot.finished": 2, "snapshot.totalUs": 10750, "snapshot.maxUs": 7500,
    });
  } finally {
    clock.mockRestore();
  }
});

it("separates cancelled capture time from a provider that finishes later across a telemetry reset", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { projection } = fixture([message("a", "late")], () => {
    entered.resolve();
    return release.promise;
  });
  const controller = new AbortController();
  const page = projection.read(request, controller.signal);
  await entered.promise;
  controller.abort();
  expect(await page).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });
  await new Promise<void>(resolve => setImmediate(resolve));
  const timing = snapshotPwf3Telemetry().historyTiming;
  expect(timing).toMatchObject({ "capture.finished": 1, "snapshot.started": 1 });
  expect(timing["snapshot.finished"]).toBeUndefined();
  resetPwf3Telemetry();
  release.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(snapshotPwf3Telemetry().historyTiming).toEqual({});
});
