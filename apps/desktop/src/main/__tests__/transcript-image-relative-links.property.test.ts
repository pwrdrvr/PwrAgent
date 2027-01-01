import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { materializeTranscriptImagesForPeer } from "../federation/federation-owner-thread-reads";
import { materializeTranscriptImageUrlsForRenderer } from "../transcript-images";
import { resolveTranscriptFiles } from "../transcript-files";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const SAMPLE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>',
);

function readResponse(text: string): AppServerReadThreadResponse {
  return {
    backend: "codex",
    threadId: "relative-links",
    fetchedAt: 0,
    replay: {
      entries: [{ type: "message", id: "m1", role: "assistant", text }],
      messages: [{ id: "m1", role: "assistant", text }],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
}

function imageSourceUrls(response: AppServerReadThreadResponse): Array<string | undefined> {
  return (response.replay.messages[0]?.parts ?? [])
    .filter((part) => part.type === "image")
    .map((part) => part.sourceUrl);
}

const segment = fc.stringMatching(/^[a-z0-9][a-z0-9 _-]{0,7}$/).filter((value) => value.trim() === value);

/**
 * Rule: a relative Markdown link to an image file opens that image, not its
 * text. The renderer resolves `[graph](target/burst.svg)` through
 * `resolveTranscriptFiles` against the thread's first directory; the owner
 * must materialize the same file as an image part so the link opens the
 * lightbox. Before the fix every relative destination was dropped, so an SVG
 * link fell through to the source-code reader.
 */
describe("relative Markdown image links", () => {
  let tempDir: string;
  let worktree: string;
  let cacheRoot: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-relative-image-links-"));
    worktree = path.join(tempDir, "worktree");
    cacheRoot = path.join(tempDir, "cache");
    await mkdir(worktree);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("materializes the file the transcript file resolver finds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(segment, { minLength: 0, maxLength: 3 }),
        segment,
        fc.constantFrom("svg", "png", "SVG"),
        fc.boolean(),
        async (folders, stem, extension, dotSlash) => {
          const relative = [...folders, `${stem}.${extension}`].join("/");
          const file = path.join(worktree, ...relative.split("/"));
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, extension.toLowerCase() === "svg" ? SAMPLE_SVG : SAMPLE_PNG);
          const destination = `${dotSlash ? "./" : ""}${relative}`.replaceAll(" ", "%20");

          const [resolved] = (await resolveTranscriptFiles(
            { references: [`${dotSlash ? "./" : ""}${relative}`] },
            [worktree],
          )).files;
          expect(resolved?.path).toBe(file);

          const result = await materializeTranscriptImageUrlsForRenderer(
            readResponse(`- [Flame graph](${destination})`),
            { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
            {
              approvedLocalImageRoots: [worktree],
              resolveRelativeImageLinkBase: async () => worktree,
            },
          );
          expect(imageSourceUrls(result)).toEqual([pathToFileURL(resolved!.path).toString()]);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("keeps the shipped counterexample: a relative SVG flame graph in a Codex worktree", async () => {
    const file = path.join(worktree, "ci", "scheduler", "target", "burst.svg");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, SAMPLE_SVG);

    const result = await materializeTranscriptImageUrlsForRenderer(
      readResponse("- [Burst flame graph](ci/scheduler/target/burst.svg)"),
      { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
      {
        approvedLocalImageRoots: [worktree],
        resolveRelativeImageLinkBase: async () => worktree,
      },
    );

    expect(imageSourceUrls(result)).toEqual([pathToFileURL(file).toString()]);
  });

  it("materializes an image named by a Codex file citation", async () => {
    const file = path.join(worktree, "ci", "scheduler", "target", "burst.svg");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, SAMPLE_SVG);

    const result = await materializeTranscriptImageUrlsForRenderer(
      readResponse(`:codex-file-citation{path="${file}" purpose="output"}`),
      { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: [worktree] },
    );

    expect(imageSourceUrls(result)).toEqual([pathToFileURL(file).toString()]);
  });

  it("materializes an image linked after a follow-up that never finished", async () => {
    const file = path.join(worktree, "graph.svg");
    await writeFile(file, SAMPLE_SVG);

    const result = await materializeTranscriptImageUrlsForRenderer(
      readResponse(`Try :codex-followup[fix [x]{prompt="a"} or see [graph](${file})`),
      { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: [worktree] },
    );

    expect(imageSourceUrls(result)).toEqual([pathToFileURL(file).toString()]);
  });

  it("materializes a relative link in a remote viewer's read from the owner's working directory", async () => {
    // The reported case: a remote viewer reads the thread through its owner.
    const file = path.join(worktree, "ci", "scheduler", "target", "burst.svg");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, SAMPLE_SVG);
    const registry = {
      getThreadTranscriptImageRoots: vi.fn(async () => [worktree]),
      getThreadTranscriptRelativeLinkBase: vi.fn(async () => worktree),
      readThread: vi.fn(),
      readThreadTurnReplay: vi.fn(),
    };
    const result = await materializeTranscriptImagesForPeer(
      registry,
      { backend: "codex", threadId: "relative-links" },
      readResponse("- [Burst flame graph](ci/scheduler/target/burst.svg)"),
    );
    expect(imageSourceUrls(result)).toEqual([pathToFileURL(file).toString()]);
    expect(registry.getThreadTranscriptRelativeLinkBase).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "relative-links",
    });
  });

  it("looks up the thread's base and roots once per read, not per message or link", async () => {
    // Scaling budget: a read of many messages with relative image links must
    // not multiply thread lookups (each can list every thread on a miss).
    await writeFile(path.join(worktree, "shared.svg"), SAMPLE_SVG);
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: `m${index}`,
      role: "assistant" as const,
      text: `[a](shared.svg) [b](./shared.svg) [missing](gone-${index}.svg)`,
    }));
    const baseLookups = vi.fn(async () => worktree);
    const rootLookups = vi.fn(async () => [worktree]);
    const result = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        threadId: "relative-links",
        fetchedAt: 0,
        replay: {
          entries: rows.map((row) => ({ type: "message" as const, ...row })),
          messages: rows,
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined },
      { resolveApprovedLocalImageRoots: rootLookups, resolveRelativeImageLinkBase: baseLookups },
    );

    expect(result.replay.messages.map((message) => imageSourceUrls({
      ...result,
      replay: { ...result.replay, messages: [message] },
    }))).toEqual(rows.map(() => [pathToFileURL(path.join(worktree, "shared.svg")).toString()]));
    expect({ base: baseLookups.mock.calls.length, roots: rootLookups.mock.calls.length })
      .toEqual({ base: 1, roots: 1 });
  });

  it("leaves relative links alone without a base, outside approved roots, or as URLs", async () => {
    const outside = path.join(tempDir, "outside.svg");
    await writeFile(outside, SAMPLE_SVG);
    await writeFile(path.join(worktree, "inside.svg"), SAMPLE_SVG);
    const dependencies = { resolveRoot: () => cacheRoot, retainLocalImage: async () => undefined };

    const noBase = await materializeTranscriptImageUrlsForRenderer(
      readResponse("[inside](inside.svg)"),
      dependencies,
      { approvedLocalImageRoots: [worktree] },
    );
    expect(imageSourceUrls(noBase)).toEqual([]);

    const escaped = await materializeTranscriptImageUrlsForRenderer(
      readResponse("[outside](../outside.svg) [remote](https://example.com/inside.svg) [anchor](#inside.svg)"),
      dependencies,
      {
        approvedLocalImageRoots: [worktree],
        resolveRelativeImageLinkBase: async () => worktree,
      },
    );
    expect(imageSourceUrls(escaped)).toEqual([]);
  });
});
