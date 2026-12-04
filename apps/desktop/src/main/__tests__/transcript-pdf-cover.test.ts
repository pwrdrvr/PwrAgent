import { mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storeThreadAsset } from "../app-server/thread-assets";
import {
  clearRetainedTranscriptPdfCoverCache,
  MAX_TRANSCRIPT_PDF_CHUNK_BYTES,
  MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES,
  readRetainedTranscriptPdf,
  readRetainedTranscriptPdfChunk,
  renderRetainedTranscriptPdfCover,
  resolveRetainedTranscriptPdf,
} from "../pdf/transcript-pdf-cover";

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
  clearRetainedTranscriptPdfCoverCache();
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

  it("refuses a retained attachment that is not a PDF, for rendering and for opening", async () => {
    const retained = await storeThreadAsset(owner, Buffer.from("#!/bin/sh\necho hi\n"), "deploy.command");
    await expect(renderRetainedTranscriptPdfCover({ path: retained }))
      .rejects.toThrow("not a PDF");
    await expect(resolveRetainedTranscriptPdf({ path: retained }))
      .rejects.toThrow("not a PDF");
  });

  it("resolves only a retained PDF for opening", async () => {
    const retained = await storeThreadAsset(
      owner,
      await readFile(jeepStickerPageFixture),
      "sticker.pdf",
    );
    await expect(resolveRetainedTranscriptPdf({ path: retained }))
      .resolves.toMatch(/sticker\.pdf$/);
    await expect(resolveRetainedTranscriptPdf({ path: "/Applications/Calculator.app" }))
      .rejects.toThrow("Only attachments retained with a thread");
  });
});

// The default app picks its handler by name: a retained file that only starts
// with "%PDF-" must not open unless it is named .pdf, even through a link.
// Model-based search found `tool.sh` with a "%PDF-" prefix resolving for
// opening; covers and the Files window's byte read still accept any name.
describe("opening a retained PDF in the default app", () => {
  const signed = Buffer.from("%PDF-1.7\necho hi\n");

  it.each([
    ["sticker.pdf", true],
    ["SCAN.PDF", true],
    ["tool.sh", false],
    ["run.command", false],
    ["Jeep", false],
    ["report.pdf.command", false],
    ["page.html", false],
  ])("%s opens: %s", async (name, opens) => {
    const retained = await storeThreadAsset(owner, signed, name);
    const resolved = resolveRetainedTranscriptPdf({ path: retained });
    if (opens) {
      // Resolved through realpath, so compare the name the default app sees.
      await expect(resolved.then((opened) => path.basename(opened))).resolves.toBe(name);
    } else {
      await expect(resolved).rejects.toThrow("Only a retained file named .pdf opens in the default app.");
    }
    // The viewer's byte read does not depend on the name.
    await expect(readRetainedTranscriptPdf({ path: retained })).resolves.toBeDefined();
  });

  it("judges a link by the file it resolves to", async () => {
    const script = await storeThreadAsset(owner, signed, "run.command");
    const alias = path.join(path.dirname(script), "alias.pdf");
    await symlink(script, alias);
    await expect(resolveRetainedTranscriptPdf({ path: alias }))
      .rejects.toThrow("Only a retained file named .pdf opens in the default app.");
  });
});

describe("retained transcript PDF reads", () => {
  it("returns the retained copy's exact bytes", async () => {
    const bytes = await readFile(jeepStickerPageFixture);
    const retained = await storeThreadAsset(owner, bytes, "sticker.pdf");

    const { data } = await readRetainedTranscriptPdf({ path: retained });

    expect(data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(data).equals(bytes)).toBe(true);
  });

  it("refuses a PDF outside the thread asset store, even through a link inside it", async () => {
    const outside = path.join(testRoot, "outside.pdf");
    await writeFile(outside, await readFile(jeepStickerPageFixture));
    await expect(readRetainedTranscriptPdf({ path: outside }))
      .rejects.toThrow("Only attachments retained with a thread");

    const retained = await storeThreadAsset(owner, Buffer.from("%PDF-placeholder"), "real.pdf");
    const alias = path.join(path.dirname(retained), "alias.pdf");
    await symlink(outside, alias);
    await expect(readRetainedTranscriptPdf({ path: alias }))
      .rejects.toThrow("Only attachments retained with a thread");
  });

  it("refuses the asset store's directories, which are not files", async () => {
    const retained = await storeThreadAsset(owner, Buffer.from("%PDF-1.7"), "a.pdf");
    await expect(readRetainedTranscriptPdf({ path: path.dirname(retained) })).rejects.toThrow();
  });

  it.each([
    ["a relative path", "sticker.pdf"],
    ["an empty path", "  "],
    ["a missing retained path", "/nonexistent/thread-assets/sticker.pdf"],
    ["a non-string path", 42],
  ])("refuses %s", async (_label, candidate) => {
    await expect(readRetainedTranscriptPdf({ path: candidate as string })).rejects.toThrow();
  });

  it("serves a retained attachment exactly when it starts with the PDF signature", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ maxLength: 32 }),
          fc.uint8Array({ maxLength: 32 }).map((tail) =>
            Uint8Array.from([...Buffer.from("%PDF-"), ...tail])),
        ),
        async (bytes) => {
          const data = Buffer.from(bytes);
          const retained = await storeThreadAsset(owner, data, "candidate.pdf");
          const signed = data.subarray(0, 5).equals(Buffer.from("%PDF-"));
          const read = readRetainedTranscriptPdf({ path: retained });
          if (signed) {
            expect(Buffer.from((await read).data).equals(data)).toBe(true);
          } else {
            await expect(read).rejects.toThrow("not a PDF");
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("reads a retained PDF in bounded chunks with the same guard and 64 MB ceiling", async () => {
    const bytes = await readFile(jeepStickerPageFixture);
    const retained = await storeThreadAsset(owner, bytes, "sticker.pdf");
    const chunkSize = 1024;
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < bytes.byteLength;) {
      const response = await readRetainedTranscriptPdfChunk({
        path: retained,
        offset,
        maxBytes: chunkSize,
      });
      expect(response.totalBytes).toBe(bytes.byteLength);
      expect(response.offset).toBe(offset);
      const decoded = Buffer.from(response.dataBase64, "base64");
      expect(decoded.byteLength).toBe(response.bytesRead);
      chunks.push(decoded);
      offset += response.bytesRead;
    }
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);

    // Invalid offsets and chunk sizes are rejected.
    await expect(readRetainedTranscriptPdfChunk({ path: retained, offset: -1 }))
      .rejects.toThrow("Invalid PDF read offset.");
    await expect(readRetainedTranscriptPdfChunk({ path: retained, offset: bytes.byteLength }))
      .rejects.toThrow("Invalid PDF read offset.");
    await expect(readRetainedTranscriptPdfChunk({ path: retained, maxBytes: 0 }))
      .rejects.toThrow("Invalid PDF read chunk size.");

    // Outside paths and non-PDFs are rejected by the same guard.
    const outside = path.join(testRoot, "outside-chunk.pdf");
    await writeFile(outside, "%PDF-1.7\n");
    await expect(readRetainedTranscriptPdfChunk({ path: outside }))
      .rejects.toThrow("Only attachments retained with a thread");

    // Sparse files exercise the exact 64 MB ceiling without writing 64 MB to disk.
    const exactMax = await storeThreadAsset(owner, Buffer.from("%PDF-1.7\n"), "exact-max.pdf");
    const exactHandle = await open(exactMax, "r+");
    try {
      await exactHandle.truncate(MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES);
    } finally {
      await exactHandle.close();
    }
    const clamped = await readRetainedTranscriptPdfChunk({
      path: exactMax,
      offset: 0,
      maxBytes: MAX_TRANSCRIPT_PDF_CHUNK_BYTES * 4,
    });
    expect(clamped.totalBytes).toBe(MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES);
    expect(clamped.bytesRead).toBe(MAX_TRANSCRIPT_PDF_CHUNK_BYTES);
    expect(Buffer.from(clamped.dataBase64, "base64").subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const tailOffset = MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES - 512;
    const tail = await readRetainedTranscriptPdfChunk({
      path: exactMax,
      offset: tailOffset,
      maxBytes: MAX_TRANSCRIPT_PDF_CHUNK_BYTES,
    });
    expect(tail.offset).toBe(tailOffset);
    expect(tail.bytesRead).toBe(512);

    const oversized = await storeThreadAsset(owner, Buffer.from("%PDF-1.7\n"), "oversized.pdf");
    const overHandle = await open(oversized, "r+");
    try {
      await overHandle.truncate(MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES + 1);
    } finally {
      await overHandle.close();
    }
    await expect(readRetainedTranscriptPdfChunk({ path: oversized }))
      .rejects.toThrow("This PDF is too large to preview.");
    await expect(readRetainedTranscriptPdf({ path: oversized }))
      .rejects.toThrow("This PDF is too large to preview.");
  });
});
