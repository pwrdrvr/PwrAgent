import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import { materializeTranscriptImageEventForRenderer, materializeTranscriptImageUrlsForRenderer } from "../transcript-images";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// Model an already populated Markdown cache. The filesystem example in
// relative-image-link-lightbox covers a cold read followed by source removal.
const cache = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../host-path-safety", async (importOriginal) => ({
  ...await importOriginal<typeof import("../host-path-safety")>(),
  openSafeRegularFile: cache.open,
}));

const work = path.resolve("work");
const root = path.resolve("cache");
const url = (index: number) => pathToFileURL(path.join(work, `shot-${index}.png`)).href;

async function replay(scheduler: fc.Scheduler, embeds: number[], native: number[]) {
  const schedule = <T>(label: string, value: T) => scheduler.schedule(Promise.resolve(value), label);
  cache.open.mockReset().mockImplementation((file: string) => {
    expect(path.dirname(file)).toBe(root);
    return schedule("cache read", {
      stats: { isFile: () => true, size: 16 },
      handle: { close: () => schedule("close", undefined) },
    });
  });
  const text = embeds.map((index) => `![preview](./shot-${index}.png)`).join("\n\n");
  const images = native.map((index) => ({ type: "image" as const, url: url(index) }));
  const message = {
    id: "m", role: "assistant" as const, text,
    parts: [{ type: "text" as const, text }, ...images],
  };
  const event: AgentEvent = { backend: "codex", notification: { method: "item/completed", params: {
    threadId: "t", turnId: "turn", item: { type: "agentMessage", id: "m", text, content: images },
  } } };
  const deps = {
    resolveRoot: () => root,
    retainLocalImage: () => schedule("retain", undefined),
    readImageDimensions: () => schedule("dimensions", { width: 2, height: 3 }),
  };
  const options = { resolveRelativeImageLinkBase: () => schedule("base", work) };
  const result = Promise.all([
    materializeTranscriptImageEventForRenderer(event, deps, options),
    materializeTranscriptImageUrlsForRenderer({
      backend: "codex", threadId: "t", fetchedAt: 0,
      replay: {
        entries: [{ type: "message", ...message }], messages: [message],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }, deps, options),
  ]);
  let done = false;
  void result.then(() => { done = true; }, () => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  const [live, history] = await result;
  const entry = history.replay.entries[0];
  const projected = [
    live.rendererImageParts,
    history.replay.messages[0]?.parts?.filter((part) => part.type === "image"),
    entry?.type === "message" ? entry.parts?.filter((part) => part.type === "image") : undefined,
  ];
  // One part per distinct file. Every embed, including one supplied as a
  // native file, must remain addressable by its original URL in either order.
  const sources = (parts?: AppServerThreadImagePart[]) => parts?.flatMap((p) => p.sourceUrl ?? []).sort();
  const expected = [...new Set(embeds)].map(url).sort();
  for (const parts of projected) {
    expect(parts).toHaveLength(new Set([...embeds, ...native]).size);
    expect(sources(parts)).toEqual(expected);
    expect(parts).toEqual(live.rendererImageParts);
  }
}

it("keeps the source of an embedded native image on completion and replay", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scheduler, [0], [0])), { numRuns: 1 });
});

it("preserves every placed source as live and history reads interleave", async () => {
  const file = fc.integer({ min: 0, max: 3 });
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(file, { minLength: 1, maxLength: 6, size: "max" }),
    fc.uniqueArray(file, { maxLength: 4, size: "max" }),
    replay,
  ), { numRuns: dstRunCount(10) });
});
