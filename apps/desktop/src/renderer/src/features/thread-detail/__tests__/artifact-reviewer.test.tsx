import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadArtifactDocument } from "@pwragent/shared/artifact-review";
import type { DesktopApi } from "../../../lib/desktop-api";
import { tabEscapes } from "../../../test/tab-walk";
import { ArtifactReviewModal } from "../ArtifactReviewModal";
import { MarkdownFilesWindow } from "../MarkdownFilesWindow";
import { ArtifactsContextPanel } from "../context-panels/ArtifactsContextPanel";

const SAMPLE_MARKDOWN = [
  "# OTLP Investigation",
  "",
  "Overview text.",
  "",
  "## Recommendation",
  "",
  "Keep the custom exporter unless distributed tracing grows.",
].join("\n");

const ARTIFACT: ThreadArtifactDocument = {
  id: "/brain/otlp.md",
  name: "otlp.md",
  title: "OTLP Investigation",
  path: "/brain/otlp.md",
  provider: "antigravity",
  summary: "Comparison of custom OTLP vs OpenTelemetry JS SDK.",
  updatedAt: "2026-12-21T17:30:00.000Z",
  updatedAtMs: Date.parse("2026-12-21T17:30:00.000Z"),
  userFacing: true,
  requestFeedback: true,
};

function makeDesktopApi(content = SAMPLE_MARKDOWN): DesktopApi {
  return {
    readMarkdownFile: vi.fn(async ({ path }) => ({ path, content })),
    copyText: vi.fn(async () => undefined),
  } as unknown as DesktopApi;
}

describe("Artifact Reviewer", () => {
  afterEach(() => {
    cleanup();
  });

  it("traps Tab focus inside ArtifactReviewModal and supports inline section comments + feedback submission", async () => {
    const onSendReply = vi.fn<(text: string) => Promise<boolean>>(async () => true);
    const onClose = vi.fn();
    const onPopOut = vi.fn();

    render(
      <ArtifactReviewModal
        open
        artifacts={[ARTIFACT]}
        loading={false}
        desktopApi={makeDesktopApi()}
        onRefresh={vi.fn()}
        onSendReply={onSendReply}
        onPopOut={onPopOut}
        onClose={onClose}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: /artifact reviewer/i });
    await screen.findByText(/Keep the custom exporter/i);

    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });

    // Open inline comment box on the Recommendation section.
    const commentButton = screen.getByRole("button", { name: "Add comment on Recommendation" });
    fireEvent.click(commentButton);
    const inlineInput = screen.getByLabelText("Comment on Recommendation");

    // Pressing Escape inside the inline editor closes only that editor, not the modal.
    fireEvent.keyDown(inlineInput, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Comment on Recommendation")).toBeNull();

    // Add an inline comment and general feedback, then submit the compiled review.
    fireEvent.click(screen.getByRole("button", { name: "Add comment on Recommendation" }));
    fireEvent.change(screen.getByLabelText("Comment on Recommendation"), {
      target: { value: "Include a prototype rollback section." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));

    fireEvent.change(screen.getByLabelText("General review feedback or approval note"), {
      target: { value: "Ready once updated." },
    });

    fireEvent.click(screen.getByRole("button", { name: "Send review (1)" }));

    await waitFor(() => {
      expect(onSendReply).toHaveBeenCalledTimes(1);
    });
    const sentText = onSendReply.mock.calls[0]?.[0] ?? "";
    expect(sentText).toContain("Feedback on artifact `otlp.md`");
    expect(sentText).toContain("**Recommendation**: Include a prototype rollback section.");
    expect(sentText).toContain("Ready once updated.");

    // Pop-out opens Files window and closes the modal.
    fireEvent.click(screen.getByRole("button", { name: "Pop out to Files window" }));
    expect(onPopOut).toHaveBeenCalledWith(ARTIFACT);
    expect(onClose).toHaveBeenCalled();
  });

  it("renders ArtifactsContextPanel and sends an approval reply", async () => {
    const onSendReply = vi.fn<(text: string) => Promise<boolean>>(async () => true);
    const onOpenModal = vi.fn();

    render(
      <ArtifactsContextPanel
        artifacts={[ARTIFACT]}
        loading={false}
        desktopApi={makeDesktopApi()}
        onRefresh={vi.fn()}
        onSendReply={onSendReply}
        onOpenModal={onOpenModal}
      />,
    );

    await screen.findByText(/Keep the custom exporter/i);
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));

    await waitFor(() => {
      expect(onSendReply).toHaveBeenCalledTimes(1);
    });
    expect(onSendReply.mock.calls[0]?.[0]).toContain("Approved artifact `otlp.md`");
  });

  it("never lets Approve discard pending inline comments, and returns focus to the opener", async () => {
    const onSendReply = vi.fn<(text: string) => Promise<boolean>>(async () => true);

    render(
      <ArtifactsContextPanel
        artifacts={[ARTIFACT]}
        loading={false}
        desktopApi={makeDesktopApi()}
        onRefresh={vi.fn()}
        onSendReply={onSendReply}
      />,
    );

    await screen.findByText(/Keep the custom exporter/i);
    const commentButton = screen.getByRole("button", { name: "Add comment on Recommendation" });
    fireEvent.click(commentButton);
    fireEvent.change(screen.getByLabelText("Comment on Recommendation"), {
      target: { value: "Name the rollback owner." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));

    // Saving the comment hands focus back to the button that opened the editor.
    expect(document.activeElement).toBe(commentButton);

    // An approval reply carries no inline comments, so Approve waits for them.
    const approve = screen.getByRole("button", { name: /approve/i });
    expect(approve).toHaveProperty("disabled", true);
    fireEvent.click(approve);
    expect(onSendReply).not.toHaveBeenCalled();
    expect(screen.getByText("Name the rollback owner.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear comments" }));
    expect(screen.getByRole("button", { name: /approve/i })).toHaveProperty("disabled", false);
  });

  it("renders ArtifactReviewerBody inside MarkdownFilesWindow and submits reviews via submitThreadReply", async () => {
    const submitThreadReply = vi.fn(async () => ({
      backend: "acp:antigravity" as const,
      threadId: "thread-agy-1",
      queueStatus: "started" as const,
      queueEntryId: "q-1",
    }));
    window.location.hash = "#files/acp%3Aantigravity%3Athread-agy-1";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      readMarkdownFileViewerSnapshot: vi.fn(async () => ({
        snapshot: {
          context: {
            key: "acp:antigravity:thread-agy-1",
            title: "Artifacts",
            threadTitle: "OTLP review",
            thread: { backend: "acp:antigravity" as const, threadId: "thread-agy-1" },
          },
          artifactReview: true,
          files: [{ path: ARTIFACT.path, label: ARTIFACT.name, artifact: ARTIFACT }],
          selectedPath: ARTIFACT.path,
        },
      })),
      readMarkdownFile: vi.fn(async ({ path }) => ({ path, content: SAMPLE_MARKDOWN })),
      submitThreadReply,
    } as unknown as DesktopApi;

    try {
      render(<MarkdownFilesWindow />);
      await screen.findByText(/Keep the custom exporter/i);
      fireEvent.click(screen.getByRole("button", { name: /approve/i }));
      await waitFor(() => {
        expect(submitThreadReply).toHaveBeenCalledTimes(1);
      });
      expect(submitThreadReply).toHaveBeenCalledWith({
        backend: "acp:antigravity",
        threadId: "thread-agy-1",
        input: [{ type: "text", text: expect.stringContaining("Approved artifact `otlp.md`") }],
      });
    } finally {
      delete (window as Window & { pwragent?: DesktopApi }).pwragent;
      window.location.hash = "";
    }
  });
});
