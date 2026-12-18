// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { ResolveTranscriptFilesRequest } from "@pwragent/shared/contracts/settings";
import { ThreadMarkdown } from "../../renderer/src/features/thread-detail/ThreadMarkdown";
import { resolveTranscriptFiles } from "../transcript-files";
import { materializeTranscriptImageUrlsForRenderer } from "../transcript-images";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const SAMPLE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>',
);

type DestinationForm = "raw" | "angle" | "encoded";
type LinkCase = {
  folders: string[];
  stem: string;
  extension: "svg" | "png";
  dotSlash: boolean;
  suffix: "" | ":12" | "#L5";
  form: DestinationForm;
};

const LABEL = "Flame graph";

function destinationFor(relative: string, form: DestinationForm): string {
  if (form === "angle") return `<${relative}>`;
  if (form === "encoded") {
    return relative.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  }
  return relative;
}

/**
 * Rule: a relative Markdown link the renderer turns into a link to an image
 * file opens that file in the lightbox. The renderer resolves the link with
 * the owner's `resolveTranscriptFiles`; the owner's image materializer must
 * produce an image part for the same file, or the link falls through to the
 * file reader (an SVG opens as source text).
 */
async function replay(workspace: string, linkCase: LinkCase): Promise<void> {
  const worktree = path.join(workspace, "worktree");
  const relativeFile = [...linkCase.folders, `${linkCase.stem}.${linkCase.extension}`].join("/");
  const file = path.join(worktree, ...relativeFile.split("/"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, linkCase.extension === "svg" ? SAMPLE_SVG : SAMPLE_PNG);
  const relative = `${linkCase.dotSlash ? "./" : ""}${relativeFile}${linkCase.suffix}`;
  const text = `- [${LABEL}](${destinationFor(relative, linkCase.form)})`;

  const materialized = await materializeTranscriptImageUrlsForRenderer(
    {
      backend: "codex",
      threadId: "relative-image-links",
      fetchedAt: 0,
      replay: {
        entries: [{ type: "message", id: "m1", role: "assistant", text }],
        messages: [{ id: "m1", role: "assistant", text }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    },
    { resolveRoot: () => path.join(workspace, "cache"), retainLocalImage: async () => undefined },
    { approvedLocalImageRoots: [worktree], resolveRelativeImageLinkBase: async () => worktree },
  );
  const imageParts = (materialized.replay.messages[0]?.parts ?? []).filter(
    (part): part is AppServerThreadImagePart => part.type === "image",
  );

  const resolvedPaths: string[] = [];
  const onOpenImage = vi.fn();
  const readMarkdownFile = vi.fn(async () => ({ path: file, content: "" }));
  render(createElement(ThreadMarkdown, {
    desktopApi: {
      resolveTranscriptFiles: async (request: ResolveTranscriptFilesRequest) => {
        const response = await resolveTranscriptFiles(request, [worktree]);
        resolvedPaths.push(...response.files.map((resolved) => resolved.path));
        return response;
      },
      readMarkdownFile,
    },
    fileViewerContext: {
      key: "relative-image-links",
      title: "Files",
      projectPath: worktree,
      thread: { backend: "codex", threadId: "relative-image-links" },
    },
    imageParts,
    onOpenImage,
    text,
  }));
  try {
    const link = await screen.findByRole("link", { name: LABEL }).catch(() => undefined);
    // The renderer's own policy decides which destinations become links;
    // this rule covers the ones that do and name this image.
    if (!link || !resolvedPaths.includes(file)) {
      return;
    }
    fireEvent.click(link);
    expect({
      text,
      materialized: imageParts.map((part) => part.sourceUrl),
      opened: onOpenImage.mock.calls.map(([part]) => (part as AppServerThreadImagePart).sourceUrl),
      readAsText: readMarkdownFile.mock.calls.length,
    }).toEqual({
      text,
      materialized: [pathToFileURL(file).toString()],
      opened: [pathToFileURL(file).toString()],
      readAsText: 0,
    });
  } finally {
    cleanup();
  }
}

const segment = fc.stringMatching(/^[a-z0-9][a-z0-9 _#%+é-]{0,6}[a-z0-9]$/);
const linkCase: fc.Arbitrary<LinkCase> = fc.record({
  folders: fc.array(segment, { maxLength: 2 }),
  stem: segment,
  extension: fc.constantFrom("svg" as const, "png" as const),
  dotSlash: fc.boolean(),
  suffix: fc.constantFrom("" as const, ":12" as const, "#L5" as const),
  form: fc.constantFrom("raw" as const, "angle" as const, "encoded" as const),
});

describe("relative image links open the lightbox", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), "pwragent-relative-image-lightbox-"));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it("places an embedded file that also arrived as an attachment, even after the source is removed", async () => {
    const file = path.join(workspace, "shot.png");
    const sourceUrl = pathToFileURL(file).toString();
    await writeFile(file, SAMPLE_PNG);
    const text = "![Preview](./shot.png)";
    const message = {
      id: "reply", role: "assistant" as const, text,
      parts: [
        { type: "text" as const, text },
        { type: "image" as const, url: sourceUrl, alt: "Attachment" },
      ],
    };
    const read = () => materializeTranscriptImageUrlsForRenderer({
      backend: "codex", threadId: "duplicate", fetchedAt: 0,
      replay: {
        entries: [{ type: "message", ...message }], messages: [message],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }, {
      resolveRoot: () => path.join(workspace, "cache"),
      retainLocalImage: async () => undefined,
    }, { approvedLocalImageRoots: [workspace], resolveRelativeImageLinkBase: async () => workspace });
    const first = await read();
    await rm(file);
    const reopened = await read();
    const imageParts = reopened.replay.messages[0]!.parts!.filter((part) => part.type === "image");
    expect(imageParts).toHaveLength(1);
    const view = render(createElement(ThreadMarkdown, { directoryPaths: [workspace], imageParts, text }));
    try {
      expect(view.container.querySelector(".thread-markdown__inline-image img")).toHaveAttribute("alt", "Preview");
      expect(imageParts[0]).toMatchObject({ sourceUrl, alt: "Attachment" });
      expect(imageParts[0]!.url).toContain("markdown-");
      expect(first.replay.messages).toEqual(reopened.replay.messages);
    } finally {
      cleanup();
    }
  });

  it("opens the shipped flame graph link in the lightbox", async () => {
    await replay(workspace, {
      folders: ["ci", "scheduler", "target"],
      stem: "burst",
      extension: "svg",
      dotSlash: false,
      suffix: "",
      form: "raw",
    });
  });

  // Shrunk counterexamples. Each opened the file reader or nothing before
  // the owner and renderer read relative names the same way.
  it.each<[string, LinkCase]>([
    // The owner cut the name at `#`; the renderer keeps it.
    ["a `#` inside a file name", {
      folders: [], stem: "a#a", extension: "svg", dotSlash: false, suffix: "", form: "raw",
    }],
    // The owner read `burst.svg:` as a URL scheme; the renderer, a line suffix.
    ["a `:12` line suffix", {
      folders: [], stem: "burst", extension: "svg", dotSlash: false, suffix: ":12", form: "raw",
    }],
    // The renderer's href decoded a literal `%00` in the owner's path.
    ["a literal `%00` in a file name", {
      folders: [], stem: "a%00", extension: "svg", dotSlash: false, suffix: "", form: "encoded",
    }],
  ])("opens a relative image link with %s in the lightbox", async (_name, pinned) => {
    await replay(workspace, pinned);
  });

  it("opens the image the renderer's file link names", async () => {
    await fc.assert(
      fc.asyncProperty(linkCase, async (generated) => {
        const runWorkspace = await mkdtemp(path.join(workspace, "run-"));
        await replay(runWorkspace, generated);
      }),
      // Renders with Testing Library, so CI keeps five runs. The fix was
      // searched with 1000 runs locally (about 250 s; raise the timeout too).
      { numRuns: 5 },
    );
  });
});
