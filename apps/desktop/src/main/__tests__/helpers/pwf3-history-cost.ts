import { appendFileSync } from "node:fs";

// At the encrypted transport boundary, including credits and control traffic.
// Each link has its own meter. Reset only after setup or at a phase boundary.
export function historyTraffic() {
  const counts = { upBytes: 0, upWrites: 0, downBytes: 0, downWrites: 0 };
  const samples: (typeof counts)[] = [];
  function count(direction: "up" | "down", bytes: Uint8Array) {
    counts[`${direction}Bytes`] += bytes.byteLength;
    counts[`${direction}Writes`]++;
  }
  return {
    counts, count, samples,
    finishRead() { samples.push({ ...counts }); },
    reset() {
      samples.length = 0;
      counts.upBytes = counts.upWrites = counts.downBytes = counts.downWrites = 0;
    },
    deliver(direction: "up" | "down", bytes: Uint8Array, receive: (data: Uint8Array) => void) {
      count(direction, bytes);
      queueMicrotask(() => receive(bytes));
    },
  };
}

export function recordHistoryCost(workload: string, stage: string, costs: Record<string, number>,
  links?: ReturnType<typeof historyTraffic>[]) {
  const file = process.env.PWRAGENT_HISTORY_REPORT;
  if (!file) return;
  appendFileSync(file, JSON.stringify({ workload, stage, ...costs, links: links?.map(({ counts, samples }) => ({ ...counts, samples })) }) + "\n");
}
