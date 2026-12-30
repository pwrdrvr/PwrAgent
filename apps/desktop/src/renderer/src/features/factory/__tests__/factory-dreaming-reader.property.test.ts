import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  DreamingReader, reviewSummary, type DreamingApi, type DreamingScan, type DreamingSnapshot,
} from "../factory-dreaming";

const actor = { backend: "codex", threadId: "agent" } as const;
const review = { actor, todoId: "repair", key: "dream-build-" + "a".repeat(64) };

function fixture(overrides: object) {
  return {
    readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
    readAutomationSavings: async () => ({}),
    listThreadTodos: async () => ({ todos: [] }),
    ...overrides,
  } as unknown as DreamingApi;
}

type Step = "start" | "complete" | "other" | "preview" | "refresh" | "offline";

// The owner timestamps a run at admission and publishes it at completion.
// The model only knows event order. A preview stays until the next completed
// run in this scope is observed. A disconnected read keeps the prior view.
async function replayHistory(steps: Step[]) {
  const reader = new DreamingReader();
  let now = 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let pending: number | undefined;
  let saved: DreamingScan | undefined;
  let other: DreamingScan | undefined;
  let latest: "preview" | "saved" | "none" = "none";
  let visible: "preview" | "saved" | "none" = "none";
  try {
    for (const [index, step] of steps.entries()) {
      now += 100;
      if (step === "start") {
        pending ??= now;
      } else if (step === "complete") {
        if (!pending) continue;
        saved = { at: pending, actor, projectKey: "a", sampled: false, open: [review] };
        pending = undefined;
        latest = "saved";
      } else if (step === "other") {
        if (!pending) other = { at: now, actor, targetProjectKey: "a", sampled: false, open: [] };
      } else {
        if (step === "preview") latest = "preview";
        if (step !== "offline") visible = latest;
        const api = fixture({
          dreaming: async () => {
            if (step === "offline") throw new Error("disconnected");
            return { evaluations: [], scans: [other, saved].filter(Boolean),
              preview: step === "preview" ? { projectKey: "a", candidates: [], sampled: false, estimatedUsd: 0 } : undefined };
          },
        });
        const data = await reader.load(api, step === "preview", "a", () => {});
        expect({ index, visible: data.preview ? "preview" : data.scan ? "saved" : "none",
          offline: data.statusUnavailable }).toEqual({ index, visible, offline: step === "offline" });
        if (visible === "saved") expect(reviewSummary(data, now).count).toBe(1);
      }
    }
  } finally {
    clock.mockRestore();
  }
}

it("shows an in-flight run completed after preview on refresh", () =>
  replayHistory(["start", "preview", "complete", "refresh"]));

it("shows an in-flight run after recovering from a disconnected refresh", () =>
  replayHistory(["start", "complete", "start", "preview", "complete", "offline", "refresh"]));

it("follows owner history across previews, run completion and recovery", async () => {
  const step = fc.constantFrom<Step>("start", "complete", "other", "preview", "refresh", "offline");
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 20, size: "max" }),
    steps => replayHistory([...steps, "refresh"])), { seed: 2901, numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

async function overlap(order: number[], agents: number, cancel = false) {
  const requests = order.length;
  const reader = new DreamingReader();
  const releases: (() => void)[] = [];
  const published: number[] = [];
  let pages = 0;
  let statusReads = 0;
  const jobs = Array.from({ length: requests }, (_, index) => {
    const open = Array.from({ length: agents }, (_, i) => ({
      actor: { ...actor, threadId: "agent-" + i }, todoId: "todo-" + i, key: "dream-build-" + String(i).repeat(64),
    }));
    const api = fixture({
      dreaming: async () => {
        statusReads++;
        await new Promise<void>(resolve => releases.push(resolve));
        return { evaluations: [], scans: [{ actor: open[0]!.actor, at: index + 1, sampled: false, open }] };
      },
      readAutomationSavings: async () => { if (!index) throw new Error("savings offline"); return {}; },
      listThreadTodos: async () => { pages++; return { todos: [] }; },
    });
    return reader.load(api, false, undefined, (data: DreamingSnapshot) => published.push(data.scan!.at));
  });
  expect(releases.length).toBe(requests);
  if (cancel) reader.cancel();
  // Release every pending history read, even when the viewer has gone away.
  let currentDelivered = false;
  for (const index of order) {
    releases[index]!();
    await jobs[index];
    currentDelivered ||= index === requests - 1;
    expect(published).toEqual(!cancel && currentDelivered ? [requests] : []);
  }
  expect(published).toEqual(cancel ? [] : [requests]);
  return { requests, agents, statusReads, pages };
}

it("skips superseded Agent reads when older status replies arrive last", async () => {
  expect((await overlap([1, 0], 2)).pages).toBe(2);
});

it("skips superseded replies on both sides of the current delivery", async () => {
  expect((await overlap([2, 0, 3, 1], 3)).pages).toBe(3);
});

it("starts no Agent reads for a cancelled scope when status finally arrives", async () => {
  expect((await overlap([0], 2, true)).pages).toBe(0);
});

it("drains superseded replies in any order without reading stale cards", async () => {
  const order = fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4 });
  await fc.assert(fc.asyncProperty(order, fc.boolean(), async (delivery, cancel) => {
    expect((await overlap(delivery, 3, cancel)).pages).toBe(cancel ? 0 : 3);
  }), { seed: 2902, numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("bounds review fanout by the current inventory across overlapping refreshes", async () => {
  const sizes = process.env.DREAMING_SCALE ? [2, 4, 8] : [2];
  const measured = [];
  for (const requests of sizes) {
    const order = Array.from({ length: requests }, (_, i) => requests - 1 - i);
    for (const agents of sizes) measured.push(await overlap(order, agents));
  }
  if (process.env.DREAMING_SCALE) console.log(JSON.stringify(measured));
  for (const row of measured) expect(row.pages).toBeLessThanOrEqual(row.agents);
});
