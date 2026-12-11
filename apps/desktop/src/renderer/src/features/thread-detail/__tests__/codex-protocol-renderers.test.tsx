// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TranscriptActivity } from "../TranscriptActivity";
import { TranscriptGuardianReview } from "../TranscriptGuardianReview";
import { TranscriptReasoning, summarizeReasoningPreview } from "../TranscriptReasoning";

describe("Codex PRD 02 transcript item renderers", () => {
  it("renders TranscriptReasoning collapsed by default and expands summary and raw content on click", () => {
    render(
      <TranscriptReasoning
        entry={{
          type: "reasoning",
          id: "reason-ui-1",
          status: "completed",
          durationMs: 3_200,
          summary: ["Inspecting approval schema mismatch."],
          content: ["Checking pending-request-response.ts mappings."],
        }}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Thought for 3s/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Checking pending-request-response.ts mappings.")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Inspecting approval schema mismatch.")).toBeTruthy();
    expect(screen.getByText("Checking pending-request-response.ts mappings.")).toBeTruthy();
  });

  it("streams an in-progress thought into a live markdown box instead of a one-line preview", () => {
    render(
      <TranscriptReasoning
        entry={{
          type: "reasoning",
          id: "reason-acp-live-1",
          status: "in_progress",
          summary: [],
          content: [
            "Preparing a concise comparison of keel designs.\n\nChecking **catamaran** hulls and daggerboards.\n\n",
          ],
        }}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Thinking…/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Thinking…");
    const live = screen.getByRole("region", { name: "Latest thinking" });
    const paragraphs = [...live.querySelectorAll("p")].map((paragraph) => paragraph.textContent);
    expect(paragraphs).toEqual([
      "Preparing a concise comparison of keel designs.",
      "Checking catamaran hulls and daggerboards.",
    ]);
    expect(live.querySelector("strong")?.textContent).toBe("catamaran");

    fireEvent.click(toggle);
    expect(screen.queryByRole("region", { name: "Latest thinking" })).toBeNull();
  });

  it("renders nothing for an in-progress reasoning entry with no text yet", () => {
    const { container } = render(
      <TranscriptReasoning
        entry={{
          type: "reasoning",
          id: "reason-empty-live",
          status: "in_progress",
          summary: [],
          content: [],
        }}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it("keeps the live box on its newest line until the reader scrolls up, and resumes at the bottom", () => {
    const scrollTops = new WeakMap<Element, number>();
    const scrollTop = vi.spyOn(HTMLElement.prototype, "scrollTop", "get")
      .mockImplementation(function (this: HTMLElement) {
        return scrollTops.get(this) ?? 0;
      });
    const setScrollTop = vi.spyOn(HTMLElement.prototype, "scrollTop", "set")
      .mockImplementation(function (this: HTMLElement, value: number) {
        scrollTops.set(this, value);
      });
    let height = 300;
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(() => height);
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(() => 80);
    try {
      const entry = (text: string) => ({
        type: "reasoning" as const,
        id: "reason-live-follow",
        status: "in_progress" as const,
        summary: [],
        content: [text],
      });
      const view = render(<TranscriptReasoning entry={entry("One.")} />);
      const live = screen.getByRole("region", { name: "Latest thinking" });
      expect(live.scrollTop).toBe(300);

      height = 400;
      view.rerender(<TranscriptReasoning entry={entry("One.\n\nTwo.")} />);
      expect(live.scrollTop).toBe(400);

      live.scrollTop = 100;
      fireEvent.scroll(live);
      height = 500;
      view.rerender(<TranscriptReasoning entry={entry("One.\n\nTwo.\n\nThree.")} />);
      expect(live.scrollTop).toBe(100);

      live.scrollTop = 420;
      fireEvent.scroll(live);
      height = 600;
      view.rerender(<TranscriptReasoning entry={entry("One.\n\nTwo.\n\nThree.\n\nFour.")} />);
      expect(live.scrollTop).toBe(600);

      // A scroll-up in one live box must not strand the box that replaces it
      // after the reader expands and collapses the thought.
      live.scrollTop = 100;
      fireEvent.scroll(live);
      const toggle = screen.getByRole("button", { name: /Thinking…/i });
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      height = 700;
      view.rerender(<TranscriptReasoning entry={entry("One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.")} />);
      const remounted = screen.getByRole("region", { name: "Latest thinking" });
      expect(remounted).not.toBe(live);
      expect(remounted.scrollTop).toBe(700);
    } finally {
      scrollTop.mockRestore();
      setScrollTop.mockRestore();
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it("keeps the text a reader scrolled up to while new deltas cut the live tail", () => {
    // Each delta re-cuts the tail to its last 1,200 characters, dropping
    // paragraphs from the top. A reader scrolled up must keep the paragraph
    // they are reading until they return to the bottom.
    const scrollTops = new WeakMap<Element, number>();
    const scrollTop = vi.spyOn(HTMLElement.prototype, "scrollTop", "get")
      .mockImplementation(function (this: HTMLElement) {
        return scrollTops.get(this) ?? 0;
      });
    const setScrollTop = vi.spyOn(HTMLElement.prototype, "scrollTop", "set")
      .mockImplementation(function (this: HTMLElement, value: number) {
        scrollTops.set(this, value);
      });
    const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(() => 600);
    const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(() => 80);
    try {
      const paragraph = (label: string) => `${label} ${"step ".repeat(100).trim()}`;
      const entry = (labels: string[]) => ({
        type: "reasoning" as const,
        id: "reason-live-hold",
        status: "in_progress" as const,
        summary: [],
        content: [labels.map(paragraph).join("\n\n")],
      });
      const starts = (element: HTMLElement) =>
        [...element.querySelectorAll("p")].map((node) => node.textContent?.split(" ")[0]);
      const view = render(<TranscriptReasoning entry={entry(["Alpha", "Bravo"])} />);
      const live = screen.getByRole("region", { name: "Latest thinking" });
      expect(starts(live)).toEqual(["Alpha", "Bravo"]);

      live.scrollTop = 0;
      fireEvent.scroll(live);
      view.rerender(<TranscriptReasoning entry={entry(["Alpha", "Bravo", "Charlie"])} />);
      view.rerender(<TranscriptReasoning entry={entry(["Alpha", "Bravo", "Charlie", "Delta"])} />);
      expect(starts(live)).toEqual(["Alpha", "Bravo"]);
      expect(live.scrollTop).toBe(0);

      live.scrollTop = 520;
      fireEvent.scroll(live);
      expect(starts(live)).toEqual(["Charlie", "Delta"]);
      expect(live.scrollTop).toBe(600);
    } finally {
      scrollTop.mockRestore();
      setScrollTop.mockRestore();
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
    }
  });

  it("renders an expanded thought as markdown with no blank lines at its edges", () => {
    // Antigravity over ACP streams each thought part with its separator
    // still attached; pre-wrap paragraphs painted it as an empty line.
    const { container } = render(
      <TranscriptReasoning
        entry={{
          type: "reasoning",
          id: "reason-acp-spacing",
          status: "completed",
          durationMs: 2_000,
          summary: ["\n**Planning** the `keel` comparison\n\n"],
          content: ["Checking catamaran hulls.\n\n", "\n\n", "Daggerboards next.\n\n"],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Thought for 2s/i }));
    const body = container.querySelector(".transcript-reasoning__body");
    expect(body).not.toBeNull();
    const blankEdged = [...(body?.querySelectorAll("*") ?? [])]
      .filter((element) => /^\s|\s$/u.test(element.textContent ?? ""))
      .map((element) => JSON.stringify(element.textContent));
    expect(blankEdged).toEqual([]);
    expect(body?.querySelector("strong")?.textContent).toBe("Planning");
    expect(body?.querySelector("code")?.textContent).toBe("keel");
    expect([...(body?.querySelectorAll("p") ?? [])].map((paragraph) => paragraph.textContent)).toEqual([
      "Planning the keel comparison",
      "Checking catamaran hulls.",
      "Daggerboards next.",
    ]);
  });

  it("keeps a thought's expansion in the transcript's per-entry state across remounts", () => {
    const onExpandedChange = vi.fn();
    const entry = {
      type: "reasoning" as const,
      id: "reason-controlled",
      status: "completed" as const,
      durationMs: 4_000,
      summary: ["Reading the queue model."],
      content: [],
    };
    const first = render(
      <TranscriptReasoning entry={entry} expanded={false} onExpandedChange={onExpandedChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Thought for 4s/i }));
    expect(onExpandedChange).toHaveBeenCalledWith("reason-controlled", true);
    first.unmount();

    render(<TranscriptReasoning entry={entry} expanded onExpandedChange={onExpandedChange} />);
    expect(screen.getByRole("button", { name: /Thought for 4s/i }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Reading the queue model.")).toBeTruthy();
  });

  it("renders TranscriptGuardianReview override button and invokes approveGuardianDeniedAction", async () => {
    const approveGuardianDeniedAction = vi.fn().mockResolvedValue({ approved: true });
    const approvalEvent = {
      id: "rev-override-1",
      turn_id: "turn-1",
      status: "denied",
      action: { type: "command", source: "shell", command: "npm publish", cwd: "/repo" },
    };

    render(
      <TranscriptGuardianReview
        desktopApi={{ approveGuardianDeniedAction }}
        review={{
          reviewId: "rev-override-1",
          threadId: "thread-1",
          status: "denied",
          actionSummary: "npm publish",
          riskLevel: "high",
          rationale: "Publishing modifies external package registry.",
          approvalEvent,
        }}
      />,
    );

    expect(screen.getByText("Risk: high")).toBeTruthy();
    expect(screen.getByText("npm publish")).toBeTruthy();
    expect(screen.getByText("Publishing modifies external package registry.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve & retry" }));
    await waitFor(() => {
      expect(approveGuardianDeniedAction).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        event: approvalEvent,
      });
    });
    expect(screen.getByText("Approved for retry")).toBeTruthy();
  });

  it("forwards remote federationTarget from mounted threadLinkSource on Guardian override", async () => {
    const approveGuardianDeniedAction = vi.fn().mockResolvedValue({ approved: true });
    const approvalEvent = {
      id: "rev-remote-1",
      turn_id: "turn-2",
      status: "denied",
      action: { type: "command", source: "shell", command: "npm publish" },
    };

    render(
      <TranscriptGuardianReview
        desktopApi={{ approveGuardianDeniedAction }}
        threadLinkSource={{ backend: "codex", instanceId: "remote-owner-9" }}
        review={{
          reviewId: "rev-remote-1",
          threadId: "thread-remote",
          status: "denied",
          actionSummary: "npm publish",
          approvalEvent,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve & retry" }));
    await waitFor(() => {
      expect(approveGuardianDeniedAction).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "remote-owner-9" },
        threadId: "thread-remote",
        event: approvalEvent,
      });
    });
  });

  it("renders TranscriptActivity imageGeneration metadata, transparent badge, and savedPath", () => {
    render(
      <TranscriptActivity
        entry={{
          type: "activity",
          id: "activity-img-1",
          summary: "Generated image",
          status: "completed",
          details: [
            {
              id: "img-detail-1",
              kind: "command",
              label: "Generated image",
              status: "completed",
              images: [
                {
                  type: "image",
                  url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
                  alt: "Copper terminal icon",
                },
              ],
              imageGeneration: {
                status: "completed",
                revisedPrompt: "Minimalist copper terminal icon on transparent canvas",
                savedPath: "/tmp/copper-icon.png",
                transparentBackground: true,
              },
            },
          ],
        }}
      />,
    );

    expect(
      screen.getByText("Minimalist copper terminal icon on transparent canvas"),
    ).toBeTruthy();
    expect(screen.getByText("Transparent background")).toBeTruthy();
    expect(screen.getByText("/tmp/copper-icon.png")).toBeTruthy();
  });

  it("extracts bounded live reasoning previews for both multiline and huge newline-free streams", () => {
    const multiline = Array.from(
      { length: 200 },
      (_, index) => `Step ${index + 1}: checking row ${index + 1}`,
    ).join("\n");
    expect(
      summarizeReasoningPreview({
        status: "in_progress",
        summary: [],
        content: [multiline],
      }),
    ).toBe("Step 200: checking row 200");
    const completedPreview = summarizeReasoningPreview({
      status: "completed",
      summary: [],
      content: [multiline],
    });
    expect(completedPreview).toBeDefined();
    expect(completedPreview!.startsWith("Step 1: checking row 1")).toBe(true);
    expect(completedPreview!.length).toBeLessThanOrEqual(96);

    const hugeSingleLine = `${"prefix ".repeat(1_000)}final spinner verdict reached`;
    const tailPreview = summarizeReasoningPreview({
      status: "in_progress",
      summary: [],
      content: [hugeSingleLine],
    });
    expect(tailPreview).toBeDefined();
    expect(tailPreview!.length).toBeLessThanOrEqual(96);
    expect(tailPreview).toContain("prefix");
  });

  it("hydrates deferred reasoning bodies once on expand over local or Federation readThread and supports retry", async () => {
    let resolveFirstRead!: (value: unknown) => void;
    const readThread = vi.fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirstRead = resolve;
        }),
      );
    const entry = {
      type: "reasoning" as const,
      id: "reasoning:turn-1:0",
      status: "completed" as const,
      durationMs: 3_100,
      summary: [],
      content: [],
      preview: "Inspecting spinner alignment across build rows.",
      bodyDeferred: true,
      bodyRef: {
        backend: "acp:grok" as const,
        threadId: "thread-grok-1",
        turnId: "turn-1",
        entryId: "reasoning:turn-1:0",
        revision: "rev-1",
      },
    };

    render(
      <TranscriptReasoning
        desktopApi={{ readThread } as never}
        entry={entry}
        instanceId="peer-outpost-1"
      />,
    );

    // Collapsed initially: preview renders and zero IPC/Federation reads run.
    const toggle = screen.getByRole("button", { name: /Thought for 3s/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Inspecting spinner alignment across build rows.")).toBeTruthy();
    expect(readThread).not.toHaveBeenCalled();

    // Expanding triggers exactly one targeted reasoning read with remote federationTarget.
    fireEvent.click(toggle);
    expect(screen.getByText("Loading thought…")).toBeTruthy();
    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    expect(readThread).toHaveBeenCalledWith({
      backend: "acp:grok",
      threadId: "thread-grok-1",
      federationTarget: { scope: "remote", instanceId: "peer-outpost-1" },
      display: {
        resource: "reasoning",
        reasoning: {
          turnId: "turn-1",
          entryId: "reasoning:turn-1:0",
        },
      },
      viewOnly: true,
    });

    resolveFirstRead({
      backend: "acp:grok",
      threadId: "thread-grok-1",
      fetchedAt: 2_000,
      replay: {
        entries: [
          {
            type: "reasoning",
            id: "reasoning:turn-1:0",
            status: "completed",
            durationMs: 3_100,
            summary: ["Checked both build toast rows."],
            content: ["Full hydrated reasoning body for spinner verification."],
          },
        ],
        messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
    });

    await waitFor(() => {
      expect(screen.getByText("Full hydrated reasoning body for spinner verification.")).toBeTruthy();
    });
    expect(screen.getByText("Checked both build toast rows.")).toBeTruthy();

    // Collapsing and re-expanding reuses the cached body with zero extra reads.
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(screen.getByText("Full hydrated reasoning body for spinner verification.")).toBeTruthy();
    expect(readThread).toHaveBeenCalledTimes(1);

    // Error + Retry path on a separate deferred reasoning block.
    const failingReadThread = vi.fn()
      .mockRejectedValueOnce(new Error("Peer offline"))
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: "thread-codex-1",
        fetchedAt: 3_000,
        replay: {
          entries: [
            {
              type: "reasoning",
              id: "reason-retry-1",
              status: "completed",
              summary: [],
              content: ["Recovered reasoning content after retry."],
            },
          ],
          messages: [],
          pagination: { supportsPagination: true, hasPreviousPage: false },
        },
      });
    render(
      <TranscriptReasoning
        desktopApi={{ readThread: failingReadThread } as never}
        entry={{
          type: "reasoning",
          id: "reason-retry-1",
          status: "completed",
          summary: [],
          content: [],
          preview: "Retrying reasoning fetch.",
          bodyDeferred: true,
          bodyRef: {
            backend: "codex",
            threadId: "thread-codex-1",
            turnId: "turn-9",
            entryId: "reason-retry-1",
            revision: "rev-retry",
          },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Retrying reasoning fetch/i }));
    await waitFor(() => {
      expect(screen.getByText("Peer offline")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByText("Recovered reasoning content after retry.")).toBeTruthy();
    });
    expect(failingReadThread).toHaveBeenCalledTimes(2);
  });
});
