import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { readImageFileDimensions } from "../image-dimensions";
import { resetCachedActiveProfileNameForTests } from "../profile";

vi.mock("electron", () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
}));

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/image-dimensions/chromium.png",
);

describe("transcript image dimensions", () => {
  let tempDir: string;

  beforeEach(async () => {
    resetCachedActiveProfileNameForTests();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-image-dimensions-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("sends each owned image's size once per read and never opens other files", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const worktree = path.join(tempDir, "worktree");
    const outside = path.join(tempDir, "outside");
    await Promise.all([mkdir(worktree), mkdir(outside)]);
    const linked = path.join(worktree, "mockup.png");
    const unowned = path.join(outside, "attachment.png");
    await Promise.all([copyFile(fixture, linked), copyFile(fixture, unowned)]);

    const readImageDimensions = vi.fn(readImageFileDimensions);
    const dependencies = {
      resolveRoot: () => path.join(tempDir, "cache"),
      // Retention fails, so the attachment keeps its original, unowned path.
      retainLocalImage: async () => undefined,
      readImageDimensions,
    };
    const text = `![Mockup](${linked})\n\n![Again](${linked})`;
    const message = {
      id: "reply",
      role: "assistant" as const,
      text,
      parts: [
        { type: "text" as const, text },
        { type: "image" as const, url: pathToFileURL(unowned).toString(), alt: "attachment" },
      ],
    };
    const response: AppServerReadThreadResponse = {
      backend: "claude",
      threadId: "sized-images",
      fetchedAt: 0,
      replay: {
        entries: [{ type: "message", ...message }],
        messages: [message],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };

    const result = await materializeTranscriptImageUrlsForRenderer(response, dependencies, {
      approvedLocalImageRoots: [worktree],
    });

    for (const parts of [
      result.replay.messages[0]?.parts,
      result.replay.entries[0]?.type === "message" ? result.replay.entries[0].parts : undefined,
    ]) {
      const images = parts?.filter((part) => part.type === "image") ?? [];
      expect(images.map(({ alt, width, height }) => ({ alt, width, height }))).toEqual([
        { alt: "attachment", width: undefined, height: undefined },
        { alt: "Mockup", width: 301, height: 7 },
      ]);
    }
    // One cached copy, read once although it appears in entries and messages.
    expect(readImageDimensions).toHaveBeenCalledTimes(1);
    expect(readImageDimensions.mock.calls[0]?.[0]).toContain(path.join(tempDir, "cache"));
  });
});
