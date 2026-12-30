import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import { InlineVisualization } from "../InlineVisualization";
import { TranscriptDisclosures } from "../transcript-disclosure-state";
import { TranscriptMessage } from "../TranscriptMessage";

afterEach(cleanup);

const path = "/work/target/comp-long/results/bbr-comparison.html";
const marker = `\ue200visualize\ue202${JSON.stringify({ path })}\ue201`;
const portable = `::visualize${JSON.stringify({ path, title: "BBR comparison", mode: "wide" })}`;

function message(input: string | string[], backend: AppServerBackendKind, role: "assistant" | "user" = "assistant", remote = false) {
  const parts = (typeof input === "string" ? [input] : input).map((text) => ({ type: "text" as const, text }));
  const text = parts.map((part) => part.text).join("\n");
  const thread = { backend, threadId: "bbr" };
  const federationTarget = remote ? { scope: "remote" as const, instanceId: "peer" } : undefined;
  const readMarkdownFile = vi.fn(async (request: ReadMarkdownFileRequest) => ({
    path: request.path, content: "<h3>Throughput</h3>", threadWorkspace: true,
  }));
  const element = (
    <TranscriptMessage
      parentThreadId={thread.threadId}
      parentThreadBackend={backend}
      fileViewerContext={{ key: "bbr", title: "Files", projectPath: "/work", thread, federationTarget }}
      skills={[]}
      desktopApi={{ copyText: async () => undefined, readMarkdownFile }}
      message={{ type: "message", id: "test", role, text, parts }}
      onOpenImage={() => undefined}
    />
  );
  return { element, thread, readMarkdownFile, federationTarget };
}

describe("inline visualizations", () => {
  it("ends a table before a chart with a pipe in its title", async () => {
    const table = "| Run | Rate |\n| --- | --- |\n| 1 | 10 |";
    const { element } = message(table + "\n" + portable.replace("BBR comparison", "Read | Write"), "codex");
    const { container } = render(element);
    expect(container.textContent).not.toContain(path);
    expect(await screen.findByTitle("Read | Write")).toBeVisible();
  });

  it("bounds reads across all text parts of a reply", async () => {
    const parts = Array.from({ length: 6 }, (_, i) => `::visualize{"path":"/work/chart-${i}.html"}`);
    const { element, readMarkdownFile } = message(parts, "codex");
    render(element);
    await screen.findByTitle("chart-0.html");
    expect(readMarkdownFile).toHaveBeenCalledTimes(4);
  });

  // Oracle: only an explicit assistant reference produces one isolated frame,
  // in source order, read for the same owner regardless of the harness.
  it.each([
    ["codex", marker],
    ["claude", portable],
    ["acp:antigravity", portable],
    ["acp:grok", portable],
  ] as const)("renders an assistant chart in place on %s", async (backend, reference) => {
    const { element, thread, readMarkdownFile } = message(`Before\n\n${reference}\n\nAfter`, backend);
    const { container } = render(element);
    expect(container.textContent).not.toContain(path);
    const frame = await screen.findByTitle(reference === marker ? "bbr-comparison.html" : "BBR comparison");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("Throughput");
    expect(screen.getByText("Before").compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("After").compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(readMarkdownFile.mock.calls).toEqual([[{ path, thread, inlineVisualization: true, visualizationMessageId: "test", visualizationTurnId: undefined }]]);
  });

  it("requires an explicit Run before reading from another machine", async () => {
    const { element, thread, readMarkdownFile, federationTarget } = message(portable, "acp:grok", "assistant", true);
    render(element);
    expect(readMarkdownFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByTitle("BBR comparison")).toHaveAttribute("sandbox", "allow-scripts");
    expect(readMarkdownFile.mock.calls).toEqual([[{ path, thread, federationTarget, inlineVisualization: true, visualizationMessageId: "test", visualizationTurnId: undefined }]]);
  });

  it("keeps an approved virtual row alive when the turn arrives, but asks again for another message", async () => {
    const remembered = new Set<string>();
    const { thread, federationTarget, readMarkdownFile } = message(portable, "codex", "assistant", true);
    const card = (messageId: string, turnId?: string) => (
      <TranscriptDisclosures.Provider value={remembered}>
        <InlineVisualization
          messageId={messageId}
          turnId={turnId}
          context={{ key: "chart", title: "Files", thread, federationTarget }}
          reader={readMarkdownFile}
          reference={{ kind: "file", path, title: "BBR", wide: false }}
        />
      </TranscriptDisclosures.Provider>
    );
    const view = render(card("first"));
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const frame = await screen.findByTitle("BBR");
    view.rerender(card("first", "turn"));
    expect(screen.queryByTitle("BBR")).toBe(frame);
    view.rerender(card("second", "turn"));
    expect(screen.getByRole("button", { name: "Run" })).toBeVisible();
    expect(readMarkdownFile).toHaveBeenCalledOnce();
  });

  it("keeps user-supplied references literal", () => {
    const { element, readMarkdownFile } = message(marker, "codex", "user");
    const { container } = render(element);
    expect(container.textContent).toContain(marker);
    expect(readMarkdownFile).not.toHaveBeenCalled();
  });

  it("retains the frame as the answer grows and reads again on reload", async () => {
    const { element, readMarkdownFile } = message(portable, "claude");
    const { rerender } = render(element);
    const frame = await screen.findByTitle("BBR comparison");
    const later = message(portable + "\nFurther results", "claude");
    rerender(later.element);
    expect(screen.getByTitle("BBR comparison")).toBe(frame);
    expect(screen.getByText("Further results")).toBeVisible();
    expect(readMarkdownFile).toHaveBeenCalledTimes(1);
    expect(later.readMarkdownFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Reload visualization/ }));
    await waitFor(() => expect(screen.getByTitle("BBR comparison")).not.toBe(frame));
    expect(later.readMarkdownFile).toHaveBeenCalledTimes(1);
  });
});
