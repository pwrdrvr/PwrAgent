import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { AppServerThreadPlanEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it, vi } from "vitest";
import { withStreamingPlanText } from "../live-plan-text";
import type { PlanFeedbackDraft } from "../plan-review";
import { TranscriptList } from "../TranscriptList";
import { TranscriptPlan, type TranscriptPlanReview } from "../TranscriptPlan";

const proposal: AppServerThreadPlanEntry = {
  type: "plan",
  id: "plan-1",
  markdown: "## Retry failed uploads\n\n1. Add RetryPolicy",
  steps: [],
};

const checklist: AppServerThreadPlanEntry = {
  type: "plan",
  id: "plan-2",
  steps: [{ step: "Read the worker", status: "completed" }, { step: "Add policy", status: "pending" }],
};

function renderPlan(review?: TranscriptPlanReview, onSave?: Parameters<typeof TranscriptPlan>[0]["onSave"], entry = proposal) {
  const copyText = vi.fn(async () => undefined);
  const view = render(
    <TranscriptPlan
      desktopApi={{
        copyText,
        openApplication: vi.fn(),
        openMarkdownFileViewer: vi.fn(),
        readMarkdownFile: vi.fn(),
      } as never}
      entry={entry}
      review={review}
      onSave={onSave}
    />,
  );
  return { ...view, copyText, card: screen.getByRole("group", { name: entry.markdown ? "Proposed plan" : "Task plan" }) };
}

it("keeps the end of a plan when a follow-up in it never finished", () => {
  const { card } = renderPlan(undefined, undefined, {
    ...proposal,
    markdown: "1. Try :codex-followup[fix [x]{prompt=\"a\"} and then read the last paragraph",
  });
  expect(card).toHaveTextContent("and then read the last paragraph");
});

it.each([
  ["in_progress", "Pack"],
  ["interrupted", "Pack :codex-followup[Add"],
] as const)("reads a plan whose text stopped mid-directive in an %s turn", (status, shown) => {
  const entry = withStreamingPlanText({ ...proposal, markdown: "Pack :codex-followup[Add", turn: { id: "turn-1", status } });
  const { card } = renderPlan(undefined, undefined, entry);
  expect(within(card).getByText(shown)).toBeInTheDocument();
});

describe("TranscriptPlan review", () => {
  it("offers Approve and Request changes on a plan awaiting review", async () => {
    const onApprove = vi.fn(async () => true);
    const { card } = renderPlan({ state: "pending", onApprove, onRequestChanges: vi.fn(async () => true) });
    expect(within(card).getByText("Awaiting your review")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Approve" }));
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it("sends trimmed notes only once they are written, and keeps the form on a refused send", async () => {
    const onRequestChanges = vi.fn(async () => false);
    const { card } = renderPlan({ state: "pending", onApprove: vi.fn(async () => true), onRequestChanges });
    fireEvent.click(within(card).getByRole("button", { name: "Request changes" }));
    const input = within(card).getByLabelText("What should change?");
    expect(input).toHaveFocus();
    const send = within(card).getByRole("button", { name: "Send changes" });
    expect(send).toBeDisabled();
    fireEvent.change(input, { target: { value: "  Keep it configurable.  " } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    });
    expect(onRequestChanges).toHaveBeenCalledWith("Keep it configurable.");
    expect(within(card).getByLabelText("What should change?")).toHaveValue("  Keep it configurable.  ");
    expect(within(card).getByRole("status")).toHaveTextContent("The reply was not sent.");
  });

  it("closes the form after an accepted send and returns focus on Cancel", async () => {
    const onRequestChanges = vi.fn(async () => true);
    const { card } = renderPlan({ state: "pending", onApprove: vi.fn(async () => true), onRequestChanges });
    fireEvent.click(within(card).getByRole("button", { name: "Request changes" }));
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    expect(within(card).getByRole("button", { name: "Request changes" })).toHaveFocus();
    fireEvent.click(within(card).getByRole("button", { name: "Request changes" }));
    fireEvent.change(within(card).getByLabelText("What should change?"), { target: { value: "Smaller steps" } });
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Send changes" }));
    });
    expect(within(card).queryByLabelText("What should change?")).not.toBeInTheDocument();
  });

  it.each([
    ["approved", "Approved"],
    ["changes-requested", "Changes requested"],
  ] as const)("shows a decided plan (%s) read-only", (state, label) => {
    const { card } = renderPlan({ state });
    expect(within(card).getByText(label)).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("stays read-only without a chip for a historical plan or one with no reply path", () => {
    const { card, unmount } = renderPlan({ state: "none" });
    expect(within(card).queryByText(/Awaiting|Approved|Changes requested/)).not.toBeInTheDocument();
    unmount();
    const pendingWithoutHandlers = renderPlan({ state: "pending" });
    expect(within(pendingWithoutHandlers.card).queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("copies the plan's markdown and saves it to the workspace", async () => {
    const onSave = vi.fn(async () => ({ ok: true as const, relativePath: "plans/retry-failed-uploads.md", path: "/r/plans/retry-failed-uploads.md" }));
    const { card, copyText } = renderPlan({ state: "none" }, onSave);
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Copy" }));
    });
    expect(copyText).toHaveBeenCalledWith(proposal.markdown!.trim());
    expect(within(card).getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Save to workspace" }));
    });
    expect(onSave).toHaveBeenCalledWith(proposal.markdown!.trim());
    expect(within(card).getByRole("status")).toHaveTextContent("Saved to plans/retry-failed-uploads.md");
  });

  it("never offers decisions or tools on a progress checklist", () => {
    const { card } = renderPlan({ state: "pending", onApprove: vi.fn(), onRequestChanges: vi.fn() }, vi.fn(), checklist);
    expect(within(card).getByText("1 out of 2 tasks completed")).toBeInTheDocument();
    expect(within(card).queryByRole("button")).not.toBeInTheDocument();
  });


  it("keeps an unsent note when the row unmounts and mounts again", () => {
    const values = new Map<string, PlanFeedbackDraft>();
    const feedbackDrafts = {
      read: (id: string) => values.get(id),
      write: (id: string, draft: PlanFeedbackDraft | undefined) => {
        if (draft) values.set(id, draft);
        else values.delete(id);
      },
    };
    const review: TranscriptPlanReview = { state: "pending", onApprove: vi.fn(async () => true), onRequestChanges: vi.fn(async () => true) };
    const first = render(<TranscriptPlan entry={proposal} review={review} feedbackDrafts={feedbackDrafts} />);
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "Smaller steps" } });
    first.unmount();
    render(<TranscriptPlan entry={proposal} review={review} feedbackDrafts={feedbackDrafts} />);
    expect(screen.getByLabelText("What should change?")).toHaveValue("Smaller steps");
  });
});

describe("TranscriptList plan review", () => {
  // Regression: the memoized row renderer missed the review state, so a
  // plan stayed read-only after its turn ended with no new entry.
  it("offers Approve once the thread stops working, with no new entry", () => {
    const entries = [
      { type: "message" as const, id: "u1", role: "user" as const, text: "Plan the retry change." },
      proposal,
    ];
    const planReview = { onApprove: vi.fn(async () => true), onRequestChanges: vi.fn(async () => true) };
    const view = (pendingStatusText?: string) => (
      <TranscriptList
        pendingStatusText={pendingStatusText}
        entries={entries}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => {}}
        planReview={planReview}
        threadId="codex:thread-plan"
      />
    );
    const { rerender } = render(view("Thinking"));
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    rerender(view(undefined));
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });
});

