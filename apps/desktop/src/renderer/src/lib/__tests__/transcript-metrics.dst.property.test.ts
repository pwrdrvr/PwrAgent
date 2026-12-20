import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { RendererBatch } from "@pwragent/shared/renderer-metrics";
import { MAX_VIEW_ONLY_THREADS, ThreadSessionCache } from "../thread-session-cache";
import { collectTranscriptMetrics, transcriptCommit } from "../transcript-metrics";

function session(entry: unknown) {
  return { interacted: true, lastTouchedAt: 1, optimisticEntries: [entry], retainedLiveEntryCount: 0 };
}

function setup(send: (batch: RendererBatch) => Promise<boolean>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let enable!: (active: boolean) => void;
  let paint!: FrameRequestCallback;
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    paint = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("window", {
    setTimeout, clearTimeout,
    __pwragentMetrics: {
      subscribe(callback: typeof enable) {
        enable = callback;
        return () => {};
      },
      send,
    },
  });
  const cache = new ThreadSessionCache<ReturnType<typeof session>>();
  const dispose = collectTranscriptMetrics(cache)!;
  enable(true);
  return { cache, dispose, enable, frame: () => paint, tick: () => vi.advanceTimersByTimeAsync(2000) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("samples only changed transcripts, without serializing entries, and subtracts evictions", async () => {
  const sent: RendererBatch[] = [];
  const { cache, dispose, tick } = setup(async batch => { sent.push(batch); return true; });
  let reads = 0;
  let serialized = 0;
  try {
    cache.set("cold", session({ get text() { reads++; return "cold"; }, toJSON() { serialized++; return this; } }), undefined, false);
    await tick();
    cache.set("hot", session("next"), undefined, false);
    await tick();
    cache.remove(["cold"]);
    await tick();
    expect(sent.map(batch => batch.items)).toEqual([1, 2, 1]);
    expect(reads).toBe(1);
    expect(serialized).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
  }
});

it("drops both sampled and pending sessions evicted by cache retention", async () => {
  const sent: RendererBatch[] = [];
  const { cache, dispose, tick } = setup(async batch => { sent.push(batch); return true; });
  try {
    const put = (time: number) => cache.set(String(time), {
      ...session(time === 0 ? "large" : "x"), interacted: false, lastTouchedAt: time,
    }, undefined, false);
    put(0);
    await tick();
    for (let i = 1; i <= MAX_VIEW_ONLY_THREADS + 1; i++) put(i);
    await tick();
    expect(sent[1].transcripts).toBe(MAX_VIEW_ONLY_THREADS);
    expect(sent[1].retained_bytes).toBe(6 * MAX_VIEW_ONLY_THREADS);
  } finally {
    dispose();
  }
});

it("coalesces commits behind one slow IPC and ignores a frame from the previous recording", async () => {
  const sent: RendererBatch[] = [];
  let finish!: () => void;
  const { dispose, tick, frame, enable } = setup(batch => {
    sent.push(batch);
    return new Promise(resolve => { finish = () => resolve(true); });
  });
  try {
    await tick();
    for (let i = 0; i < 4; i++) {
      transcriptCommit(performance.now());
      await tick();
    }
    expect(sent).toHaveLength(1);
    finish();
    await tick();
    expect(sent[1].commits).toBe(4);
    enable(false);
    enable(true);
    frame()(0);
    finish();
    await tick();
    expect(sent.map(batch => batch.paints)).toEqual([0, 0, 0]);
  } finally {
    dispose();
  }
});

it("keeps at most one IPC in flight across recorder changes and drains to idle", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("commit", "disable", "enable", "ack", "fail", "set", "remove"), {
    minLength: 4, maxLength: 18,
  }), async (scheduler, steps) => {
    let reject = false;
    const keys = new Set<string>();
    const sent: number[] = [];
    const { cache, enable, dispose, tick } = setup(async batch => {
      sent.push(batch.items);
      await scheduler.schedule(Promise.resolve());
      if (reject) throw new Error("IPC unavailable");
      return true;
    });
    let active = true;
    try {
      await tick();
      expect(sent.splice(0)).toEqual([0]);
      for (const step of steps) {
        const key = String(keys.size % 3);
        if (step === "set") {
          keys.add(key);
          cache.set(key, session("x"), undefined, false);
        } else if (step === "remove") {
          keys.delete("0");
          cache.remove(["0"]);
        } else if (step === "commit") transcriptCommit(performance.now());
        else if (step === "enable" || step === "disable") {
          active = step === "enable";
          enable(active);
        } else if (scheduler.count()) {
          reject = step === "fail";
          await scheduler.waitOne();
        }
        await tick();
        for (const items of sent.splice(0)) expect(items).toBe(keys.size);
        expect(scheduler.count()).toBeLessThanOrEqual(1);
        if (!active) expect(vi.getTimerCount()).toBe(0);
      }
      for (let i = 0; i < 3 && scheduler.count(); i++) {
        await scheduler.waitOne();
        await tick();
      }
      for (const items of sent) expect(items).toBe(keys.size);
      expect(scheduler.count()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
});
