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

  it("shows the latest thought line as a live ephemeral preview while thinking is in progress", () => {
    render(
      <TranscriptReasoning
        entry={{
          type: "reasoning",
          id: "reason-acp-live-1",
          status: "in_progress",
          summary: [],
          content: [
            "Preparing a concise comparison of keel designs.\n\nChecking catamaran hulls and daggerboards.",
          ],
        }}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Thinking…/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Checking catamaran hulls and daggerboards.");
    expect(toggle.textContent).not.toContain("Preparing a concise comparison");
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
});
