import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { splitFilePath } from "../FileViewerHeader";
import { TranscriptMessage } from "../TranscriptMessage";
import { materializedPart } from "./markdown-placed-images-fixtures";

vi.mock("../FileViewerHeader", { spy: true });
vi.mock("mdast-util-from-markdown", { spy: true });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function fixture(count: number) {
  let reads = 0;
  const parts = Array.from({ length: count }, (_, index) => {
    const part = materializedPart(index);
    return { ...part, get sourceUrl() { reads += 1; return part.sourceUrl; } };
  });
  const message = (text: string, images = parts) => (
    <TranscriptMessage
      parentThreadId="thread"
      parentThreadBackend="codex"
      directoryPaths={["/work"]}
      skills={[]}
      message={{ type: "message", id: "reply", role: "assistant", text, parts: [{ type: "text", text }, ...images] }}
    />
  );
  return { message, reads: () => reads };
}

function tables(count: number) {
  return Array.from({ length: count }, (_, i) =>
    `| A | B | C | D |\n|---|---|---|---|\n| ![preview](.local/shot-${i}.png) | b | c | d |`,
  ).join("\n\n");
}

function missing(count: number) {
  return Array.from({ length: count }, (_, i) => `![missing](/absent/unrelated-${i}.png)`).join("\n\n");
}

it("shares one source index across wide tables in a message", () => {
  const { message, reads } = fixture(12);
  const { container } = render(message(tables(12)));
  expect(container.querySelectorAll("td img")).toHaveLength(12);
  expect(reads()).toBeLessThanOrEqual(12 * 8);
});

it("bounds filename comparisons when many embeds are missing", () => {
  const { message } = fixture(12);
  const { container } = render(message(missing(12)));
  expect(container.querySelectorAll(".thread-markdown__image-literal")).toHaveLength(12);
  expect(vi.mocked(splitFilePath).mock.calls.length).toBeLessThanOrEqual(12 + 12);
});

it("does not reparse a growing answer for the first-render estimate after mount", () => {
  const { message } = fixture(1);
  const start = "![preview](.local/shot-0.png)\n\n";
  const view = render(message(start));
  vi.mocked(fromMarkdown).mockClear();
  view.rerender(message(start + "More text"));
  expect(view.container.querySelectorAll(".thread-markdown__inline-image img")).toHaveLength(1);
  expect(vi.mocked(fromMarkdown).mock.calls.filter(([text]) => text === start + "More text")).toHaveLength(0);
});

it("updates placement when a completed message gains images and a replay replaces the text", () => {
  const { message } = fixture(2);
  const preview = "![one](.local/shot-0.png)";
  const view = render(message(preview, []));
  expect(view.container.querySelectorAll("img")).toHaveLength(0);
  view.rerender(message(preview));
  const sources = (selector: string) => [...view.container.querySelectorAll(selector)].map((node) => node.getAttribute("src"));
  expect(sources(".thread-markdown__inline-image img")).toEqual([materializedPart(0).url]);
  expect(sources(".transcript-message__image-grid img")).toEqual([materializedPart(1).url]);
  view.rerender(message("![two](.local/shot-1.png)"));
  expect(sources(".thread-markdown__inline-image img")).toEqual([materializedPart(1).url]);
  expect(sources(".transcript-message__image-grid img")).toEqual([materializedPart(0).url]);
});
