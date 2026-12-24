import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerProps } from "../../composer/Composer";
import type { ThreadTodosView } from "../../thread-todos/thread-todos-view";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  type OperatorQuestionThreadRequest,
  type OperatorRequestsChangedEvent,
} from "@pwragent/shared/contracts/operator-requests";
import { threadReviewTodo, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { resetThreadTodoLaunchesForTests } from "../../thread-todos/thread-todo-launches";
import { ThreadView, type ThreadViewProps } from "../ThreadView";

const composer = vi.hoisted(() => ({ current: undefined as ComposerProps | undefined }));
vi.mock("../../composer/Composer", () => ({ Composer: (props: ComposerProps) => { composer.current = props; return null; } }));
afterEach(() => {
  cleanup();
  resetThreadTodoLaunchesForTests();
  vi.unstubAllGlobals();
});

const target = { scope: "remote" as const, instanceId: "owner" };
const thread: NavigationThreadSummary = {
  id: "thread-1", source: "codex", title: "Example", titleSource: "explicit",
  linkedDirectories: [], inbox: { inInbox: false },
  federation: {
    ref: buildFederatedThreadRef({ instanceId: target.instanceId, backend: "codex", threadId: "thread-1" }),
    instanceLabel: "Studio", peerStatus: "connected",
    capabilities: ["thread_detail", "turn_control"],
  },
};

function View(props: Partial<Omit<ThreadViewProps, "terminals">>) {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadView
    addOptimisticUserMessage={() => "optimistic-1"}
    backends={[]}
    clearPendingRequest={() => undefined}
    composerDisabled={false}
    loading={false}
    loadingMore={false}
    messageCount={1}
    skills={[]}
    onLoadOlder={async () => undefined}
    removeOptimisticMessage={() => undefined}
    selectedThread={thread}
    transcriptEntries={[{
      type: "message", id: "question-1", role: "assistant", text: "Which environment?",
      delivery: "async", questions: [{ title: "Which environment?", options: null }],
    }]}
    {...props}
    terminals={terminals}
  />;
}

describe("question dismissal ownership", () => {
  it.each([false, true])("queues Do it here and resolves only after acceptance (remote: %s)", async (remote) => {
    const todo: ThreadTodo = { id: "todo-handoff", backend: "codex", threadId: thread.id,
      ...(remote ? { federationTarget: target } : {}),
      title: "Implement follow-up", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
      action: { type: "start_thread", prompt: "Implement the follow-up task" } };
    const resolve = vi.fn(async () => undefined);
    const view: ThreadTodosView = {
      open: [todo], openByThreadKey: new Map([[threadTodoThreadKey(todo), [todo]]]), revision: 0, runningIds: new Set(),
      instances: [], threadTitle: () => "Example", resolve, run: vi.fn(), setItemChecked: vi.fn(), openThread: vi.fn(), openStartedThread: vi.fn(),
      waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
      dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => "Example", threadProjectForKey: () => undefined,
    };
    render(<View threadTodos={view} activeTurnId="turn-active" selectedThread={remote ? thread : { ...thread, federation: undefined }} />);
    fireEvent.click(screen.getByRole("button", { name: "Handoff options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Do it here" }));
    const submission = composer.current!.replySubmission!;
    expect(submission).toEqual(expect.objectContaining({
      threadId: thread.id, backend: "codex", text: "Implement the follow-up task", busyBehavior: "queue",
      federationTarget: remote ? target : undefined,
    }));
    expect(resolve).not.toHaveBeenCalled();
    // The send can wait on an agent launch, so it reports in the tray as a
    // new thread's start does, with no second way to send the same work.
    expect(screen.getByText("Sending…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start thread" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Handoff options" })).toBeNull();
    await act(async () => composer.current!.onReplySubmissionSettled!(submission.id, false));
    expect(resolve).not.toHaveBeenCalled();
    expect(screen.getByText("Could not send")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Review card: Implement follow-up" }));
    fireEvent.click(screen.getByRole("button", { name: "Handoff options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Do it here" }));
    const retry = composer.current!.replySubmission!;
    expect(retry.id).not.toBe(submission.id);
    await act(async () => composer.current!.onReplySubmissionSettled!(retry.id, true));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(todo, "done", "sent_here", {});
    expect(screen.getByText("Sent")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open thread/ })).toBeNull();
  });

  it.each([
    { taken: true, accepted: true, ends: "Sent" },
    { taken: true, accepted: false, ends: "Could not send" },
    // The composer never sent it, so nothing will report an outcome later.
    { taken: false, accepted: false, ends: "Could not send" },
  ])("settles Do it here by the send's outcome after the operator leaves: %o", async ({ taken, accepted, ends }) => {
    const todo: ThreadTodo = { id: "todo-handoff", backend: "codex", threadId: thread.id, federationTarget: target,
      title: "Implement follow-up", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
      action: { type: "start_thread", prompt: "Implement the follow-up task" } };
    const resolve = vi.fn(async () => undefined);
    const view: ThreadTodosView = {
      open: [todo], openByThreadKey: new Map([[threadTodoThreadKey(todo), [todo]]]), revision: 0, runningIds: new Set(),
      instances: [], threadTitle: () => "Example", resolve, run: vi.fn(), setItemChecked: vi.fn(), openThread: vi.fn(), openStartedThread: vi.fn(),
      waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
      dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => "Example", threadProjectForKey: () => undefined,
    };
    const mounted = render(<View threadTodos={view} />);
    fireEvent.click(screen.getByRole("button", { name: "Handoff options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Do it here" }));
    const submission = composer.current!.replySubmission!;
    if (taken) act(() => composer.current!.onReplySubmissionTaken!(submission.id));
    await act(async () => mounted.rerender(
      <View threadTodos={view} selectedThread={{ ...thread, id: "thread-2", federation: undefined }} />,
    ));
    expect(resolve).not.toHaveBeenCalled();
    expect(screen.queryByText("Sending…")).toBeNull();
    // Coming back mid-send still shows it, and offers no second send.
    await act(async () => mounted.rerender(<View threadTodos={view} />));
    expect(screen.queryAllByText("Sending…")).toHaveLength(taken ? 1 : 0);
    expect(screen.queryByRole("button", { name: "Handoff options" })).toBeNull();
    if (taken) await act(async () => composer.current!.onReplySubmissionSettled!(submission.id, accepted));
    expect(resolve.mock.calls).toEqual(accepted ? [[todo, "done", "sent_here", {}]] : []);
    expect(screen.getByText(ends)).toBeInTheDocument();
  });

  it.each([true, false])("answers a question once when the operator leaves mid-send (accepted: %s)", async (accepted) => {
    const elsewhere = <View selectedThread={{ ...thread, id: "thread-2", federation: undefined }} transcriptEntries={[]} />;
    const mounted = render(<View />);
    fireEvent.change(screen.getByRole("textbox", { name: "Your answer" }), { target: { value: "Staging" } });
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    const submission = composer.current!.replySubmission!;
    expect(submission.text).toContain("Staging");
    act(() => composer.current!.onReplySubmissionTaken!(submission.id));
    await act(async () => mounted.rerender(elsewhere));
    await act(async () => mounted.rerender(<View />));
    // The draft is still there. Sending it again waits for the first send.
    const send = screen.queryByRole("button", { name: "Answer" });
    if (send) await act(async () => fireEvent.click(send));
    expect(composer.current!.replySubmission).toBeUndefined();
    await act(async () => composer.current!.onReplySubmissionSettled!(submission.id, accepted));
    expect(screen.queryAllByText("Sent")).toHaveLength(accepted ? 1 : 0);
    if (accepted) return;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Answer" })));
    expect(composer.current!.replySubmission).toMatchObject({ text: submission.text });
  });

  it.each([true, false])("keeps a review fix sending after the operator leaves mid-send (accepted: %s)", async (accepted) => {
    // Old cards go to the stale tray instead of the deck.
    const now = Date.now();
    const review: ThreadReview = {
      id: "review", backend: "codex", threadId: thread.id, sourceKey: "artifact", federationTarget: target,
      title: "Review", status: "open", createdAt: now, updatedAt: now,
      items: [{ id: "finding", title: "Repair cancellation", status: "open", createdAt: now, updatedAt: now }],
    };
    vi.stubGlobal("pwragent", {
      listThreadReviews: async () => ({ reviews: [review] }),
      onThreadTodosChanged: () => () => {},
    });
    const todo = { ...threadReviewTodo(review), federationTarget: target };
    const other: ThreadTodo = { id: "other", backend: "codex", threadId: "thread-2", title: "Other card",
      kind: "reminder", status: "open", createdAt: now, updatedAt: now };
    const resolve = vi.fn(async () => undefined);
    const view: ThreadTodosView = {
      open: [todo, other], openByThreadKey: new Map([todo, other].map((entry) => [threadTodoThreadKey(entry), [entry]])),
      revision: 0, runningIds: new Set(),
      instances: [], threadTitle: () => "Example", resolve, run: vi.fn(), setItemChecked: vi.fn(), openThread: vi.fn(), openStartedThread: vi.fn(),
      waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
      dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => "Example", threadProjectForKey: () => undefined,
    };
    const elsewhere = <View threadTodos={view} selectedThread={{ ...thread, id: "thread-2", federation: undefined }} />;
    const mounted = render(<View threadTodos={view} />);
    fireEvent.click(await screen.findByRole("button", { name: "Auto-fix" }));
    const submission = composer.current!.replySubmission!;
    act(() => composer.current!.onReplySubmissionTaken!(submission.id));
    await act(async () => mounted.rerender(elsewhere));
    expect(screen.getByText("Other card")).toBeInTheDocument();
    expect(screen.queryByText(/composer is busy/)).toBeNull();
    // Coming back mid-send offers no second send of the same findings.
    await act(async () => mounted.rerender(<View threadTodos={view} />));
    expect(await screen.findByRole("button", { name: "Sending…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Auto-fix" })).toBeNull();
    await act(async () => mounted.rerender(elsewhere));
    await act(async () => composer.current!.onReplySubmissionSettled!(submission.id, accepted));
    // The other thread's cards say nothing about it.
    expect(screen.queryByText(/composer is busy/)).toBeNull();
    await act(async () => mounted.rerender(<View threadTodos={view} />));
    expect(await screen.findByRole("button", { name: "Auto-fix" })).toBeEnabled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("resolves the original remote review task when acceptance arrives after switching owners", async () => {
    const todo: ThreadTodo = { id: "remote-todo:owner:review-task", backend: "codex", threadId: thread.id,
      federationTarget: target, title: "Review changes", kind: "review", status: "open", createdAt: 1, updatedAt: 1,
      action: { type: "start_review" } };
    const resolve = vi.fn(async () => undefined);
    const view: ThreadTodosView = {
      open: [todo], openByThreadKey: new Map([[threadTodoThreadKey(todo), [todo]]]), revision: 0, runningIds: new Set(),
      instances: [], threadTitle: () => "Example", resolve, run: vi.fn(), setItemChecked: vi.fn(), openThread: vi.fn(), openStartedThread: vi.fn(),
      waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
      dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => "Example", threadProjectForKey: () => undefined,
    };
    const mounted = render(<View threadTodos={view} />);
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    const request = composer.current!.reviewRequest!;
    expect(request.federationTarget).toEqual(target);
    expect(resolve).not.toHaveBeenCalled();
    mounted.rerender(<View threadTodos={view} selectedThread={{ ...thread, federation: undefined }} />);
    await act(async () => composer.current!.onReviewStarted!(threadTodoThreadKey(todo), request.id));
    expect(resolve).toHaveBeenCalledExactlyOnceWith(todo, "done", undefined, undefined);
  });

  it.each([undefined, "active-turn"])("sends a remote dismissal to its owner during turn %s", async (activeTurnId) => {
    const dismissOperatorQuestion = vi.fn(async () => {});
    render(<View activeTurnId={activeTurnId} desktopApi={{ dismissOperatorQuestion }} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismissOperatorQuestion).toHaveBeenCalledWith({
      backend: "codex", threadId: "thread-1", messageId: "question-1", federationTarget: target,
    }));
  });

  it.each([false, true])("folds another window's dismissal and restores it on mount (remote: %s)", async (remote) => {
    let listener: ((event: OperatorRequestsChangedEvent) => void) | undefined;
    const listDismissedOperatorQuestions = vi.fn(async () => [] as string[]);
    const desktopApi = { listDismissedOperatorQuestions,
      onOperatorRequestsChanged: (callback: (event: OperatorRequestsChangedEvent) => void) => {
        listener = callback;
        return () => { listener = undefined; };
      },
    };
    const selectedThread = remote ? thread : { ...thread, federation: undefined };
    const view = render(<View selectedThread={selectedThread} activeTurnId="active-turn" desktopApi={desktopApi} />);
    await waitFor(() => expect(listDismissedOperatorQuestions).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    listDismissedOperatorQuestions.mockResolvedValue(["question-1"]);
    act(() => listener!({ reason: "questions", backend: "codex", threadId: "thread-1",
      ...(remote ? { federationTarget: target } : {}),
    }));
    await waitFor(() => expect(screen.getByText("Dismissed")).toBeInTheDocument());
    expect(listDismissedOperatorQuestions).toHaveBeenLastCalledWith({ backend: "codex", threadId: "thread-1",
      ...(remote ? { federationTarget: target } : {}),
    });
    // Inspecting the question again must not undo its owner-side dismissal.
    fireEvent.click(screen.getByRole("button", { name: "Show questions" }));
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    act(() => listener!({ reason: "questions" }));
    await waitFor(() => expect(listDismissedOperatorQuestions).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    view.unmount();
    render(<View selectedThread={selectedThread} desktopApi={desktopApi} />);
    await waitFor(() => expect(screen.getByText("Dismissed")).toBeInTheDocument());
  });

  it("leaves the question open and reports an unsupported owner", async () => {
    const onShowNotice = vi.fn();
    const dismissOperatorQuestion = vi.fn(async () => { throw new Error("Update the owner instance."); });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<View desktopApi={{ dismissOperatorQuestion }} onShowNotice={onShowNotice} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(onShowNotice).toHaveBeenCalledWith(expect.objectContaining({
      tone: "error", message: "Update the owner instance.",
    })));
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it("keeps colliding local and remote question ids separate", async () => {
    const listDismissedOperatorQuestions = vi.fn(async (request: OperatorQuestionThreadRequest) =>
      request.federationTarget ? [] : ["question-1"]);
    const desktopApi = { listDismissedOperatorQuestions };
    const view = render(<View selectedThread={{ ...thread, federation: undefined }} desktopApi={desktopApi} />);
    await waitFor(() => expect(screen.getByText("Dismissed")).toBeInTheDocument());
    view.rerender(<View selectedThread={thread} desktopApi={desktopApi} />);
    await waitFor(() => expect(listDismissedOperatorQuestions).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("reloads a dismissal that arrives while an older snapshot is in flight", async () => {
    let listener: ((event: OperatorRequestsChangedEvent) => void) | undefined;
    let finishFirst!: (ids: string[]) => void;
    const first = new Promise<string[]>((resolve) => { finishFirst = resolve; });
    const listDismissedOperatorQuestions = vi.fn(async () => ["question-1"]).mockImplementationOnce(() => first);
    render(<View desktopApi={{ listDismissedOperatorQuestions,
      onOperatorRequestsChanged: (callback) => { listener = callback; return () => {}; },
    }} />);
    act(() => listener!({ reason: "questions", backend: "codex", threadId: "thread-1", federationTarget: target }));
    await act(async () => finishFirst([]));
    await waitFor(() => expect(screen.getByText("Dismissed")).toBeInTheDocument());
    expect(listDismissedOperatorQuestions).toHaveBeenCalledTimes(2);
  });
});
