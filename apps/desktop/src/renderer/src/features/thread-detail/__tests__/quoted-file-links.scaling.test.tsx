import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ResolveTranscriptFilesRequest } from "@pwragent/shared/contracts/settings";
import { ThreadMarkdown } from "../ThreadMarkdown";

const parses = vi.hoisted(() => ({ quotedLinks: 0 }));
vi.mock("mdast-util-from-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mdast-util-from-markdown")>();
  return {
    ...actual,
    fromMarkdown: (...args: Parameters<typeof actual.fromMarkdown>) => {
      const value = String(args[0]);
      // Quoted spans and relative links are the only parses handed one bare `[…](…)` link.
      if (value.startsWith("[") && value.endsWith(")") && !value.includes("\n")) parses.quotedLinks += 1;
      return actual.fromMarkdown(...args);
    },
  };
});

const context = {
  key: "thread-1",
  title: "Streaming",
  projectPath: "/repo",
  thread: { backend: "acp:antigravity" as const, threadId: "thread-1" },
};
const line = (index: number) => `Step ${index}: see \`[f${index}.rs](file:///repo/src/f${index}.rs#L${index + 1})\` and [g${index}.rs](src/g${index}.rs).`;

describe("quoted file link scaling", () => {
  // A streamed reply re-renders every code span and link on each chunk and
  // again when the owner's answer lands. Parsing each quoted span on every
  // render made a growing message cost O(n²) parses (100 steps: 6,119);
  // memoized, it is one parse per quoted span and per relative link.
  it("parses each quoted and relative link once while a message grows", async () => {
    const steps = 30;
    parses.quotedLinks = 0;
    const resolveTranscriptFiles = vi.fn(async (request: ResolveTranscriptFilesRequest) => ({
      files: request.references.map((reference) => ({
        reference,
        path: reference.replace(/#.*/, "").replace(/^(?!\/)/, "/repo/"),
        previewable: false,
      })),
    }));
    const view = render(<ThreadMarkdown fileViewerContext={context} desktopApi={{ resolveTranscriptFiles }} text={line(0)} />);
    try {
      for (let index = 1; index < steps; index += 1) {
        view.rerender(<ThreadMarkdown
          fileViewerContext={context}
          desktopApi={{ resolveTranscriptFiles }}
          text={Array.from({ length: index + 1 }, (_, step) => line(step)).join("\n\n")}
        />);
        if (index === steps / 2) {
          // The owner's answer re-renders every span in the message.
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 150));
          });
        }
      }
      expect(resolveTranscriptFiles).toHaveBeenCalled();
      // Two links per step, with headroom for a remount.
      expect(parses.quotedLinks).toBeLessThanOrEqual(4 * steps);
    } finally {
      view.unmount();
    }
  });
});
