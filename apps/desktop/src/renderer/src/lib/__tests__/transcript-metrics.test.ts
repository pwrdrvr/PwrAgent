import { expect, it } from "vitest";
import { isRendererBatch } from "@pwragent/shared/renderer-metrics";
import { retainedSize } from "../transcript-metrics";

it("counts cached and live items without exporting content or accepting extra fields", () => {
  const size = retainedSize([
    { response: { replay: { entries: ["secret"] } }, optimisticEntries: [], retainedLiveEntryCount: 1 },
    { optimisticEntries: ["secret"], retainedLiveEntryCount: 0 },
  ]);
  expect(size).toEqual({ transcripts: 2, items: 3, retained_bytes: 48 });
  const batch = { ...size, commits: 1, commit_ms: 2, paints: 1, paint_ms: 3, long_tasks: 0, long_task_ms: 0 };
  expect(isRendererBatch(batch)).toBe(true);
  expect(isRendererBatch({ ...batch, title: "secret" })).toBe(false);
  expect(isRendererBatch({ ...batch, items: Infinity })).toBe(false);
  expect(isRendererBatch({ ...batch, items: -1 })).toBe(false);
});
