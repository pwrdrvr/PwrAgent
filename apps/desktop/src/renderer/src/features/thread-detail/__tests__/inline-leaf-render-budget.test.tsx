import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  MarkdownRenderingOptionsProvider,
  useIncrementalMarkdownRenderer,
} from "../../../lib/markdown-rendering-options";
import { ThreadMarkdown } from "../ThreadMarkdown";

// Work budget: while a message streams, a finished paragraph's code spans
// and links must not render again. They used to read a context that carried
// the growing text, so every code span and link in the message rendered once
// per chunk: spans × chunks for the whole stream.

const work = vi.hoisted(() => ({ codeSpans: 0, links: 0 }));

vi.mock("../useTranscriptFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../useTranscriptFiles")>();
  return {
    ...actual,
    // Every inline code span calls this once per render.
    useTranscriptFileReference: (text: string, enabled: boolean) => {
      work.codeSpans += 1;
      return actual.useTranscriptFileReference(text, enabled);
    },
  };
});

vi.mock("../../../lib/pull-request-links", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/pull-request-links")>();
  return {
    ...actual,
    // Every external link, including a code-span URL, calls this once per render.
    usePullRequestLinks: () => {
      work.links += 1;
      return actual.usePullRequestLinks();
    },
  };
});

function Streamed(props: { text: string }) {
  return (
    <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
      <ThreadMarkdown text={props.text} />
    </MarkdownRenderingOptionsProvider>
  );
}

beforeAll(async () => {
  function Readiness() {
    return useIncrementalMarkdownRenderer() ? "ready" : "loading";
  }
  const view = render(
    <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
      <Readiness />
    </MarkdownRenderingOptionsProvider>,
  );
  await waitFor(() => expect(view.container.textContent).toBe("ready"));
  cleanup();
});

afterEach(() => {
  cleanup();
});

it("does not re-render finished code spans or links while the tail streams", () => {
  const head = Array.from(
    { length: 4 },
    (_, i) => `Item ${i}: \`https://example.com/issue/${i}\`, \`pnpm test ${i}\` and [docs](https://example.com/docs/${i}).`,
  ).join("\n\n");
  let text = `${head}\n\nStreaming tail:`;
  const view = render(<Streamed text={text} />);
  expect(view.container.querySelectorAll("a")).toHaveLength(8);

  work.codeSpans = 0;
  work.links = 0;
  for (let chunk = 0; chunk < 5; chunk += 1) {
    text += " more words";
    view.rerender(<Streamed text={text} />);
  }

  expect(work).toEqual({ codeSpans: 0, links: 0 });
});
