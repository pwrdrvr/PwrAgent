import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { appendAssistantText } from "../../../lib/assistant-text-stream";
import { TranscriptMessage } from "../TranscriptMessage";

const work = vi.hoisted(() => ({ calls: 0, bytes: 0 }));
vi.mock("mdast-util-from-markdown", async (load) => {
  const real = await load<typeof import("mdast-util-from-markdown")>();
  return { ...real, fromMarkdown: (...args: Parameters<typeof real.fromMarkdown>) => {
    if (typeof args[0] === "string" && args[0].includes("::visualize")) {
      work.calls++;
      work.bytes += args[0].length;
    }
    return real.fromMarkdown(...args);
  } };
});

function measure(chunks: number, width: number, separator = "\n\n") {
  work.calls = work.bytes = 0;
  const base = { type: "message", role: "assistant", id: "stream" } as const;
  const answer = (message: AppServerThreadMessageEntry) =>
    <TranscriptMessage message={message} skills={[]} parentThreadId="stream" />;
  let message = appendAssistantText(base, undefined, 'Before\n\n::visualize{"path":"/work/chart.html"}' + separator);
  const view = render(answer(message));
  try {
    for (let i = 0; i < chunks; i++) {
      message = appendAssistantText(base, message, "x".repeat(width));
      view.rerender(answer(message));
    }
    expect(view.container.textContent).toContain("x".repeat(width * chunks));
    expect(view.container.textContent).not.toContain("::visualize");
    return { ...work };
  } finally {
    view.unmount();
  }
}

it("parses a settled visualization once while later prose streams", () => {
  expect(measure(32, 32, "\n")).toEqual({ calls: 1, bytes: 47 });
  expect(measure(4, 32)).toEqual({ calls: 1, bytes: 48 });
});
