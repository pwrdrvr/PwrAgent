import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { network } from "./helpers/pwf3-desktop-network";

// PWRAGENT_MEASURE_HISTORY=1 pnpm test pwf3-history-wire-measurement.test.ts --silent=false --reporter=verbose
// Each step explicitly refreshes. This measures its cost, not how often the UI
// requests a refresh. Vary entropy without changing the size of the source.
const measure = it.runIf(process.env.PWRAGENT_MEASURE_HISTORY === "1");
const thread = { threadId: "t", backend: "codex", limit: 1 } as const;
const size = 16 * 1024;

function selectedText(counters: Record<string, number>) {
  return (counters["head.textBytes"] ?? 0) + (counters["gap.textBytes"] ?? 0);
}

function message(i: number, variable: boolean, active: boolean): AppServerThreadEntry {
  const id = "i" + i;
  let text = "answer-" + String(i).padStart(6, "0") + " ";
  if (variable) {
    let seed = 1076 + i;
    const body = Buffer.alloc(size - text.length);
    for (let j = 0; j < body.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      body[j] = 33 + (seed >>> 8) % 90;
    }
    text += body.toString("ascii");
  }
  return { type: "message", role: "assistant", id, text: text.padEnd(size, "x"),
    turn: { id: "active", status: active ? "in_progress" : "completed" } };
}

for (const routed of [false, true]) for (const variable of [false, true]) {
  measure(`measures ordered history on ${routed ? "two hops" : "one hop"} with ${variable ? "variable" : "repeated"} bytes`, async () => {
    let viewerPayload = 0;
    let gatewayPayload = 0;
    const graph = await network(routed, false, undefined, (receiver, _, frame) => {
      if (frame.lane !== 2 || frame.frameType !== 2) return;
      if (receiver === "viewer") viewerPayload += frame.payload.length;
      if (receiver === "gateway") gatewayPayload += frame.payload.length;
    });
    const { first, last, owner } = graph;
    const rows: AppServerThreadEntry[] = [];
    owner.entries.length = 0;
    let viewerStart = 0;
    let ownerStart = 0;
    function baseline() {
      resetPwf3Telemetry();
      viewerPayload = gatewayPayload = 0;
      viewerStart = first.returnBytes();
      ownerStart = last.returnBytes();
    }
    async function read() {
      const start = performance.now();
      const actual = await graph.openBackend().readThread(thread);
      const elapsed = performance.now() - start;
      // Independent oracle, including ordering and metadata. Never dump bodies.
      expect(isDeepStrictEqual(actual.replay.entries, rows)).toBe(true);
      return elapsed;
    }
    function report(phase: "append" | "active-reopen", elapsed: number) {
      const n = rows.length;
      const stage = phase === "append" ? "append-" + n : phase;
      const newBytes = phase === "append" ? n * size : 0;
      const counters = snapshotPwf3Telemetry().history;
      const selected = selectedText(counters);
      // This baseline reads every prefix from 1 through n. Reopening
      // repeats just the final prefix after the counters have been reset.
      expect(selected).toBe(phase === "append" ? size * n * (n + 1) / 2 : size * n);
      const viewerRecords = first.returnBytes() - viewerStart;
      const ownerRecords = last.returnBytes() - ownerStart;
      expect(viewerPayload).toBeGreaterThan(0);
      expect(viewerRecords).toBeGreaterThan(0);
      if (routed) {
        expect(gatewayPayload).toBeGreaterThan(0);
        expect(ownerRecords).toBeGreaterThan(0);
      }
      console.log(JSON.stringify({ routed, variable, stage, newBytes, repeatedBytes: selected - newBytes,
        ...counters, viewerPayload, viewerRecords, ...(routed && { gatewayPayload, ownerRecords }),
        lastReadMs: Math.round(elapsed) }));
    }
    baseline();
    for (let i = 0; i < 64; i++) {
      rows.push(message(i, variable, true));
      owner.entries.push(message(i, variable, true));
      const elapsed = await read();
      if ([16, 32, 64].includes(rows.length)) report("append", elapsed);
    }
    baseline();
    report("active-reopen", await read());
    expect(graph.legacy).not.toHaveBeenCalled();
  });
}

measure.each([false, true])("reports unchanged settled history separately from the live stream (routed=%s)", async routed => {
  const graph = await network(routed);
  Object.assign(graph.owner.desktop.registry, { getActiveTurnForThread: () => undefined });
  const rows = Array.from({ length: 64 }, (_, i) => message(i, true, false));
  graph.owner.entries.splice(0, graph.owner.entries.length, ...rows);
  for (const stage of ["cold", "warm"]) {
    resetPwf3Telemetry();
    const start = graph.first.returnBytes();
    const ownerStart = graph.last.returnBytes();
    const result = await graph.openBackend().readThread(thread);
    expect(isDeepStrictEqual(result.replay.entries, rows)).toBe(true);
    const { history } = snapshotPwf3Telemetry();
    const viewerRecords = graph.first.returnBytes() - start;
    expect(selectedText(history)).toBe(rows.length * size);
    expect(viewerRecords).toBeGreaterThan(0);
    const ownerRecords = graph.last.returnBytes() - ownerStart;
    if (routed) expect(ownerRecords).toBeGreaterThan(0);
    console.log(JSON.stringify({ routed, stage, ...history, viewerRecords, ...(routed && { ownerRecords }) }));
  }
  expect(graph.legacy).not.toHaveBeenCalled();
});

for (const length of [1010, 1024, 1]) {
  measure.each([false, true])(`identifies the blocking stage for ${length} rows (routed=%s)`, async routed => {
    const graph = await network(routed);
    const rows = Array.from({ length }, (_, i) => message(i, false, true));
    if (length === 1) Object.assign(rows[0]!, { text: "x".repeat(32 * 1024 * 1024) });
    graph.owner.entries.splice(0, graph.owner.entries.length, ...rows);
    await expect(graph.openBackend().readThread(thread)).rejects.toMatchObject({ code: E.ERR_ITEM_TOO_LARGE });
    const { history } = snapshotPwf3Telemetry();
    expect(history["head.pages"]).toBeUndefined();
    expect(history[length === 1010 ? "tooLarge.index" : "tooLarge.raw"]).toBe(1);
    expect(graph.legacy).not.toHaveBeenCalled();
    console.log(JSON.stringify({ routed, length, ...history }));
  });
}
