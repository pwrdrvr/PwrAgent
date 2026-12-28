import { expect, it, vi } from "vitest";
import { runHarnessCase } from "./helpers/harness-case";

it("reports the running phase, then holds the next test until the timed-out harness stops", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const events: string[] = [];
  let failed: (() => Promise<void>) | undefined;
  const run = runHarnessCase("fixture", (handler) => { failed = handler; }, async ({ timings, stop }) => {
    try {
      await timings.time("start", () => new Promise<never>((_, reject) => {
        stop.addEventListener("abort", () => reject(new Error("closed")));
      }));
    } finally {
      await new Promise((resolve) => setImmediate(resolve));
      events.push("cleaned up");
    }
  });
  const rejected = expect(run).rejects.toThrow("closed");

  try {
    await failed!();
    events.push("next test");
    await rejected;
    expect(events).toEqual(["cleaned up", "next test"]);
    expect(info.mock.calls).toEqual([[expect.stringMatching(/^### fixture phases\n[^]*\| start \| running \|/)]]);
  } finally {
    info.mockRestore();
  }
});
