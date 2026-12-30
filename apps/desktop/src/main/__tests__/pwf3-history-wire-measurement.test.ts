import { recordHistoryCost } from "./helpers/pwf3-history-cost";
import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { network } from "./helpers/pwf3-desktop-network";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { latestHistoryWindow } from "@pwragent/shared/contracts/pwf3-registry";
import { windowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";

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
    let decoded = 0;
    const graph = await network(routed, false, undefined, (receiver, _, frame) => {
      if (frame.lane !== 2 || frame.frameType !== 2) return;
      if (receiver === "viewer") {
        viewerPayload += frame.payload.length;
        const reply = decodeValue(latestHistoryWindow, body(frame.payload).get(1));
        for (const turn of reply.turns) for (const item of turn.items) {
          if (typeof item.content === "string") decoded += Buffer.byteLength(item.content);
        }
      }
      if (receiver === "gateway") gatewayPayload += frame.payload.length;
    });
    const { first, last, owner } = graph;
    const rows: AppServerThreadEntry[] = [];
    owner.entries.length = 0;
    let viewerStart = 0;
    let ownerStart = 0;
    function baseline() {
      resetPwf3Telemetry();
      viewerPayload = gatewayPayload = decoded = 0;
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
      expect(decoded).toBe(selected);
      if (!routed && !variable && phase === "append") {
        expect(viewerPayload).toBeGreaterThanOrEqual(selected);
        recordHistoryCost("full replay", stage, { body: decoded });
      }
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

// Count post-compression, post-handshake writes separately from the
// uncompressed application workload. Require a response on each leg.
function wire(link: Awaited<ReturnType<typeof network>>["first"]) {
  let writes = link.returnWrites(), bytes = link.returnBytes();
  return {
    reset() {
      writes = link.returnWrites();
      bytes = link.returnBytes();
    },
    report(reads: number, bodyBytes: number, split = 0) {
      const records = link.returnBytes() - bytes;
      // A unary reply and one credit update. In the variable-ASCII
      // fixture a six-row reply also crosses the 65,535-byte record seam.
      expect(link.returnWrites() - writes).toBe(2 * reads + split);
      expect(records).toBeGreaterThan(0);
      expect(records).toBeLessThanOrEqual(bodyBytes + 4096 * reads);
      return records;
    },
  };
}

// This is the same encrypted graph and generator as the full replay
// control above. Only the shipping transcript view opts into a bounded cut.
const viewport = { ...thread, readReason: "thread-view",
  display: { resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true } } as const;
for (const routed of [false, true]) for (const variable of [false, true]) {
  measure(`bounds the encrypted desktop viewport (relay=${routed}, variable=${variable})`, async () => {
    let viewerPayload = 0, gatewayPayload = 0, largest = 0, returned = 0;
    const graph = await network(routed, false, undefined, (receiver, _, frame) => {
      if (frame.lane !== 2 || frame.frameType !== 2) return;
      largest = Math.max(largest, frame.payload.length);
      if (receiver === "viewer") {
        viewerPayload += frame.payload.length;
        for (const item of decodeValue(windowReply, body(frame.payload).get(1)).entries) {
          if (item.type === "message") returned += Buffer.byteLength(item.body ?? "");
        }
      }
      if (receiver === "gateway" || receiver === "backup") gatewayPayload += frame.payload.length;
    });
    const { owner } = graph;
    let { first, last } = graph;
    owner.entries.length = 0;
    const oracle: AppServerThreadEntry[] = [];
    const workload = `desktop ${routed ? "routed" : "direct"} ${variable ? "variable" : "repeated"}`;
    const provider = vi.mocked(owner.desktop.registry.readHistoryTail);
    const full = vi.spyOn(owner.desktop.registry, "readThread");
    async function read() {
      const view = await graph.openBackend().readThread(viewport);
      first.traffic.finishRead();
      if (routed) last.traffic.finishRead();
      return view;
    }
    function reset() {
      resetPwf3Telemetry();
      viewerPayload = gatewayPayload = largest = returned = 0;
      provider.mockClear();
      first.traffic.reset();
      last.traffic.reset();
    }
    reset();
    let a = wire(first), b = wire(last);
    function report(stage: string, added: number, reads: number) {
      const { history } = snapshotPwf3Telemetry();
      expect(full).not.toHaveBeenCalled();
      recordHistoryCost(workload, stage, { body: returned, calls: provider.mock.calls.length },
        routed ? [first.traffic, last.traffic] : [first.traffic]);
      const viewerRecords = a.report(reads, added);
      const ownerRecords = routed ? b.report(reads, added) : 0;
      expect(returned).toBe(added);
      expect(history["window.latest"]).toBe(reads);
      expect(history["viewer.latest"]).toBe(reads);
      expect(history["window.earlier"]).toBeUndefined();
      expect(history["gap.pages"]).toBeUndefined();
      expect(selectedText(history)).toBe(added);
      expect(largest + 256).toBeLessThanOrEqual(128 * 1024);
      expect(viewerPayload).toBeGreaterThanOrEqual(added);
      expect(viewerPayload).toBeLessThanOrEqual(added + 4096 * reads);
      if (routed) expect(gatewayPayload).toBe(viewerPayload);
      console.log(JSON.stringify({ viewport: true, stage, routed, variable, added, ...history,
        viewerPayload, viewerRecords, largest, ...(routed && { ownerRecords }) }));
    }
    for (let i = 0; i < 64; i++) {
      owner.entries.push(message(i, variable, true));
      oracle.push(message(i, variable, true));
      const view = await read();
      expect(isDeepStrictEqual(view.replay.entries, oracle.slice(-6))).toBe(true);
      expect(view.replay.pagination.hasPreviousPage).toBe(i >= 6);
      if ([16, 32, 64].includes(i + 1)) report("append-" + (i + 1), (i + 1) * size, i + 1);
    }
    for (const stage of ["active-reopen", "settled-reopen", "settled-unchanged", "promotion"]) {
      if (stage === "promotion") {
        if (!routed) break;
        const backup = await graph.alternate("backup");
        backup.select();
        first = backup.first;
        last = backup.last;
      }
      if (stage === "settled-reopen") {
        Object.assign(owner.desktop.registry, { getActiveTurnForThread: () => undefined });
        for (let i = 0; i < oracle.length; i++) {
          owner.entries[i] = message(i, variable, false);
          oracle[i] = message(i, variable, false);
        }
      }
      reset();
      a = wire(first);
      b = wire(last);
      const view = await read();
      expect(isDeepStrictEqual(view.replay.entries, oracle.slice(-6))).toBe(true);
      report(stage, 0, 1);
    }
    expect(graph.legacy).not.toHaveBeenCalled();
  });
}

// A message one byte past a piece. Its first screen is the tail and the
// piece before it, in two replies that share the one screen budget.
measure.each([false, true])("fills the first screen of a message one byte past a piece (routed=%s)", async routed => {
  let returned = 0, largest = 0, replies = 0, windowed = true;
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (!windowed || frame.lane !== 2 || frame.frameType !== 2 || receiver !== "viewer") return;
    replies++;
    largest = Math.max(largest, frame.payload.length);
    for (const item of decodeValue(windowReply, body(frame.payload).get(1)).entries) {
      if (item.type === "message") returned += Buffer.byteLength(item.body ?? "");
    }
  });
  const text = "a".repeat(size) + "Z";
  const oracle = [{ ...message(0, false, true), text }];
  graph.owner.entries.splice(0, graph.owner.entries.length, ...oracle);
  const a = wire(graph.first), b = wire(graph.last);
  for (const stage of ["cold", "warm"]) {
    resetPwf3Telemetry();
    returned = largest = replies = 0;
    a.reset();
    b.reset();
    const view = await graph.openBackend().readThread(viewport);
    const added = stage === "cold" ? size + 1 : 0;
    expect(view.replay.messages.map(row => row.text).join("") === text).toBe(true);
    expect(view.replay.messages.map(row => row.text.length)).toEqual([size, 1]);
    expect(view.replay.entries.at(-1)!.id).toBe("i0");
    expect(view.replay.pagination.hasPreviousPage).toBe(false);
    const { history } = snapshotPwf3Telemetry();
    expect(history).toMatchObject({ "window.latest": 1, "window.earlier": 1, "viewer.latest": 1, "viewer.screen": 1 });
    expect((history["head.textBytes"] ?? 0) + (history["earlier.textBytes"] ?? 0)).toBe(added);
    expect(returned).toBe(added);
    expect(replies).toBe(2);
    expect(largest + 256).toBeLessThanOrEqual(128 * 1024);
    const viewerRecords = a.report(2, added);
    const ownerRecords = routed ? b.report(2, added) : 0;
    console.log(JSON.stringify({ viewport: true, stage: "edge-" + stage, routed, added, ...history, largest, viewerRecords,
      ...(routed && { ownerRecords }) }));
  }
  // The full replay control returns the same row from the same graph.
  windowed = false;
  const full = await graph.openBackend().readThread(thread);
  expect(isDeepStrictEqual(full.replay.entries, oracle)).toBe(true);
  expect(graph.legacy).not.toHaveBeenCalled();
});

measure.each([false, true])("loads 1,024 rows only on demand, one bounded hole at a time (routed=%s)", async routed => {
  const graph = await network(routed);
  const rows = Array.from({ length: 1024 }, (_, i) => message(i, true, true));
  graph.owner.entries.splice(0, graph.owner.entries.length, ...rows);
  let sent = 0, end = rows.length, pages = 0, before: string | undefined;
  const a = wire(graph.first), b = wire(graph.last);
  do {
    const current = await graph.openBackend().readThread({ ...viewport, before });
    const start = Math.max(end - 6, 0);
    expect(isDeepStrictEqual(current.replay.entries, rows.slice(start, end))).toBe(true);
    sent += (end - start) * size;
    const { history } = snapshotPwf3Telemetry();
    expect(history["head.textBytes"]).toBe(6 * size);
    expect((history["earlier.textBytes"] ?? 0) + history["head.textBytes"]!).toBe(sent);
    expect(history["window.earlier"] ?? 0).toBe(pages++);
    end = start;
    before = current.replay.pagination.previousCursor;
    expect(!!before).toBe(end > 0);
  } while (before);
  const split = Math.floor(rows.length / 6);
  const viewerRecords = a.report(pages, sent, split);
  const ownerRecords = routed ? b.report(pages, sent, split) : 0;
  expect(sent).toBe(1024 * size);
  expect(graph.legacy).not.toHaveBeenCalled();
  console.log(JSON.stringify({ viewport: true, routed, stage: "1024", pages, sent, viewerRecords, ...(routed && { ownerRecords }) }));
});

measure.each([false, true])("makes bounded progress on a 32 MiB item (routed=%s)", async routed => {
  const graph = await network(routed);
  const text = Array.from({ length: 2048 }, (_, i) => String(i).padStart(size, "x")).join("");
  graph.owner.entries.splice(0, graph.owner.entries.length, { ...message(0, false, true), text });
  const a = wire(graph.first), b = wire(graph.last);
  let before: string | undefined;
  for (let i = 0; i < 4; i++) {
    const result = await graph.openBackend().readThread({ ...viewport, before });
    const end = text.length - i * size;
    expect(result.replay.messages[0]?.text === text.slice(end - size, end)).toBe(true);
    expect(result.replay.pagination.window?.fragments[0]).toMatchObject({ partial: true, trailingBytes: i * size });
    before = result.replay.pagination.previousCursor;
    expect(before).toBeTruthy();
  }
  const { history } = snapshotPwf3Telemetry();
  expect(history["head.textBytes"]).toBe(size);
  expect(history["earlier.textBytes"]).toBe(3 * size);
  const viewerRecords = a.report(4, size * 4);
  const ownerRecords = routed ? b.report(4, size * 4) : 0;
  expect(graph.legacy).not.toHaveBeenCalled();
  console.log(JSON.stringify({ viewport: true, routed, stage: "giant", ...history, viewerRecords, ...(routed && { ownerRecords }) }));
});
