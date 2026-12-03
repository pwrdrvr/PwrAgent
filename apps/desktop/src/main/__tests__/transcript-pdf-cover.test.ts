import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeThreadAsset } from "../app-server/thread-assets";
import { renderRetainedTranscriptPdfCover } from "../pdf/transcript-pdf-cover";

const jeepStickerPageFixture = fileURLToPath(
  new URL("./fixtures/pdf/jeep-sticker-page-size.pdf", import.meta.url),
);
const owner = { backend: "claude" as const, threadId: "thread-with-pdf" };

let testRoot: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-transcript-pdf-cover-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

describe("transcript PDF covers", () => {
  it("renders page one of a PDF the thread retained", async () => {
    const retained = await storeThreadAsset(
      owner,
      await readFile(jeepStickerPageFixture),
      "sticker.pdf",
    );

    await expect(renderRetainedTranscriptPdfCover({ path: retained })).resolves.toMatchObject({
      dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
      pageCount: 1,
    });
  });

  it("refuses a PDF outside the thread asset store, even through a link inside it", async () => {
    const outside = path.join(testRoot, "outside.pdf");
    await writeFile(outside, await readFile(jeepStickerPageFixture));
    await expect(renderRetainedTranscriptPdfCover({ path: outside }))
      .rejects.toThrow("Only attachments retained with a thread");

    const retained = await storeThreadAsset(owner, Buffer.from("%PDF-placeholder"), "real.pdf");
    const alias = path.join(path.dirname(retained), "alias.pdf");
    await symlink(outside, alias);
    await expect(renderRetainedTranscriptPdfCover({ path: alias }))
      .rejects.toThrow("Only attachments retained with a thread");
  });

  it.each([
    ["a relative path", "sticker.pdf"],
    ["an empty path", "  "],
    ["a missing retained path", "/nonexistent/thread-assets/sticker.pdf"],
  ])("refuses %s", async (_label, candidate) => {
    await expect(renderRetainedTranscriptPdfCover({ path: candidate })).rejects.toThrow();
  });

  it("refuses a retained attachment that is not a PDF", async () => {
    const retained = await storeThreadAsset(owner, Buffer.from("plain text"), "notes.pdf");
    await expect(renderRetainedTranscriptPdfCover({ path: retained }))
      .rejects.toThrow("not a PDF");
  });
});
