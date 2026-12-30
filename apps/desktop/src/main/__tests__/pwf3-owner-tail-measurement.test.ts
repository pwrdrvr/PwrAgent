// Opt-in owner cost probe. See docs/pwf3-history-measurement.md.
import { recordHistoryCost } from "./helpers/pwf3-history-cost";
import { expect, it } from "vitest";
import { OwnerHistoryTail, replayTail } from "@pwragent/owner-core/history-tail";
import { OwnerTailIndex, type HistoryWindowScope } from "@pwragent/owner-core/history-tail-index";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";

const measure = it.runIf(process.env.PWRAGENT_MEASURE_HISTORY === "1");
const request = { backend: "codex", threadId: "t", items: 32, bytes: 96 * 1024, signal: new AbortController().signal } as const;
const size = 16 * 1024;

function message(n: number, bytes = size) {
  return { type: "message", role: "assistant", id: String(n), text: String(n).padStart(bytes, "x"),
    turn: { id: "stream", rootTurnId: "writer", status: "in_progress" } } as const;
}

function workload(entries: AppServerThreadEntry[]) {
  let calls = 0, rows = 0, normalized = 0, selectedBytes = 0, running = 0, peak = 0;
  const counted = new Proxy(entries, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) rows++;
      return Reflect.get(target, key, receiver);
    },
  });
  const index = new OwnerTailIndex(new OwnerHistoryTail({ async readHistoryTail(params) {
    calls++;
    peak = Math.max(peak, ++running);
    try {
      await Promise.resolve();
      const result = replayTail(params, counted);
      if (result.kind !== "page") throw new Error(result.reason);
      normalized += result.visited;
      selectedBytes += result.textBytes;
      return result;
    } finally {
      running--;
    }
  } }));
  const stats = () => ({ calls, rows, normalized, selectedBytes, running, peak, ...index.pressure() });
  return { index, stats };
}

measure.each([[1, 1], [1, 2], [1, 4], [2, 1], [4, 1], [4, 4]] as const)(
  "counts work for %i identities and %i simultaneous readers each", async (identities, readers) => {
    const entries: ReturnType<typeof message>[] = [];
    const { index, stats } = workload(entries);
    const viewers: HistoryWindowScope[] = Array.from({ length: identities * readers }, (_, i) => ({
      session: new AbortController().signal,
      current: () => ({ subject: String(i % identities), generation: "one", revision: String(entries.length),
        projection: i % 2 ? "text" : "transcript" }),
    }));
    const snapshot = (stage: string) => {
      const { calls, rows, materialized, hashedBytes, selectedBytes } = stats();
      recordHistoryCost(`owner ${identities}×${readers}`, stage, { calls, rows, materialized, hashedBytes, selectedBytes });
    };
    let selected = 0, expectedVisits = 0;
    const read = async () => {
      const results = await Promise.all(viewers.map(view => index.open(request, view)));
      const expected = entries.slice(-6);
      for (const page of results) {
        if (page.kind !== "page") throw new Error(page.reason);
        if (page.entries.length !== expected.length || Boolean(page.before) !== (entries.length > 6)
          || page.entries.some((row, i) => row.id !== expected[i]!.id || row.type !== "message"
            || row.text !== expected[i]!.text || row.start !== 0 || row.rootTurnId !== "writer")) {
          throw new Error("window diverged from ordered source");
        }
      }
      selected += expected.length * size;
      expectedVisits += expected.length;
    };
    for (let n = 1; n <= 64; n++) {
      entries.push(message(n));
      await read();
      if (n !== 16 && n !== 32 && n !== 64) continue;
      snapshot("append-" + n);
      const costs = stats();
      expect(costs).toMatchObject({ calls: n, normalized: expectedVisits, rows: expectedVisits, selectedBytes: selected,
        materialized: n, hashedBytes: n * size, running: 0, peak: 1 });
      expect(costs.pieceBytes).toBeLessThanOrEqual(1024 * 1024);
      expect(costs.cursors).toBeLessThanOrEqual(128);
      console.log(JSON.stringify({ stage: "owner", identities, readers, updates: n, ...costs }));
    }
    await read();
    snapshot("reopen");
    expect(stats()).toMatchObject({ calls: 65, rows: expectedVisits, materialized: 64, hashedBytes: 64 * size });
    expect(await index.open(request, { ...viewers[0]!, current: () => undefined })).toMatchObject({ reason: "denied" });
    expect(stats().calls).toBe(65);
  },
);

measure("counts first page work when the unselected prefix doubles and when one body is giant", async () => {
  const scope: HistoryWindowScope = { session: new AbortController().signal, current: () =>
    ({ subject: "viewer", generation: "one", revision: "one", projection: "transcript" }) };
  for (const prior of [16, 32, 64, 512, 1024, 2048]) {
    const entries = Array.from({ length: prior }, (_, i) => message(i));
    const { index, stats } = workload(entries);
    const page = await index.open(request, scope);
    if (page.kind !== "page") throw new Error(page.reason);
    expect(page.entries.map(row => row.id)).toEqual(entries.slice(-6).map(row => row.id));
    expect(stats()).toMatchObject({ calls: 1, rows: 6, normalized: 6, materialized: 6, hashedBytes: 98304 });
    console.log(JSON.stringify({ stage: "prefix", prior, ...stats() }));
  }
  const giant = message(0, 32 * 1024 * 1024);
  const details = new Proxy(new Array(100_000), { get: (array, key) => {
    if (key !== "length") throw new Error("unselected detail expanded");
    return array.length;
  } });
  const { index, stats } = workload([{ type: "activity", summary: "calls", id: "tool", details }, giant]);
  const page = await index.open(request, scope);
  if (page.kind !== "page") throw new Error(page.reason);
  expect(page.before).toBeTruthy();
  expect(page.entries).toMatchObject([{ id: "0", text: giant.text.slice(-size), start: giant.text.length - size }]);
  expect(stats()).toMatchObject({ calls: 1, rows: 1, normalized: 1, hashedBytes: size });
  expect(stats().pieceBytes).toBeLessThan(size + 1024);
  console.log(JSON.stringify({ stage: "giant", ...stats() }));
  const activity = workload([{ type: "activity", summary: "calls", id: "tool", details }]);
  expect(await activity.index.open(request, scope)).toMatchObject({ entries: [{ id: "tool", type: "deferred", count: 100000 }] });
  expect(activity.stats()).toMatchObject({ rows: 1, normalized: 1, hashedBytes: 0 });
});
