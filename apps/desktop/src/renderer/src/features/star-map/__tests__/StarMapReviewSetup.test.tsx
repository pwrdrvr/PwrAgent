import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { StarMapReviewSetup } from "../StarMapReviewSetup";

const thread = {
  id: "t-local", title: "Local work", titleSource: "generated", linkedDirectories: [],
  source: "codex", inbox: { inInbox: false }, updatedAt: 1,
} as unknown as NavigationThreadSummary;

function backend(reviewAutoFix: boolean): BackendSummary {
  const capabilities = {
    approvalRequests: true, createThread: true, interruptTurn: true, listThreads: true,
    multiDirectoryThreads: true, readThread: true, renameThread: true, resumeThread: true,
    startReview: true, startTurn: true, steerTurn: false, toolUse: true, transcriptPagination: false,
    reviewRunMode: true, reviewRunner: true, reviewCodexSubAgent: true,
    ...(reviewAutoFix ? { reviewAutoFix: true } : {}),
  } as BackendCapabilities;
  return { kind: "codex", label: "Codex", capabilities, executionModes: [] } as unknown as BackendSummary;
}

function renderSetup(reviewAutoFix: boolean, reviewAutoFixDefault?: boolean) {
  const onSubmit = vi.fn();
  render(
    <StarMapReviewSetup
      busy={false}
      backend={backend(reviewAutoFix)}
      directories={[]}
      onCancel={vi.fn()}
      onSubmit={onSubmit}
      reviewAutoFixDefault={reviewAutoFixDefault}
      submitting={false}
      thread={thread}
    />,
  );
  return onSubmit;
}

afterEach(cleanup);

/**
 * Rule: the review request says what follows it only to an owner that
 * advertises reviewAutoFix, and then carries the switch's state: on by
 * default, "wait" once unticked.
 */
describe("Star Map review setup Auto-fix", () => {
  it("asks for auto-fix by default, and wait once the switch is off", () => {
    const onSubmit = renderSetup(true);
    const toggle = screen.getByRole("switch", { name: "Auto-fix findings" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ afterReview: "auto-fix" }));

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ afterReview: "wait" }));
  });

  it("starts off when Settings turns Auto-fix off, and a click still auto-fixes this review", () => {
    const onSubmit = renderSetup(true, false);
    const toggle = screen.getByRole("switch", { name: "Auto-fix findings" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ afterReview: "wait" }));

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ afterReview: "auto-fix" }));
  });

  it("follows a Settings default that arrives after the card opened, until clicked", () => {
    const onSubmit = vi.fn();
    const props = { busy: false, backend: backend(true), directories: [], onCancel: vi.fn(), onSubmit,
      submitting: false, thread };
    const { rerender } = render(<StarMapReviewSetup {...props} />);
    const toggle = screen.getByRole("switch", { name: "Auto-fix findings" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // The window's settings snapshot loads with the setting off.
    rerender(<StarMapReviewSetup {...props} reviewAutoFixDefault={false} />);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    rerender(<StarMapReviewSetup {...props} reviewAutoFixDefault={false} />);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ afterReview: "auto-fix" }));
  });

  it("sends the next step with Enter, but not while an input method is composing", () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    render(<div className="star-map-chat-card"><StarMapReviewSetup busy={false} backend={backend(true)} directories={[]}
      nextStepSupported onCancel={onCancel} onSubmit={onSubmit} submitting={false} thread={thread} /></div>);
    // Enter on the suggestion fills the field instead of starting the review.
    fireEvent.keyDown(screen.getByRole("button", { name: "Use next step: Make a PR" }), { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Use next step: Make a PR" }));
    const field = screen.getByRole("textbox", { name: "Then, after the review" });
    expect(field).toHaveValue("Make a PR");
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Escape", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      afterReview: "auto-fix", continuation: "Make a PR",
    }));
  });

  it.each([
    [undefined, false], ["open", false], ["merged", true], ["closed", true],
  ] as const)("suggests a PR beside one that is %s: %s", (lifecycleState, suggested) => {
    render(<StarMapReviewSetup busy={false} backend={backend(true)} directories={[]} nextStepSupported
      onCancel={vi.fn()} onSubmit={vi.fn()} submitting={false}
      thread={{ ...thread, prs: [{ url: "https://github.com/example/repo/pull/7", number: 7, lifecycleState }] } as NavigationThreadSummary} />);
    expect(Boolean(screen.queryByRole("button", { name: "Use next step: Make a PR" }))).toBe(suggested);
  });

  it("blocks Enter with an oversized next step and keeps the field editable", () => {
    const onSubmit = vi.fn();
    render(<StarMapReviewSetup busy={false} backend={backend(true)} directories={[]} nextStepSupported
      onCancel={vi.fn()} onSubmit={onSubmit} submitting={false} thread={thread} />);
    const field = screen.getByRole("textbox", { name: "Then, after the review" });
    fireEvent.change(field, { target: { value: "😀".repeat(8193) } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("32,768");
    fireEvent.change(field, { target: { value: "Short" } });
    expect(screen.getByRole("button", { name: "Start review" })).toBeEnabled();
  });

  it("keeps typed text and blocks Start if the route loses support", async () => {
    const onSubmit = vi.fn();
    const setup = (nextStepSupported: boolean) => <StarMapReviewSetup busy={false} backend={backend(true)} directories={[]}
      nextStepSupported={nextStepSupported} onCancel={vi.fn()} onSubmit={onSubmit} submitting={false} thread={thread} />;
    const { rerender } = render(setup(true));
    const field = screen.getByRole("textbox", { name: "Then, after the review" });
    fireEvent.change(field, { target: { value: "Make a PR" } });
    rerender(setup(false));
    expect(field.closest("footer")).toContainElement(screen.getByRole("alert"));
    expect(field).toHaveValue("Make a PR");
    expect(screen.getByRole("button", { name: "Start review" })).toBeDisabled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Start review" })).toHaveFocus());
  });

  it("offers no next step on an older route", () => {
    renderSetup(true);
    expect(screen.queryByRole("textbox", { name: "Then, after the review" })).not.toBeInTheDocument();
  });

  it("offers no switch and sends no choice to an owner without the capability", () => {
    const onSubmit = renderSetup(false);
    expect(screen.queryByRole("switch", { name: "Auto-fix findings" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty("afterReview");
  });
});
