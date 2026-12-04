import "@testing-library/jest-dom/vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { MarkdownRenderingOptionsProvider } from "../../../lib/markdown-rendering-options";
import { TranscriptMessage } from "../TranscriptMessage";
import {
  imagePath,
  markdownFor,
  materializedPart,
  TOOL_IMAGE,
  type Placement,
} from "./markdown-placed-images-fixtures";

// Rule: an image the Markdown places with image syntax renders where it was
// written (a paragraph, a table cell, a list item) and nowhere else. The
// message's image strip shows every other image part exactly once: tool and
// attachment images, images the text only links to, and image syntax inside
// code, which is an example rather than a placement.

function assistantMessage(text: string, parts: AppServerThreadImagePart[], math = false) {
  const message: AppServerThreadMessageEntry = {
    type: "message",
    id: "placed-images",
    role: "assistant",
    text,
    parts: [{ type: "text", text }, ...parts],
  };
  return (
    <MarkdownRenderingOptionsProvider mathEnabled={math} incrementalEnabled={false}>
      <TranscriptMessage
        parentThreadId="placed-images-thread"
        parentThreadBackend="claude"
        skills={[]}
        desktopApi={{ copyText: async () => undefined }}
        message={message}
        onOpenImage={() => undefined}
      />
    </MarkdownRenderingOptionsProvider>
  );
}

function renderAssistant(text: string, parts: AppServerThreadImagePart[], math = false) {
  return render(assistantMessage(text, parts, math));
}

function where(image: HTMLImageElement): "strip" | "td" | "li" | "paragraph" | "other" {
  if (image.closest(".transcript-message__image-grid")) return "strip";
  if (!image.closest(".thread-markdown__inline-image")) return "other";
  if (image.closest("td")) return "td";
  if (image.closest("li")) return "li";
  return image.closest("p") ? "paragraph" : "other";
}

const EXPECTED_LOCATION: Record<Placement, ReturnType<typeof where>> = {
  paragraph: "paragraph",
  table: "td",
  list: "li",
  link: "strip",
  code: "strip",
};

function expectEachImageOnceInPlace(
  container: HTMLElement,
  placements: readonly Placement[],
  withToolImage: boolean,
): void {
  placements.forEach((placement, index) => {
    const images = [...container.querySelectorAll<HTMLImageElement>(`img[alt="shot-${index}"]`)];
    expect(images.map(where), `shot-${index} placed by ${placement}`)
      .toEqual([EXPECTED_LOCATION[placement]]);
  });
  const toolImages = [...container.querySelectorAll<HTMLImageElement>('img[alt="tool-capture"]')];
  expect(toolImages.map(where)).toEqual(withToolImage ? ["strip"] : []);
}

const placementArbitrary = fc.constantFrom<Placement>("paragraph", "table", "list", "link", "code");

describe("images placed in Markdown", () => {
  afterEach(cleanup);

  it("renders each image once: placed ones where written, the rest in the strip", () => {
    fc.assert(fc.property(
      fc.array(placementArbitrary, { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      (placements, withToolImage) => {
        cleanup();
        const parts = placements.map((_, index) => materializedPart(index));
        if (withToolImage) parts.push(TOOL_IMAGE);
        const { container } = renderAssistant(markdownFor(placements), parts);
        expectEachImageOnceInPlace(container, placements, withToolImage);
      },
    ), { numRuns: 5 });
  });

  // The report that found this: a before/after table rendered empty cells
  // while both screenshots sat in a strip outside the table.
  it("renders a before/after table with its images in their cells", () => {
    const text = [
      "**Before / after**:",
      "",
      "| Before | After |",
      "|---|---|",
      `| ![before](${imagePath(0)}) | ![after](${imagePath(1)}) |`,
    ].join("\n");
    const parts = [
      { ...materializedPart(0), alt: "before" },
      { ...materializedPart(1), alt: "after" },
    ];
    const { container } = renderAssistant(text, parts);

    const cells = [...container.querySelectorAll("td")];
    expect(cells.map((cell) => cell.querySelector("img")?.getAttribute("alt"))).toEqual(["before", "after"]);
    expect(container.querySelector(".transcript-message__image-grid")).toBeNull();
    expect(container.querySelector("table")).toHaveAttribute("data-images", "true");
  });

  it("keeps an image the text only links to in the strip", () => {
    const { container } = renderAssistant(
      `The capture is at [shot-0.png](${imagePath(0)}).`,
      [materializedPart(0)],
    );
    expectEachImageOnceInPlace(container, ["link"], false);
  });

  it("renders one image placed twice at both places, each with its own alt", () => {
    const { container } = renderAssistant(
      `![First](${imagePath(0)})\n\n![Second look](${imagePath(0)})`,
      [materializedPart(0)],
    );
    const images = [...container.querySelectorAll<HTMLImageElement>(".thread-markdown__inline-image img")];
    expect(images.map((image) => image.getAttribute("alt"))).toEqual(["First", "Second look"]);
    expect(container.querySelector(".transcript-message__image-grid")).toBeNull();
  });

  it("leaves a linked image's click to its link instead of nesting a lightbox button", () => {
    const { container } = renderAssistant(
      `[![shot-0](${imagePath(0)})](https://example.com/pull/1)`,
      [materializedPart(0)],
    );
    const link = container.querySelector("a")!;
    expect(link.querySelector("img")).toHaveAttribute("alt", "shot-0");
    expect(link.querySelector("button")).toBeNull();
    expect(container.querySelector(".transcript-message__image-grid")).toBeNull();
  });

  it("keeps a table compact when its images render as text", () => {
    const { container } = renderAssistant(
      "| Badge |\n|---|\n| ![ci](https://example.com/badge.svg) |",
      [],
    );
    expect(container.querySelector("table")).not.toHaveAttribute("data-images");
  });

  // The counterexamples below came from a model over math, GFM and the
  // incremental renderer. A parse outside the renderer misjudged both, so the
  // strip now follows what the Markdown actually rendered.
  it("keeps an image inside rendered math in the strip instead of losing it", async () => {
    const { container } = renderAssistant(`Math $![shot-0](${imagePath(0)})$ end`, [materializedPart(0)], true);
    await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull(), { timeout: 4000 });
    await waitFor(() => expectEachImageOnceInPlace(container, ["link"], false));
  });

  it("shows an image in a GFM footnote once, in the footnote", () => {
    const { container } = renderAssistant(
      `Note[^n0]\n\n[^n0]: ![shot-0](${imagePath(0)})`,
      [materializedPart(0)],
    );
    const images = [...container.querySelectorAll<HTMLImageElement>('img[alt="shot-0"]')];
    // GFM renders footnotes as a list, so the image sits in its item.
    expect(images.map(where)).toEqual(["li"]);
    expect(images[0].closest("[data-footnotes]")).not.toBeNull();
    expect(container.querySelector(".transcript-message__image-grid")).toBeNull();
  });

  it("moves an image to the strip when math rendering turns on after mount", async () => {
    const text = `Math $![shot-0](${imagePath(0)})$ end`;
    const view = render(assistantMessage(text, [materializedPart(0)], false));
    expectEachImageOnceInPlace(view.container, ["paragraph"], false);
    view.rerender(assistantMessage(text, [materializedPart(0)], true));
    await waitFor(() => expect(view.container.querySelector(".katex")).not.toBeNull(), { timeout: 4000 });
    await waitFor(() => expectEachImageOnceInPlace(view.container, ["link"], false));
  });

  it("shows a placed image once even when the text also links to it", () => {
    const { container } = renderAssistant(
      `![shot-0](${imagePath(0)})\n\nOpen [the file](${imagePath(0)}).`,
      [materializedPart(0)],
    );
    expect([...container.querySelectorAll<HTMLImageElement>('img[alt="shot-0"]')].map(where))
      .toEqual(["paragraph"]);
  });
});
