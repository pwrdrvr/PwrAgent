import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeThreadAsset } from "../app-server/thread-assets";

const renders = vi.hoisted(() => ({
  started: [] as string[],
  release: [] as Array<(outcome?: "fail") => void>,
  running: 0,
  maxRunning: 0,
}));

vi.mock("../pdf/composer-pdf-preview", () => ({
  renderComposerPdfPreview: async ({ data }: { data: Uint8Array }) => {
    const label = Buffer.from(data).toString("utf8");
    renders.started.push(label);
    renders.running += 1;
    renders.maxRunning = Math.max(renders.maxRunning, renders.running);
    try {
      const outcome = await new Promise<"fail" | undefined>((resolve) => renders.release.push(resolve));
      if (outcome === "fail") throw new Error("pdf.js failed");
      return { dataUrl: `data:image/png;base64,${label}`, width: 10, height: 13, pageCount: 1 };
    } finally {
      renders.running -= 1;
    }
  },
}));

const { clearRetainedTranscriptPdfCoverCache, renderRetainedTranscriptPdfCover } =
  await import("../pdf/transcript-pdf-cover");

const owner = { backend: "claude" as const, threadId: "thread-with-pdfs" };
let testRoot: string;

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-transcript-pdf-queue-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
  renders.started.length = 0;
  renders.release.length = 0;
  renders.running = 0;
  renders.maxRunning = 0;
});

afterEach(async () => {
  clearRetainedTranscriptPdfCoverCache();
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

describe("transcript PDF cover scheduling", () => {
  it("renders one PDF at a time, once per retained copy, and reuses finished covers", async () => {
    const first = await storeThreadAsset(owner, Buffer.from("%PDF-first"), "first.pdf");
    const second = await storeThreadAsset(owner, Buffer.from("%PDF-second"), "second.pdf");

    const firstA = renderRetainedTranscriptPdfCover({ path: first });
    const firstB = renderRetainedTranscriptPdfCover({ path: first });
    const secondA = renderRetainedTranscriptPdfCover({ path: second });
    // File checks finish in any order; whichever document starts first, the
    // other waits for it, and the duplicate request joins the first.
    await vi.waitFor(() => expect(renders.started).toHaveLength(1));
    await flush();
    expect(renders.started).toHaveLength(1);

    renders.release.shift()!();
    await vi.waitFor(() => expect(renders.started).toHaveLength(2));
    expect([...renders.started].sort()).toEqual(["%PDF-first", "%PDF-second"]);
    renders.release.shift()!();

    const [a, b, c] = await Promise.all([firstA, firstB, secondA]);
    expect(a).toBe(b);
    expect(a.dataUrl).toContain("%PDF-first");
    expect(c.dataUrl).toContain("%PDF-second");

    await expect(renderRetainedTranscriptPdfCover({ path: first })).resolves.toBe(a);
    expect(renders.started).toHaveLength(2);
  });
});

describe("transcript PDF cover scheduling, generated", () => {
  type Command = { kind: "request"; file: number } | { kind: "settle"; fail: boolean };
  const command: fc.Arbitrary<Command> = fc.oneof(
    fc.record({ kind: fc.constant("request" as const), file: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant("settle" as const), fail: fc.boolean() }),
  );

  // Rule: main renders one PDF at a time; a file renders again only after its
  // last render failed; every request for a file gets its render's outcome.
  it("renders one at a time, once per file until a render fails", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 16, size: "max" }), async (commands) => {
      clearRetainedTranscriptPdfCoverCache();
      renders.started.length = 0;
      renders.release.length = 0;
      renders.running = 0;
      renders.maxRunning = 0;
      const files = await Promise.all([0, 1, 2].map((index) =>
        storeThreadAsset(owner, Buffer.from(`%PDF-${index}`), `file-${index}.pdf`)));
      const outcomes: Array<{ file: number; result: Promise<"ok" | "fail"> }> = [];
      const settledFails: boolean[] = [];

      for (const step of commands) {
        if (step.kind === "request") {
          outcomes.push({
            file: step.file,
            result: renderRetainedTranscriptPdfCover({ path: files[step.file]! })
              .then(() => "ok" as const, () => "fail" as const),
          });
          await flush();
        } else if (renders.release.length) {
          // Renders run one at a time, so they settle in the order they start.
          settledFails.push(step.fail);
          renders.release.shift()!(step.fail ? "fail" : undefined);
          await flush();
        }
        expect(renders.maxRunning).toBeLessThanOrEqual(1);
      }
      // Drain the rest successfully. A request can still be checking its file
      // when the queue looks empty, so keep releasing until every one settles.
      let unsettled = outcomes.length;
      for (const { result } of outcomes) void result.finally(() => { unsettled -= 1; });
      for (let attempt = 0; unsettled > 0; attempt += 1) {
        if (attempt > 500) throw new Error("Cover requests did not settle");
        if (renders.release.length) {
          renders.release.shift()!();
          settledFails.push(false);
        }
        await flush();
      }

      // Each file's renders: at most one per failure before its first success,
      // plus that success; never a render once it had a cover.
      for (const file of [0, 1, 2]) {
        const starts = renders.started.flatMap((label, index) =>
          label === `%PDF-${file}` ? [settledFails[index]] : []);
        const firstSuccess = starts.indexOf(false);
        expect({ file, rendersAfterCover: firstSuccess === -1 ? 0 : starts.length - firstSuccess - 1 })
          .toEqual({ file, rendersAfterCover: 0 });
      }
      expect(renders.maxRunning).toBeLessThanOrEqual(1);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
});
