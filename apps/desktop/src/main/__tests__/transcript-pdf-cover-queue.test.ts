import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeThreadAsset } from "../app-server/thread-assets";

const renders = vi.hoisted(() => ({
  started: [] as string[],
  release: [] as Array<() => void>,
}));

vi.mock("../pdf/composer-pdf-preview", () => ({
  renderComposerPdfPreview: async ({ data }: { data: Uint8Array }) => {
    const label = Buffer.from(data).toString("utf8");
    renders.started.push(label);
    await new Promise<void>((resolve) => renders.release.push(resolve));
    return { dataUrl: `data:image/png;base64,${label}`, width: 10, height: 13, pageCount: 1 };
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
