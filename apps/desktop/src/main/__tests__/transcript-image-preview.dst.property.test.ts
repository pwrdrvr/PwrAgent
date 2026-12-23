import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyTranscriptImagePreviewOriginal, registerClipboardIpcHandlers } from "../shell/ipc/clipboard";
import { createCachedFederatedImageResolver, type FederatedTranscriptImageResponse } from "../transcript-images";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const mocks = vi.hoisted(() => ({
  clipboard: undefined as string | undefined,
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  listeners: new Map<string, () => void>(),
}));

vi.mock("electron", () => ({
  clipboard: {
    write: async (items: Array<{ data: Record<string, Blob> }>) => {
      mocks.clipboard = (await items[0]!.data["image/png"]!.text()).slice(8);
    },
    writeText: async (text: string) => { mocks.clipboard = text; },
  },
  ClipboardItem: class { constructor(public data: Record<string, Blob>) {} },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) => {
      mocks.handlers.set(channel, handler);
    },
    on: (channel: string, listener: () => void) => { mocks.listeners.set(channel, listener); },
    removeAllListeners: vi.fn(),
    removeHandler: vi.fn(),
  },
  nativeImage: { createFromBuffer: (bytes: Buffer) => ({ isEmpty: () => false, toPNG: () => bytes }) },
  protocol: {},
  webContents: {},
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));

const png = (label: string) =>
  Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(label)]).toString("base64");

type Request = { url: "a" | "b"; preview: boolean };
type CacheScenario = {
  /** What the owner does with a preview request: scale it, or send the original. */
  ownerScales: boolean;
  /** Which RPCs fail, by the order the owner receives them. */
  failures: number[];
  requests: Request[];
};

/**
 * Every request may overlap every other: a frame loading, its alpha probe, and
 * the lightbox opening on it. The model is what the viewer is owed, not how
 * the cache is built.
 */
async function replayCache({ ownerScales, failures, requests }: CacheScenario, scheduler: fc.Scheduler) {
  const transfers: string[] = [];
  let received = 0;
  const resolve = createCachedFederatedImageResolver(async ({ url, preview }) => {
    const failed = failures.includes(received++);
    const scaled = ownerScales && preview === true;
    const reply: FederatedTranscriptImageResponse = {
      dataBase64: png(`${url}:${scaled ? "preview" : "original"}`),
      mimeType: "image/png",
      ...(scaled ? { preview: true } : {}),
    };
    await scheduler.schedule(Promise.resolve(), `${url}:${preview ? "preview" : "original"}`);
    if (failed) throw new Error("peer unavailable");
    transfers.push(`${url}:${scaled ? "preview" : "original"}`);
    return reply;
  });
  let settled = 0;
  const outcomes = requests.map(async ({ url, preview }) => {
    try {
      const { dataBase64 } = await resolve({ instanceId: "owner", url, ...(preview ? { preview: true } : {}) });
      const allowed = preview ? [png(`${url}:preview`), png(`${url}:original`)] : [png(`${url}:original`)];
      expect(allowed).toContain(dataBase64);
      return "served";
    } catch (error) {
      if ((error as Error).message !== "peer unavailable") throw error;
      return "failed";
    } finally {
      settled += 1;
    }
  });
  await drainSchedulerUntil(scheduler, () => settled === requests.length);
  const results = await Promise.all(outcomes);
  // Nothing crosses the wire twice, whatever overlaps.
  expect([...transfers].sort()).toEqual([...new Set(transfers)].sort());
  // Only the owner's own failure fails a request.
  if (failures.length === 0) expect(results).not.toContain("failed");
}

const request = fc.record({ url: fc.constantFrom("a" as const, "b" as const), preview: fc.boolean() });

describe("overlapping reads of one peer image", () => {
  it.each<[string, CacheScenario]>([
    ["the lightbox opens while an older owner sends the frame's original", {
      ownerScales: false, failures: [], requests: [{ url: "a", preview: true }, { url: "a", preview: false }],
    }],
    ["a frame mounts while the lightbox loads the same original", {
      ownerScales: false, failures: [], requests: [{ url: "a", preview: false }, { url: "a", preview: true }],
    }],
  ])("transfers it once when %s", async (_label, scenario) => {
    await replayCache(scenario, fc.schedulerFor([1, 2]));
  });

  it("opens the original even when the preview it overlaps fails", async () => {
    let calls = 0;
    const resolve = createCachedFederatedImageResolver(async ({ preview }) => {
      calls += 1;
      if (preview) throw new Error("peer unavailable");
      return { dataBase64: png("a:original"), mimeType: "image/png" };
    });
    const frame = resolve({ instanceId: "owner", url: "a", preview: true });
    const opened = resolve({ instanceId: "owner", url: "a" });
    await expect(frame).rejects.toThrow("peer unavailable");
    await expect(opened).resolves.toMatchObject({ dataBase64: png("a:original") });
    expect(calls).toBe(2);
  });

  it("holds for any overlap, order and failure", async () => {
    await fc.assert(fc.asyncProperty(
      fc.record({
        ownerScales: fc.boolean(),
        failures: fc.uniqueArray(fc.nat({ max: 5 }), { maxLength: 2 }),
        requests: fc.array(request, { minLength: 1, maxLength: 8, size: "max" }),
      }),
      fc.scheduler(),
      replayCache,
    ), { numRuns: dstRunCount(25) });
  });
});

/** "native" is Cmd+C or a Copy menu item: the browser writes, the preload signals. */
type Copy = { kind: "image" | "text" | "native"; name: string };

function copyNatively(name: string): Promise<void> {
  mocks.listeners.get("clipboard:native-copy")?.();
  mocks.clipboard = name;
  return Promise.resolve();
}

/** The clipboard holds whatever the operator copied last, however slow a peer is. */
async function replayCopies(copies: Copy[], scheduler: fc.Scheduler) {
  mocks.clipboard = undefined;
  registerClipboardIpcHandlers({
    resolveFederatedImage: async ({ url }) => {
      await scheduler.schedule(Promise.resolve(), url);
      return { dataBase64: png(decodeURIComponent(url.split("/").at(-1)!)), mimeType: "image/png" };
    },
  });
  const writeText = mocks.handlers.get("clipboard:write-text")!;
  let settled = 0;
  for (const { kind, name } of copies) {
    const copied = kind === "native"
      ? copyNatively(name)
      : kind === "text"
      ? writeText({}, name)
      : copyTranscriptImagePreviewOriginal(
          `pwragent-image://federation/owner/${encodeURIComponent(`pwragent-image://file/${name}`)}?preview=1`,
        );
    void copied.finally(() => { settled += 1; });
  }
  await drainSchedulerUntil(scheduler, () => settled === copies.length);
  expect(mocks.clipboard).toBe(copies.at(-1)!.name);
}

describe("copying the original of a preview", () => {
  beforeEach(() => mocks.handlers.clear());

  it.each(["text", "native"] as const)("does not replace a %s copy made while the original was loading", async (kind) => {
    await replayCopies([{ kind: "image", name: "slow" }, { kind, name: "newer" }], fc.schedulerFor([1]));
  });

  it("leaves the last copy on the clipboard in any completion order", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        kind: fc.constantFrom("image" as const, "text" as const, "native" as const),
        name: fc.constantFrom("one", "two", "three"),
      }), { minLength: 1, maxLength: 5, size: "max" }),
      fc.scheduler(),
      replayCopies,
    ), { numRuns: dstRunCount(25) });
  });
});
