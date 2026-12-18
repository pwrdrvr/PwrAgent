import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const fsCounters = vi.hoisted(() => ({
  realpath: 0,
  open: 0,
  readCalls: 0,
  shortReadCapBytes: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      fsCounters.realpath += 1;
      return await actual.realpath(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      fsCounters.open += 1;
      const handle = await actual.open(...args);
      if (fsCounters.shortReadCapBytes > 0) {
        const origRead = handle.read.bind(handle);
        handle.read = (async (
          buffer: NodeJS.ArrayBufferView,
          offset?: number | null,
          length?: number | null,
          position?: number | bigint | null,
        ) => {
          fsCounters.readCalls += 1;
          const cap = fsCounters.shortReadCapBytes;
          const reqLen = typeof length === "number" ? Math.min(length, cap) : cap;
          return await origRead(buffer as Buffer, offset ?? 0, reqLen, position ?? null);
        }) as typeof handle.read;
      }
      return handle;
    },
  };
});

import { pathToFileURL } from "node:url";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { readSafeRegularFileBounded } from "../host-path-safety";
import { materializeTranscriptImageUrlsForRenderer, resolveTranscriptImageProtocolRequest } from "../transcript-images";
import { resolveTranscriptFiles } from "../transcript-files";
import { readHtmlPreviewAssets } from "../html-preview-assets";
import { FederationFilePullReader } from "../federation/federation-file-pull";
import { readRetainedTranscriptPdf, renderRetainedTranscriptPdfCover } from "../pdf/transcript-pdf-cover";
import { readRetainedTranscriptAudio } from "../app-server/transcript-audio";

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);

describe("host path hardening scaling regressions", () => {
  let root: string;
  let approvedRoots: string[];
  let imagesDir: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pwragent-host-scaling-"));
    approvedRoots = [];
    for (let i = 0; i < 8; i += 1) {
      const dir = path.join(root, `approved-root-${i}`);
      await mkdir(dir, { recursive: true });
      approvedRoots.push(dir);
    }
    imagesDir = approvedRoots[0]!;
    for (let i = 0; i < 16; i += 1) {
      await writeFile(path.join(imagesDir, `img-${i}.png`), VALID_PNG);
    }
    await writeFile(path.join(imagesDir, "chunked-1mb.bin"), Buffer.alloc(1024 * 1024, 0x42));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("canonicalizes approved and PwrAgent roots once per materialization pass (O(N + M), not O(N * M))", async () => {
    const imageCount = 16;
    const rootCount = approvedRoots.length;
    const cacheRoot = path.join(root, "cache");
    const text = Array.from(
      { length: imageCount },
      (_, i) => `![img${i}](${path.join(imagesDir, `img-${i}.png`)})`,
    ).join("\n");

    fsCounters.realpath = 0;
    const result = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        threadId: "scaling-thread",
        fetchedAt: 1,
        replay: {
          entries: [{ type: "message", id: "m1", role: "assistant", text }],
          messages: [{ id: "m1", role: "assistant", text }],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: approvedRoots },
    );

    const images = (result.replay.messages[0]?.parts ?? []).filter((part) => part.type === "image");
    expect(images).toHaveLength(imageCount);
    // Expected: N image realpaths + M approved-root realpaths + at most 4 PwrAgent/Codex roots.
    // Pre-fix O(N * M) code ran 16 * (4 + 8) = 192 realpaths here.
    expect(fsCounters.realpath).toBeLessThanOrEqual(imageCount + rootCount + 4);
  });

  it("does not drop to 1-byte reads on short-read filesystems in readSafeRegularFileBounded", async () => {
    const filePath = path.join(imagesDir, "chunked-1mb.bin");
    fsCounters.shortReadCapBytes = 64 * 1024;
    fsCounters.readCalls = 0;
    try {
      const { bytes, stats } = await readSafeRegularFileBounded(filePath, {
        maxBytes: 2 * 1024 * 1024,
      });
      expect(bytes.byteLength).toBe(stats.size);
      // 1 MiB / 64 KiB = 16 full chunks + 1 EOF read = 17 calls.
      // Pre-fix code alternated 64 KiB and 1-byte reads (32 calls).
      expect(fsCounters.readCalls).toBe(17);
    } finally {
      fsCounters.shortReadCapBytes = 0;
    }
  });

  it("rejects unapproved UNC and native device paths before touching the target filesystem", async () => {
    // Windows interprets /dev/fd as a disk path on the current drive.
    const devicePath = (posix: string, windows: string) =>
      process.platform === "win32" ? path.join(imagesDir, windows) : posix;
    const thread = {
      id: "t1",
      source: "codex",
      projectKey: imagesDir,
      linkedDirectories: [],
    } as unknown as AppServerThreadSummary;
    const pullReader = new FederationFilePullReader({
      permissions: () => ({ filePull: true, filePullOutsideThreadDirectories: true }),
      resolveThread: async () => thread,
    });

    const reset = () => {
      fsCounters.realpath = 0;
      fsCounters.open = 0;
    };

    // 1. Retained PDF reader & cover renderer (falsifies reverting pre-FS guard in withRetainedPdf).
    reset();
    await expect(readRetainedTranscriptPdf({ path: "//evil.example/share/a.pdf" })).rejects.toThrow();
    await expect(renderRetainedTranscriptPdfCover({ path: devicePath("/dev/fd/3", "NUL.pdf") })).rejects.toThrow();
    expect({ realpath: fsCounters.realpath, open: fsCounters.open }).toEqual({ realpath: 0, open: 0 });

    // 2. Retained audio reader (falsifies reverting pre-FS guard in readRetainedTranscriptAudio).
    reset();
    await expect(readRetainedTranscriptAudio({ path: "//evil.example/share/a.wav" })).rejects.toThrow();
    await expect(readRetainedTranscriptAudio({ path: devicePath("/dev/fd/3", "NUL.wav") })).rejects.toThrow();
    expect({ realpath: fsCounters.realpath, open: fsCounters.open }).toEqual({ realpath: 0, open: 0 });

    // 3. Transcript image protocol resolver.
    reset();
    const devImgFileUrl = pathToFileURL(devicePath("/dev/fd/999.png", "NUL.png")).href;
    const devImgUrl = `pwragent-image://file/${encodeURIComponent(devImgFileUrl)}`;
    expect(await resolveTranscriptImageProtocolRequest(devImgUrl)).toMatchObject({ ok: false, status: 403 });
    expect({ realpath: fsCounters.realpath, open: fsCounters.open }).toEqual({ realpath: 0, open: 0 });

    // 4. HTML preview assets reader.
    reset();
    expect(await readHtmlPreviewAssets({ path: "//evil.example/share/index.html", refs: ["a.css"] })).toMatchObject({
      assets: [],
      error: "This file is not an HTML page.",
    });
    expect({ realpath: fsCounters.realpath, open: fsCounters.open }).toEqual({ realpath: 0, open: 0 });

    // 5. Federation file pull reader.
    reset();
    await expect(
      pullReader.readMarkdown({ path: "//evil.example/share/notes.md", thread: { backend: "codex", threadId: "t1" } }),
    ).rejects.toThrow();
    await expect(
      pullReader.readMarkdown({
        path: devicePath("/dev/fd/3.md", "NUL.md"),
        thread: { backend: "codex", threadId: "t1" },
      }),
    ).rejects.toThrow();
    expect({ realpath: fsCounters.realpath, open: fsCounters.open }).toEqual({ realpath: 0, open: 0 });

    // 6. Transcript file resolution: zero `realpath` calls on rejected UNC/device targets
    // (resolveCanonicalPwragentRoots still runs up to 2 root checks, so verify only `open === 0`
    // and `realpath <= 2` across many rejected references).
    reset();
    const resolved = await resolveTranscriptFiles(
      {
        references: [
          "//evil.example/share/a.md",
          "//wsl.localhost/Ubuntu/home/user/b.md",
          devicePath("/dev/fd/3", "NUL"),
          devicePath("/proc/self/environ", "CON"),
        ],
      },
      [imagesDir],
    );
    expect(resolved.files).toEqual([]);
    expect(fsCounters.open).toBe(0);
    expect(fsCounters.realpath).toBeLessThanOrEqual(2);
  });
});
