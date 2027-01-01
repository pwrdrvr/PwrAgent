import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ReviewAutoFixRun,
  ReviewAutoFixStatus,
  ThreadReview,
} from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo, ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import { threadReviewDisplayTitle, threadReviewTodo } from "@pwragent/shared/contracts/thread-reviews";
import type { DesktopApi } from "../../../lib/desktop-api";
import { TranscriptReview } from "../../thread-detail/TranscriptReview";
import { TranscriptReviewActionContext } from "../../thread-detail/TranscriptReviewActionContext";
import { ThreadTodoCard } from "../ThreadTodoCard";
import { formatEvidenceLabel } from "../review-tracking";
import { reducedMotionPairedRingSelectors } from "../../../styles/__tests__/css-style-rules";

const entry: AppServerThreadReviewEntry = {
  type: "review", id: "artifact", review: "A cancellation regression.",
  output: {
    overall_correctness: "patch is incorrect", overall_explanation: "A cancellation regression.",
    findings: [{ title: "Abort pending exports", body: "Stop the export when its owner closes.", confidence_score: 0.9,
      code_location: { absolute_file_path: "/example/queue.ts", line_range: { start: 1, end: 2 } } }],
  },
};
const review: ThreadReview = {
  id: "review", backend: "codex", threadId: "owner", sourceKey: "artifact", title: "Code review", status: "open", createdAt: 1, updatedAt: 1,
  items: [{ id: "finding", title: "Abort pending exports", status: "open", createdAt: 1, updatedAt: 1 }],
};

function installApi(result: ThreadReview, current: ThreadReview = review) {
  const api: Pick<DesktopApi, "listThreadReviews" | "updateThreadReview" | "onThreadTodosChanged"> = {
    listThreadReviews: vi.fn(async () => ({ reviews: [current] })),
    updateThreadReview: vi.fn(async () => ({ review: result })),
    onThreadTodosChanged: vi.fn(() => () => {}),
  };
  Object.assign(window, { pwragent: api });
  return api;
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { pwragent?: unknown }).pwragent;
  delete (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

describe("review status controls", () => {
  it("routes a mounted thread's review through its thread owner when file context has no target", async () => {
    const api = installApi(review);
    render(<TranscriptReview entry={entry} parentThreadId="owner"
      threadLinkSource={{ backend: "codex", instanceId: "peer" }}
      fileViewerContext={{ key: "remote-thread", title: "Remote thread", projectPath: "/owner/worktree" }} />);
    await screen.findByRole("button", { name: "Dismiss review" });
    expect(api.listThreadReviews).toHaveBeenCalledWith({ backend: "codex", threadId: "owner", status: "all",
      federationTarget: { scope: "remote", instanceId: "peer" } });
  });

  it("loads and updates tracked findings on a mounted remote thread", async () => {
    const target = { scope: "remote" as const, instanceId: "peer" };
    const api = installApi({ ...review, status: "handled" });
    render(<TranscriptReview entry={entry} parentThreadId="owner"
      fileViewerContext={{ key: "remote-thread", title: "Remote thread", federationTarget: target }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark addressed: Abort pending exports" }));
    expect(api.listThreadReviews).toHaveBeenCalledWith({ backend: "codex", threadId: "owner", status: "all", federationTarget: target });
    expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", itemId: "finding", status: "addressed", federationTarget: target });
    await screen.findByText("Handled");
  });

  it("addresses the surviving finding by its stored identity after an upgrade", async () => {
    const good = entry.output!.findings[0]!;
    const damaged = { ...good, code_location: { ...good.code_location, line_range: { start: 0, end: 2 } } };
    const old = { ...review, items: [damaged, good].map((finding, i) => ({
      ...review.items[0]!, id: `stored-${i}`, title: finding.title, body: finding.body, codeLocation: finding.code_location,
    })) };
    const api = installApi(old, old);
    render(<TranscriptReview entry={{ ...entry, output: undefined,
      review: JSON.stringify({ ...entry.output, findings: [damaged, good] }),
    }} parentThreadId="owner" />);
    const button = await screen.findByRole("button", { name: "Mark addressed: Abort pending exports" });
    await act(async () => { fireEvent.click(button); });
    expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", itemId: "stored-1", status: "addressed" });
  });

  it("offers tracking controls for a native result replayed before its turn ends", async () => {
    const api = installApi(review);
    // Codex can publish the result before its enclosing turn finishes.
    // Replay carries that turn's status even after the owner records the result.
    render(<TranscriptReview entry={{ ...entry, output: undefined,
      turn: { id: "review-turn", status: "in_progress" },
    }} parentThreadId="owner" parentThreadBackend="codex" />);

    expect(api.listThreadReviews).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: "owner", status: "all",
    });
    await screen.findByRole("button", { name: "Dismiss review" });
  });

  it("clears a failed refresh when the owner's update response arrives without a change event", async () => {
    const api = installApi({ ...review, status: "dismissed" });
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(api.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    const dismiss = await screen.findByRole("button", { name: "Dismiss review" });
    vi.mocked(api.listThreadReviews!).mockRejectedValueOnce(new Error("Peer is disconnected."));
    await act(async () => changed({ at: 2 }));
    expect(screen.getByRole("alert")).toHaveTextContent("Peer is disconnected.");

    // The owner may already have applied this change for another viewer.
    // Its successful response is enough to clear the earlier read error.
    fireEvent.click(dismiss);
    await screen.findByRole("button", { name: "Reopen review" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.listThreadReviews).toHaveBeenCalledTimes(2);
  });

  it("reloads transcript status when provider recovery refreshes all To-dos", async () => {
    const api = installApi(review);
    vi.mocked(api.listThreadReviews!).mockResolvedValueOnce({ reviews: [] });
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(api.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    await waitFor(() => expect(api.listThreadReviews).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Dismiss review" })).not.toBeInTheDocument();
    act(() => changed({ at: 2 }));
    await screen.findByRole("button", { name: "Mark addressed: Abort pending exports" });
    expect(api.listThreadReviews).toHaveBeenLastCalledWith({ backend: "codex", threadId: "owner", status: "all" });
  });

  it.each(["before", "after"] as const)(
    "recovers when a reconnect event arrives %s a failed review read settles",
    async (ordering) => {
      const api = installApi(review);
      const pending = Promise.withResolvers<{ reviews: ThreadReview[] }>();
      const recovered = Promise.withResolvers<{ reviews: ThreadReview[] }>();
      vi.mocked(api.listThreadReviews!).mockReturnValueOnce(pending.promise).mockReturnValueOnce(recovered.promise);
      let changed: (event: ThreadTodosChangedEvent) => void = () => {};
      vi.mocked(api.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
      render(<TranscriptReview entry={entry} parentThreadId="owner"
        threadLinkSource={{ backend: "codex", instanceId: "peer" }} />);

      if (ordering === "before") act(() => changed({ at: 2 }));
      await act(async () => pending.reject(new Error("Peer is disconnected.")));
      if (ordering === "after") {
        expect(screen.getByRole("alert")).toHaveTextContent("Peer is disconnected.");
        act(() => changed({ at: 2 }));
      }

      // A reconnect asks for a fresh read even while another one is pending.
      // Once that read succeeds, the card shows the record and clears the error.
      if (ordering === "before") expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(api.listThreadReviews).toHaveBeenCalledTimes(2);
      await act(async () => recovered.resolve({ reviews: [review] }));
      await screen.findByRole("button", { name: "Dismiss review" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("shares one pending read across two surfaces of the same review", async () => {
    const api = installApi(review);
    render(<>
      <TranscriptReview entry={entry} parentThreadId="owner" />
      <TranscriptReview entry={entry} parentThreadId="owner" />
    </>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Dismiss review" })).toHaveLength(2));
    expect(api.listThreadReviews).toHaveBeenCalledTimes(1);
  });

  it("documents an addressed finding and keeps the original review visible", async () => {
    const api = installApi({
      ...review, status: "handled", resolution: { note: "Every finding is addressed, declined, or deferred.", actor: "system", at: 2 },
      items: [{ ...review.items[0]!, status: "addressed", resolution: { note: "Added the abort handler.", url: "https://example.com/atlas/commit/1a2b3c4d5e", actor: "agent", at: 2 } }],
    });
    render(<TranscriptReview entry={entry} parentThreadId="owner" parentThreadBackend="codex" />);
    fireEvent.click(await screen.findByRole("button", { name: "Mark addressed: Abort pending exports" }));
    await waitFor(() => expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", itemId: "finding", status: "addressed" }));
    await screen.findByText("Every finding is addressed, declined, or deferred.");
    expect(screen.getByText("Abort pending exports")).toBeVisible();
    expect(screen.getByRole("link", { name: "Commit 1a2b3c4" })).toHaveAttribute("href", "https://example.com/atlas/commit/1a2b3c4d5e");
    expect(screen.getByText("Addressed by the agent · Added the abort handler.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Reopen finding: Abort pending exports" })).toBeVisible();
  });

  it("labels the whole review and its findings Dismissed after dismissal", async () => {
    const api = installApi({ ...review, status: "dismissed", resolution: { note: "Dismissed by operator.", actor: "user", at: 2 } });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss review" }));
    await waitFor(() => expect(screen.getAllByText("Dismissed", { exact: true })).toHaveLength(2));
    expect(screen.queryByText("Did not address")).not.toBeInTheDocument();
    expect(screen.getByText("Stop the export when its owner closes.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Mark addressed:/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reopen review" }));
    await waitFor(() => expect(api.updateThreadReview).toHaveBeenLastCalledWith({ id: "review", status: "open" }));
  });

  it.each([
    ["declined", "Declined", "Declined by the agent · The caller owns the connection.", undefined],
    ["deferred", "Deferred", "Deferred by the agent · Needs a design pass.", { id: "todo-1", title: "Design the abort path" }],
  ] as const)("labels a %s finding in the transcript with its outcome and reason", async (status, label, line, todo) => {
    const note = status === "declined" ? "The caller owns the connection." : "Needs a design pass.";
    installApi(review, { ...review, status: "handled", items: [{ ...review.items[0]!, status,
      resolution: { note, actor: "agent", at: 2, ...(todo ? { todo } : {}) } }] });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    expect(await screen.findByText(label, { exact: true })).toBeVisible();
    expect(screen.getByText(line)).toBeVisible();
    if (todo) expect(screen.getByText(todo.title)).toBeVisible();
    expect(screen.getByRole("button", { name: "Reopen finding: Abort pending exports" })).toBeVisible();
  });

  it("labels a finding status from a newer peer as settled instead of failing", async () => {
    installApi(review, { ...review, status: "handled", items: [{ ...review.items[0]!, status: "superseded" as never,
      resolution: { note: "Replaced by the queue rewrite.", actor: "agent", at: 2 } }] });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    expect(await screen.findByText("Settled", { exact: true })).toBeVisible();
    expect(screen.getByText("Settled by the agent · Replaced by the queue rewrite.")).toBeVisible();
  });

  it("renders the transcript finding without item actions when stored evidence identifies a different finding", async () => {
    installApi(review, { ...review, items: [{ ...review.items[0]!, title: "Stored excerpt…", body: "Stored body" }] });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    await screen.findByRole("button", { name: "Dismiss review" });
    expect(screen.queryByRole("button", { name: "Mark addressed: Abort pending exports" })).not.toBeInTheDocument();
    expect(screen.getByText("Stop the export when its owner closes.")).toBeVisible();
    expect(screen.queryByText("Stored excerpt…")).not.toBeInTheDocument();
    expect(screen.queryByText("Stored body")).not.toBeInTheDocument();
  });

  it("routes review reads in a remote window to the peer", async () => {
    const api = installApi(review);
    Object.assign(window, { __pwragentFederationTarget: { scope: "remote", instanceId: "peer" } });
    render(<TranscriptReview entry={entry} parentThreadId="owner" />);
    await screen.findByRole("button", { name: "Dismiss review" });
    expect(api.listThreadReviews).toHaveBeenCalledWith({ backend: "codex", threadId: "owner", status: "all",
      federationTarget: { scope: "remote", instanceId: "peer" },
    });
  });
});

const finding = (id: string, title: string, priority: number, status: ThreadReview["items"][number]["status"] = "open") => ({
  id, title, priority, status, createdAt: 1, updatedAt: 1,
  body: `Why ${title.toLowerCase()} matters.`,
  codeLocation: { absolute_file_path: "/example/atlas/src/export-queue.ts", line_range: { start: 42, end: 46 } },
});

function renderCard(current: ThreadReview, onDoHere = vi.fn()) {
  const api = installApi(current, current);
  const handlers = { onRun: vi.fn(), onStartReview: vi.fn(), onResolve: vi.fn(), onDoHere, onSetItemChecked: vi.fn() };
  const todo: ThreadTodo = threadReviewTodo(current);
  const mounted = render(<ThreadTodoCard todo={todo} running={false} {...handlers} />);
  const rerenderCard = (threadRunning: boolean) => mounted.rerender(
    <ThreadTodoCard todo={todo} running={false} threadRunning={threadRunning} {...handlers} />,
  );
  return { api, handlers, todo, rerenderCard };
}

const prompt = (lines: string[]) => [
  ...lines,
  "",
  "Use PwrAgent's `list_reviews` tool for their details and how to record each fix.",
  "Do not schedule another review (`start_review`) when finished; report each finding's outcome and let the operator decide whether to review again.",
].join("\n");

describe("review To-do card", () => {
  it("lists findings by priority with no mark at rest, and auto-fixes every open one by default", async () => {
    const current: ThreadReview = {
      ...review,
      items: [
        finding("done", "Drop the stale cursor", 1, "addressed"),
        finding("format", "Keep the selected output format", 2),
        finding("abort", "Abort pending exports", 1),
        finding("retry", "Name the retry budget", 3, "declined"),
      ],
    };
    const { handlers, todo } = renderCard(current);
    // Settled of total, the way a card with steps counts.
    await screen.findByText("2 of 4");
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Abort pending exports"),
      expect.stringContaining("Keep the selected output format"),
      expect.stringContaining("Drop the stale cursor"),
      expect.stringContaining("Name the retry budget"),
    ]);
    // Nothing on a row reads as a step's checkbox.
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(within(rows[2]!).getByText("Addressed")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("Declined")).toBeInTheDocument();
    expect(within(rows[3]!).getByRole("button", { name: "Reopen finding: Name the retry budget" })).toBeInTheDocument();

    // The thread's agent decides each open finding.
    fireEvent.click(screen.getByRole("button", { name: "Auto-fix" }));
    expect(handlers.onDoHere).toHaveBeenCalledWith(todo, {
      prompt: expect.stringMatching(
        /^Auto-fix the 2 findings from Code review\. Decide which ones to fix\.\n\n1\. \[P1\] Abort pending exports\n2\. \[P2\] Keep the selected output format\n/,
      ),
      reviewFix: true,
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Auto-fix" })).toBeEnabled());

    // Fix all, from the menu, asks for every one.
    fireEvent.click(screen.getByRole("button", { name: "Review fix options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fix all 2" }));
    expect(handlers.onDoHere).toHaveBeenLastCalledWith(todo, {
      prompt: prompt([
        "Fix these 2 findings from Code review:",
        "",
        "1. [P1] Abort pending exports",
        "2. [P2] Keep the selected output format",
      ]),
      reviewFix: true,
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Auto-fix" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Dismiss review" }));
    expect(handlers.onResolve).toHaveBeenCalledWith(todo, "dismissed");
  });

  it("fixes only the selected findings, then clears the selection", async () => {
    const current: ThreadReview = {
      ...review,
      items: [finding("format", "Keep the selected output format", 2), finding("abort", "Abort pending exports", 1)],
    };
    const { handlers, todo } = renderCard(current);
    const select = await screen.findByRole("button", { name: "Select finding: Keep the selected output format" });
    expect(select).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(select);
    expect(select).toHaveAttribute("aria-pressed", "true");
    expect(within(select.closest("li")!).getAllByText("Selected")).toHaveLength(2);
    // The name holds the text the chip shows.
    expect(select).toHaveAccessibleName("Selected finding: Keep the selected output format");
    fireEvent.click(screen.getByRole("button", { name: "Fix 1 selected" }));
    expect(handlers.onDoHere).toHaveBeenCalledWith(todo, {
      prompt: prompt([
        "Fix this finding from Code review:",
        "",
        "1. [P2] Keep the selected output format",
      ]),
      reviewFix: true,
    });
    await screen.findByRole("button", { name: "Auto-fix" });
    expect(select).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the other selected findings when Fix now sends one", async () => {
    const current: ThreadReview = {
      ...review,
      items: [finding("format", "Keep the selected output format", 2), finding("abort", "Abort pending exports", 1)],
    };
    renderCard(current);
    const select = await screen.findByRole("button", { name: "Select finding: Keep the selected output format" });
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("button", { name: "Fix now: Abort pending exports" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Fix 1 selected" })).toBeEnabled());
    expect(select).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the selection when the reply did not send", async () => {
    const onDoHere = vi.fn(async () => false);
    renderCard({ ...review, items: [finding("abort", "Abort pending exports", 1), finding("retry", "Name the retry budget", 3)] }, onDoHere);
    fireEvent.click(await screen.findByRole("button", { name: "Select finding: Abort pending exports" }));
    fireEvent.click(screen.getByRole("button", { name: "Fix 1 selected" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Fix 1 selected" })).toBeEnabled());
    expect(onDoHere).toHaveBeenCalledTimes(1);
  });

  it("fixes one finding now from its row", async () => {
    const current: ThreadReview = {
      ...review,
      items: [finding("format", "Keep the selected output format", 2), finding("abort", "Abort pending exports", 1)],
    };
    const { handlers, todo } = renderCard(current);
    fireEvent.click(await screen.findByRole("button", { name: "Fix now: Keep the selected output format" }));
    expect(handlers.onDoHere).toHaveBeenCalledWith(todo, {
      prompt: prompt([
        "Fix this finding from Code review:",
        "",
        "1. [P2] Keep the selected output format",
      ]),
      reviewFix: true,
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Auto-fix" })).toBeEnabled());
  });

  it("sends the hand-off once while the first send is still settling", async () => {
    let settle: (sent: boolean) => void = () => {};
    const onDoHere = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    renderCard({ ...review, items: [finding("abort", "Abort pending exports", 1)] }, onDoHere);
    const button = await screen.findByRole("button", { name: "Auto-fix" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onDoHere).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Fix now: Abort pending exports" })).toBeDisabled();
    settle(true);
    await waitFor(() => expect(screen.getByRole("button", { name: "Auto-fix" })).toBeEnabled());
  });

  it("shows Sending then Working and blocks duplicate fixes until the owning turn finishes", async () => {
    let settle: (sent: boolean) => void = () => {};
    const onDoHere = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    const { rerenderCard } = renderCard({ ...review, items: [finding("abort", "Abort pending exports", 1)] }, onDoHere);
    fireEvent.click(await screen.findByRole("button", { name: "Auto-fix" }));
    const sending = screen.getByRole("button", { name: "Sending…" });
    expect(sending).toBeDisabled();
    expect(sending).toHaveAttribute("aria-busy", "true");
    expect(sending.querySelector(".pending-spinner")).toBeInTheDocument();
    fireEvent.click(sending);
    fireEvent.click(screen.getByRole("button", { name: "Fix now: Abort pending exports" }));
    expect(onDoHere).toHaveBeenCalledTimes(1);

    rerenderCard(true);
    settle(true);
    const working = await screen.findByRole("button", { name: "Working…" });
    expect(working).toBeDisabled();
    expect(working).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Fix now: Abort pending exports" })).toBeDisabled();
    fireEvent.click(working);
    expect(onDoHere).toHaveBeenCalledTimes(1);

    rerenderCard(false);
    expect(screen.getByRole("button", { name: "Auto-fix" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Fix now: Abort pending exports" })).toBeEnabled();
  });

  it("stops the busy Fix ring under reduced motion because its words carry the state", async () => {
    // app.css stops rings that sit beside text naming the work. The Fix
    // button's ring sits beside "Sending…" or "Working…" with aria-busy, so
    // it has to match one of those selectors in both busy states.
    expect(reducedMotionPairedRingSelectors.length).toBeGreaterThan(0);
    const pairedRing = reducedMotionPairedRingSelectors.join(", ");
    let settle: (sent: boolean) => void = () => {};
    const onDoHere = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    const { rerenderCard } = renderCard({ ...review, items: [finding("abort", "Abort pending exports", 1)] }, onDoHere);
    fireEvent.click(await screen.findByRole("button", { name: "Auto-fix" }));
    const sendingRing = screen.getByRole("button", { name: "Sending…" }).querySelector(".pending-spinner");
    expect(sendingRing?.matches(pairedRing)).toBe(true);

    rerenderCard(true);
    settle(true);
    const working = await screen.findByRole("button", { name: "Working…" });
    expect(working.querySelector(".pending-spinner")?.matches(pairedRing)).toBe(true);
  });

  it("starts disabled when mounting during an active owning turn", async () => {
    const { handlers, rerenderCard } = renderCard(review);
    rerenderCard(true);
    const working = await screen.findByRole("button", { name: "Working…" });
    fireEvent.click(working);
    fireEvent.click(screen.getByRole("button", { name: "Fix now: Abort pending exports" }));
    expect(handlers.onDoHere).not.toHaveBeenCalled();
    expect(working).toBeDisabled();
  });

  it.each(["throw", "reject"])("recovers from a submission %s and keeps selected findings available for retry", async (failure) => {
    const onDoHere = vi.fn().mockImplementationOnce(() => {
      if (failure === "throw") throw new Error("Repair request failed");
      return Promise.reject(new Error("Repair request failed"));
    }).mockResolvedValue(true);
    renderCard({ ...review, items: [finding("abort", "Abort pending exports", 1)] }, onDoHere);
    fireEvent.click(await screen.findByRole("button", { name: "Select finding: Abort pending exports" }));
    fireEvent.click(screen.getByRole("button", { name: "Fix 1 selected" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Repair request failed");
    const retry = screen.getByRole("button", { name: "Fix 1 selected" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onDoHere).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("button", { name: "Auto-fix" })).toBeEnabled();
  });

  it("declines a finding from its row", async () => {
    const current: ThreadReview = { ...review, items: [finding("abort", "Abort pending exports", 1)] };
    const { api } = renderCard(current);
    fireEvent.click(await screen.findByRole("button", { name: "Decline finding: Abort pending exports" }));
    await waitFor(() => expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", itemId: "abort", status: "declined" }));
  });

  it("labels a deferred finding Deferred and keeps it unstruck", async () => {
    const current: ThreadReview = { ...review, items: [
      finding("abort", "Abort pending exports", 1),
      { ...finding("retry", "Name the retry budget", 2, "deferred"), resolution: {
        note: "Needs a design pass.", todo: { id: "todo-1", title: "Design the retry budget" }, actor: "agent", at: 2,
      } },
    ] };
    renderCard(current);
    await screen.findByText("1 of 2");
    const row = screen.getAllByRole("listitem")[1]!;
    expect(row).toHaveAttribute("data-status", "deferred");
    expect(within(row).getByText("Deferred")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Reopen finding: Name the retry budget" })).toBeInTheDocument();
  });

  it("offers Mark handled once nothing is left open", async () => {
    const current: ThreadReview = { ...review, items: [], summary: "Prose only." };
    const { api } = renderCard(current);
    await screen.findByText("No findings to settle");
    expect(screen.getByText("Prose only.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Fix/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Mark handled" }));
    await waitFor(() => expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", status: "handled" }));
  });

  it("collapses past four findings", async () => {
    const current: ThreadReview = {
      ...review,
      items: Array.from({ length: 6 }, (_, index) => finding(`f${index}`, `Finding ${index}`, 2)),
    };
    renderCard(current);
    await screen.findByText("0 of 6");
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
  });
});

function installAutoFix(api: Partial<DesktopApi>, status: ReviewAutoFixStatus | Error) {
  const next = { ...api,
    readReviewAutoFix: vi.fn(async () => {
      if (status instanceof Error) throw status;
      return { status };
    }),
    disarmReviewAutoFix: vi.fn(async () => ({ disarmed: true, status: { armedTurnIds: [], runs: {} } })),
  };
  Object.assign(window, { pwragent: next });
  return next;
}

const runningEntry: AppServerThreadReviewEntry = { ...entry, turn: { id: "turn-review", status: "in_progress" } };

describe("review Auto-fix status", () => {
  it("shows Auto-fix armed on a running review and disarms that review", async () => {
    const api = installAutoFix(installApi(review), { armedTurnIds: ["turn-review"], runs: {} });
    render(<TranscriptReview entry={runningEntry} parentThreadId="owner" />);
    await screen.findByText("Auto-fix armed");
    expect(screen.getByText("This thread's agent settles the findings when the review ends.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Don't auto-fix" }));
    expect(api.disarmReviewAutoFix).toHaveBeenCalledWith({ backend: "codex", threadId: "owner", turnId: "turn-review" });
    await waitFor(() => expect(screen.queryByText("Auto-fix armed")).not.toBeInTheDocument());
  });

  it.each([
    { armedTurnIds: ["turn-review"], label: "Auto-fix armed", button: "Don't fix or continue",
      note: "This thread's agent settles the findings when the review ends.", step: "Then: Make a PR" },
    { armedTurnIds: [], label: "Next step armed", button: "Cancel next step", note: undefined, step: "When the review ends: Make a PR" },
  ])("shows a running review's next step and stops it ($label)", async ({ armedTurnIds, label, button, note, step }) => {
    const api = installAutoFix(installApi(review), { armedTurnIds, runs: {}, nextSteps: { "turn-review": "Make a PR" } });
    render(<TranscriptReview entry={runningEntry} parentThreadId="owner" />);
    await screen.findByText(label);
    expect(document.querySelector('.review-status[data-status="armed"] .review-status__note')?.textContent).toBe(note);
    expect(document.querySelector(".review-next-step")).toHaveTextContent(step);
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(api.disarmReviewAutoFix).toHaveBeenCalledWith({ backend: "codex", threadId: "owner", turnId: "turn-review", displayedStep: "Make a PR" });
    await waitFor(() => expect(screen.queryByText(label)).not.toBeInTheDocument());
  });

  it("says nothing for a review that is not armed or has ended", async () => {
    const api = installAutoFix(installApi(review), { armedTurnIds: ["another-turn"], runs: {} });
    const { rerender } = render(<TranscriptReview entry={runningEntry} parentThreadId="owner" />);
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Auto-fix armed")).not.toBeInTheDocument();
    rerender(<TranscriptReview entry={{ ...entry, turn: { id: "turn-review", status: "completed" } }} parentThreadId="owner" />);
    await screen.findByRole("button", { name: "Dismiss review" });
    expect(screen.queryByText("Auto-fix armed")).not.toBeInTheDocument();
    expect(api.readReviewAutoFix).toHaveBeenCalledTimes(1);
  });

  it("re-reads armed reviews when the owner announces a change", async () => {
    const base = installApi(review);
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(base.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    const api = installAutoFix(base, { armedTurnIds: [], runs: {} });
    render(<TranscriptReview entry={runningEntry} parentThreadId="owner" />);
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalledTimes(1));
    vi.mocked(api.readReviewAutoFix).mockResolvedValueOnce({ status: { armedTurnIds: ["turn-review"], runs: {} } });
    act(() => changed({ backend: "codex", threadId: "owner", at: 2 }));
    await screen.findByText("Auto-fix armed");
  });

  it("does not let a read from before a change answer for it", async () => {
    const base = installApi(review);
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(base.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    const api = installAutoFix(base, { armedTurnIds: [], runs: {} });
    let answerFirst: (value: { status: ReviewAutoFixStatus }) => void = () => {};
    vi.mocked(api.readReviewAutoFix)
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }))
      .mockResolvedValueOnce({ status: { armedTurnIds: [], runs: {} } });
    render(<TranscriptReview entry={runningEntry} parentThreadId="owner" />);
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalledTimes(1));
    // Disarmed elsewhere while the first read is still out.
    act(() => changed({ backend: "codex", threadId: "owner", at: 2 }));
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalledTimes(2));
    await act(async () => answerFirst({ status: { armedTurnIds: ["turn-review"], runs: {} } }));
    expect(screen.queryByText("Auto-fix armed")).not.toBeInTheDocument();
  });

  it.each<[string, ReviewAutoFixRun, string | undefined]>([
    ["running", { phase: "running", at: 1 }, "Auto-fixing · started when the review finished"],
    ["queued", { phase: "queued", at: 1 }, "Auto-fix queued · sends when the current turn ends"],
    ["failed", { phase: "failed", at: 1, reason: "Thread is locked." }, "Auto-fix could not start: Thread is locked."],
    ["finished", { phase: "finished", at: 1 }, "Auto-fix left 1 open"],
  ])("tells the review card when its Auto-fix is %s", async (phase, run, text) => {
    const api = installAutoFix(installApi(review, review), { armedTurnIds: [], runs: { review: run } });
    Object.assign(window, { pwragent: api });
    render(<ThreadTodoCard todo={threadReviewTodo(review)} running={false}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={vi.fn()} onSetItemChecked={vi.fn()} />);
    await waitFor(() => expect(document.querySelector(`.review-todo__auto[data-phase="${phase}"]`)).toHaveTextContent(text!));
  });

  it.each<[string, ReviewAutoFixRun]>([
    ["running", { phase: "running", at: 1 }],
    ["queued", { phase: "queued", at: 1 }],
    ["held", { phase: "queued", at: 1, hold: "Held by #12: CI running" }],
  ])("keeps a long next step out of the %s status line and opens it on request", async (_name, run) => {
    // jsdom lays nothing out: stand in for a clamp that cut the text.
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
    try {
      const step = "Settle every finding, then merge. ".repeat(60).trim();
      installAutoFix(installApi(review, review), { armedTurnIds: [], runs: { review: run }, nextSteps: { review: step } });
      render(<ThreadTodoCard todo={threadReviewTodo(review)} running={false}
        onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={vi.fn()} onSetItemChecked={vi.fn()} />);
      const more = await screen.findByRole("button", { name: "Show more of the next step" });
      expect(document.querySelector(".review-todo__auto")).not.toHaveTextContent("Settle every finding");
      expect(screen.queryByRole("region", { name: "Next step" })).not.toBeInTheDocument();
      fireEvent.click(more);
      expect(screen.getByRole("region", { name: "Next step" })).toHaveTextContent(step);
      fireEvent.click(screen.getByRole("button", { name: "Show less of the next step" }));
      expect(screen.queryByRole("region", { name: "Next step" })).not.toBeInTheDocument();
    } finally {
      height.mockRestore();
    }
  });

  it("measures a replaced next step again, and keeps it open when the fix starts", async () => {
    const base = installApi(review, review);
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(base.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    const step = "Settle every finding, then merge. ".repeat(60).trim();
    const api = installAutoFix(base,
      { armedTurnIds: [], runs: { review: { phase: "queued", at: 1 } }, nextSteps: { review: "Make a PR" } });
    const answer = (run: ReviewAutoFixRun, at: number) => {
      vi.mocked(api.readReviewAutoFix).mockResolvedValueOnce(
        { status: { armedTurnIds: [], runs: { review: run }, nextSteps: { review: step } } });
      act(() => changed({ backend: "codex", threadId: "owner", at }));
    };
    // The clamped box keeps its size when a step that filled it grows, so no
    // resize reports the new text.
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: Element) { return this.textContent.includes(step) ? 900 : 0; });
    try {
      render(<ThreadTodoCard todo={threadReviewTodo(review)} running={false}
        onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={vi.fn()} onSetItemChecked={vi.fn()} />);
      await screen.findByText("Make a PR", { exact: false });
      expect(screen.queryByRole("button", { name: "Show more of the next step" })).not.toBeInTheDocument();
      answer({ phase: "queued", at: 1 }, 2);
      fireEvent.click(await screen.findByRole("button", { name: "Show more of the next step" }));
      answer({ phase: "running", at: 3 }, 3);
      await screen.findByText("Auto-fixing");
      expect(screen.getByRole("region", { name: "Next step" })).toHaveTextContent(step);
    } finally {
      height.mockRestore();
    }
  });

  it("names the owner's stack hold on a queued Auto-fix and drops it once admission resumes", async () => {
    const base = installApi(review, review);
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(base.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    const api = installAutoFix(base,
      { armedTurnIds: [], runs: { review: { phase: "queued", at: 1, hold: "Held by #12: CI running" } } });
    render(<ThreadTodoCard todo={threadReviewTodo(review)} running={false}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={vi.fn()} onSetItemChecked={vi.fn()} />);
    await waitFor(() => expect(document.querySelector(`.review-todo__auto[data-phase="queued"]`))
      .toHaveTextContent("Auto-fix waiting · Held by #12: CI running"));
    expect(screen.queryByText("sends when the current turn ends", { exact: false })).not.toBeInTheDocument();
    // The owner cleared the hold; a running turn is now what it waits on.
    vi.mocked(api.readReviewAutoFix).mockResolvedValueOnce(
      { status: { armedTurnIds: [], runs: { review: { phase: "queued", at: 1 } } } });
    act(() => changed({ backend: "codex", threadId: "owner", at: 2 }));
    await waitFor(() => expect(document.querySelector(`.review-todo__auto[data-phase="queued"]`))
      .toHaveTextContent("Auto-fix queued · sends when the current turn ends"));
  });

  it("hides a failed send once the card sends its own fix, and shows a new failure", async () => {
    const base = installApi(review, review);
    let changed: (event: ThreadTodosChangedEvent) => void = () => {};
    vi.mocked(base.onThreadTodosChanged!).mockImplementation((listener) => { changed = listener; return () => {}; });
    const api = installAutoFix(base,
      { armedTurnIds: [], runs: { review: { phase: "failed", at: 5, reason: "Thread is locked." } } });
    const onDoHere = vi.fn(async () => true);
    render(<ThreadTodoCard todo={threadReviewTodo(review)} running={false}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={onDoHere} onSetItemChecked={vi.fn()} />);
    await screen.findByText("Auto-fix could not start:");
    fireEvent.click(screen.getByRole("button", { name: "Auto-fix" }));
    await waitFor(() => expect(onDoHere).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector(".review-todo__auto")).toBeNull());
    // A later automatic send that fails again is news.
    vi.mocked(api.readReviewAutoFix).mockResolvedValueOnce(
      { status: { armedTurnIds: [], runs: { review: { phase: "failed", at: 9, reason: "Model unavailable." } } } });
    act(() => changed({ backend: "codex", threadId: "owner", at: 10 }));
    await screen.findByText("Model unavailable.", { exact: false });
  });

  it("shows no Auto-fix line when the run left nothing open or the owner does not answer", async () => {
    const dismissed: ThreadReview = { ...review, status: "dismissed" };
    const dismissedApi = installAutoFix(installApi(dismissed, dismissed),
      { armedTurnIds: [], runs: { review: { phase: "finished", at: 1 } } });
    const dismissedCard = render(<ThreadTodoCard todo={threadReviewTodo(dismissed)} running={false}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onDoHere={vi.fn()} onSetItemChecked={vi.fn()} />);
    await waitFor(() => expect(dismissedApi.readReviewAutoFix).toHaveBeenCalled());
    await act(async () => {});
    // A dismissed review has nothing left to settle, whatever its findings say.
    expect(document.querySelector(".review-todo__auto")).toBeNull();
    dismissedCard.unmount();
    const settled: ThreadReview = { ...review, items: [{ ...review.items[0]!, status: "addressed" }] };
    const props = { running: false, onRun: vi.fn(), onStartReview: vi.fn(), onResolve: vi.fn(), onDoHere: vi.fn(), onSetItemChecked: vi.fn() };
    let api = installAutoFix(installApi(settled, settled), { armedTurnIds: [], runs: { review: { phase: "finished", at: 1 } } });
    const { unmount } = render(<ThreadTodoCard todo={threadReviewTodo(settled)} {...props} />);
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector(".review-todo__auto")).toBeNull();
    unmount();
    api = installAutoFix(installApi(review, review), new Error("Unknown method threadReviews.readAutoFix"));
    render(<ThreadTodoCard todo={threadReviewTodo(review)} {...props} />);
    await waitFor(() => expect(api.readReviewAutoFix).toHaveBeenCalled());
    await act(async () => {});
    expect(document.querySelector(".review-todo__auto")).toBeNull();
  });
});

describe("review naming", () => {
  it("names a generic review after its pull request, then its branch", () => {
    const context = { workspacePath: "/example/atlas", gitBranch: "feat/export-queue" };
    expect(threadReviewDisplayTitle({ title: "Code review", context })).toBe("Review of feat/export-queue");
    expect(threadReviewDisplayTitle({
      title: "Code review",
      context: { ...context, pullRequest: { provider: "github.com", org: "example", repo: "atlas", number: 412, url: "https://github.com/example/atlas/pull/412" } },
    })).toBe("Review of PR #412");
    const pr = (number: number) => ({
      provider: "github.com", org: "example", repo: "atlas", number,
      url: `https://github.com/example/atlas/pull/${number}`,
    });
    expect(threadReviewDisplayTitle({
      title: "Code review",
      context: { workspacePath: "/example/atlas", pullRequest: pr(412), pullRequests: [pr(412), pr(413)] },
    })).toBe("Review of PRs #412, #413");
    expect(threadReviewDisplayTitle({ title: "Security pass", context })).toBe("Security pass");
    expect(threadReviewDisplayTitle({ title: "Code review" })).toBe("Code review");
  });

  it("labels evidence links by what they point at", () => {
    expect(formatEvidenceLabel("https://github.com/example/atlas/commit/9c41e07aa")).toBe("Commit 9c41e07");
    expect(formatEvidenceLabel("https://github.com/example/atlas/pull/412#discussion_r1")).toBe("PR #412");
    expect(formatEvidenceLabel("https://www.example.com/notes")).toBe("example.com");
  });
});

describe("reviews that could not run", () => {
  const couldNotRun = { reason: "sandbox" as const, explanation: "git diff was blocked by the sandbox." };
  const blocked: ThreadReview = { ...review, items: [], couldNotRun };
  const blockedEntry: AppServerThreadReviewEntry = {
    type: "review", id: "artifact", review: `Review could not run: ${couldNotRun.explanation}`, couldNotRun,
    pinnedBranchReview: { verdict: "inconclusive" },
  } as AppServerThreadReviewEntry;

  it("shows the reason on the transcript card and offers Run again and Dismiss, not Mark handled", async () => {
    const api = installApi({ ...blocked, status: "dismissed" }, blocked);
    const runAgain = vi.fn();
    render(
      <TranscriptReviewActionContext.Provider value={runAgain}>
        <TranscriptReview entry={blockedEntry} parentThreadId="owner" />
      </TranscriptReviewActionContext.Provider>,
    );
    const row = await waitFor(() => {
      const found = document.querySelector('.review-status[data-status="could-not-run"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(within(row).getByText("Review could not run")).toBeInTheDocument();
    expect(within(row).getByText("· Blocked by sandbox")).toBeInTheDocument();
    expect(within(row).getByText(couldNotRun.explanation)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark handled" })).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Run again" }));
    // The tracked review goes along, so the new review replaces it.
    expect(runAgain).toHaveBeenCalledWith(expect.objectContaining({ id: "review", couldNotRun }));
    fireEvent.click(within(row).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(api.updateThreadReview).toHaveBeenCalledWith({ id: "review", status: "dismissed" }));
  });

  it("keeps the reason on the transcript card once the review is dismissed", async () => {
    installApi(blocked, { ...blocked, status: "dismissed" });
    render(<TranscriptReview entry={blockedEntry} parentThreadId="owner" />);
    await waitFor(() => expect(document.querySelector(".review-status")).not.toBeNull());
    expect(screen.getByText(couldNotRun.explanation)).toBeInTheDocument();
  });

  it("runs the review again from its To-do card instead of marking it handled", async () => {
    const { handlers, todo } = renderCard(blocked);
    await screen.findByText("Blocked by sandbox");
    expect(screen.queryByText("No findings to settle")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark handled" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    expect(handlers.onStartReview).toHaveBeenCalledWith(expect.objectContaining({
      id: todo.id, action: { type: "start_review" },
    }));
  });
});
