import { ThreadVerifyRecovery } from "../../factory/FactoryVerifyRecovery";
import { failedVerifyFixture } from "../../../test/factory-verify-fixture";
import * as composerMentionSources from "../../composer/useComposerMentionSources";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { cloneElement, StrictMode, useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { MessagingPlatformStatus } from "@pwragent/shared/contracts/messaging";
import type {
  NavigationDirectorySummary,
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { BOAT_MCP_CONNECTION_ID } from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { transcriptWindowIn } from "../transcript-window-navigation";
import { combineTranscriptEntries, createTranscriptHistoryIndex, prependTranscriptHistoryPage } from "../../../lib/segmented-transcript";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";
import type { PendingMcpInteractionState } from "@pwragent/shared/mcp-elicitation";
import type { PendingQuestionnaireState } from "@pwragent/shared/questionnaire";
import { handoffLaunchpadComposer } from "../../composer/launchpad-composer-handoff";
import { useComposerDraftStore } from "../../composer/useComposerDraftStore";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { launchThreadTodo, resetThreadTodoLaunchesForTests } from "../../thread-todos/thread-todo-launches";
import type { ThreadTodosView } from "../../thread-todos/thread-todos-view";

vi.mock("../IntegratedTerminal", () => ({
  IntegratedTerminal: (props: {
    threadKey: string;
    sessionId: string;
    cwd?: string;
    remote?: { instanceId: string; instanceLabel: string };
    height: number;
    visible?: boolean;
    onClose: () => void;
    onExit: () => void;
  }) => (
    <section
      aria-label="Integrated terminal"
      data-cwd={props.cwd ?? ""}
      data-height={props.height}
      data-remote-instance={props.remote?.instanceId}
      data-remote-label={props.remote?.instanceLabel}
      data-thread-key={props.threadKey}
      data-session-id={props.sessionId}
      hidden={props.visible === false}
    >
      <button type="button" title="Close terminal" onClick={props.onClose}>
        Close terminal
      </button>
      <button type="button" onClick={props.onExit}>
        Simulate terminal exit
      </button>
    </section>
  ),
}));

import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { ThreadTerminalPanels, useThreadTerminalHost } from "../ThreadTerminalPanels";
import {
  ThreadView as ThreadViewWithTerminals,
  type ThreadViewProps,
} from "../ThreadView";



/**
 * App owns the terminal controller and panels; ThreadView provides their slot.
 * Use the same host here so tests can drive the real open/hide/close logic.
 */
function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  const terminalHost = useThreadTerminalHost();
  return (
    <>
      <ThreadViewWithTerminals {...props} terminals={terminals} terminalSlotRef={terminalHost.attach} />
      {terminals.panes.length > 0 ? (
        <ThreadTerminalPanels
          desktopApi={props.desktopApi}
          terminals={terminals}
          host={terminalHost.host}
          activeThread={terminalHost.attached ? props.selectedThread : undefined}
        />
      ) : null}
    </>
  );
}

it.each([true, false])("refreshes Verify on the selected owner's to-do channel, remote=%s", async remote => {
  const { item, thread } = failedVerifyFixture(remote);
  let notify!: Parameters<NonNullable<DesktopApi["onThreadTodosChanged"]>>[0];
  const unsubscribe = vi.fn();
  const read = vi.fn(async () => [item]).mockResolvedValueOnce([]);
  const api: Pick<DesktopApi, "onThreadTodosChanged" | "readFactoryLocalItems" | "advanceFactoryLocalStep"> = {
    readFactoryLocalItems: read, advanceFactoryLocalStep: vi.fn(),
    onThreadTodosChanged: fn => { notify = fn; return unsubscribe; },
  };
  const view = render(<ThreadVerifyRecovery thread={thread} api={api} active={false} />);
  await act(async () => { await read.mock.results[0]!.value; });
  const event = { backend: thread.source, threadId: thread.id, at: 1,
    federationTarget: remote ? { scope: "remote" as const, instanceId: "peer" } : undefined };
  act(() => {
    notify({ ...event, threadId: "other" });
    notify({ ...event, federationTarget: { scope: "remote", instanceId: "other" } });
    notify({ ...event, backend: "claude" });
  });
  expect(read).toHaveBeenCalledTimes(1);
  act(() => notify(event));
  expect(await screen.findByRole("button", { name: /Retry Verify/ })).toBeEnabled();
  expect(read).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(unsubscribe).toHaveBeenCalled();
});

it("rechecks Verify when a lock or dirty files change at the same head", async () => {
  const { item, thread } = failedVerifyFixture();
  let locked = true;
  let dirtyFiles = 1;
  let untrackedFiles = 1;
  const read = vi.fn(async () => locked ? [] : [{ ...item, git: { ...item.git, dirtyFiles, untrackedFiles } }]);
  const api = { readFactoryLocalItems: read, advanceFactoryLocalStep: vi.fn() };
  const show = () => <ThreadVerifyRecovery thread={{ ...thread,
    lock: locked ? { source: "operator", lockedAt: 1 } : undefined,
    gitWorkingState: { ...item.git, dirtyFiles, untrackedFiles, headCommit: item.headOid },
  }} api={api} active={false} />;
  const view = render(show());
  await act(async () => { await read.mock.results[0]!.value; });
  locked = false;
  view.rerender(show());
  expect(await screen.findByText(/Clean the working tree/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  dirtyFiles = 2;
  view.rerender(show());
  expect(read).toHaveBeenCalledTimes(2);
  dirtyFiles = 0;
  view.rerender(show());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole("button", { name: /Retry Verify/ })).toBeNull();
  untrackedFiles = 0;
  view.rerender(show());
  expect(await screen.findByRole("button", { name: /Retry Verify/ })).toBeEnabled();
});

it("does not infer a failed Verify from a peer window refusing the read", async () => {
  const { thread } = failedVerifyFixture();
  const read = vi.fn(async () => { throw new Error("Factory actions require the local operator window."); });
  const { container } = render(<ThreadVerifyRecovery thread={thread} api={{ readFactoryLocalItems: read }} active={false} />);
  await act(async () => { await expect(read.mock.results[0]!.value).rejects.toThrow("local operator window"); });
  expect(container).toBeEmptyDOMElement();
});

it.each([true, false])("shows only the selected owner's current failed Verify, remote=%s", async remote => {
  const { item, thread, retry } = failedVerifyFixture(remote);
  thread.gitWorkingState = { ...item.git, headCommit: "d".repeat(40) };
  let current = item;
  const read = vi.fn(async () => [current]);
  const advance = vi.fn(async () => {
    current = { ...item, run: undefined };
    return { ok: true, action: "verifying" } as const;
  });
  const api = { readFactoryLocalItems: read, advanceFactoryLocalStep: advance };
  const show = (activeTurnId?: string) => <ThreadView
    addOptimisticUserMessage={() => "optimistic"} backends={[]} clearPendingRequest={() => undefined}
    composerDisabled={false} desktopApi={{}} localDesktopApi={api} activeTurnId={activeTurnId}
    loading={false} loadingMore={false} messageCount={0} onLoadOlder={async () => undefined}
    removeOptimisticMessage={() => undefined} selectedThread={thread} skills={[]} transcriptEntries={[]}
  />;
  const view = render(show("active"));
  expect(await screen.findByText(/Available when this turn finishes/)).toBeVisible();
  expect(screen.queryByText(/private evidence|Retry Verify/)).toBeNull();
  expect(read).toHaveBeenCalledWith({ projectKeys: [], verifyThread: {
    backend: item.backend, threadId: item.threadId, instanceId: item.peer?.instanceId, repositoryKey: item.repositoryKey,
  } });
  view.rerender(show());
  const button = () => screen.queryByRole("button", { name: "Retry Verify at aaaaaaaaaa" });
  await waitFor(() => expect(button()).toBeEnabled());
  current = { ...item, headOid: "c".repeat(40) };
  fireEvent.focus(window);
  await waitFor(() => expect(button()).toBeNull());
  current = item;
  fireEvent.focus(window);
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button()!);
  await waitFor(() => expect(screen.queryByText(/Verify failed/)).toBeNull());
  expect(advance).toHaveBeenCalledOnce();
  expect(advance).toHaveBeenCalledWith({
    ...retry, projectKey: item.projectKey, threadId: item.threadId, backend: item.backend,
    ...(remote ? { instanceId: "peer", ownerProjectKey: item.ownerProjectKey } : {}),
  });
});

it("recalls a remote thread's sent prompt when the viewer journal is empty", async () => {
  const threadId = "thread-remote-recall";
  const selectedThread: NavigationThreadSummary = {
    ...buildTimestampTargetThread(threadId, "Release stats"),
    federation: {
      instanceLabel: "Owner",
      ref: { backend: "codex", threadId, target: { scope: "remote", instanceId: "peer" } },
    },
  };
  const entries: AppServerThreadEntry[] = [
    { type: "message", id: "prompt", role: "user", text: "how about now" },
    { type: "message", id: "reply", role: "assistant", text: "The release is ready." },
    { type: "message", id: "images", role: "user", text: "", parts: [
      { type: "image", alt: "Inline screenshot", url: "data:image/png;base64,AQID" },
      { type: "image", alt: "Owner file", url: "pwragent-image://file/%2Fprivate%2Fimage.png" },
    ] },
    { type: "message", id: "optimistic-prompt", role: "user", text: "Pending delivery" },
  ];
  render(
    <ThreadView
      addOptimisticUserMessage={() => "optimistic-1"}
      backends={[]}
      clearPendingRequest={() => undefined}
      composerDisabled={false}
      desktopApi={{}}
      loading={false}
      loadingMore={false}
      messageCount={entries.length}
      onLoadOlder={async () => undefined}
      removeOptimisticMessage={() => undefined}
      selectedThread={selectedThread}
      skills={[]}
      transcriptEntries={entries}
    />,
  );
  const input = screen.getByLabelText("Reply");
  fireEvent.keyDown(input, { key: "ArrowUp" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove Inline screenshot" })).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Remove Owner file" })).toBeNull();
  expect(input.textContent).toBe("");
  fireEvent.keyDown(input, { key: "ArrowUp" });
  await waitFor(() => expect(input).toHaveTextContent("how about now"));
});

function buildTimestampPricingLine(params: {
  createdAt: number;
  threadId: string;
  turnId: string;
}): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: 0,
    createdAt: params.createdAt,
    currency: "USD",
    inputTokens: 100,
    outputCostMicros: 0,
    outputTokens: 10,
    priceStatus: "priced",
    provider: "openai",
    reasoningOutputTokens: 0,
    scope: "turn",
    source: "hydration",
    status: "finalized",
    threadId: params.threadId,
    totalCostMicros: 1_000,
    totalTokens: 110,
    turnId: params.turnId,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 100,
    usageLineId: `line-${params.turnId}`,
  };
}

function buildTimestampTargetThread(
  id: string,
  title: string,
): NavigationThreadSummary {
  return {
    id,
    title,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    updatedAt: Date.now(),
    linkedDirectories: [],
    inbox: {
      inInbox: true,
    },
  };
}

function buildRendererLiveDiffEvent(params: {
  additions: number;
  diff: string;
  lazy?: boolean;
  path: string;
  removals: number;
  threadId: string;
  turnId: string;
}): AgentEvent {
  const entryId = `live-diff-${params.turnId}`;
  const basename = params.path.split(/[\\/]/).at(-1) ?? params.path;
  const rendererActivityEntry: AppServerThreadActivityEntry = {
    type: "activity",
    id: entryId,
    createdAt: 1_000,
    summary: `Edited 1 file, +${params.additions}, -${params.removals}`,
    details: [
      {
        id: `${entryId}-1`,
        kind: "write",
        label: `Update ${basename}`,
        path: params.path,
        fileDiff: {
          kind: "update",
          diff: params.lazy ? "" : params.diff,
          ...(params.lazy
            ? {
                diffRef: {
                  source: "live" as const,
                  key: `live:${params.threadId}:${entryId}:${entryId}-1`,
                  threadId: params.threadId,
                  entryId,
                  detailId: `${entryId}-1`,
                },
              }
            : {}),
          additions: params.additions,
          removals: params.removals,
        },
      },
    ],
  };
  return {
    backend: "codex",
    notification: {
      method: "turn/diff/updated",
      params: {
        threadId: params.threadId,
        turnId: params.turnId,
        diff: params.diff,
      },
    },
    rendererActivityEntry,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as typeof window & {
    __pwragentFederationTarget?: unknown;
  }).__pwragentFederationTarget;
});

beforeEach(() => {
  const emptyRect = {
    bottom: 0,
    height: 0,
    left: 0,
    right: 0,
    toJSON: () => ({}),
    top: 0,
    width: 0,
    x: 0,
    y: 0,
  } as DOMRect;
  Object.defineProperty(Text.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Text.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => emptyRect,
  });
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [] as unknown as DOMRectList,
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => emptyRect,
  });
  vi.stubGlobal("Highlight", class extends Set<Range> {
    constructor(...ranges: Range[]) {
      super(ranges);
    }
  });
  vi.stubGlobal("CSS", {
    highlights: new Map<string, unknown>(),
    escape: (value: string) => value,
  });
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:expanded-transcript-image")
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn()
  });
});

describe("ThreadView", () => {
  afterEach(() => {
    cleanup();
  });

  it("lists a completed native Codex call's returned file in Details and at turn end", () => {
    const file = { kind: "resource" as const, server: "reports", uri: "reports:42", name: "Inspection record" };
    const thread = buildTimestampTargetThread("reports", "Inspection report");
    render(<ThreadView
      activeContextTab="edits" contextRailPinned
      addOptimisticUserMessage={() => "prompt"} backends={[]} clearPendingRequest={() => undefined}
      composerDisabled loading={false} loadingMore={false} messageCount={0}
      onLoadOlder={async () => undefined} removeOptimisticMessage={() => undefined}
      selectedThread={{ ...thread, source: "codex" }} skills={[]}
      transcriptEntries={[{ id: "call", type: "activity", turn: { id: "turn", status: "completed" },
        summary: "Exported report", details: [{ id: "export", kind: "command", status: "completed",
          label: "Exported report", outputFiles: [file] }] }]}
    />);
    for (const role of ["region", "complementary"] as const) {
      expect(within(screen.getByRole(role, { name: "Output files" })).getByText(file.name)).toBeVisible();
    }
  });

  it.each([
    { state: "empty", loading: false },
    { state: "loading", loading: true },
    { state: "error", loading: false, transcriptError: "Could not load history." },
  ])("focuses the transcript after closing the last to-do launch with $state history", async ({ state: _state, ...history }) => {
    const selectedThread = buildTimestampTargetThread("todo-source", "Housekeeping");
    const todo: ThreadTodo = {
      id: "todo-launch", backend: "codex", threadId: selectedThread.id, kind: "handoff",
      title: "Check the audit log", status: "open", createdAt: 1, updatedAt: 1,
      action: { type: "start_thread", prompt: "Check the audit log" },
    };
    const threadTodos: ThreadTodosView = {
      open: [], openByThreadKey: new Map(), revision: 0, runningIds: new Set(), instances: [],
      threadTitle: () => selectedThread.title, resolve: vi.fn(), run: vi.fn(), setItemChecked: vi.fn(),
      openThread: vi.fn(), openStartedThread: vi.fn(), waits: [], waitsByThreadKey: new Map(),
      seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
      dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => selectedThread.title,
      threadProjectForKey: () => undefined,
    };
    await launchThreadTodo({ todo, threadKey: threadTodoThreadKey(todo) }, async () => ({
      ...todo, status: "done", startedThread: { backend: "codex", threadId: "started-thread" },
    }));
    try {
      render(<ThreadView
        {...history}
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled
        contextRailPinned={false}
        loadingMore={false}
        messageCount={0}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
        selectedThread={selectedThread}
        skills={[]}
        threadTodos={threadTodos}
        transcriptEntries={[]}
      />);
      const transcript = screen.getByRole("region", { name: "Transcript" });
      expect(transcript.querySelector(".transcript-list__items")).toBeNull();
      const close = screen.getByRole("button", { name: "Close: Check the audit log" });
      act(() => { close.focus(); });
      fireEvent.click(close);
      expect(document.activeElement).toBe(transcript);
    } finally {
      cleanup();
      resetThreadTodoLaunchesForTests();
    }
  });

  it.each([false, true])("preserves the document viewer across navigation refreshes and connection changes (remote: %s)", async (remote) => {
    const readMarkdownFile = vi.fn(async () => ({
      path: "/repo/report.md",
      content: "# Report\n\nKeep this paragraph selected.",
    }));
    const selectedThread = buildTimestampTargetThread("reader", "Document reader");
    if (remote) {
      selectedThread.federation = {
        instanceLabel: "Owner",
        ref: { backend: "codex", threadId: "reader", target: { scope: "remote", instanceId: "owner" } },
      };
    }
    const props: Omit<ThreadViewProps, "terminals"> = {
      addOptimisticUserMessage: (_text) => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: true,
      desktopApi: { readMarkdownFile },
      loading: false,
      loadingMore: false,
      messageCount: 1,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id) => undefined,
      selectedThread,
      skills: [],
      transcriptEntries: [{
        type: "message",
        id: "report-link",
        role: "assistant",
        text: "Read [report](/repo/report.md).",
      }],
    };
    const view = render(<ThreadView {...props} />);
    fireEvent.click(screen.getByRole("link", { name: "report" }));
    await screen.findByRole("heading", { name: "Report" });
    expect(readMarkdownFile).toHaveBeenCalledWith({
      path: "/repo/report.md",
      thread: { backend: "codex", threadId: "reader" },
      ...(remote ? { federationTarget: { scope: "remote", instanceId: "owner" } } : {}),
    });
    const dialog = screen.getByRole("dialog", { name: "Markdown document: report" });
    const paragraph = within(dialog).getByText("Keep this paragraph selected.");
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const scroll = dialog.querySelector<HTMLElement>(".markdown-document-modal__body")!;
    scroll.scrollTop = 640;
    for (let refresh = 0; refresh < 3; refresh += 1) {
      await act(async () => view.rerender(<ThreadView {...props} selectedThread={{ ...selectedThread }} />));
      expect(paragraph).toBeInTheDocument();
      expect(selection.anchorNode).toBe(paragraph);
      expect(selection.toString()).toBe("Keep this paragraph selected.");
      expect(scroll.scrollTop).toBe(640);
      expect(readMarkdownFile).toHaveBeenCalledTimes(1);
    }
    for (const connected of [false, true, false, true]) {
      await act(async () => view.rerender(<ThreadView {...props} desktopApi={connected ? props.desktopApi : undefined} />));
      expect(paragraph).toBeInTheDocument();
      expect(selection.toString()).toBe("Keep this paragraph selected.");
      expect(scroll.scrollTop).toBe(640);
      expect(readMarkdownFile).toHaveBeenCalledTimes(1);
    }
    selection.removeAllRanges();
    if (remote) {
      await act(async () => view.rerender(<ThreadView {...props} selectedThread={{
        ...selectedThread,
        federation: {
          instanceLabel: "Another owner",
          ref: { backend: "codex", threadId: "reader", target: { scope: "remote", instanceId: "another-owner" } },
        },
      }} />));
      expect(readMarkdownFile).toHaveBeenCalledTimes(2);
      expect(readMarkdownFile).toHaveBeenLastCalledWith(expect.objectContaining({
        federationTarget: { scope: "remote", instanceId: "another-owner" },
      }));
    }
  });

  it("offers async question answers only when the composer is ready", () => {
    const props: Omit<ThreadViewProps, "terminals"> = {
      addOptimisticUserMessage: (_text) => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: true,
      desktopApi: {},
      loading: false,
      loadingMore: false,
      messageCount: 1,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id) => undefined,
      selectedThread: buildTimestampTargetThread("thread-async", "Async question"),
      skills: [],
      transcriptEntries: [{
        type: "message",
        id: "call-endpoints",
        role: "assistant",
        text: "Which endpoint?",
        delivery: "async",
        questions: [{ title: "Which endpoint?", options: null }],
      }],
    };
    const view = render(<ThreadView {...props} />);
    const question = screen.getByRole("group", { name: "Question from Codex" });

    expect(within(question).queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    view.rerender(<ThreadView {...props} composerDisabled={false} />);
    expect(within(question).getByRole("button", { name: "Answer" })).toBeDisabled();
    fireEvent.change(within(question).getByLabelText("Your answer"), {
      target: { value: "ws://gateway.example" },
    });
    expect(within(question).getByRole("button", { name: "Answer" })).toBeEnabled();
  });

  it("does not inspect a settled transcript page on mounted thread updates", () => {
    const index = createTranscriptHistoryIndex();
    let historicalVisits = 0;
    const older: AppServerThreadEntry[] = Array.from({ length: 200 }, (_, row) => ({
      id: `old-${row}`,
      get type() { if (row < 100) historicalVisits++; return "message" as const; },
      role: "user", text: `Historical prompt ${row}`, turn: { id: `old-turn-${row}`, status: "completed" },
    }));
    const history = prependTranscriptHistoryPage({
      history: undefined, index, tailEntries: [],
      page: { backend: "codex", threadId: "codex-thread", fetchedAt: 1, replay: {
        entries: older, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
      } },
    });
    const prompt: AppServerThreadEntry = {
      id: "prompt", type: "message", role: "user", text: "Newest prompt", turn: { id: "live" },
    };
    const props: Omit<ThreadViewProps, "terminals"> = {
      addOptimisticUserMessage: () => "pending", backends: [rewindBackend("codex", "Codex")],
      clearPendingRequest: () => undefined, composerDisabled: false, loading: false, loadingMore: false,
      messageCount: older.length + 1, onLoadOlder: async () => undefined, removeOptimisticMessage: () => undefined,
      selectedThread: rewindThread("codex"), skills: [], transcriptEntries: combineTranscriptEntries(history, index, [prompt]),
    };
    const view = render(<ThreadView {...props} />);
    historicalVisits = 0;
    for (let chunk = 0; chunk < 5; chunk++) {
      const answer: AppServerThreadEntry = { id: "live-answer", type: "message", role: "assistant", text: `Streaming ${chunk}` };
      view.rerender(<ThreadView {...props} transcriptEntries={combineTranscriptEntries(history, index, [prompt, answer])}
        activeTurnId="live" />);
    }
    expect(screen.getByText("Streaming 4")).toBeInTheDocument();
    expect(historicalVisits).toBe(0);
  });

  function rewindBackend(
    kind: "codex" | "acp:grok" | "claude",
    label: string,
    threadRewind: BackendSummary["capabilities"]["threadRewind"] | null = { files: false, undo: false },
  ): BackendSummary {
    return {
      kind,
      label,
      available: true,
      methods: [],
      capabilities: {
        listThreads: true,
        createThread: true,
        resumeThread: true,
        renameThread: true,
        readThread: true,
        startTurn: true,
        interruptTurn: true,
        steerTurn: false,
        transcriptPagination: false,
        toolUse: true,
        approvalRequests: true,
        multiDirectoryThreads: true,
        ...(threadRewind ? { threadRewind } : {}),
      },
      executionModes: [],
    };
  }

  const rewindTranscript: AppServerThreadEntry[] = [
    {
      type: "message",
      id: "prompt-1",
      role: "user",
      text: "The queue test fails one run in ten on Windows.",
      turn: { id: "turn-1" },
    },
    {
      type: "message",
      id: "reply-1",
      role: "assistant",
      text: "The child outlives the lock.",
      turn: { id: "turn-1" },
    },
    {
      type: "message",
      id: "prompt-2",
      role: "user",
      text: "Try holding the lock until the child exits instead.",
      turn: { id: "turn-2" },
    },
    {
      type: "message",
      id: "steer-2",
      role: "user",
      text: "Keep the timeout too.",
      turn: { id: "turn-2" },
    },
    {
      type: "activity",
      id: "edit-2",
      summary: "Edited 2 files",
      details: [
        { id: "edit-2:a", kind: "write", label: "lock.ts", path: "src/queue/lock.ts" },
        { id: "edit-2:b", kind: "write", label: "lock.test.ts", path: "src/queue/lock.test.ts" },
      ],
      turn: { id: "turn-2" },
    },
    {
      type: "message",
      id: "prompt-3",
      role: "user",
      text: "Now add a regression test for it.",
      turn: { id: "turn-3" },
    },
  ];

  const rewindThread = (source: "codex" | "acp:grok" | "claude"): NavigationThreadSummary => ({
    id: `${source}-thread`,
    title: "Fix the flaky queue test",
    titleSource: "explicit",
    source,
    executionMode: "default",
    linkedDirectories: [],
    inbox: { inInbox: true },
  });

  function forkBackend(
    kind: "codex" | "acp:grok" | "claude",
    label: string,
    scope: "any-turn" | "latest-turn" | null,
  ): BackendSummary {
    const backend = rewindBackend(kind, label, null);
    return {
      ...backend,
      capabilities: {
        ...backend.capabilities,
        forkThread: true,
        ...(scope ? { threadForkFromTurn: { scope } } : {}),
      },
    };
  }

  const forkTranscript: AppServerThreadEntry[] = [
    { type: "message", id: "prompt-1", role: "user", text: "Add a retry budget.", turn: { id: "turn-1" } },
    { type: "message", id: "reply-1", role: "assistant", text: "Added RetryBudget.", turn: { id: "turn-1" } },
    { type: "message", id: "prompt-2", role: "user", text: "Persist it.", turn: { id: "turn-2" } },
    { type: "message", id: "reply-2", role: "assistant", text: "Persisted the budget.", turn: { id: "turn-2" } },
  ];

  function renderForkView(
    backend: BackendSummary,
    onForkThread: NonNullable<ThreadViewProps["onForkThread"]>,
    overrides: Partial<ThreadViewProps> = {},
  ) {
    return render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[backend]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={4}
        onForkThread={onForkThread}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread(backend.kind as "codex" | "acp:grok" | "claude")}
        skills={[]}
        transcriptEntries={forkTranscript}
        {...overrides}
      />,
    );
  }

  function forkButtonOf(replyText: string): HTMLElement {
    const reply = screen.getByText(replyText).closest(".transcript-message")!;
    return within(reply as HTMLElement).getByRole("button", { name: /fork|forking|latest reply|wait for/i });
  }

  it("forks a Codex thread from an earlier reply at exactly that turn, then from the latest at the tip", async () => {
    let finish!: (forked: boolean) => void;
    const onForkThread = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    renderForkView(forkBackend("codex", "Codex", "any-turn"), onForkThread);

    const earlier = forkButtonOf("Added RetryBudget.");
    expect(earlier).toHaveAccessibleName("Fork from here");
    expect(earlier).toHaveAttribute("data-tooltip", expect.stringContaining("keeps this reply and everything before it"));
    fireEvent.click(earlier);
    expect(onForkThread).toHaveBeenCalledTimes(1);
    expect(onForkThread).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "codex-thread" }),
      "local",
      { lastTurnId: "turn-1" },
    );
    // While the owner creates the fork, the reply stays marked and the others wait and say so.
    expect(forkButtonOf("Added RetryBudget.")).toHaveAttribute("aria-busy", "true");
    expect(forkButtonOf("Persisted the budget.")).toHaveAccessibleName("Wait for the current fork to finish");
    expect(forkButtonOf("Persisted the budget.")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(forkButtonOf("Persisted the budget."));
    expect(onForkThread).toHaveBeenCalledTimes(1);
    await act(async () => { finish(true); });
    expect(forkButtonOf("Added RetryBudget.")).not.toHaveAttribute("aria-busy");

    onForkThread.mockImplementationOnce(async () => true);
    await act(async () => { fireEvent.click(forkButtonOf("Persisted the budget.")); });
    expect(onForkThread).toHaveBeenLastCalledWith(expect.objectContaining({ id: "codex-thread" }), "local", undefined);
  });

  it("forks into the source's worktree, as /fork does", async () => {
    const onForkThread = vi.fn(async () => true);
    renderForkView(forkBackend("claude", "Claude", "any-turn"), onForkThread, {
      selectedThread: {
        ...rewindThread("claude"),
        linkedDirectories: [{ id: "wt", kind: "worktree", label: "app", path: "/repo/.worktrees/app" }],
      },
    });
    await act(async () => { fireEvent.click(forkButtonOf("Added RetryBudget.")); });
    expect(onForkThread).toHaveBeenCalledWith(expect.anything(), "same-worktree", { lastTurnId: "turn-1" });
  });

  it("dims earlier replies where the agent forks only at its tip, and every reply while a turn runs", async () => {
    const onForkThread = vi.fn(async () => true);
    const view = renderForkView(forkBackend("acp:grok", "Grok", "latest-turn"), onForkThread);
    const earlier = forkButtonOf("Added RetryBudget.");
    expect(earlier).toHaveAccessibleName("Grok can fork only from its latest reply");
    expect(earlier).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(earlier);
    expect(onForkThread).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(forkButtonOf("Persisted the budget.")); });
    expect(onForkThread).toHaveBeenCalledWith(expect.anything(), "local", undefined);

    view.unmount();
    renderForkView(forkBackend("codex", "Codex", "any-turn"), onForkThread, { threadBusy: true });
    for (const text of ["Added RetryBudget.", "Persisted the budget."]) {
      expect(forkButtonOf(text)).toHaveAccessibleName("Wait for the active turn to finish before forking");
    }
  });

  it("shows no Fork from here where the backend cannot fork", () => {
    renderForkView(rewindBackend("codex", "Codex", null), vi.fn(async () => true));
    expect(screen.queryByRole("button", { name: "Fork from here" })).not.toBeInTheDocument();
  });

  it("rewinds a Codex thread from the prompt itself and restores its text", async () => {
    const rewindThreadApi = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "codex-thread",
      target: { messageId: "prompt-2", turnId: "turn-2" },
      mode: "conversation" as const,
      updatedAt: 2000,
    }));
    const onReloadThread = vi.fn(async () => undefined);
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("codex", "Codex")]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ rewindThread: rewindThreadApi }}
        loading={false}
        loadingMore={false}
        messageCount={4}
        onLoadOlder={async () => undefined}
        onReloadThread={onReloadThread}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread("codex")}
        skills={[]}
        transcriptEntries={rewindTranscript}
      />,
    );

    // A steer inside a turn is not a rewind point: Codex rewinds whole turns.
    expect(
      screen.getAllByRole("button", { name: "Rewind to before this message" }),
    ).toHaveLength(3);
    const prompt = screen
      .getByText("Try holding the lock until the child exits instead.")
      .closest(".transcript-list__item") as HTMLElement;
    fireEvent.click(
      within(prompt).getByRole("button", { name: "Rewind to before this message" }),
    );
    const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    expect(confirm).toHaveTextContent("1 turn after it");
    expect(confirm).toHaveTextContent(
      "Codex rewinds the conversation only. The 2 files changed since stay as they are.",
    );
    expect(confirm).toHaveTextContent("This rewind cannot be undone.");
    expect(within(confirm).getByRole("checkbox", { name: /Restore files/ })).toBeDisabled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Rewind and edit" }));

    await waitFor(() => {
      expect(rewindThreadApi).toHaveBeenCalledWith(expect.objectContaining({
        backend: "codex",
        threadId: "codex-thread",
        target: { messageId: "prompt-2", turnId: "turn-2" },
        mode: "conversation",
        removedTurnCount: 2,
      }));
      expect(onReloadThread).toHaveBeenCalledOnce();
    });
    expect(screen.queryByRole("dialog", { name: "Rewind to before this message?" }))
      .not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Reply" })).toHaveTextContent(
        "Try holding the lock until the child exits instead.",
      );
    });
    expect(screen.getByText("Rewound prompt")).toBeInTheDocument();
  });

  it.each(["submitted", "edited"] as const)(
    "does not restore a rewound prompt again after it is %s and the composer remounts",
    async (action) => {
      const thread = rewindThread("claude");
      const startTurn = vi.fn(async () => ({ backend: "claude" as const, threadId: thread.id, turnId: "resubmitted" }));
      const { result } = renderHook(() => useComposerDraftStore());
      const props: Omit<ThreadViewProps, "terminals"> = {
        addOptimisticUserMessage: () => "optimistic-1",
        backends: [rewindBackend("claude", "Claude")],
        clearPendingRequest: () => undefined,
        composerDisabled: false,
        composerDraftStore: result.current,
        desktopApi: {
          startTurn,
          rewindThread: async () => ({
            backend: "claude", threadId: thread.id,
            target: { messageId: "prompt-2", turnId: "turn-2" },
            mode: "conversation", updatedAt: 2000,
          }),
        },
        loading: false,
        loadingMore: false,
        messageCount: 4,
        onLoadOlder: async () => undefined,
        removeOptimisticMessage: () => undefined,
        selectedThread: thread,
        skills: [],
        transcriptEntries: rewindTranscript,
      };
      const view = render(<ThreadView {...props} />);
      const prompt = screen.getByText("Try holding the lock until the child exits instead.")
        .closest(".transcript-list__item") as HTMLElement;
      fireEvent.click(within(prompt).getByRole("button", { name: "Rewind to before this message" }));
      const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Rewind and edit" }));
      const reply = screen.getByRole("textbox", { name: "Reply" });
      await waitFor(() => expect(reply).toHaveTextContent("Try holding the lock until the child exits instead."));

      if (action === "submitted") {
        fireEvent.keyDown(reply, { key: "Enter" });
        await waitFor(() => {
          expect(startTurn).toHaveBeenCalledOnce();
          expect(reply.textContent).toBe("");
        });
      } else {
        fireEvent.change(reply, { target: { value: "Keep this edited draft" } });
      }

      view.rerender(<ThreadView {...props} selectedThread={undefined} />);
      expect(screen.queryByRole("textbox", { name: "Reply" })).not.toBeInTheDocument();
      view.rerender(<ThreadView {...props} />);
      const reopenedReply = screen.getByRole("textbox", { name: "Reply" });
      expect(reopenedReply).not.toBe(reply);
      await waitFor(() => {
        if (action === "submitted") expect(reopenedReply.textContent).toBe("");
        else expect(reopenedReply).toHaveTextContent("Keep this edited draft");
      });
      if (action === "edited") expect(screen.getByText("Rewound prompt")).toBeInTheDocument();
      else expect(screen.queryByText("Rewound prompt")).not.toBeInTheDocument();
    },
  );

  it.each(["restored", "edited", "replaced"] as const)(
    "recognizes a %s rewound draft when Undo follows a launchpad visit",
    async (draftState) => {
      const thread = rewindThread("claude");
      const undoThreadRewind = vi.fn(async () => ({
        backend: "claude" as const, threadId: thread.id, rewindId: "rewind-1", updatedAt: 4000,
      }));
      const { result } = renderHook(() => useComposerDraftStore());
      const props: Omit<ThreadViewProps, "terminals"> = {
        addOptimisticUserMessage: () => "optimistic-1",
        backends: [rewindBackend("claude", "Claude", { files: false, undo: true })],
        clearPendingRequest: () => undefined,
        composerDisabled: false,
        composerDraftStore: result.current,
        desktopApi: {
          undoThreadRewind,
          rewindThread: async () => ({
            backend: "claude", threadId: thread.id, rewindId: "rewind-1",
            target: { messageId: "prompt-2", turnId: "turn-2" },
            mode: "conversation", updatedAt: 2000,
          }),
        },
        loading: false,
        loadingMore: false,
        messageCount: 4,
        onLoadOlder: async () => undefined,
        removeOptimisticMessage: () => undefined,
        selectedThread: thread,
        skills: [],
        transcriptEntries: rewindTranscript,
      };
      const view = render(<ThreadView {...props} />);
      const prompt = screen.getByText("Try holding the lock until the child exits instead.")
        .closest(".transcript-list__item") as HTMLElement;
      fireEvent.click(within(prompt).getByRole("button", { name: "Rewind to before this message" }));
      const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Rewind and edit" }));
      const reply = screen.getByRole("textbox", { name: "Reply" });
      await waitFor(() => expect(reply).toHaveTextContent("Try holding the lock until the child exits instead."));
      if (draftState === "edited") {
        fireEvent.change(reply, { target: { value: "Keep holding the lock" } });
      } else if (draftState === "replaced") {
        fireEvent.change(reply, { target: { value: "Discard this edited draft" } });
        fireEvent.change(reply, { target: { value: "" } });
        await waitFor(() => expect(screen.queryByText("Rewound prompt")).not.toBeInTheDocument());
        fireEvent.change(reply, { target: { value: "Unrelated draft" } });
      }

      view.rerender(<ThreadView
        {...props}
        selectedThread={undefined}
        selectedDirectory={{ key: "directory:/repo", kind: "directory", label: "Example", path: "/repo" }}
        selectedLaunchpad={{
          backend: "claude", directoryKey: "directory:/repo", directoryKind: "directory",
          directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
          prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
        }}
      />);
      expect(screen.getByRole("textbox", { name: "New thread" })).toBeInTheDocument();
      view.rerender(<ThreadView
        {...props}
        selectedThread={{ ...thread, rewindLog: [{ id: "rewind-1", occurredAt: 2000, undoable: true }] }}
        transcriptEntries={rewindTranscript.slice(0, 2).map((entry, index) => ({ ...entry, createdAt: 1000 + index }))}
      />);
      const reopenedReply = screen.getByRole("textbox", { name: "Reply" });
      expect(reopenedReply).not.toBe(reply);
      fireEvent.click(screen.getByRole("button", { name: "Undo rewind" }));
      await waitFor(() => {
        expect(undoThreadRewind).toHaveBeenCalledOnce();
        expect(reopenedReply.textContent).toBe(draftState === "replaced" ? "Unrelated draft" : "");
      });
      expect(screen.queryByText("Rewound prompt")).not.toBeInTheDocument();
    },
  );

  function renderGrokDialogThread(desktopApi: ThreadViewProps["desktopApi"]) {
    return render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("acp:grok", "Grok Build")]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={desktopApi}
        loading={false}
        loadingMore={false}
        messageCount={4}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread("acp:grok")}
        skills={[]}
        transcriptEntries={rewindTranscript}
      />,
    );
  }

  it("opens the rewind on the last prompt from the header and keeps it keyboard-contained", () => {
    renderGrokDialogThread({ rewindThread: vi.fn() });
    const rewind = screen.getByRole("button", { name: "Rewind to before the last prompt" });
    act(() => {
      rewind.focus();
      rewind.click();
    });
    const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    const lastPrompt = screen
      .getByText("Now add a regression test for it.")
      .closest(".transcript-list__item") as HTMLElement;
    expect(lastPrompt.contains(confirm)).toBe(true);
    expect(confirm).toHaveTextContent("This message and its reply are removed from the Grok Build conversation.");
    expect(confirm.contains(document.activeElement)).toBe(true);
    expect(tabEscapes(confirm)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(confirm).not.toBeInTheDocument();
    expect(document.activeElement).toBe(rewind);
  });

  it("mounts the last turn's prompt before opening the header rewind on it", async () => {
    const entries: AppServerThreadEntry[] = [
      ...rewindTranscript,
      { type: "message", id: "steer-3", role: "user", text: "Cover Linux too.", turn: { id: "turn-3" } },
      ...[1, 2, 3].map((index): AppServerThreadEntry => ({
        type: "message",
        id: `reply-3-${index}`,
        role: "assistant",
        text: `Working on it, step ${index}.`,
        turn: { id: "turn-3" },
      })),
    ];
    function Harness() {
      const [limit, setLimit] = useState(3);
      return (
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[rewindBackend("codex", "Codex")]}
          clearPendingRequest={() => undefined}
          composerDisabled={false}
          desktopApi={{ rewindThread: vi.fn() }}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          onLoadOlder={async () => undefined}
          onRenderedTranscriptEntryLimitChange={setLimit}
          removeOptimisticMessage={(_id) => undefined}
          renderedTranscriptEntryLimit={limit}
          selectedThread={rewindThread("codex")}
          skills={[]}
          transcriptEntries={entries}
        />
      );
    }
    render(<Harness />);
    // Only the steer is pinned; the turn's first prompt is outside the window.
    expect(screen.queryByText("Now add a regression test for it.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Rewind to before the last prompt" }));

    const confirm = await screen.findByRole("dialog", { name: "Rewind to before this message?" });
    const prompt = screen
      .getByText("Now add a regression test for it.")
      .closest(".transcript-list__item") as HTMLElement;
    expect(prompt.contains(confirm)).toBe(true);
  });

  it("returns the rewound prompt's images to the composer and reports the rest", async () => {
    const local = `pwragent-image://file/${encodeURIComponent("file:///Users/pat/lock-race.png")}`;
    const onShowNotice = vi.fn();
    const entries: AppServerThreadEntry[] = [
      rewindTranscript[0]!,
      rewindTranscript[1]!,
      {
        type: "message",
        id: "prompt-2",
        role: "user",
        text: "Why does this race?",
        parts: [
          { type: "text", text: "Why does this race?" },
          { type: "image", url: local },
          { type: "file", name: "notes.pdf" },
        ],
        turn: { id: "turn-2" },
      },
    ];
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("codex", "Codex")]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          rewindThread: vi.fn(async () => ({
            backend: "codex" as const,
            threadId: "codex-thread",
            target: { messageId: "prompt-2", turnId: "turn-2" },
            mode: "conversation" as const,
            updatedAt: 2000,
          })),
        }}
        loading={false}
        loadingMore={false}
        messageCount={entries.length}
        onLoadOlder={async () => undefined}
        onShowNotice={onShowNotice}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread("codex")}
        skills={[]}
        transcriptEntries={entries}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to before this message" })[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Rewind and edit" }));

    expect(await screen.findByRole("button", { name: "Remove lock-race.png" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Reply" })).toHaveTextContent("Why does this race?");
    });
    expect(onShowNotice).toHaveBeenCalledWith(expect.objectContaining({
      title: "Attachments not restored",
      tone: "warning",
    }));
  });

  it("offers rewind on a pinned peer thread only when its owner can rewind", async () => {
    const remoteThread: NavigationThreadSummary = {
      ...rewindThread("codex"),
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-1" },
          threadId: "codex-thread",
        },
      },
    } as NavigationThreadSummary;
    const props = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      // This window's own Codex can rewind; the peer's may not.
      backends: [rewindBackend("codex", "Codex")],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      loading: false,
      loadingMore: false,
      messageCount: 4,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id: string) => undefined,
      selectedThread: remoteThread,
      skills: [],
      transcriptEntries: rewindTranscript,
    };
    const olderOwner = vi.fn(async () => ({
      fetchedAt: 1,
      backends: [rewindBackend("codex", "Codex", null)],
    }));
    const view = render(<ThreadView {...props} desktopApi={{ listBackends: olderOwner, rewindThread: vi.fn() }} />);
    await waitFor(() => expect(olderOwner).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "peer-1" },
    })));
    expect(screen.queryByRole("button", { name: "Rewind to before this message" }))
      .not.toBeInTheDocument();
    view.unmount();

    const currentOwner = vi.fn(async () => ({
      fetchedAt: 1,
      backends: [rewindBackend("codex", "Codex")],
    }));
    render(<ThreadView {...props} desktopApi={{ listBackends: currentOwner, rewindThread: vi.fn() }} />);
    expect(
      await screen.findAllByRole("button", { name: "Rewind to before this message" }),
    ).toHaveLength(3);
  });

  it("previews Claude's file restore and rewinds the conversation and files", async () => {
    const preview = Promise.withResolvers<{
      backend: "claude";
      threadId: string;
      target: { messageId: string; turnId?: string };
      files: { paths: string[]; insertions: number; deletions: number };
    }>();
    const previewThreadRewind = vi.fn(async () => await preview.promise);
    const rewindThreadApi = vi.fn(async () => ({
      backend: "claude" as const,
      threadId: "claude-thread",
      target: { messageId: "prompt-2", turnId: "turn-2" },
      mode: "conversation-and-files" as const,
      updatedAt: 2000,
      restoredFileCount: 2,
    }));
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("claude", "Claude", { files: true, undo: false })]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ previewThreadRewind, rewindThread: rewindThreadApi }}
        loading={false}
        loadingMore={false}
        messageCount={4}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread("claude")}
        skills={[]}
        transcriptEntries={rewindTranscript}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to before this message" })[1]!);
    const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    expect(previewThreadRewind).toHaveBeenCalledWith(expect.objectContaining({
      backend: "claude", threadId: "claude-thread", target: { messageId: "prompt-2", turnId: "turn-2" },
    }));
    // Nothing is confirmed until Claude says what it would restore.
    expect(confirm).toHaveTextContent("Checking which files Claude can restore...");
    expect(within(confirm).getByRole("button", { name: "Rewind and edit" })).toBeDisabled();

    preview.resolve({
      backend: "claude",
      threadId: "claude-thread",
      target: { messageId: "prompt-2", turnId: "turn-2" },
      files: { paths: ["src/queue/lock.ts", "src/queue/lock.test.ts"], insertions: 59, deletions: 6 },
    });
    const restore = await within(confirm).findByRole("checkbox", { name: /Restore files/ });
    await waitFor(() => expect(restore).toBeEnabled());
    expect(restore).toBeChecked();
    expect(confirm).toHaveTextContent("Restores 2 files Claude changed since this prompt (+59 \u22126).");
    expect(confirm).toHaveTextContent("Changes made by shell commands are not restored.");
    expect(confirm).toHaveTextContent("src/queue/lock.test.ts");
    fireEvent.click(within(confirm).getByRole("button", { name: "Rewind and edit" }));

    await waitFor(() => expect(rewindThreadApi).toHaveBeenCalledWith(expect.objectContaining({
      backend: "claude", mode: "conversation-and-files",
    })));
  });

  it("marks a rewind where its turns were, with Undo only while Claude can undo it", async () => {
    const kept = rewindTranscript.slice(0, 2).map((entry, index) => ({ ...entry, createdAt: 1000 + index }));
    const rewindLog = [{
      id: "rewind-1", occurredAt: 3000, removedTurnCount: 2, restoredFileCount: 2, undoable: true,
    }];
    const undoThreadRewind = vi.fn(async () => ({
      backend: "claude" as const, threadId: "claude-thread", rewindId: "rewind-1", updatedAt: 4000,
    }));
    const onReloadThread = vi.fn(async () => undefined);
    const props = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      backends: [rewindBackend("claude", "Claude", { files: true, undo: true })],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      desktopApi: { previewThreadRewind: vi.fn(), rewindThread: vi.fn(), undoThreadRewind },
      loading: false,
      loadingMore: false,
      messageCount: 2,
      onLoadOlder: async () => undefined,
      onReloadThread,
      removeOptimisticMessage: (_id: string) => undefined,
      skills: [],
    };
    const { rerender } = render(
      <ThreadView
        {...props}
        selectedThread={{ ...rewindThread("claude"), rewindLog }}
        transcriptEntries={kept}
      />,
    );

    const marker = screen.getByText(/Rewound 2 turns \u00b7 restored 2 files/).closest(".transcript-rewind-marker") as HTMLElement;
    expect(marker).not.toBeNull();
    // While a turn runs, Undo keeps its reason reachable and does nothing.
    rerender(
      <ThreadView
        {...props}
        selectedThread={{ ...rewindThread("claude"), rewindLog }}
        threadBusy
        transcriptEntries={kept}
      />,
    );
    const busyUndo = screen.getByRole("button", { name: "Undo rewind" });
    expect(busyUndo).toHaveAttribute("aria-disabled", "true");
    expect(busyUndo).toHaveAttribute("data-tooltip", "Wait for the active turn to finish before rewinding");
    fireEvent.click(busyUndo);
    expect(undoThreadRewind).not.toHaveBeenCalled();
    rerender(
      <ThreadView
        {...props}
        selectedThread={{ ...rewindThread("claude"), rewindLog }}
        transcriptEntries={kept}
      />,
    );
    fireEvent.click(within(marker).getByRole("button", { name: "Undo rewind" }));
    await waitFor(() => {
      expect(undoThreadRewind).toHaveBeenCalledWith(expect.objectContaining({
        backend: "claude", threadId: "claude-thread", rewindId: "rewind-1",
      }));
      expect(onReloadThread).toHaveBeenCalledOnce();
    });

    // A message after the marker continued the rewound conversation.
    rerender(
      <ThreadView
        {...props}
        selectedThread={{ ...rewindThread("claude"), rewindLog }}
        transcriptEntries={[...kept, {
          type: "message", id: "prompt-4", role: "user", text: "Use a mutex instead.", createdAt: 5000,
        }]}
      />,
    );
    expect(screen.getByText(/Rewound 2 turns/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo rewind" })).not.toBeInTheDocument();

    // An undone rewind leaves no marker.
    rerender(
      <ThreadView
        {...props}
        selectedThread={{ ...rewindThread("claude"), rewindLog: [{ ...rewindLog[0]!, undoneAt: 4000 }] }}
        transcriptEntries={kept}
      />,
    );
    expect(screen.queryByText(/Rewound 2 turns/)).not.toBeInTheDocument();
  });

  it("marks a Codex rewind without Undo", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("codex", "Codex")]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ rewindThread: vi.fn(), undoThreadRewind: vi.fn() }}
        loading={false}
        loadingMore={false}
        messageCount={2}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={{
          ...rewindThread("codex"),
          rewindLog: [{ id: "rewind-1", occurredAt: 3000, removedTurnCount: 1 }],
        }}
        skills={[]}
        transcriptEntries={rewindTranscript.slice(0, 2)}
      />,
    );
    expect(screen.getByText("Rewound 1 turn")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo rewind" })).not.toBeInTheDocument();
  });

  it("explains why Claude cannot restore a prompt's files, or rewind it at all", async () => {
    const previewThreadRewind = vi.fn()
      .mockResolvedValueOnce({
        backend: "claude", threadId: "claude-thread", target: { messageId: "prompt-2", turnId: "turn-2" },
        filesUnavailableReason: "Claude has no file checkpoint for this prompt.",
      })
      .mockResolvedValueOnce({
        backend: "claude", threadId: "claude-thread", target: { messageId: "prompt-1", turnId: "turn-1" },
        unavailableReason: "Stop Claude's background tasks before rewinding.",
      });
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[rewindBackend("claude", "Claude", { files: true, undo: false })]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ previewThreadRewind, rewindThread: vi.fn() }}
        loading={false}
        loadingMore={false}
        messageCount={4}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={rewindThread("claude")}
        skills={[]}
        transcriptEntries={rewindTranscript}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to before this message" })[1]!);
    let confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    expect(await within(confirm).findByText("Claude has no file checkpoint for this prompt.")).toBeInTheDocument();
    expect(within(confirm).getByRole("checkbox", { name: /Restore files/ })).toBeDisabled();
    expect(within(confirm).getByRole("button", { name: "Rewind and edit" })).toBeEnabled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to before this message" })[0]!);
    confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Stop Claude's background tasks before rewinding.");
    expect(within(confirm).getByRole("button", { name: "Rewind and edit" })).toBeDisabled();
  });

  it("keeps the rewind open with the provider's error and offers none without the capability", async () => {
    const rewindThreadApi = vi.fn(async () => {
      throw new Error("Update Codex to rewind threads");
    });
    const props = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      desktopApi: { rewindThread: rewindThreadApi },
      loading: false,
      loadingMore: false,
      messageCount: 4,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id: string) => undefined,
      selectedThread: rewindThread("codex"),
      skills: [],
      transcriptEntries: rewindTranscript,
    };
    const view = render(<ThreadView {...props} backends={[rewindBackend("codex", "Codex")]} />);

    fireEvent.click(screen.getAllByRole("button", { name: "Rewind to before this message" })[0]!);
    const confirm = screen.getByRole("dialog", { name: "Rewind to before this message?" });
    expect(confirm).toHaveTextContent("2 turns after it");
    fireEvent.click(within(confirm).getByRole("button", { name: "Rewind and edit" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent(
      "Update Codex to rewind threads",
    );

    view.rerender(
      <ThreadView {...props} backends={[rewindBackend("codex", "Codex", null)]} />,
    );
    expect(screen.queryByRole("button", { name: "Rewind to before this message" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rewind to before the last prompt" }))
      .not.toBeInTheDocument();
  });

  it("shows draggable empty thread chrome with messaging status", async () => {
    const statuses = [
      {
        changedAt: 1000,
        health: "enabled",
        platform: "telegram",
        account: "@pwragent_bot",
      },
    ] satisfies MessagingPlatformStatus[];

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          getMessagingPlatformStatuses: vi.fn(async () => statuses),
          onMessagingPlatformStatusEvent: vi.fn(() => () => {}),
        }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(
      screen.getByRole("heading", { level: 2, name: "Pick a Thread" })
    ).toBeInTheDocument();
    const emptyState = screen
      .getByRole("heading", { level: 2, name: "Select a thread" })
      .closest(".thread-empty-state");
    const header = document.querySelector(".thread-header--placeholder");

    expect(emptyState).not.toBeNull();
    expect(emptyState?.querySelector(".thread-empty-state__content")).not.toBeNull();
    expect(header).not.toBeNull();
    await waitFor(() => {
      expect(screen.getByLabelText(/Telegram: Enabled/)).toBeInTheDocument();
    });
  });

  it("does not apply this instance's provider migration to a remote thread", () => {
    const applyThreadModelMigration = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-old",
      status: "applied" as const,
      revision: "migration-1",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    }));
    const onRefreshNavigation = vi.fn(async () => undefined);

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ applyThreadModelMigration }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        onLoadOlder={async () => undefined}
        onRefreshNavigation={onRefreshNavigation}
        providerThreadMigrations={{
          codex: {
            revision: "migration-1",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            createdAt: 2_000,
          },
        }}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={{
          id: "thread-old",
          title: "Old model",
          titleSource: "explicit",
          source: "codex",
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "remote-instance" },
              threadId: "thread-old",
            },
            instanceLabel: "Remote Mac",
          },
          model: "gpt-5.5",
          createdAt: 1_000,
          updatedAt: 1_500,
          linkedDirectories: [],
          inbox: { inInbox: true },
        }}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    expect(applyThreadModelMigration).not.toHaveBeenCalled();
    expect(onRefreshNavigation).not.toHaveBeenCalled();
  });

  it("renders a directory-less thread with transcript history and context", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            account: {
              type: "chatgpt",
              email: "user@example.com",
              planType: "pro",
              requiresOpenaiAuth: false,
            },
            rateLimits: [
              {
                name: "5h limit",
                usedPercent: 15,
                resetAt: Date.now() + 60 * 60 * 1000,
                windowSeconds: 18_000,
                windowMinutes: 300,
              },
              {
                name: "Weekly limit",
                usedPercent: 9,
                resetAt: Date.now() + 3 * 24 * 60 * 60 * 1000,
                windowSeconds: 604_800,
                windowMinutes: 10_080,
              },
            ],
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
              {
                mode: "full-access",
                label: "Full Access",
                available: true,
              },
            ],
          },
          {
            kind: "acp:grok",
            label: "Grok",
            available: false,
            methods: [],
            capabilities: {
              listThreads: false,
              createThread: false,
              resumeThread: false,
              renameThread: false,
              readThread: false,
              startTurn: false,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: false
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: false,
                isDefault: true,
                unavailableReason: "Grok CLI is not installed",
              },
            ],
            unavailableReason: "Grok CLI is not installed"
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={2}
        platform="darwin"
        selectedThread={{
          id: "thread-2",
          title: "Plan the app-server protocol",
          titleSource: "explicit",
          summary:
            "Inspect **thread/read** output and normalize it for [desktop docs](https://example.com).",
          source: "codex",
          executionMode: "default",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
            enabled: true,
          },
        ]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Inspect [$frontend-design](/Users/fixture-user/.codex/skills/frontend-design/SKILL.md)."
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Explored 2 files",
            details: [
              {
                id: "detail-1",
                kind: "read",
                label: "Read TranscriptList.tsx"
              },
              {
                id: "detail-2",
                kind: "read",
                label: "Read ThreadView.tsx"
              }
            ]
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "The desktop client now reads the full transcript."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        skillLoading={false}
      />
    );

    expect(
      screen.getByRole("heading", { level: 2, name: "Plan the app-server protocol" })
    ).toBeInTheDocument();
    expect(document.querySelector(".thread-header__compact-title")).toHaveTextContent(
      "Plan the app-server protocol"
    );
    expect(document.querySelector(".thread-header__title")).toBeNull();
    expect(document.querySelector(".thread-header__summary")).toBeNull();
    expect(screen.getAllByText("OpenAI").length).toBeGreaterThan(0);
    // Details opens on its Thread view: where the thread runs, its folders,
    // and the Agent section.
    fireEvent.click(screen.getByRole("tab", { name: /^Details/ }));

    expect(
      screen.getByText("The desktop client now reads the full transcript.")
    ).toBeInTheDocument();
    expect(screen.queryByText("thread/read")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "desktop docs" })).not.toBeInTheDocument();
    expect(screen.getByText("Explored 2 files")).toBeInTheDocument();
    expect(screen.getByText("$frontend-design")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Agent" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Execution context" })).toBeInTheDocument();
    // Backend availability + account + rate limits live under their own tab.
    expect(screen.getByRole("tab", { name: "AI provider info" })).toBeInTheDocument();
    expect(screen.getByLabelText("Reply")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("passes directory summaries to the thread review composer for project switching", async () => {
    const startReview = vi.fn(async (request: StartReviewRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      reviewThreadId: request.threadId,
      turnId: "turn-review-1",
    }));
    const exampleDirectory: NavigationDirectorySummary = {
      key: "directory:/Users/example/Projects/catalog-service",
      kind: "directory",
      label: "catalog-service",
      path: "/Users/example/Projects/catalog-service",
      threadKeys: ["codex:thread-1"],
      needsAttentionCount: 0,
      gitStatus: {
        currentBranch: "fix-channels-tagged-magic-tags-table",
        defaultBranch: "main",
        branches: ["fix-channels-tagged-magic-tags-table", "main"],
        baseBranches: [
          "origin/main",
          "main",
          "fix-channels-tagged-magic-tags-table",
        ],
        syncState: "untracked",
      },
    };
    const kubeDirectory: NavigationDirectorySummary = {
      key: "directory:/Users/fixture-user/infra/kube-manifests",
      kind: "directory",
      label: "kube-manifests",
      path: "/Users/fixture-user/infra/kube-manifests",
      threadKeys: ["codex:thread-1"],
      needsAttentionCount: 0,
      gitStatus: {
        currentBranch: "deploy/search-grpc",
        defaultBranch: "develop",
        branches: ["deploy/search-grpc", "develop"],
        baseBranches: [
          "origin/develop",
          "develop",
          "deploy/search-grpc",
        ],
        syncState: "untracked",
      },
    };

    render(
      <ThreadView
        addOptimisticReviewEntry={(_text) => "optimistic-review-1"}
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: () => () => undefined,
          startReview,
        }}
        directories={[exampleDirectory, kubeDirectory]}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedDirectory={exampleDirectory}
        selectedThread={{
          id: "thread-1",
          title: "Build Search gRPC",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "deploy/search-grpc",
          executionMode: "default",
          updatedAt: Date.now(),
          linkedDirectories: [
            {
              id: "/Users/example/Projects/catalog-service",
              kind: "worktree",
              label: "catalog-service",
              path: "/Users/example/Projects/catalog-service",
              worktreePath:
                "/Users/example/.codex/profiles/sample/worktrees/tree-delta/catalog-service",
            },
            {
              id: "/Users/fixture-user/infra/kube-manifests",
              kind: "worktree",
              label: "kube-manifests",
              path: "/Users/fixture-user/infra/kube-manifests",
              worktreePath:
                "/Users/fixture-user/.codex/profiles/work/worktrees/mrctwp7f/kube-manifests",
            },
          ],
          inbox: { inInbox: true },
        }}
        skills={[]}
        transcriptEntries={[]}
      />
    );

    fireEvent.change(screen.getByLabelText("Reply"), {
      target: { value: "/review" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await Promise.resolve();
    });

    expect(screen.getByLabelText(/^Base branch(?::|$)/)).toHaveValue("origin/main");

    fireEvent.change(screen.getByLabelText("Review project"), {
      target: {
        value:
          "/Users/fixture-user/.codex/profiles/work/worktrees/mrctwp7f/kube-manifests",
      },
    });

    await waitFor(() => {
      expect(screen.getByLabelText(/^Base branch(?::|$)/)).toHaveValue("origin/develop");
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start review" }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(startReview).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        target: { type: "baseBranch", branch: "origin/develop" },
        delivery: "inline",
        cwd:
          "/Users/fixture-user/.codex/profiles/work/worktrees/mrctwp7f/kube-manifests",
      });
    });
  });

  it("windows enormous replay pages before rendering transcript history", async () => {
    const loadOlder = vi.fn(async () => undefined);
    const entries = Array.from({ length: 95 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index}`,
      role: "assistant" as const,
      text: `History ${index}`,
    }));
    const selectedThread: NavigationThreadSummary = {
      id: "thread-windowed",
      title: "Windowed history",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: true,
      },
    };

    function Harness() {
      const [renderedTranscriptEntryLimit, setRenderedTranscriptEntryLimit] =
        useState<number>();
      return (
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          clearPendingRequest={() => undefined}
          composerDisabled={false}
          desktopApi={{}}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          onLoadOlder={loadOlder}
          onRenderedTranscriptEntryLimitChange={setRenderedTranscriptEntryLimit}
          removeOptimisticMessage={(_id) => undefined}
          renderedTranscriptEntryLimit={renderedTranscriptEntryLimit}
          selectedThread={selectedThread}
          skills={[]}
          transcriptEntries={entries}
          transcriptPagination={{
            supportsPagination: true,
            hasPreviousPage: true,
            previousCursor: "cursor-1",
          }}
        />
      );
    }

    const { container } = render(<Harness />);

    expect(transcriptWindowIn(container)?.rows).toHaveLength(40);

    // The rail's Details rows are lists too; the transcript is the unnamed one.
    const transcriptList = screen.getAllByRole("list")
      .find((list) => list.classList.contains("transcript-list__items"))!;
    transcriptList.scrollTop = 120;
    await act(async () => {
      fireEvent.scroll(transcriptList);
    });

    expect(transcriptWindowIn(container)?.rows).toHaveLength(90);
    expect(container.querySelectorAll(".transcript-message").length).toBeLessThan(40);
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it("reveals an exact hidden turn when its pricing timestamp is clicked", async () => {
    const targetTime = 1_800_000_000_000;
    const entries = Array.from({ length: 95 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index}`,
      role: "assistant" as const,
      text: index === 0 ? "Exact hidden target" : `History ${index}`,
      turn: {
        id: `turn-${index}`,
        status: "completed" as const,
        completedAt: targetTime + index,
      },
    }));
    const selectedThread = buildTimestampTargetThread(
      "thread-hidden-turn",
      "Hidden timestamp target",
    );
    const { container } = render(
      <ThreadView
        activeContextTab="pricing"
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        contextRailPinned
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={entries.length}
        onLoadOlder={async () => undefined}
        pricing={{
          lines: [buildTimestampPricingLine({
            createdAt: targetTime,
            threadId: selectedThread.id,
            turnId: "turn-0",
          })],
          summaries: [],
        }}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        threadPricingSummaryEnabled
        transcriptEntries={entries}
      />,
    );

    expect(transcriptWindowIn(container)?.rows).toHaveLength(40);

    fireEvent.click(
      screen.getByRole("button", {
        name: /Scroll the transcript to this turn/,
      }),
    );

    await waitFor(() => {
      expect(transcriptWindowIn(container)?.rows).toHaveLength(95);
    });
    expect(await screen.findByText("Exact hidden target")).toBeInTheDocument();
    await waitFor(() => {
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });
  });

  it("detaches transcript bottom-glue when jumping to a turn timestamp while content grows", async () => {
    let scrollHeight = 720;
    const clientHeight = 240;
    const targetTime = 1_800_000_000_000;
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "turn-target-msg",
        role: "assistant",
        text: "Earlier turn target",
        turn: {
          id: "turn-target",
          status: "completed",
          completedAt: targetTime,
        },
      },
      {
        type: "message",
        id: "turn-latest-msg",
        role: "assistant",
        text: "Latest turn reply",
        turn: {
          id: "turn-latest",
          status: "completed",
          completedAt: targetTime + 1_000,
        },
      },
    ];
    const selectedThread = buildTimestampTargetThread(
      "thread-turn-jump-glue",
      "Turn timestamp glue target",
    );

    const { container } = render(
      <ThreadView
        activeContextTab="pricing"
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        contextRailPinned
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={entries.length}
        onLoadOlder={async () => undefined}
        pricing={{
          lines: [buildTimestampPricingLine({
            createdAt: targetTime,
            threadId: selectedThread.id,
            turnId: "turn-target",
          })],
          summaries: [],
        }}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        threadPricingSummaryEnabled
        transcriptEntries={entries}
      />,
    );

    const list = container.querySelector<HTMLElement>(".transcript-list__items")!;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
    list.scrollTop = 480;
    fireEvent.scroll(list);

    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(() => {
      scrollHeight = 860;
      list.scrollTop = 52;
      fireEvent.scroll(list);
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: /Scroll the transcript to this turn/,
      }),
    );

    await waitFor(() => {
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });
    expect(list.scrollTop).toBe(52);
  });

  it("loads older server pages to reach a pricing timestamp target", async () => {
    const targetTime = 1_800_000_000_000;
    const loadOlder = vi.fn();
    let loadedPageCount = 0;
    const recentEntries = Array.from({ length: 40 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index}`,
      role: "assistant" as const,
      text: `Recent history ${index}`,
      turn: {
        id: `turn-recent-${index}`,
        status: "completed" as const,
        completedAt: targetTime + index + 1,
      },
    }));
    const selectedThread = buildTimestampTargetThread(
      "thread-server-turn",
      "Server timestamp target",
    );

    function Harness() {
      const [entries, setEntries] = useState(recentEntries);
      const [hasPreviousPage, setHasPreviousPage] = useState(true);
      return (
        <ThreadView
          activeContextTab="pricing"
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          clearPendingRequest={() => undefined}
          composerDisabled={false}
          contextRailPinned
          desktopApi={{}}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          onLoadOlder={async () => {
            loadOlder();
            loadedPageCount += 1;
            if (loadedPageCount === 1) {
              setEntries((current) => [
                {
                  type: "message",
                  id: "message-intermediate",
                  role: "assistant",
                  text: "Intermediate older page",
                  turn: {
                    id: "turn-intermediate",
                    status: "completed",
                    completedAt: targetTime - 1,
                  },
                },
                ...current,
              ]);
              return;
            }
            setEntries((current) => [
              {
                type: "message",
                id: "message-target",
                role: "assistant",
                text: "Server-loaded exact target",
                turn: {
                  id: "turn-target",
                  status: "completed",
                  completedAt: targetTime,
                },
              },
              ...current,
            ]);
            setHasPreviousPage(false);
          }}
          pricing={{
            lines: [buildTimestampPricingLine({
              createdAt: targetTime,
              threadId: selectedThread.id,
              turnId: "turn-target",
            })],
            summaries: [],
          }}
          removeOptimisticMessage={(_id) => undefined}
          selectedThread={selectedThread}
          skills={[]}
          threadPricingSummaryEnabled
          transcriptEntries={entries}
          transcriptPagination={{
            supportsPagination: true,
            hasPreviousPage,
            previousCursor: hasPreviousPage ? "cursor-1" : undefined,
          }}
        />
      );
    }

    render(<Harness />);

    fireEvent.click(
      screen.getByRole("button", {
        name: /Scroll the transcript to this turn/,
      }),
    );

    await waitFor(() => {
      expect(loadOlder).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText("Server-loaded exact target")).toBeInTheDocument();
    await waitFor(() => {
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });
  });

  it("pages manual find through hidden in-memory transcript history", async () => {
    const loadOlder = vi.fn(async () => undefined);
    const entries = Array.from({ length: 95 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index}`,
      role: "assistant" as const,
      text: index === 0 ? "old hidden needle" : `History ${index}`,
    }));
    const selectedThread: NavigationThreadSummary = {
      id: "thread-find-hidden",
      title: "Find hidden history",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: true,
      },
    };
    const { container } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{}}
        findOpen
        loading={false}
        loadingMore={false}
        messageCount={entries.length}
        onLoadOlder={loadOlder}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={entries}
        transcriptPagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "cursor-1",
        }}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Find in thread" }), {
      target: { value: "needle" },
    });

    await waitFor(() => {
      expect(screen.getByText("1 of 1")).toBeInTheDocument();
    });
    expect(transcriptWindowIn(container)?.rows).toHaveLength(95);
    expect(await screen.findByText("old hidden needle")).toBeInTheDocument();
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it("refreshes an open find when fixed-length transcript content changes", async () => {
    const entries = Array.from({ length: 40 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index}`,
      role: "assistant" as const,
      text: index === 39 ? "removable needle" : `History ${index}`,
    }));
    const selectedThread: NavigationThreadSummary = {
      id: "thread-find-refresh",
      title: "Find refresh",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: true,
      },
    };
    const commonProps = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      desktopApi: {},
      findOpen: true,
      loading: false,
      loadingMore: false,
      messageCount: entries.length,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id: string) => undefined,
      selectedThread,
      skills: [],
    };
    const { rerender } = render(
      <ThreadView {...commonProps} transcriptEntries={entries} />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Find in thread" }), {
      target: { value: "needle" },
    });
    expect(await screen.findByText("1 of 1")).toBeInTheDocument();

    rerender(
      <ThreadView
        {...commonProps}
        transcriptEntries={entries.map((entry) =>
          entry.id === "message-39"
            ? { ...entry, text: "replacement without the query" }
            : entry,
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("No matches")).toBeInTheDocument();
    });
  });

  it("keeps the integrated terminal open state per selected thread", async () => {
    const firstThread: NavigationThreadSummary = {
      id: "thread-a",
      title: "Thread A",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/a",
      linkedDirectories: [],
      inbox: {
        inInbox: true,
      },
    };
    const secondThread: NavigationThreadSummary = {
      ...firstThread,
      id: "thread-b",
      title: "Thread B",
      projectKey: "/repo/b",
    };
    const closeIntegratedTerminal = vi.fn(async () => undefined);
    const commonProps = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      desktopApi: {
        closeIntegratedTerminal,
      },
      loading: false,
      loadingMore: false,
      messageCount: 1,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id: string) => undefined,
      skills: [],
      transcriptEntries: [],
    };

    const { container, rerender } = render(
      <ThreadView {...commonProps} selectedThread={firstThread} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open integrated terminal" }));

    expect(await screen.findByLabelText("Integrated terminal")).toHaveAttribute(
      "data-thread-key",
      "codex:thread-a",
    );
    expect(screen.getByLabelText("Integrated terminal")).toHaveAttribute(
      "data-height",
      "260",
    );
    expect(screen.getByRole("button", { name: "Hide integrated terminal" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    rerender(<ThreadView {...commonProps} selectedThread={secondThread} />);

    expect(screen.getByLabelText("Integrated terminal")).not.toBeVisible();
    expect(
      container.querySelector('[aria-label="Integrated terminal"]'),
    ).toHaveAttribute("hidden");
    expect(closeIntegratedTerminal).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open integrated terminal" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    rerender(<ThreadView {...commonProps} selectedThread={firstThread} />);

    expect(screen.getByLabelText("Integrated terminal")).toHaveAttribute(
      "data-cwd",
      "/repo/a",
    );
    expect(screen.getByRole("button", { name: "Hide integrated terminal" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Hide integrated terminal" }));

    expect(screen.getByLabelText("Integrated terminal")).not.toBeVisible();
    expect(
      container.querySelector('[aria-label="Integrated terminal"]'),
    ).toHaveAttribute("hidden");
    expect(closeIntegratedTerminal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Open integrated terminal" }));
    const sessionId = screen.getByLabelText("Integrated terminal").getAttribute("data-session-id");
    fireEvent.click(await screen.findByTitle("Close terminal"));

    expect(closeIntegratedTerminal).toHaveBeenCalledWith({
      sessionId,
    });
  });


  function withFederationWindowTarget(instanceId: string): () => void {
    const win = window as typeof window & {
      __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
    };
    win.__pwragentFederationTarget = { scope: "remote", instanceId };
    return () => {
      delete win.__pwragentFederationTarget;
    };
  }

  it("opens a remote thread's terminal without sending a viewer-side cwd", async () => {
    // Remote terminals attach only from a peer-branded federation window.
    withFederationWindowTarget("peer-a");
    const remoteThread: NavigationThreadSummary = {
      id: "remote-thread-1",
      title: "Remote thread",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/viewer/should-not-be-sent",
      linkedDirectories: [],
      inbox: { inInbox: true },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-a" },
          threadId: "remote-thread-1",
        },
        instanceLabel: "Peer Mac",
        peerStatus: "connected",
        capabilities: ["thread_detail", "remote_pty"],
      },
    };

    render(
      <ThreadView
        {...({
          addOptimisticUserMessage: () => "optimistic-1",
          backends: [],
          clearPendingRequest: () => undefined,
          composerDisabled: false,
          desktopApi: {},
          loading: false,
          loadingMore: false,
          messageCount: 1,
          onLoadOlder: async () => undefined,
          removeOptimisticMessage: () => undefined,
          skills: [],
          transcriptEntries: [],
        } as unknown as Omit<ThreadViewProps, "terminals" | "selectedThread">)}
        selectedThread={remoteThread}
      />,
    );

    const toggle = screen.getByRole("button", { name: "Open integrated terminal" });
    expect(toggle.closest(".composer__application-actions")).not.toBeNull();
    expect(document.querySelector(".thread-header")?.querySelector(".composer__terminal-toggle")).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-disabled");
    fireEvent.click(toggle);

    const pane = await screen.findByLabelText("Integrated terminal");
    expect(pane).toHaveAttribute("data-thread-key", "codex:remote-thread-1");
    // The owner resolves the cwd; the viewer must not pick one.
    expect(pane).toHaveAttribute("data-cwd", "");
  });

  it("renders unqualified handoff links as chips in a remote transcript", () => {
    const onShowThread = vi.fn();
    const remoteThread: NavigationThreadSummary = {
      id: "remote-parent",
      title: "Remote parent",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: true },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-a" },
          threadId: "remote-parent",
        },
        instanceLabel: "Peer Mac",
        peerStatus: "connected",
      },
    };
    const transcriptEntries = [{
      type: "message" as const,
      id: "assistant-handoff",
      role: "assistant" as const,
      text: "See [Remote handoff](pwragent://thread/remote-child?backend=codex)",
    }];
    const threadViewProps = {
      addOptimisticUserMessage: () => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      desktopApi: {},
      loading: false,
      loadingMore: false,
      messageCount: 1,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: () => undefined,
      skills: [],
      transcriptEntries,
    } as unknown as Omit<ThreadViewProps, "terminals" | "selectedThread">;

    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[remoteThread]}>
        <ThreadView
          {...threadViewProps}
          selectedThread={remoteThread}
        />
      </ThreadLinkProvider>,
    );

    fireEvent.click(screen.getByRole("button", {
      name: "Open thread Remote handoff",
    }));

    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "peer-a",
      threadId: "remote-child",
    });

    const markdownParagraph = screen.getByText("See").closest("p");
    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[remoteThread]}>
        <ThreadView
          {...threadViewProps}
          selectedThread={{ ...remoteThread, updatedAt: remoteThread.updatedAt! + 1 }}
        />
      </ThreadLinkProvider>,
    );

    expect(screen.getByText("See").closest("p")).toBe(markdownParagraph);
  });

  it("disables the remote terminal toggle with a reason when the peer lacks remote_pty", () => {
    withFederationWindowTarget("peer-a");
    const remoteThread: NavigationThreadSummary = {
      id: "remote-thread-1",
      title: "Remote thread",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: true },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-a" },
          threadId: "remote-thread-1",
        },
        instanceLabel: "Peer Mac",
        peerStatus: "connected",
        capabilities: ["thread_detail"],
      },
    };

    render(
      <ThreadView
        {...({
          addOptimisticUserMessage: () => "optimistic-1",
          backends: [],
          clearPendingRequest: () => undefined,
          composerDisabled: false,
          desktopApi: {},
          loading: false,
          loadingMore: false,
          messageCount: 1,
          onLoadOlder: async () => undefined,
          removeOptimisticMessage: () => undefined,
          skills: [],
          transcriptEntries: [],
        } as unknown as Omit<ThreadViewProps, "terminals" | "selectedThread">)}
        selectedThread={remoteThread}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: "Remote terminal not granted by Peer Mac.",
    });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Integrated terminal")).not.toBeInTheDocument();
  });

  it("disables the remote terminal toggle when the peer is disconnected", () => {
    withFederationWindowTarget("peer-a");
    const remoteThread: NavigationThreadSummary = {
      id: "remote-thread-1",
      title: "Remote thread",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: true },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-a" },
          threadId: "remote-thread-1",
        },
        instanceLabel: "Peer Mac",
        peerStatus: "disconnected",
        capabilities: ["thread_detail", "remote_pty"],
      },
    };

    render(
      <ThreadView
        {...({
          addOptimisticUserMessage: () => "optimistic-1",
          backends: [],
          clearPendingRequest: () => undefined,
          composerDisabled: false,
          desktopApi: {},
          loading: false,
          loadingMore: false,
          messageCount: 1,
          onLoadOlder: async () => undefined,
          removeOptimisticMessage: () => undefined,
          skills: [],
          transcriptEntries: [],
        } as unknown as Omit<ThreadViewProps, "terminals" | "selectedThread">)}
        selectedThread={remoteThread}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: "Remote terminal unavailable: Peer Mac is disconnected.",
    });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Integrated terminal")).not.toBeInTheDocument();
  });

  it("opens a remote-pinned thread's terminal from the MAIN window against its owner", async () => {
    // No window-level federation target: the MAIN window showing a
    // viewer-pinned remote thread. The shell runs on the owning instance —
    // the create request names it, and no viewer-side cwd is sent.
    const remoteThread: NavigationThreadSummary = {
      id: "remote-thread-1",
      title: "Remote thread",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/viewer/should-not-be-sent",
      linkedDirectories: [],
      inbox: { inInbox: true },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-a" },
          threadId: "remote-thread-1",
        },
        instanceLabel: "Peer Mac",
        peerStatus: "connected",
        capabilities: ["thread_detail", "remote_pty"],
        celestialIcon: "moon",
      },
    };

    render(
      <ThreadView
        {...({
          addOptimisticUserMessage: () => "optimistic-1",
          backends: [],
          clearPendingRequest: () => undefined,
          composerDisabled: false,
          desktopApi: {},
          loading: false,
          loadingMore: false,
          messageCount: 1,
          onLoadOlder: async () => undefined,
          removeOptimisticMessage: () => undefined,
          skills: [],
          transcriptEntries: [],
        } as unknown as Omit<ThreadViewProps, "terminals" | "selectedThread">)}
        selectedThread={remoteThread}
      />,
    );

    const toggle = screen.getByRole("button", { name: "Open integrated terminal" });
    expect(toggle.closest(".composer__application-actions")).not.toBeNull();
    expect(document.querySelector(".thread-header")?.querySelector(".composer__terminal-toggle")).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-disabled");
    fireEvent.click(toggle);

    const pane = await screen.findByLabelText("Integrated terminal");
    expect(pane).toHaveAttribute("data-thread-key", "codex:remote-thread-1");
    // The owner resolves the cwd; the viewer must not pick one.
    expect(pane).toHaveAttribute("data-cwd", "");
    // The pane carries the owning instance's identity for the chip + the
    // create request's federation target.
    expect(pane).toHaveAttribute("data-remote-instance", "peer-a");
    expect(pane).toHaveAttribute("data-remote-label", "Peer Mac");
  });

  // The window's terminal controller discovers live sessions from their owner
  // and shows the selected thread's open panel as soon as its slot mounts.
  it("restores a running terminal reported by the main process without a click", async () => {
    const selectedThread: NavigationThreadSummary = {
      id: "thread-detached",
      title: "Thread Detached",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/detached",
      linkedDirectories: [],
      inbox: { inInbox: true },
    };
    const desktopApi = {
      listIntegratedTerminals: async () => [
        {
          sessionId: "session-1",
          threadKey: "codex:thread-detached",
          cwd: "/repo/detached",
          shell: "/bin/zsh",
          pid: 4242,
          panelHidden: false,
          createdAt: 1000,
        },
      ],
    } satisfies DesktopApi;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={desktopApi}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    const terminal = await screen.findByLabelText("Integrated terminal");
    expect(terminal).toHaveAttribute("data-thread-key", "codex:thread-detached");
    expect(terminal).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Hide integrated terminal" }),
    ).toBeInTheDocument();
  });

  it("flags a running terminal the user collapsed instead of silently hiding it", async () => {
    const selectedThread: NavigationThreadSummary = {
      id: "thread-collapsed",
      title: "Thread Collapsed",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/collapsed",
      linkedDirectories: [],
      inbox: { inInbox: true },
    };
    const desktopApi = {
      listIntegratedTerminals: async () => [
        {
          sessionId: "session-2",
          threadKey: "codex:thread-collapsed",
          cwd: "/repo/collapsed",
          shell: "/bin/zsh",
          pid: 4243,
          panelHidden: true,
          createdAt: 1000,
        },
      ],
    } satisfies DesktopApi;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={desktopApi}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    // The shell is alive but collapsed: the pane stays mounted-but-hidden and
    // the toggle advertises that there is something to come back to.
    const toggle = await screen.findByRole("button", {
      name: "Show running integrated terminal",
    });
    expect(toggle).toHaveClass("is-running");
    expect(await screen.findByLabelText("Integrated terminal")).not.toBeVisible();
  });

  it("opens the integrated terminal in the local handoff directory when projectKey is stale", async () => {
    const selectedThread: NavigationThreadSummary = {
      id: "thread-local-handoff",
      title: "Local handoff",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/.codex/worktrees/stale/app",
      linkedDirectories: [
        {
          id: "pwragent-handoff:codex:thread-local-handoff",
          kind: "local",
          label: "app",
          path: "/repo/app",
        },
      ],
      inbox: {
        inInbox: true,
      },
    };

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open integrated terminal" }));

    expect(await screen.findByLabelText("Integrated terminal")).toHaveAttribute(
      "data-cwd",
      "/repo/app",
    );
  });

  it("opens the integrated terminal in the linked worktree path instead of projectKey", async () => {
    const selectedThread: NavigationThreadSummary = {
      id: "thread-worktree-handoff",
      title: "Worktree handoff",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/app",
      linkedDirectories: [
        {
          id: "pwragent-handoff:codex:thread-worktree-handoff",
          kind: "worktree",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/app/.worktrees/app-feature",
        },
      ],
      inbox: {
        inInbox: true,
      },
    };

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open integrated terminal" }));

    expect(await screen.findByLabelText("Integrated terminal")).toHaveAttribute(
      "data-cwd",
      "/repo/app/.worktrees/app-feature",
    );
  });

  it("retains exited output until its terminal tab is explicitly closed", async () => {
    const selectedThread: NavigationThreadSummary = {
      id: "thread-a",
      title: "Thread A",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      updatedAt: Date.now(),
      projectKey: "/repo/a",
      linkedDirectories: [],
      inbox: {
        inInbox: true,
      },
    };
    const closeIntegratedTerminal = vi.fn(async () => undefined);
    let publishSessions: Parameters<NonNullable<DesktopApi["onIntegratedTerminalSessions"]>>[0] | undefined;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          closeIntegratedTerminal,
          onIntegratedTerminalSessions: (listener) => {
            publishSessions = listener;
            return () => undefined;
          },
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open integrated terminal" }));
    fireEvent.click(await screen.findByText("Simulate terminal exit"));
    const sessionId = screen.getByLabelText("Integrated terminal").getAttribute("data-session-id")!;
    act(() => publishSessions?.({ sessions: [{
      sessionId, threadKey: "codex:thread-a", cwd: "/repo/a", shell: "/bin/zsh",
      panelHidden: false, createdAt: 1, status: "exited", exitCode: 0,
    }] }));

    expect(screen.getByLabelText("Integrated terminal")).toBeVisible();
    expect(screen.getByText("Shell exited")).toBeVisible();
    expect(screen.getByRole("button", { name: "Restart shell" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide integrated terminal" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(closeIntegratedTerminal).not.toHaveBeenCalled();
  });

  it("renders launchpads with standard navigation chrome and no summary card", async () => {
    const composerRenders = vi.spyOn(composerMentionSources, "useComposerMentionSources");
    const statuses = [
      {
        changedAt: 1000,
        health: "enabled",
        platform: "telegram",
        account: "@pwragent_bot",
      },
    ] satisfies MessagingPlatformStatus[];
    const selectedDirectory = {
      key: "directory:/Users/fixture-user/github/PwrAgnt",
      kind: "directory",
      label: "PwrAgnt",
      path: "/Users/fixture-user/github/PwrAgnt",
      threadKeys: ["thread-1", "thread-2"],
      needsAttentionCount: 0,
      gitStatus: {
        currentBranch: "main",
        upstreamBranch: "origin/main",
        syncState: "in-sync",
      },
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      branchName: "main",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "full-access",
      prompt: "",
      updatedAt: 1000,
      workMode: "worktree",
    } satisfies NavigationLaunchpadDraft;
    const referenceThread = buildTimestampTargetThread(
      "thread-reference",
      "Bob's Best Thread 3000",
    );

    const element = (
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
              {
                mode: "full-access",
                label: "Full Access",
                available: true,
              },
            ],
          },
        ]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          getNavigationQueryPage: async (request) => ({
            protocol: 2, queryKey: request.query.kind, generation: "fixture", ownerEpoch: "fixture", countsRevision: "fixture",
            counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true, directories: [],
            entries: request.query.kind === "directory-index" ? [] : [{
              orderKey: "0000", placement: { kind: "root" }, row: { ...referenceThread,
                ref: { backend: referenceThread.source, threadId: referenceThread.id }, rowRevision: "fixture",
                ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" },
            }],
          }),
          getMessagingPlatformStatuses: vi.fn(async () => statuses),
          onMessagingPlatformStatusEvent: vi.fn(() => () => {}),
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-launchpad",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        historyNav={{
          canGoBack: true,
          canGoForward: false,
          onBack: vi.fn(),
          onForward: vi.fn(),
        }}
        messageCount={2}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        providerCommands={[]}
        skills={[]}
        threads={[referenceThread]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const view = render(element);
    await act(async () => undefined);
    const initialRenders = composerRenders.mock.calls.length;
    expect(initialRenders).toBeGreaterThan(0);
    view.rerender(cloneElement(element, { sidebarHidden: true }));
    view.rerender(cloneElement(element, { sidebarHidden: false }));
    expect(composerRenders.mock.calls.length).toBe(initialRenders);
    composerRenders.mockRestore();

    const header = document.querySelector(".thread-header--placeholder");
    expect(header).not.toBeNull();
    expect(within(header as HTMLElement).getByText("PwrAgnt")).toBeInTheDocument();
    expect(within(header as HTMLElement).getByText("New thread")).toBeInTheDocument();
    expect(within(header as HTMLElement).getByText("Codex app server")).toBeInTheDocument();
    expect(within(header as HTMLElement).getByRole("button", { name: "Back" }))
      .toBeEnabled();
    expect(within(header as HTMLElement).getByRole("button", { name: "Forward" }))
      .toBeDisabled();
    // Access mode is shown only in the composer now, not the header.
    expect(within(header as HTMLElement).queryByText("Full Access")).toBeNull();
    expect(document.querySelector(".launchpad-panel")).toBeNull();
    expect(screen.getByLabelText("New thread context")).toBeInTheDocument();
    // On Windows the rail runs the full column height and the header reserves
    // its width, and that reserve is a CSS `:has(> .thread-view__layout >
    // .context-rail)` on `.thread-view` (see app.css / theme-contract). A
    // LAUNCHPAD mounts a rail too, which is why the reserve has to be keyed
    // off the rail rather than off a flag the thread view sets — but `:has()`
    // walks a fixed depth, so assert the depth. Wrapping the rail or hoisting
    // it out of the layout silently drops the reserve and slides this header
    // under the pinned panel.
    const launchpadRail = screen.getByLabelText("New thread context");
    expect(launchpadRail.parentElement).toHaveClass("thread-view__layout");
    expect(launchpadRail.parentElement?.parentElement).toHaveClass("thread-view");
    // Both PwrSuite cards render into ONE list, and that list is
    // a sibling of the composer inside `.thread-view__primary`. The list is
    // the only box in that column allowed to shrink and scroll; while the
    // cards were direct siblings of the composer, nothing in the column
    // could absorb a deficit and the composer walked off the clipped bottom
    // edge with "Start thread" on it. Structure is the half of that fix a
    // refactor breaks — the geometry half is pinned in
    // `styles/__tests__/launchpad-connection-bounds.test.ts` and asserted
    // against a real render in `e2e/launchpad-composer-bounds.spec.ts`.
    const connectionList = document.querySelector(".thread-view__connections");
    expect(connectionList).not.toBeNull();
    expect(connectionList?.querySelectorAll(".mcp-connection")).toHaveLength(2);
    expect(connectionList?.parentElement).toHaveClass("thread-view__primary");
    expect(connectionList?.nextElementSibling).toHaveClass(
      "thread-view__launchpad-composer",
    );
    expect(screen.getByRole("tab", { name: "AI provider info" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /^Details/ })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText(/Telegram: Enabled/)).toBeInTheDocument();
    });
    expect(screen.getByRole("group", { name: "Messaging platform status" })).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "New thread" }), {
      target: { value: "Ask #Bob" },
    });
    expect(await screen.findByRole("listbox", {
      name: "Threads and pull requests",
    })).toHaveTextContent("#Bob's Best Thread 3000");
  });

  it("offers both PwrSuite apps and Boat on a local launchpad, whichever is connected", async () => {
    // Only PwrGit rendered here once PwrSnap's card moved into MCP access,
    // so a connected PwrGit read as having replaced PwrSnap for good.
    const selectedDirectory = {
      key: "directory:/repo",
      kind: "directory",
      label: "Repo",
      path: "/repo",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      createdAt: 1_000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "default",
      prompt: "",
      updatedAt: 1_000,
      workMode: "local",
    } satisfies NavigationLaunchpadDraft;

    const onUpdateLaunchpad = vi.fn(async () => undefined);

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          listMcpConnections: async () => ({
            connections: [{
              id: BOAT_MCP_CONNECTION_ID,
              displayName: "Boat",
              kind: "boat" as const,
              authMode: "api_key" as const,
              serverUrl: "https://boat.dev/api/v1",
              enabled: true,
              selectForNewThreads: false,
              toolApproval: "prompt" as const,
              configured: true,
              state: "ready" as const,
              createdAt: 0,
              updatedAt: 0,
            }],
          }),
          readPwrGitConnectionStatus: async () => ({
            connectionId: "pwrgit" as const,
            displayName: "PwrGit" as const,
            availability: "running" as const,
            configured: true,
          }),
          readPwrSnapConnectionStatus: async () => ({
            connectionId: "pwrsnap" as const,
            displayName: "PwrSnap" as const,
            availability: "not_installed" as const,
            configured: false,
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        onUpdateLaunchpad={onUpdateLaunchpad}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    expect(
      await screen.findByRole("switch", { name: "Use PwrGit in this thread" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Get PwrSnap" }),
    ).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("switch", { name: "Use Boat in this thread" }),
    );
    await waitFor(() => {
      expect(onUpdateLaunchpad).toHaveBeenCalledWith("directory:/repo", {
        mcpConnectionIds: [BOAT_MCP_CONNECTION_ID],
      });
    });
  });

  it("treats a main-window launchpad as remote from the active federation target", async () => {
    const selectedDirectory = {
      key: "directory:/remote/repo",
      kind: "directory",
      label: "Remote Repo",
      path: "/remote/repo",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      createdAt: 1_000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "default",
      prompt: "",
      updatedAt: 1_000,
      workMode: "local",
    } satisfies NavigationLaunchpadDraft;
    const readPwrSnapConnectionStatus = vi.fn(async () => ({
      connectionId: "pwrsnap" as const,
      displayName: "PwrSnap" as const,
      availability: "running" as const,
      configured: false,
    }));
    const listMcpConnections = vi.fn(async () => ({ connections: [] }));

    render(
      <ThreadView
        activeFederationOwnerLabel="Studio Mac"
        activeFederationTarget={{
          scope: "remote",
          instanceId: "studio-mac",
        }}
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ listMcpConnections, readPwrSnapConnectionStatus }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    await waitFor(() => {
      expect(readPwrSnapConnectionStatus).toHaveBeenCalledOnce();
    });
    expect(screen.queryByLabelText("PwrSnap connection")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Connect to PwrSnap" }),
    ).not.toBeInTheDocument();
    // The owner's Boat connection is invisible here, so nothing is read.
    expect(listMcpConnections).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Boat connection")).not.toBeInTheDocument();
  });

  it("shows environment setup details from config even when the deprecated setup flag is false", async () => {
    const selectedDirectory = {
      key: "directory:/repo",
      kind: "directory",
      label: "PwrSnap",
      path: "/repo",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "full-access",
      prompt: "Investigate **clipboard filenames**\n\n> Keep the original name.\n\n| File | Status |\n| --- | --- |\n| capture.png | Ready |",
      updatedAt: 1000,
      workMode: "worktree",
      codexEnvironmentId: "environment",
      codexEnvironmentExecutionTarget: "local",
      // Deprecated persisted value from older launchpad rows.
      codexEnvironmentSetupEnabled: false,
      codexEnvironmentOptions: [
        {
          id: "environment",
          name: "PwrSnap",
          sourcePath: "/repo/.codex/environments/environment.toml",
          setupScript: "nvm install\ncorepack enable\npnpm install",
          actions: [],
        },
      ],
    } satisfies NavigationLaunchpadDraft;
    const onMaterializeLaunchpad = vi.fn(() => new Promise<void>(() => {}));

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [
              {
                mode: "full-access",
                label: "Full Access",
                available: true,
                isDefault: true,
              },
            ],
          },
        ]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        onMaterializeLaunchpad={onMaterializeLaunchpad}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));

    // The transcript slot keeps the short placeholder; the setup command's
    // progress is a collapsed row in the launchpad composer's band.
    expect(
      await screen.findByRole("heading", { name: "Starting PwrSnap" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Preparing transcript")).toHaveTextContent(
      "Running the PwrSnap setup first.",
    );
    const setupRow = screen.getByLabelText("Thread startup running");
    expect(setupRow.closest(".composer__band")).not.toBeNull();
    expect(screen.queryByLabelText("Env setup output")).not.toBeInTheDocument();
    fireEvent.click(within(setupRow).getByRole("button", { expanded: false }));
    expect(within(setupRow).getByText(/\$ nvm install/)).toHaveTextContent("pnpm install");
    expect(within(setupRow).getByText("/repo")).toBeInTheDocument();
    const followup = screen.getByRole("textbox", { name: "New thread" });
    expect(followup).toBeEnabled();
    expect(followup).toHaveValue("");
    const submittedMessage = screen.getByLabelText("Submitted message");
    expect(submittedMessage).toHaveTextContent("Investigate clipboard filenames");
    expect(within(submittedMessage).getByText("clipboard filenames").tagName).toBe("STRONG");
    expect(within(submittedMessage).getByText("Keep the original name.").closest("blockquote"))
      .toBeInTheDocument();
    expect(within(submittedMessage).getByRole("table")).toHaveTextContent("capture.png");
    expect(submittedMessage.querySelector(".transcript-message--user")).toBeInTheDocument();
    fireEvent.change(followup, { target: { value: "Also check the tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByLabelText("Queued message")).toHaveTextContent("Also check the tests");
    expect(onMaterializeLaunchpad).toHaveBeenCalledTimes(1);
    expect(followup).toHaveValue("");

    expect(screen.getAllByText(/PwrSnap/).length).toBeGreaterThan(0);
    expect(
      screen.queryByRole("button", { name: "Copy setup path" }),
    ).not.toBeInTheDocument();
  });

  it("streams environment selection output for an existing thread and resets it on retry", () => {
    let setupProgress: Parameters<NonNullable<DesktopApi["onCodexEnvironmentSetupProgress"]>>[0] = () => undefined;
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ onCodexEnvironmentSetupProgress: (callback) => { setupProgress = callback; return () => undefined; } }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={buildTimestampTargetThread("existing", "Existing thread")}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    const event = {
      directoryKey: "thread:codex:existing", environmentId: "env", environmentName: "Fixture environment",
      command: "nvm install $nodeVersion", cwd: "C:\\fixture", at: 1,
    };
    act(() => setupProgress({ ...event, directoryKey: "thread:codex:other", phase: "started" }));
    expect(screen.queryByLabelText("Env setup running")).not.toBeInTheDocument();
    act(() => setupProgress({ ...event, phase: "started" }));
    // One collapsed row in the composer band — never a panel above the
    // transcript, which pushed the composer off the window.
    const running = screen.getByLabelText("Env setup running");
    expect(running.closest(".composer__band")).not.toBeNull();
    expect(screen.queryByLabelText("Preparing transcript")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Env setup output")).not.toBeInTheDocument();
    fireEvent.click(within(running).getByRole("button", { expanded: false }));
    expect(within(running).getByText("$ nvm install $nodeVersion")).toBeVisible();
    act(() => setupProgress({ ...event, phase: "stderr", chunk: "install failed" }));
    expect(screen.getByLabelText("Env setup output")).toHaveTextContent("install failed");
    act(() => setupProgress({ ...event, phase: "failed", exitCode: 1, error: "nvm failed" }));
    const failed = screen.getByLabelText("Env setup failed");
    expect(failed).toHaveAttribute("role", "alert");
    expect(failed).toHaveTextContent("exit 1");
    expect(screen.getByLabelText("Env setup output")).toHaveTextContent("nvm failed");
    expect(within(failed).getByRole("button", { name: "Dismiss" })).toBeVisible();
    act(() => setupProgress({ ...event, phase: "started" }));
    expect(screen.getByLabelText("Env setup running")).not.toHaveTextContent("install failed");
    expect(screen.getByLabelText("Env setup running")).not.toHaveTextContent("nvm failed");
    act(() => setupProgress({ ...event, phase: "completed", exitCode: 0, output: "installed" }));
    expect(screen.queryByLabelText("Env setup running")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Env setup failed")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Env setup output")).not.toBeInTheDocument();
  });

  it.each([undefined, "trusted-owner"])("ignores setup progress from another owner with the same thread key (%s)", (ownerId) => {
    let setupProgress: Parameters<NonNullable<DesktopApi["onCodexEnvironmentSetupProgress"]>>[0] = () => undefined;
    const ownerTarget = ownerId ? { scope: "remote" as const, instanceId: ownerId } : undefined;
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{ onCodexEnvironmentSetupProgress: (callback) => { setupProgress = callback; return () => undefined; } }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          ...buildTimestampTargetThread("shared", "Thread"),
          ...(ownerTarget ? { federation: {
            instanceLabel: "Trusted owner",
            ref: { backend: "codex" as const, threadId: "shared", target: ownerTarget },
          } } : {}),
        }}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    const event = {
      directoryKey: "thread:codex:shared", environmentId: "env", environmentName: "Fixture environment",
      command: "untrusted setup", at: 1, phase: "started" as const,
    };
    act(() => setupProgress({ ...event, federationTarget: { scope: "remote", instanceId: "outpost" } }));
    expect(screen.queryByLabelText("Env setup running")).not.toBeInTheDocument();
    act(() => setupProgress({ ...event, federationTarget: ownerTarget }));
    expect(screen.getByLabelText("Env setup running")).toBeInTheDocument();
  });

  it("dismisses a failed environment selection and retries it through the picker's call", async () => {
    let setupProgress: Parameters<NonNullable<DesktopApi["onCodexEnvironmentSetupProgress"]>>[0] = () => undefined;
    const setCodexThreadEnvironment = vi.fn(async () => {
      throw new Error(
        "Error invoking remote method: CodexEnvironmentStartupError: Codex environment command exited with 1",
      );
    });
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={{
          onCodexEnvironmentSetupProgress: (callback) => { setupProgress = callback; return () => undefined; },
          setCodexThreadEnvironment,
        }}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          ...buildTimestampTargetThread("existing", "Existing thread"),
          codexEnvironmentRuntime: {
            environmentId: "env",
            environmentName: "Fixture environment",
            executionTarget: "local",
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    const event = {
      directoryKey: "thread:codex:existing", environmentId: "env", environmentName: "Fixture environment",
      command: "pnpm install", cwd: "/fixture", at: 1,
    };
    act(() => setupProgress({ ...event, phase: "started" }));
    act(() => setupProgress({ ...event, phase: "failed", exitCode: 1, error: "ERR_PNPM_IGNORED_BUILDS" }));
    const failed = screen.getByLabelText("Env setup failed");
    // The collapsed summary says it failed; the error itself is in the body.
    expect(failed).not.toHaveTextContent("ERR_PNPM_IGNORED_BUILDS");
    fireEvent.click(within(failed).getByRole("button", { expanded: false }));
    expect(screen.getByLabelText("Env setup output")).toHaveTextContent("ERR_PNPM_IGNORED_BUILDS");

    fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(setCodexThreadEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "existing", environmentId: "env" }),
      );
    });
    // The rejected selection is the same failure the row already reports:
    // no second "Environment error" row in the band.
    await waitFor(() => {
      expect(within(failed).getByRole("button", { name: "Retry" })).toBeEnabled();
    });
    expect(screen.queryByLabelText("Environment error")).not.toBeInTheDocument();

    fireEvent.click(within(failed).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByLabelText("Env setup failed")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Environment error")).not.toBeInTheDocument();
  });

  it("retires a failed setup row once the thread moves to another environment", () => {
    let setupProgress: Parameters<NonNullable<DesktopApi["onCodexEnvironmentSetupProgress"]>>[0] = () => undefined;
    const desktopApi: Partial<DesktopApi> = {
      onCodexEnvironmentSetupProgress: (callback) => { setupProgress = callback; return () => undefined; },
    };
    const threadWithEnvironment = (environmentId?: string): NavigationThreadSummary => ({
      ...buildTimestampTargetThread("existing", "Existing thread"),
      codexEnvironmentRuntime: environmentId
        ? { environmentId, environmentName: environmentId, executionTarget: "local" }
        : undefined,
    });
    const view = (thread: NavigationThreadSummary) => (
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={desktopApi}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={thread}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />
    );
    const { rerender } = render(view(threadWithEnvironment("previous")));
    const event = {
      directoryKey: "thread:codex:existing", environmentId: "failing", environmentName: "failing",
      command: "pnpm install", cwd: "/fixture", at: 1,
    };
    act(() => setupProgress({ ...event, phase: "started" }));
    act(() => setupProgress({ ...event, phase: "failed", exitCode: 1, error: "install failed" }));
    // The failed selection's own runtime update names the same environment.
    rerender(view(threadWithEnvironment("failing")));
    expect(screen.getByLabelText("Env setup failed")).toHaveTextContent("failing");

    // Choosing an environment with no setup script emits no progress; the
    // failure no longer describes this thread, and Retry would re-select it.
    rerender(view(threadWithEnvironment("no-setup")));
    expect(screen.queryByLabelText("Env setup failed")).not.toBeInTheDocument();
  });

  it("shows pending environment setup while a forked worktree is preparing", async () => {
    let setupProgress: Parameters<
      NonNullable<DesktopApi["onCodexEnvironmentSetupProgress"]>
    >[0] = () => undefined;
    const copyText = vi.fn(async () => undefined);
    const desktopApi = {
      copyText,
      onCodexEnvironmentSetupProgress: (callback: typeof setupProgress) => {
        setupProgress = callback;
        return () => undefined;
      },
    };

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        desktopApi={desktopApi}
        loading={false}
        loadingMore={false}
        messageCount={0}
        pendingForkEnvironmentSetup={{
          backend: "codex",
          command: "pnpm install",
          cwd: "/repo/app",
          directoryKey: "fork:codex:thread-parent:new-worktree",
          directoryLabel: "PwrAgent",
          environmentId: "pwragent",
          environmentName: "PwrAgent",
        }}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Running environment setup" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Setup command")).toHaveTextContent("pnpm install");
    expect(screen.getByText("/repo/app")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Copy setup path" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Forking thread" })).toBeInTheDocument();
    expect(screen.getByLabelText("New thread context")).toBeInTheDocument();

    act(() => {
      setupProgress({
        at: Date.now(),
        command: "pnpm install",
        cwd: "/repo/app/.worktrees/thread-fork/app",
        directoryKey: "fork:codex:thread-parent:new-worktree",
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        phase: "stdout",
        chunk: "installing dependencies\n",
      });
    });

    expect(screen.getByText("/repo/app/.worktrees/thread-fork/app")).toBeInTheDocument();
    expect(screen.getByLabelText("Setup output")).toHaveTextContent(
      "installing dependencies",
    );
    expect(screen.getByRole("button", { name: "Copy setup path" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy setup command" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy setup output" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy setup path" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy setup command" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy setup output" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenNthCalledWith(
        1,
        "/repo/app/.worktrees/thread-fork/app",
      );
      expect(copyText).toHaveBeenNthCalledWith(2, "pnpm install");
      expect(copyText).toHaveBeenNthCalledWith(3, "installing dependencies\n");
    });

    act(() => {
      setupProgress({
        at: Date.now(),
        command: "pnpm install",
        cwd: "/repo/app/.worktrees/thread-fork/app",
        directoryKey: "fork:codex:thread-parent:new-worktree",
        durationMs: 1200,
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        exitCode: 0,
        output: "installing dependencies\n",
        phase: "completed",
      });
    });

    expect(screen.getByText("Success (exit code 0)")).toHaveClass(
      "launchpad-pending__status--success",
    );
    expect(
      screen.getByRole("heading", { name: "Environment setup complete" }),
    ).toBeInTheDocument();

    act(() => {
      setupProgress({
        at: Date.now(),
        command: "pnpm install",
        cwd: "/repo/app/.worktrees/thread-fork/app",
        directoryKey: "fork:codex:thread-parent:new-worktree",
        durationMs: 1400,
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        error: "Setup failed with exit code 17",
        exitCode: 17,
        output: "dependency install failed\n",
        phase: "failed",
      });
    });

    expect(screen.getByText("Failed (exit code 17)")).toHaveClass(
      "launchpad-pending__status--failed",
    );
    expect(
      screen.getByRole("heading", { name: "Environment setup failed" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Setup output")).toHaveTextContent(
      "dependency install failed",
    );
  });

  it("keeps launch failures closable from the pending setup screen", async () => {
    const selectedDirectory = {
      key: "directory:/repo",
      kind: "directory",
      label: "PwrAgent",
      path: "/repo",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "acp:gemini",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "default",
      prompt: "Run node --version",
      updatedAt: 1000,
      workMode: "worktree",
    } satisfies NavigationLaunchpadDraft;
    const onMaterializeLaunchpad = vi.fn(async () => {
      throw new Error("json-rpc error (500): You have exhausted your capacity on this model.");
    });

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "acp:gemini",
            label: "Gemini",
            available: true,
            methods: ["session/new", "session/prompt"],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: true,
              multiDirectoryThreads: true,
            },
            executionModes: [],
          },
        ]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        onMaterializeLaunchpad={onMaterializeLaunchpad}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Start thread" }));

    expect(await screen.findByRole("heading", { name: "Could not start PwrAgent" }))
      .toBeInTheDocument();
    expect(
      within(screen.getByLabelText("Launch error")).getByText(
        "json-rpc error (500): You have exhausted your capacity on this model.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(await screen.findByRole("textbox", { name: "New thread" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Start thread" })).toBeInTheDocument();
  });

  it("lets a new thread's Where panel edit its workspace's environments", async () => {
    const selectedDirectory = {
      key: "directory:/Users/fixture-user/github/PwrAgnt",
      kind: "directory",
      label: "PwrAgnt",
      path: "/Users/fixture-user/github/PwrAgnt",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const onEditEnvironments = vi.fn();

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/start", "turn/start"],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
          },
        ]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={{
          backend: "codex",
          createdAt: 1000,
          directoryKey: selectedDirectory.key,
          directoryKind: selectedDirectory.kind,
          directoryLabel: selectedDirectory.label,
          directoryPath: selectedDirectory.path,
          executionMode: "default",
          prompt: "",
          updatedAt: 1000,
          workMode: "local",
          codexEnvironmentOptions: [{
            id: "environment",
            name: "PwrAgnt",
            sourcePath: "/Users/fixture-user/github/PwrAgnt/.codex/environments/environment.toml",
            actions: [],
          }],
        }}
        skills={[]}
        transcriptEntries={[]}
        onEditEnvironments={onEditEnvironments}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const workspaceBar = screen.getByRole("group", { name: "New thread workspace" });
    fireEvent.click(within(workspaceBar).getByRole("button", { name: /^Environment(?::|$)/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit environments…" }));

    expect(onEditEnvironments).toHaveBeenCalledWith("/Users/fixture-user/github/PwrAgnt");
  });

  it("names a sub-thread launchpad's parent beside the input, until it is detached", async () => {
    const selectedDirectory = {
      key: "subthread:codex:thread-parent:new-worktree",
      kind: "directory",
      label: "PwrAgnt",
      path: "/Users/fixture-user/pwrdrvr/PwrAgnt",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      branchName: "main",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "default",
      parentThreadId: "thread-parent",
      parentThreadTitle: "Issue 193 Markdown attachments",
      prompt: "",
      updatedAt: 1000,
      workMode: "worktree",
    } satisfies NavigationLaunchpadDraft;

    const onDetachLaunchpadParent = vi.fn();
    const onSelectLaunchpadParent = vi.fn();
    function DetachableLaunchpad() {
      const [launchpad, setLaunchpad] = useState<NavigationLaunchpadDraft>(selectedLaunchpad);
      return (
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          clearPendingRequest={() => undefined}
          composerDisabled={false}
          loading={false}
          loadingMore={false}
          messageCount={0}
          selectedDirectory={selectedDirectory}
          selectedLaunchpad={launchpad}
          skills={[]}
          transcriptEntries={[]}
          onCancelLaunchpad={() => undefined}
          onDetachLaunchpadParent={(directoryKey) => {
            onDetachLaunchpadParent(directoryKey);
            setLaunchpad(({ parentThreadId: _id, parentThreadTitle: _title, ...detached }) => detached);
          }}
          onSelectLaunchpadParent={onSelectLaunchpadParent}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    render(<DetachableLaunchpad />);

    // The breadcrumb says what is being made; the source row says from what.
    expect(screen.getByRole("heading", { name: "New sub-thread" })).toBeInTheDocument();
    expect(screen.queryByText(/Grouped under/)).not.toBeInTheDocument();
    const source = screen.getByRole("group", { name: "Sub-thread source" });
    expect(source).toHaveTextContent("Sub-thread of");
    expect(source).toHaveTextContent("· no history");
    expect(screen.getByRole("button", { name: "Start sub-thread" })).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "New thread" });
    expect(input).toHaveAttribute("data-placeholder", "Start a sub-thread of Issue 193 Markdown attachments");
    expect(screen.getByRole("group", { name: "Workspace mode" })).toHaveAttribute("data-value", "worktree");
    expect(screen.getByRole("button", { name: "New worktree" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText(/^Base branch(?::|$)/)).toHaveValue("main");
    expect(screen.queryByText("Not a Git repo")).not.toBeInTheDocument();

    fireEvent.click(within(source).getByRole("button", { name: "Open Issue 193 Markdown attachments" }));
    expect(onSelectLaunchpadParent).toHaveBeenCalledWith(expect.objectContaining({
      directoryKey: selectedDirectory.key,
      parentThreadId: "thread-parent",
    }));

    fireEvent.click(within(source).getByRole("button", { name: "Detach from Issue 193 Markdown attachments" }));

    expect(onDetachLaunchpadParent).toHaveBeenCalledWith(selectedDirectory.key);
    expect(screen.queryByRole("group", { name: "Sub-thread source" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "New thread" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start thread" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "New thread" }))
      .toHaveAttribute("data-placeholder", "Start a new thread in PwrAgnt");
    // Detach keeps the settings. With no git status probed yet, the parent
    // link was what offered a new worktree; the launchpad still is one.
    expect(screen.getByRole("group", { name: "Workspace mode" })).toHaveAttribute("data-value", "worktree");
    expect(screen.getByRole("button", { name: "New worktree" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText(/^Base branch(?::|$)/)).toHaveValue("main");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "New thread" })).toHaveFocus());
  });

  it("describes same-worktree sub-thread launchpads as shared worktrees", () => {
    const selectedDirectory = {
      key: "subthread:codex:thread-parent:same-worktree",
      kind: "directory",
      label: "PwrAgnt",
      path: "/Users/fixture-user/.codex/worktrees/mpsmzvdh/PwrAgnt",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      branchName: "feat/messaging-artifact-delivery",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      executionMode: "default",
      parentThreadId: "thread-parent",
      parentThreadTitle: "Issue 193 Markdown attachments",
      prompt: "",
      updatedAt: 1000,
      workMode: "local",
    } satisfies NavigationLaunchpadDraft;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.getByRole("button", { name: "Same worktree" })).toBeDisabled();
    expect(screen.getByRole("heading", { name: "New sub-thread" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Sub-thread source" }))
      .toHaveTextContent("Issue 193 Markdown attachments");
    expect(document.querySelector(".launchpad-panel")).not.toBeInTheDocument();
    expect(screen.queryByText("Local checkout")).not.toBeInTheDocument();
    expect(screen.queryByText("Not a Git repo")).not.toBeInTheDocument();
  });

  it("keeps launchpad drafts editable until a known backend reports unavailable", async () => {
    const selectedDirectory = {
      key: "workspace:new-thread",
      kind: "workspace",
      label: "Workspaces",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "codex",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      executionMode: "default",
      prompt: "",
      updatedAt: 1000,
      workMode: "local",
    } satisfies NavigationLaunchpadDraft;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(await screen.findByRole("textbox", { name: "New thread" })).toBeEnabled();
  });

  it("surfaces ACP unavailable reasons in launchpad drafts", async () => {
    const selectedDirectory = {
      key: "workspace:new-thread",
      kind: "workspace",
      label: "Workspaces",
      threadKeys: [],
      needsAttentionCount: 0,
    } satisfies NavigationDirectorySummary;
    const selectedLaunchpad = {
      backend: "acp:gemini",
      createdAt: 1000,
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      executionMode: "default",
      prompt: "",
      updatedAt: 1000,
      workMode: "local",
    } satisfies NavigationLaunchpadDraft;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "acp:gemini",
            label: "Gemini",
            available: false,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: false,
            },
            executionModes: [
              {
                mode: "default",
                label: "Default",
                available: false,
                isDefault: true,
                unavailableReason: "ACP agent authentication required",
              },
            ],
            unavailableReason: "ACP agent authentication required",
          },
        ]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={selectedDirectory}
        selectedLaunchpad={selectedLaunchpad}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const composerTextbox = screen.getByRole("textbox", { name: "New thread" });
    const composer = composerTextbox.closest(".composer");
    expect(composer).not.toBeNull();
    const reason = await within(composer as HTMLElement).findByText(
      "ACP agent authentication required",
    );
    expect(reason.closest(".composer__band")).not.toBeNull();
    expect(reason.closest(".composer__queued--unavailable")).toHaveClass(
      "composer__queued--failed",
    );
    expect(composerTextbox).toHaveAttribute(
      "contenteditable",
      "true",
    );
  });

  it("shows and copies missing recorded working directory details", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText
      }
    });

    render(
      <ThreadView
        activeContextTab="projects"
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "019d88a2-0e0b-77f0-bfce-130ae8e37d8f",
          title: "Plan Slidev theme extraction",
          titleSource: "explicit",
          source: "codex",
          projectKey: "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "The thread still loads."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // The predicate behind this banner is "projectKey set, linkedDirectories
    // empty" — it never stats the path. An empty list also happens for a cwd
    // that is not a git checkout and for a git probe that failed, so the copy
    // must not claim the directory was deleted. A false positive shipped for
    // exactly that reason: the banner named an existing directory.
    // Polite, not assertive: an unresolved link is not a failure, and this
    // banner re-renders on every thread selection.
    const unlinkedWorkspaceWarning = screen.getByRole("status");
    expect(unlinkedWorkspaceWarning).toHaveTextContent(
      "This thread's recorded working directory is not linked to a project: /Users/example/.codex/worktrees/tree-epsilon/catalog-portal"
    );
    // The context rail is absolutely positioned inside
    // `.thread-view__layout`, the header's next sibling, so a conditional
    // row inside the header slides the rail's icon strip down the pane.
    // These banners belong to the chat column for that reason.
    expect(unlinkedWorkspaceWarning.closest(".thread-header")).toBeNull();
    expect(
      unlinkedWorkspaceWarning.closest(".thread-view__primary"),
    ).not.toBeNull();
    // Same fixed depth the Windows header reserve's `:has()` walks — see the
    // launchpad test above, which covers the other variant that mounts a rail.
    const threadRail = screen.getByLabelText("Thread context");
    expect(threadRail.parentElement).toHaveClass("thread-view__layout");
    expect(threadRail.parentElement?.parentElement).toHaveClass("thread-view");

    // Details › Folders & git says so beside the folder, without claiming it is gone.
    expect(screen.getByText("not linked")).toBeInTheDocument();
    expect(screen.getByText("catalog-portal")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy recorded working directory" }),
    );

    expect(copyText).toHaveBeenCalledWith(
      "/Users/example/.codex/worktrees/tree-epsilon/catalog-portal",
    );
  });

  // `strict-mode` is the dev build's own shape: StrictMode re-runs a freshly
  // mounted composer's effects, which rebuilt the editor that focus had just
  // been handed to.
  it.each(["composer", "claude", "strict-mode", "elsewhere", "moved-after-handoff", "visit-later"])("hands off environment setup without losing or stealing focus (%s)", async (focus) => {
    const backend = focus === "claude" ? "claude" : "codex";
    const checkSession = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(useComposerDraftStore);
    const draftStore = result.current;
    const launchpad: NavigationLaunchpadDraft = {
      backend, directoryKey: "directory:/repo", directoryKind: "directory",
      directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
      prompt: "First message", workMode: "worktree", createdAt: 1, updatedAt: 1,
      codexEnvironmentId: "example-env",
      codexEnvironmentOptions: [{
        id: "example-env", name: "Example", sourcePath: "/repo/environment.toml",
        setupScript: "pnpm install", actions: [],
      }],
    };
    const composerScopeKey = "launchpad:starting:1:directory:/repo";
    const props: Omit<ThreadViewProps, "terminals"> = {
      desktopApi: { isClaudeResumeSessionMissing: checkSession },
      addOptimisticUserMessage: () => "optimistic-1",
      backends: [{
        kind: backend, label: backend === "claude" ? "Claude" : "Codex", available: true,
        methods: ["thread/start", "turn/start"],
        capabilities: {
          listThreads: true, createThread: true, resumeThread: true, renameThread: false,
          readThread: true, startTurn: true, interruptTurn: true, steerTurn: false,
          transcriptPagination: true, toolUse: false, approvalRequests: true,
          multiDirectoryThreads: true,
        },
        executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
      }],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      composerDraftStore: draftStore,
      transcriptEntries: [],
      loading: false,
      loadingMore: false,
      messageCount: 0,
      selectedDirectory: {
        key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
      },
      selectedLaunchpad: launchpad,
      pendingLaunchpadCreation: {
        operationId: "startup-1", submittedAt: 1_000,
        selectionKey: "starting-launchpad:1", directoryKey: launchpad.directoryKey,
        directoryLabel: launchpad.directoryLabel, launchpad, composerScopeKey,
        setupProgressKey: "starting-launchpad:1",
        title: "First message", input: [{ type: "text", text: "First message" }],
      },
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: () => undefined,
      skills: [],
    };
    const element = (overrides: Partial<typeof props> = {}) => (
      <>
        <input aria-label="Other input" />
        <ThreadView {...props} {...overrides} />
      </>
    );
    const view = render(element(), focus === "strict-mode" ? { wrapper: StrictMode } : undefined);
    const input = screen.getByRole("textbox", { name: "New thread" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Still typing" } });
    // Let initial launchpad hydration finish its existing focus request.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => input.focus());
    act(() => input.setSelectionRange(6, 6));
    expect(input).toHaveFocus();
    const otherInput = screen.getByRole("textbox", { name: "Other input" });
    if (focus === "elsewhere") act(() => otherInput.focus());

    const thread = buildTimestampTargetThread("created-thread", "First message");
    thread.source = backend;
    act(() => handoffLaunchpadComposer(draftStore, composerScopeKey, thread));
    if (focus === "moved-after-handoff") act(() => otherInput.focus());
    if (focus === "visit-later") {
      view.rerender(element({
        selectedLaunchpad: undefined, pendingLaunchpadCreation: undefined,
        selectedThread: buildTimestampTargetThread("other-thread", "Other thread"),
      }));
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
    }
    view.rerender(element({
      selectedLaunchpad: undefined, pendingLaunchpadCreation: undefined,
      selectedThread: thread,
    }));

    const reply = screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
    expect(reply).toHaveValue("Still typing");
    // The thread a launchpad becomes keeps the launchpad's editor. A detour
    // through another thread mounts a fresh one, as any other switch does.
    if (focus === "visit-later") expect(reply).not.toBe(input);
    else expect(reply).toBe(input);
    if (focus === "composer" || focus === "strict-mode" || focus === "claude") {
      await waitFor(() => expect(reply).toHaveFocus());
      expect(reply.selectionStart).toBe(6);
      expect(window.getSelection()?.anchorNode?.textContent).toBe("Still typing");
      expect(window.getSelection()?.anchorOffset).toBe(6);
      fireEvent.change(document.activeElement!, { target: { value: "Still typing after setup" } });
      expect(reply).toHaveValue("Still typing after setup");
      expect(checkSession).not.toHaveBeenCalled();
      if (focus === "claude") {
        const selected = { selectedLaunchpad: undefined, pendingLaunchpadCreation: undefined };
        view.rerender(element({ ...selected, selectedThread: buildTimestampTargetThread("other", "Other") }));
        await act(async () => view.rerender(element({ ...selected, selectedThread: thread })));
        expect(checkSession).toHaveBeenCalledWith({ threadId: thread.id });
      }
    } else if (focus === "visit-later") {
      expect(reply).not.toHaveFocus();
    } else {
      expect(otherInput).toHaveFocus();
    }
  });

  // The handoff test above covers the one move that keeps a composer. Every
  // other move between a launchpad and a thread mounts a fresh one. Composer
  // rebuilds its editor on any other scope change, so the editor cannot tell
  // a kept composer from a fresh one. Its root can: it survives only while
  // React keeps the Composer instance. Each case starts on a different side,
  // so each direction fails on its own when the composer is reused.
  it.each(["launchpad", "thread"] as const)("mounts a fresh composer when a %s switches sides", (start) => {
    const { result } = renderHook(useComposerDraftStore);
    const launchpad: NavigationLaunchpadDraft = {
      backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
      directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
      prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
    };
    const props: Omit<ThreadViewProps, "terminals"> = {
      addOptimisticUserMessage: () => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      composerDraftStore: result.current,
      transcriptEntries: [],
      loading: false,
      loadingMore: false,
      messageCount: 0,
      selectedDirectory: {
        key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
      },
      selectedLaunchpad: launchpad,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: () => undefined,
      skills: [],
    };
    const composerRoot = () =>
      screen.getByRole("textbox", { name: /^(New thread|Reply)$/ }).closest(".composer");
    const showThread = (id: string) => (
      <ThreadView
        {...props}
        selectedLaunchpad={undefined}
        selectedThread={buildTimestampTargetThread(id, id)}
      />
    );

    if (start === "launchpad") {
      const view = render(<ThreadView {...props} />);
      const launchpadComposer = composerRoot();
      expect(launchpadComposer).not.toBeNull();
      // No handoff names this thread, so it gets its own composer.
      view.rerender(showThread("first-thread"));
      expect(composerRoot()).not.toBe(launchpadComposer);
    } else {
      const view = render(showThread("first-thread"));
      const threadComposer = composerRoot();
      expect(threadComposer).not.toBeNull();
      // Threads share theirs.
      view.rerender(showThread("second-thread"));
      expect(composerRoot()).toBe(threadComposer);
      view.rerender(<ThreadView {...props} />);
      expect(composerRoot()).not.toBe(threadComposer);
    }
  });

  // A starting launchpad can be selected before its directory row loads.
  // With no thread either, nothing can render the thread view.
  it("shows the empty state for a launchpad whose directory has not loaded", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
        selectedLaunchpad={{
          backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
          directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
          prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
        }}
        skills={[]}
        transcriptEntries={[]}
      />,
    );

    expect(screen.getByRole("heading", { name: "Select a thread" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /^(New thread|Reply)$/ })).toBeNull();
  });

  // Reusing the empty state's <div> as the layout box made the layout's
  // padding-right transition run whenever it opened a launchpad: the
  // column slid from 16px of padding to the pinned rail's gutter, and the
  // composer rewrapped as it narrowed. jsdom runs no transitions, so pin
  // the cause.
  it("mounts a new layout box when the empty state opens a launchpad", () => {
    const { result } = renderHook(useComposerDraftStore);
    const props: Omit<ThreadViewProps, "terminals"> = {
      addOptimisticUserMessage: () => "optimistic-1",
      backends: [],
      clearPendingRequest: () => undefined,
      composerDisabled: false,
      composerDraftStore: result.current,
      transcriptEntries: [],
      loading: false,
      loadingMore: false,
      messageCount: 0,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: () => undefined,
      skills: [],
    };
    const view = render(<ThreadView {...props} />);
    const emptyState = document.querySelector(".thread-empty-state");
    expect(emptyState).not.toBeNull();

    view.rerender(
      <ThreadView
        {...props}
        selectedDirectory={{
          key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
        }}
        selectedLaunchpad={{
          backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
          directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
          prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
        }}
      />,
    );

    const layout = document.querySelector(".thread-view__layout");
    expect(screen.getByRole("textbox", { name: "New thread" })).toBeInTheDocument();
    expect(layout).not.toBeNull();
    expect(layout).not.toBe(emptyState);
    expect(emptyState?.isConnected).toBe(false);
  });

  it("opens submitted image previews while the launchpad is materializing", () => {
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        clearPendingRequest={() => undefined}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedDirectory={{
          key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
        }}
        selectedLaunchpad={{
          backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
          directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
          prompt: "Inspect this screenshot", workMode: "worktree", createdAt: 1, updatedAt: 1,
        }}
        pendingLaunchpadCreation={{
          operationId: "startup-1", submittedAt: 1_000,
          selectionKey: "starting-launchpad:1", directoryKey: "directory:/repo",
          directoryLabel: "Example",
          launchpad: {
            backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
            directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
            prompt: "Inspect this screenshot", workMode: "worktree", createdAt: 1, updatedAt: 1,
          },
          composerScopeKey: "launchpad:starting:1:directory:/repo",
          setupProgressKey: "starting-launchpad:1",
          title: "Inspect this screenshot",
          input: [{ type: "image", url: dataUrl }],
        }}
        skills={[]}
        transcriptEntries={[]}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Expand transcript image 1" }));
    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(within(dialog).getByRole("img")).toHaveAttribute("src", "blob:expanded-transcript-image");
    expect(screen.getByRole("textbox", { name: "New thread" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Expanded image" })).not.toBeInTheDocument();
  });

  it("opens transcript image previews in a lightbox and dismisses them with Escape", () => {
    const dataUrl = "data:image/png;base64,aGVsbG8=";

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-images",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-images",
          title: "Inspect image rendering",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-image-1",
            role: "user",
            text: "Open [Transcript screenshot](/Users/fixture-user/.codex/worktrees/pwrsnap/latest.png).",
            parts: [
              {
                type: "text",
                text: "Open [Transcript screenshot](/Users/fixture-user/.codex/worktrees/pwrsnap/latest.png).",
              },
              {
                type: "image",
                url: dataUrl,
                alt: "Transcript screenshot",
                sourceUrl: "file:///Users/fixture-user/.codex/worktrees/pwrsnap/latest.png",
              }
            ]
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Expand transcript image 1" }));

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByAltText("Transcript screenshot")).toHaveAttribute(
      "src",
      "blob:expanded-transcript-image"
    );

    fireEvent.keyDown(window, { key: "Escape" });

    expect(
      screen.queryByRole("dialog", { name: "Expanded image" })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Transcript screenshot" }));

    expect(screen.getByRole("dialog", { name: "Expanded image" })).toBeInTheDocument();
  });

  it("opens the fourth image and navigates all four when activity and reply reuse screenshot paths", () => {
    const beforeSource = "file:///tmp/before.png";
    const afterSource = "file:///tmp/after.png";
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          },
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-gallery",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-gallery",
          title: "Inspect image gallery",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "activity",
            id: "activity-images",
            summary: "Explored 1 item",
            details: [
              {
                id: "tool-images",
                kind: "read",
                label: "Screenshots",
                images: [
                  {
                    type: "image",
                    url: "pwragent-image://file/activity-before.png",
                    sourceUrl: beforeSource,
                    alt: "Activity before",
                  },
                  {
                    type: "image",
                    url: "pwragent-image://file/activity-after.png",
                    sourceUrl: afterSource,
                    alt: "Activity after",
                  },
                ],
              },
            ],
          },
          {
            type: "message",
            id: "message-images",
            role: "assistant",
            text: "Two more screenshots.",
            parts: [
              { type: "text", text: "Two more screenshots." },
              {
                type: "image",
                url: "pwragent-image://file/reply-after.png",
                sourceUrl: afterSource,
                alt: "Reply after",
              },
              {
                type: "image",
                url: "pwragent-image://file/reply-before.png",
                sourceUrl: beforeSource,
                alt: "Reply before",
              },
            ],
          },
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    fireEvent.click(screen.getByAltText("Reply before"));

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    const gallery = within(dialog);
    const previous = gallery.getByRole("button", { name: "Previous image" });
    const next = gallery.getByRole("button", { name: "Next image" });
    expect(gallery.getByRole("img", { name: "Reply before" }))
      .toHaveAttribute("src", "pwragent-image://file/reply-before.png");
    expect(dialog).toHaveTextContent("4 / 4");
    expect(previous).toHaveAttribute("aria-disabled", "false");
    expect(next).toHaveAttribute("aria-disabled", "true");

    for (const [position, name] of [
      [3, "Reply after"],
      [2, "Activity after"],
      [1, "Activity before"],
    ] as const) {
      fireEvent.click(previous);
      expect(gallery.getByRole("img", { name })).toBeInTheDocument();
      expect(dialog).toHaveTextContent(`${position} / 4`);
    }
    expect(previous).toHaveAttribute("aria-disabled", "true");
    expect(next).toHaveAttribute("aria-disabled", "false");

    for (const [position, name] of [
      [2, "Activity after"],
      [3, "Reply after"],
      [4, "Reply before"],
    ] as const) {
      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(gallery.getByRole("img", { name })).toBeInTheDocument();
      expect(dialog).toHaveTextContent(`${position} / 4`);
    }
  });

  it.each(["removed", "hydrated", "extended"] as const)(
    "keeps the open image gallery stable when transcript images are %s",
    (update) => {
      const entries: AppServerThreadEntry[] = [{
        type: "message",
        id: "optimistic-images",
        role: "user",
        text: "Inspect these images",
        parts: [
          { type: "image", url: "file:///tmp/first.png", alt: "First" },
          { type: "image", url: "file:///tmp/second.png", alt: "Second" },
        ],
      }];
      const viewProps = {
        addOptimisticUserMessage: (_text: string) => "optimistic-images",
        backends: [],
        composerDisabled: false,
        desktopApi: {},
        loading: false,
        loadingMore: false,
        messageCount: 1,
        selectedThread: {
          id: "thread-gallery",
          title: "Inspect images",
          titleSource: "explicit" as const,
          source: "codex" as const,
          updatedAt: 1,
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
        skills: [],
        clearPendingRequest: () => undefined,
        onLoadOlder: async () => undefined,
        removeOptimisticMessage: (_id: string) => undefined,
      };
      const { rerender } = render(<ThreadView {...viewProps} transcriptEntries={entries} />);
      fireEvent.click(screen.getByRole("button", { name: "Expand transcript image 1" }));
      const dialog = screen.getByRole("dialog", { name: "Expanded image" });
      expect(dialog).toHaveTextContent("1 / 2");

      const hydrated: AppServerThreadEntry[] = [{
        type: "message",
        id: "hydrated-images",
        role: "user",
        text: "Inspect these images",
        parts: [
          { type: "image", url: "https://example.test/first.png", alt: "First hydrated" },
          { type: "image", url: "https://example.test/second.png", alt: "Second hydrated" },
        ],
      }];
      const updated = update === "removed" ? []
        : update === "hydrated" ? hydrated : [...entries, ...hydrated];
      rerender(<ThreadView {...viewProps} transcriptEntries={updated} />);

      expect(screen.getByRole("dialog", { name: "Expanded image" })).toBe(dialog);
      expect(dialog).toHaveTextContent("1 / 2");
      expect(within(dialog).getByRole("img", { name: "First" }))
        .toHaveAttribute("src", "file:///tmp/first.png");
      fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
      expect(dialog).toHaveTextContent("2 / 2");
      expect(within(dialog).getByRole("img", { name: "Second" }))
        .toHaveAttribute("src", "file:///tmp/second.png");
      expect(within(dialog).getByRole("button", { name: "Next image" }))
        .toHaveAttribute("aria-disabled", "true");
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      expect(dialog).toHaveTextContent("1 / 2");
      expect(within(dialog).getByRole("img", { name: "First" })).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      rerender(<ThreadView {...viewProps} transcriptEntries={hydrated} />);
      fireEvent.click(screen.getByRole("button", { name: "Expand transcript image 2" }));
      const reopened = screen.getByRole("dialog", { name: "Expanded image" });
      expect(reopened).toHaveTextContent("2 / 2");
      expect(within(reopened).getByRole("img", { name: "Second hydrated" }))
        .toHaveAttribute("src", "https://example.test/second.png");
    },
  );

  it("clears an expanded transcript image when the selected thread changes", () => {
    const viewProps = {
      addOptimisticUserMessage: (_text: string) => "optimistic-1",
      backends: [
        {
          kind: "codex" as const,
          label: "Codex app server",
          available: true,
          methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
          capabilities: {
            listThreads: true,
            createThread: false,
            resumeThread: true,
            renameThread: false,
            readThread: true,
            startTurn: true,
            interruptTurn: false,
            steerTurn: false,
            transcriptPagination: true,
            toolUse: false,
            approvalRequests: false,
            multiDirectoryThreads: true
          },
          executionModes: [
            {
              mode: "default" as const,
              label: "Default Access",
              available: true,
              isDefault: true,
            },
          ],
        }
      ],
      composerDisabled: false,
      desktopApi: {
        startTurn: async () => ({
          backend: "codex" as const,
          threadId: "thread-images",
          turnId: "turn-1",
        }),
      },
      loading: false,
      loadingMore: false,
      messageCount: 1,
      skills: [],
      transcriptEntries: [
        {
          type: "message" as const,
          id: "message-image-1",
          role: "user" as const,
          text: "",
          parts: [
            {
              type: "image" as const,
              url: "file:///tmp/screenshot.png",
              alt: "Transcript screenshot"
            }
          ]
        }
      ],
      clearPendingRequest: () => undefined,
      onLoadOlder: async () => undefined,
      removeOptimisticMessage: (_id: string) => undefined,
    };

    const { rerender } = render(
      <ThreadView
        {...viewProps}
        selectedThread={{
          id: "thread-images",
          title: "Inspect image rendering",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Expand transcript image 1" }));
    expect(screen.getByRole("dialog", { name: "Expanded image" })).toBeInTheDocument();

    rerender(
      <ThreadView
        {...viewProps}
        selectedThread={{
          id: "thread-next",
          title: "Another thread",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
      />
    );

    expect(
      screen.queryByRole("dialog", { name: "Expanded image" })
    ).not.toBeInTheDocument();
  });

  it("renders live assistant commentary passed in from session state", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Plan the app-server protocol",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingAssistantMessage={{
          type: "message",
          id: "msg-1",
          role: "assistant",
          phase: "commentary",
          text: "I ran `npm view dive`"
        }}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.getByText("I ran")).toBeInTheDocument();
    expect(screen.getByText("npm view dive")).toBeInTheDocument();
    expect(screen.getByText("I ran").closest("article")).toHaveClass(
      "transcript-message--assistant"
    );

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.queryByText("I ran")).not.toBeInTheDocument();
  });

  it("renders live plan progress from turn/plan/updated and clears it once replay catches up", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Plan the app-server protocol",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    const livePlan = {
      type: "plan" as const,
      id: "persisted-plan-1",
      explanation: "Track the desktop transcript work in three steps.",
      steps: [
        { step: "Normalize replay", status: "pending" as const },
        { step: "Render plan card", status: "pending" as const },
        { step: "Verify the thread view", status: "pending" as const }
      ]
    };
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Render the task list."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/plan/updated",
          params: {
            threadId: "thread-2",
            turnId: "turn-1",
            plan: {
              explanation: livePlan.explanation,
              steps: livePlan.steps
            }
          }
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/plan/updated",
          params: {
            threadId: "thread-other",
            turnId: "turn-2",
            plan: {
              explanation: "Ignore this other thread.",
              steps: [{ step: "Ignore", status: "completed" }]
            }
          }
        },
      });
    });

    expect(screen.getByText("0 out of 3 tasks completed")).toBeInTheDocument();
    expect(screen.getByText("Normalize replay")).toBeInTheDocument();
    expect(screen.getByText("Render plan card")).toBeInTheDocument();
    expect(screen.getByText("Verify the thread view")).toBeInTheDocument();
    expect(screen.queryByText("Ignore this other thread.")).not.toBeInTheDocument();

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Render the task list."
          },
          livePlan
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.getAllByText("0 out of 3 tasks completed")).toHaveLength(1);
  });

  it("renders live plan markdown from item plan notifications", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Plan breakfast",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Make a breakfast plan."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/plan/delta",
          params: {
            threadId: "thread-2",
            turnId: "turn-1",
            item: {
              id: "plan-item-1",
              type: "plan"
            },
            delta: "## Breakfast plan\n\n"
          }
        } as AppServerNotification,
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/plan/delta",
          params: {
            threadId: "thread-2",
            turnId: "turn-1",
            item: {
              id: "plan-item-1",
              type: "plan"
            },
            delta: "Choose bagels after checking the cream cheese. :codex-followup[Add tea]{prompt=\"Add"
          }
        } as AppServerNotification,
      });
    });

    expect(screen.getByRole("heading", { name: "Breakfast plan" })).toBeInTheDocument();
    expect(
      screen.getByText("Choose bagels after checking the cream cheese.")
    ).toBeInTheDocument();
    expect(screen.queryByText(/codex-followup/)).not.toBeInTheDocument();

    // A step update does not finish the plan's text.
    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/plan/updated",
          params: { threadId: "thread-2", turnId: "turn-1", plan: { steps: [{ step: "Buy bagels", status: "pending" }] } },
        } as AppServerNotification,
      });
    });
    expect(screen.getByText("Buy bagels")).toBeInTheDocument();
    expect(screen.queryByText(/codex-followup/)).not.toBeInTheDocument();

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-2",
            turnId: "turn-1",
            item: {
              id: "plan-item-1",
              type: "plan",
              text: "## Final breakfast plan\n\nEat bagels if the cream cheese passes inspection. :codex-followup[Add tea"
            }
          }
        },
      });
    });

    expect(screen.getByRole("heading", { name: "Final breakfast plan" })).toBeInTheDocument();
    expect(
      screen.getByText("Eat bagels if the cream cheese passes inspection. :codex-followup[Add tea")
    ).toBeInTheDocument();

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Make a breakfast plan."
          },
          {
            type: "plan",
            id: "persisted-plan-item-1",
            markdown: "## Final breakfast plan\n\nEat bagels if the cream cheese passes inspection. :codex-followup[Add tea",
            steps: [{ step: "Buy bagels", status: "pending" }]
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.getAllByRole("heading", { name: "Final breakfast plan" })).toHaveLength(1);
  });

  it("renders global MCP startup and OAuth status for the selected backend", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Browser task",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler:
      | ((event: {
          backend: AppServerBackendKind;
          notification: AppServerNotification;
        }) => void)
      | undefined;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Use Playwright."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.({
        backend: "acp:grok",
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: {
            name: "ignored",
            status: "ready",
            error: null,
          },
        },
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: {
            name: "playwright",
            status: "starting",
            error: null,
          },
        },
      });
    });

    expect(screen.getByText("MCP playwright starting")).toBeInTheDocument();
    expect(screen.queryByText("MCP ignored ready")).not.toBeInTheDocument();

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: {
            name: "playwright",
            success: true,
          },
        },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /MCP status updates \(2\)/ }));
    expect(screen.getByText("MCP playwright login completed")).toBeInTheDocument();
  });

  it("keeps multiple global MCP startup statuses visible", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Browser task",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Start a new thread."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      for (const name of ["browser-use", "playwright", "codex_apps"]) {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "mcpServer/startupStatus/updated",
            params: {
              name,
              status: "ready",
              error: null,
            },
          },
        });
      }
    });

    fireEvent.click(screen.getByRole("button", { name: /MCP status updates \(3\)/ }));
    expect(screen.getByText("MCP browser-use ready")).toBeInTheDocument();
    expect(screen.getByText("MCP playwright ready")).toBeInTheDocument();
    expect(screen.getByText("MCP codex_apps ready")).toBeInTheDocument();
  });

  it.each([
    {
      label: "failed MCP startup status",
      notification: {
        method: "mcpServer/startupStatus/updated",
        params: {
          name: "codex_apps",
          status: "failed",
          error: "Unauthorized",
        },
      } as AppServerNotification,
    },
    {
      label: "agent message mentioning codex mcp login",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-2",
          item: {
            type: "agentMessage",
            text: "Run `codex mcp login codex_apps` first.",
          },
        },
      } as AppServerNotification,
    },
  ])("does not auto-open the Codex MCPs drawer on $label", async ({ notification }) => {
    const selectedThread = {
      id: "thread-2",
      title: "Browser task",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false,
      },
    };
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const listThreadMcpServers = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-2",
      detail: "toolsAndAuthOnly" as const,
      servers: [
        {
          name: "codex_apps",
          environmentId: null,
          authStatus: "notLoggedIn" as const,
          tools: [],
        },
      ],
    }));

    render(
      <ThreadView
        activeTurnId="turn-1"
        activeTurnStartedAt={Date.now()}
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          },
        ]}
        composerDisabled={false}
        desktopApi={{
          listThreadMcpServers,
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Check Jira.",
          },
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification,
      });
      await Promise.resolve();
    });

    expect(listThreadMcpServers).not.toHaveBeenCalled();
    expect(screen.queryByRole("complementary", { name: /Codex MCPs/ })).not.toBeInTheDocument();
  });

  it("renders live diff activity from turn/diff/updated and clears it once replay catches up", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Fix the transcript merge markers",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    const liveDiff = [
      "diff --git a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "@@ -113,2 +113,1 @@",
      "-<<<<<<< HEAD",
      "-function appendMessageEntries(",
      "+function messageMatchesOptimisticEntry("
    ].join("\n");
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Fix the merge markers."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.(
        buildRendererLiveDiffEvent({
          additions: 1,
          diff: liveDiff,
          path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
          removals: 2,
          threadId: "thread-2",
          turnId: "turn-1",
        }),
      );
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/diff/updated",
          params: {
            threadId: "thread-other",
            turnId: "turn-2",
            diff: "diff --git a/ignored.ts b/ignored.ts"
          }
        },
      });
    });

    // The LiveWorkRail (above the composer per issue #495) renders the
    // cumulative diff summary in its rail-level title (#495 follow-up
    // merged the section heading into the rail title) and each file
    // as its own expand button — no second click needed to reach the
    // file list, unlike the old in-transcript activity row.
    expect(
      screen.getByRole("complementary", { name: /Edited 1 file, \+1, -2/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("Update useThreadSessionState.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Update useThreadSessionState.ts/i }));

    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "CODE"
          && element.textContent === "function messageMatchesOptimisticEntry(",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("ignored.ts")).not.toBeInTheDocument();

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={2}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Fix the merge markers."
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Edited 1 file",
            details: [
              {
                id: "detail-1",
                kind: "write",
                label: "Update useThreadSessionState.ts",
                path: "/repo/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
                fileDiff: {
                  kind: "update",
                  additions: 1,
                  removals: 2,
                  diff: liveDiff
                }
              }
            ]
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // Replay caught up: the pending live entry clears (no dupe), but the
    // rail keeps rendering the persisted entry's edits — accumulated
    // edited files rehydrate from the replay instead of vanishing. The rail
    // summary stays at one edited file; if the pending live entry remained,
    // this would double-count into a two-file rail summary instead.
    const rail = screen.getByRole("complementary", {
      name: /Edited 1 file, \+1, -2/,
    });
    expect(rail).toBeInTheDocument();
    expect(
      within(rail).getAllByRole("button", { name: /Edited 1 file/i }),
    ).toHaveLength(2);
  });

  it("clears lazy live diff activity once matching replay diff arrives", async () => {
    const selectedThread = {
      id: "thread-lazy",
      title: "Fix lazy diff catch-up",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false,
      },
    };
    const liveDiff = [
      "diff --git a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "@@ -113,2 +113,1 @@",
      "-<<<<<<< HEAD",
      "-function appendMessageEntries(",
      "+function messageMatchesOptimisticEntry(",
    ].join("\n");
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const getThreadFileDiff = vi.fn(async () => ({ diff: liveDiff }));

    const renderThread = (transcriptEntries: AppServerThreadEntry[]) => (
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{
          getThreadFileDiff,
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
        }}
        loading={false}
        loadingMore={false}
        messageCount={transcriptEntries.length}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={transcriptEntries}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const { rerender } = render(
      renderThread([
        {
          type: "message",
          id: "message-1",
          role: "user",
          text: "Fix the merge markers.",
        },
      ]),
    );

    await act(async () => {
      agentEventHandler?.(
        buildRendererLiveDiffEvent({
          additions: 1,
          diff: liveDiff,
          lazy: true,
          path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
          removals: 2,
          threadId: "thread-lazy",
          turnId: "turn-1",
        }),
      );
    });

    rerender(
      renderThread([
        {
          type: "message",
          id: "message-1",
          role: "user",
          text: "Fix the merge markers.",
        },
        {
          type: "activity",
          id: "activity-1",
          summary: "Edited 1 file",
          turn: { id: "turn-1", status: "in_progress" },
          details: [
            {
              id: "detail-1",
              kind: "write",
              label: "Update useThreadSessionState.ts",
              path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
              fileDiff: {
                kind: "update",
                additions: 1,
                removals: 2,
                diff: liveDiff,
              },
            },
          ],
        },
      ]),
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Update useThreadSessionState.ts/i }),
    );

    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "CODE"
          && element.textContent === "function messageMatchesOptimisticEntry(",
      ),
    ).toBeInTheDocument();
    expect(getThreadFileDiff).not.toHaveBeenCalled();
    expect(
      screen.getByRole("complementary", { name: /Edited 1 file, \+1, -2/ }),
    ).toBeInTheDocument();
  });

  it("renders Codex warning notifications inline", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Too many skills",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler:
      | ((event: {
          backend: "codex";
          notification: AppServerNotification;
        }) => void)
      | undefined;

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Start with many skills."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "warning",
          params: {
            threadId: "thread-2",
            message:
              "Warning: Exceeded skills context budget of 2%. Loaded skill descriptions were truncated."
          },
        } as AppServerNotification,
      });
    });

    expect(
      screen.getByText(
        "Warning: Exceeded skills context budget of 2%. Loaded skill descriptions were truncated."
      )
    ).toBeInTheDocument();
  });

  it("keeps MCP status, warning and reroute rows side by side, and keeps the warning and reroute when the turn fails", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Too many skills",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler:
      | ((event: {
          backend: "codex";
          notification: AppServerNotification;
        }) => void)
      | undefined;

    const liveTranscriptEntries: AppServerThreadEntry[] = [];

    render(
      <ThreadView
        activeTurnId="turn-1"
        onLiveTranscriptEntry={(entry) => {
          liveTranscriptEntries.push(entry);
        }}
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Start with many skills."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const send = async (notification: AppServerNotification) => {
      await act(async () => {
        agentEventHandler?.({ backend: "codex", notification });
      });
    };
    await send({
      method: "mcpServer/startupStatus/updated",
      params: { name: "playwright", status: "ready", error: null },
    } as AppServerNotification);
    await send({
      method: "warning",
      params: { threadId: "thread-2", message: "Warning: Low disk space" },
    } as AppServerNotification);
    await send({
      method: "turn/modelRerouted",
      params: {
        threadId: "thread-2",
        turnId: "turn-1",
        fromModel: "gpt-6.2-sol",
        toModel: "gpt-6-luna",
        reason: "highRiskCyberActivity",
      },
    } as AppServerNotification);

    expect(screen.getByText("MCP playwright ready")).toBeInTheDocument();
    expect(screen.getByText("Warning: Low disk space")).toBeInTheDocument();
    expect(screen.getByText(/^Rerouted from gpt-6\.2-sol to gpt-6-luna/)).toBeInTheDocument();

    await send({
      method: "turn/failed",
      params: { threadId: "thread-2", turnId: "turn-1" },
    } as AppServerNotification);
    await act(async () => {
      await Promise.resolve();
    });

    expect(liveTranscriptEntries.map((entry) => entry.type === "activity" ? entry.summary : entry.id)).toEqual([
      "Warning: Low disk space",
      expect.stringMatching(/^Rerouted from gpt-6\.2-sol to gpt-6-luna/),
    ]);
  });

  it("defers a warning that arrives in the same batch as the turn failure", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Too many skills",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };
    let agentEventHandler:
      | ((event: {
          backend: "codex";
          notification: AppServerNotification;
        }) => void)
      | undefined;

    const liveTranscriptEntries: AppServerThreadEntry[] = [];

    render(
      <ThreadView
        activeTurnId="turn-1"
        onLiveTranscriptEntry={(entry) => {
          liveTranscriptEntries.push(entry);
        }}
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          onAgentEvent: (callback) => {
            agentEventHandler = callback as typeof agentEventHandler;
            return () => undefined;
          },
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Start with many skills."
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // One React batch: the failure handler runs before the warning's
    // state update commits.
    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "warning",
          params: { threadId: "thread-2", message: "Warning: Low disk space" },
        } as AppServerNotification,
      });
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/failed",
          params: { threadId: "thread-2", turnId: "turn-1" },
        } as AppServerNotification,
      });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(liveTranscriptEntries.map((entry) => entry.type === "activity" ? entry.summary : entry.id)).toEqual([
      "Warning: Low disk space",
    ]);
    expect(screen.queryByText("Warning: Low disk space")).not.toBeInTheDocument();
  });

  it("submits a non-terminal decline for an incomplete Codex approval list", async () => {
    const submitServerRequest = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-2",
      requestId: "req-1",
    }));
    let currentPendingRequest: AppServerPendingRequestNotification | undefined = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-2",
        requestId: "req-1",
        availableDecisions: ["accept", "cancel"],
        command: "npm view dive",
      },
    };
    let currentPendingStatus: string | undefined = "Waiting for approval";
    const clearPendingRequest = vi.fn((_requestId: string, nextStatus?: string) => {
      currentPendingRequest = undefined;
      currentPendingStatus = nextStatus;
      rerenderThreadView();
    });

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
          submitServerRequest,
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingRequest={currentPendingRequest}
        pendingStatusText={currentPendingStatus}
        selectedThread={{
          id: "thread-2",
          title: "Plan the app-server protocol",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={clearPendingRequest}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const rerenderThreadView = () => {
      rerender(
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: true,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]}
          composerDisabled={false}
          desktopApi={{
            startTurn: async () => ({
              backend: "codex",
              threadId: "thread-2",
              turnId: "turn-1",
            }),
            submitServerRequest,
          }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          pendingRequest={currentPendingRequest}
          pendingStatusText={currentPendingStatus}
          selectedThread={{
            id: "thread-2",
            title: "Plan the app-server protocol",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: {
              inInbox: false
            }
          }}
          skills={[]}
          transcriptEntries={[
            {
              type: "message",
              id: "message-1",
              role: "user",
              text: "Run npm view dive"
            }
          ]}
          clearPendingRequest={clearPendingRequest}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    };

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Decline" }));

    await waitFor(() => {
      expect(submitServerRequest).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-2",
        turnId: undefined,
        requestId: "req-1",
        response: { decision: "decline" },
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Pending approval" })
      ).not.toBeInTheDocument();
    });
    expect(clearPendingRequest).toHaveBeenCalledWith("req-1", undefined);
  });

  it("submits pending questionnaire answers with the request_user_input response shape", async () => {
    const submitServerRequest = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-2",
      requestId: "input-request-1",
    }));
    let currentPendingUserInput: PendingQuestionnaireState | undefined = {
      method: "item/tool/requestUserInput",
      threadId: "thread-2",
      turnId: "turn-1",
      itemId: "input-1",
      requestId: "input-request-1",
      currentIndex: 0,
      phase: "answering",
      answers: [null],
      questions: [
        {
          id: "approach",
          header: "Approach",
          question: "Which implementation path should I take?",
          options: [
            {
              key: "A",
              label: "Small patch (Recommended)",
              description: "Keep this scoped.",
              recommended: true,
            },
            {
              key: "B",
              label: "Large refactor",
              description: "Touch adjacent flows.",
              recommended: false,
            },
          ],
          allowFreeform: false,
          secret: false,
        },
      ],
    };
    let currentPendingStatus: string | undefined = "Waiting for input";
    const clearPendingRequest = vi.fn((_requestId: string, nextStatus?: string) => {
      currentPendingUserInput = undefined;
      currentPendingStatus = nextStatus;
      rerenderThreadView();
    });
    const updatePendingUserInput = vi.fn(
      (
        requestId: string,
        updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState
      ) => {
        if (currentPendingUserInput?.requestId === requestId) {
          currentPendingUserInput = updater(currentPendingUserInput);
          rerenderThreadView();
        }
      }
    );

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
          submitServerRequest,
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingStatusText={currentPendingStatus}
        pendingUserInput={currentPendingUserInput}
        selectedThread={{
          id: "thread-2",
          title: "Plan the app-server protocol",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Ask me a plan question"
          }
        ]}
        clearPendingRequest={clearPendingRequest}
        onLoadOlder={async () => undefined}
        onUpdatePendingUserInput={updatePendingUserInput}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const rerenderThreadView = () => {
      rerender(
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: true,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]}
          composerDisabled={false}
          desktopApi={{
            startTurn: async () => ({
              backend: "codex",
              threadId: "thread-2",
              turnId: "turn-1",
            }),
            submitServerRequest,
          }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          pendingStatusText={currentPendingStatus}
          pendingUserInput={currentPendingUserInput}
          selectedThread={{
            id: "thread-2",
            title: "Plan the app-server protocol",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: {
              inInbox: false
            }
          }}
          skills={[]}
          transcriptEntries={[
            {
              type: "message",
              id: "message-1",
              role: "user",
              text: "Ask me a plan question"
            }
          ]}
          clearPendingRequest={clearPendingRequest}
          onLoadOlder={async () => undefined}
          onUpdatePendingUserInput={updatePendingUserInput}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    };

    expect(screen.getByRole("group", { name: "Pending input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Small patch/ }));

    await waitFor(() => {
      expect(submitServerRequest).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-2",
        turnId: "turn-1",
        requestId: "input-request-1",
        response: {
          answers: {
            approach: {
              answers: ["Small patch (Recommended)"]
            }
          }
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Pending input" })
      ).not.toBeInTheDocument();
    });
    expect(clearPendingRequest).toHaveBeenCalledWith("input-request-1", "Thinking");
  });

  it.each([
    { label: "Allow", persist: undefined, turnId: null },
    { label: "Allow", persist: undefined, turnId: "turn-1" },
    { label: "Allow this conversation", persist: "session", turnId: "turn-1" },
    { label: "Always allow", persist: "always", turnId: "turn-1" },
  ])("submits $label MCP interactions through the server request bridge (turn $turnId)", async ({ label, persist, turnId }) => {
    let currentPendingMcpInteraction: PendingMcpInteractionState | undefined = {
      method: "mcpServer/elicitation/request",
      threadId: "thread-2",
      turnId,
      requestId: "mcp-request-1",
      serverName: "playwright",
      message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
      mode: "form",
      purpose: persist ? "tool-approval" : "confirmation",
      _meta: {
        tool_description: "List, create, close, or select a browser tab.",
        ...(persist ? { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] } : {}),
      },
      form: {
        empty: true,
        fields: [],
      },
      url: null,
    };
    let currentPendingStatus = "Waiting for MCP approval";
    const submitServerRequest = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-2",
      turnId: "turn-1",
      requestId: "mcp-request-1",
    }));
    const clearPendingRequest = vi.fn((_requestId: string, nextStatus?: string) => {
      currentPendingMcpInteraction = undefined;
      currentPendingStatus = nextStatus ?? "";
      rerenderThreadView();
    });
    const updatePendingMcpInteraction = vi.fn(
      (
        _requestId: string,
        updater: (state: PendingMcpInteractionState) => PendingMcpInteractionState
      ) => {
        if (currentPendingMcpInteraction) {
          currentPendingMcpInteraction = updater(currentPendingMcpInteraction);
          rerenderThreadView();
        }
      }
    );

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
          submitServerRequest,
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingMcpInteraction={currentPendingMcpInteraction}
        pendingStatusText={currentPendingStatus}
        selectedThread={{
          id: "thread-2",
          title: "Plan the app-server protocol",
          titleSource: "explicit",
          source: "codex",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false
          }
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Use the browser"
          }
        ]}
        clearPendingRequest={clearPendingRequest}
        onLoadOlder={async () => undefined}
        onUpdatePendingMcpInteraction={updatePendingMcpInteraction}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    const rerenderThreadView = () => {
      rerender(
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: true,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]}
          composerDisabled={false}
          desktopApi={{
            startTurn: async () => ({
              backend: "codex",
              threadId: "thread-2",
              turnId: "turn-1",
            }),
            submitServerRequest,
          }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          pendingMcpInteraction={currentPendingMcpInteraction}
          pendingStatusText={currentPendingStatus}
          selectedThread={{
            id: "thread-2",
            title: "Plan the app-server protocol",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: {
              inInbox: false
            }
          }}
          skills={[]}
          transcriptEntries={[
            {
              type: "message",
              id: "message-1",
              role: "user",
              text: "Use the browser"
            }
          ]}
          clearPendingRequest={clearPendingRequest}
          onLoadOlder={async () => undefined}
          onUpdatePendingMcpInteraction={updatePendingMcpInteraction}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    };

    expect(
      screen.getByRole("group", { name: "Pending MCP interaction" })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: label }));

    await waitFor(() => {
      expect(submitServerRequest).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-2",
        turnId: turnId ?? undefined,
        requestId: "mcp-request-1",
        response: {
          action: "accept",
          content: {},
          _meta: persist ? { persist } : null,
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Pending MCP interaction" })
      ).not.toBeInTheDocument();
    });
    expect(clearPendingRequest).toHaveBeenCalledWith("mcp-request-1", turnId ? "Thinking" : undefined);
  });

  it("clears a stale approval card when assistant output resumes", async () => {
    const selectedThread = {
      id: "thread-2",
      title: "Plan the app-server protocol",
      titleSource: "explicit" as const,
      source: "codex" as const,
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: {
        inInbox: false
      }
    };

    const { rerender } = render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-2",
            requestId: "req-1",
            command: "npm view dive",
          },
        }}
        pendingStatusText="Waiting for approval"
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(
      within(document.querySelector(".thread-header")!).getByText(
        "Waiting for approval",
        { exact: true },
      ),
    ).toBeInTheDocument();

    rerender(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: true,
              multiDirectoryThreads: true
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          }
        ]}
        composerDisabled={false}
        desktopApi={{
          startTurn: async () => ({
            backend: "codex",
            threadId: "thread-2",
            turnId: "turn-1",
          }),
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        pendingAssistantMessage={{
          type: "message",
          id: "msg-1",
          role: "assistant",
          phase: "commentary",
          text: "The request was handled."
        }}
        pendingStatusText="Thinking"
        selectedThread={selectedThread}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(
      screen.queryByRole("group", { name: "Pending approval" })
    ).not.toBeInTheDocument();
    expect(
      within(document.querySelector(".thread-header")!).queryByText(
        "Waiting for approval",
        { exact: true },
      ),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Thinking")).toBeInTheDocument();
    expect(screen.getByText("The request was handled.")).toBeInTheDocument();
  });

  it("warns when a selected thread has branch drift and can update the expected branch", async () => {
    const updateThreadExpectedBranch = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      branch: "main",
      updatedAt: Date.now(),
    }));
    const refreshNavigation = vi.fn(async () => undefined);

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: false,
              readThread: true,
              startTurn: true,
              interruptTurn: false,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [
              {
                mode: "default",
                label: "Default Access",
                available: true,
                isDefault: true,
              },
            ],
          },
        ]}
        composerDisabled={false}
        desktopApi={{
          updateThreadExpectedBranch,
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-branch",
          title: "Branch drift",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "feature/old",
          observedGitBranch: "main",
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "owner-one" },
              threadId: "thread-branch",
            },
            instanceLabel: "Owner Mac",
            peerStatus: "connected",
            capabilities: ["thread_navigation", "turn_control"],
          },
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        onRefreshNavigation={refreshNavigation}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "Thread branch changed" });
    expect(dialog).toHaveTextContent(/Thread expects\s*feature\/old/);
    expect(dialog).toHaveTextContent(/Worktree is on\s*main/);
    expect(dialog).toHaveTextContent("I'll switch back");
    expect(dialog).toHaveTextContent("Keep current branch");
    expect(dialog).toHaveTextContent(
      "If earlier turns made commits on feature/old, those commits may not be visible on main",
    );
    expect(
      within(dialog).getByRole("button", {
        name: "Keep warning. I'll switch back to feature/old",
      }),
    ).toBeInTheDocument();
    const useCurrentBranchButton = within(dialog).getByRole("button", {
      name: "Accept current branch as correct. Continue working on main without further warnings",
    });

    fireEvent.click(useCurrentBranchButton);

    await waitFor(() => {
      expect(updateThreadExpectedBranch).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "owner-one" },
        threadId: "thread-branch",
        branch: "main",
      });
    });
    expect(refreshNavigation).toHaveBeenCalled();
  });

  it("gives Escape to the branch drift dialog, not the find bar behind it", async () => {
    const onFindOpenChange = vi.fn();
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        findOpen
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-branch",
          title: "Branch drift",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "feature/old",
          observedGitBranch: "main",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onFindOpenChange={onFindOpenChange}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "Thread branch changed" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    // The dialog closed on Escape without claiming it, so ThreadFindBar's own
    // Escape listener closed the find bar behind it in the same keypress.
    pressEscape();
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Thread branch changed" }),
      ).not.toBeInTheDocument();
    });
    expect(onFindOpenChange).not.toHaveBeenCalled();
  });

  it("can dismiss the branch drift dialog while keeping a visible drift indicator", async () => {
    const updateThreadExpectedBranch = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      branch: "main",
      updatedAt: Date.now(),
    }));
    const retainThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      expectedBranch: "feature/old",
      observedBranch: "main",
      retainedAt: Date.now(),
    }));

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{
          retainThreadBranchDrift,
          updateThreadExpectedBranch,
        }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-branch",
          title: "Branch drift",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "feature/old",
          observedGitBranch: "main",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    const dialog = await screen.findByRole("dialog", { name: "Thread branch changed" });

    fireEvent.click(within(dialog).getByRole("button", { name: "Close branch warning" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Thread branch changed" }),
      ).not.toBeInTheDocument();
    });
    expect(updateThreadExpectedBranch).not.toHaveBeenCalled();
    expect(retainThreadBranchDrift).not.toHaveBeenCalled();
    const branchWarning = screen.getByRole("status");
    expect(branchWarning).toHaveTextContent(
      "Branch warning: this thread expects feature/old, but the worktree is on main.",
    );
    // Branch drift lands from a background poll, so a header row here would
    // move the context rail under the operator's cursor. Keep it in the
    // chat column — see `ThreadWarnings`.
    expect(branchWarning.closest(".thread-header")).toBeNull();
    expect(branchWarning.closest(".thread-view__primary")).not.toBeNull();
  });

  it("retains branch drift on the remote thread owner", async () => {
    const retainThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      expectedBranch: "feature/old",
      observedBranch: "main",
      retainedAt: Date.now(),
    }));

    const checkResult = {
      backend: "codex" as const, threadId: "thread-branch", checkedAt: Date.now(),
      expectedBranch: "feature/old", observedBranch: "main", drifted: true,
    };
    let finishCheck!: (value: typeof checkResult) => void;
    const checkThreadBranchDrift = vi.fn(() => new Promise<typeof checkResult>((resolve) => { finishCheck = resolve; }));

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ retainThreadBranchDrift, checkThreadBranchDrift }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-branch",
          title: "Branch drift",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "feature/old",
          observedGitBranch: "main",
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "owner-one" },
              threadId: "thread-branch",
            },
            instanceLabel: "Owner Mac",
            peerStatus: "connected",
            capabilities: ["thread_navigation", "turn_control"],
          },
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    await waitFor(() => expect(checkThreadBranchDrift).toHaveBeenCalled());
    const dialog = await screen.findByRole("dialog", {
      name: "Thread branch changed",
    });
    fireEvent.click(within(dialog).getByRole("button", {
      name: "Keep warning. I'll switch back to feature/old",
    }));

    await waitFor(() => {
      expect(retainThreadBranchDrift).toHaveBeenCalledWith({
        backend: "codex",
        expectedBranch: "feature/old",
        federationTarget: { scope: "remote", instanceId: "owner-one" },
        observedBranch: "main",
        threadId: "thread-branch",
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Thread branch changed" })).not.toBeInTheDocument());
    // A selection check captured the pre-retention summary. Its late result
    // must not reopen the warning after the owner accepted Keep Warning.
    await act(async () => { finishCheck(checkResult); });
    expect(screen.queryByRole("dialog", { name: "Thread branch changed" })).not.toBeInTheDocument();
  });

  it("checks branch drift on selection and focus without background polling", async () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const checkThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      checkedAt: Date.now(),
      expectedBranch: "feature/old",
      observedBranch: "feature/old",
      drifted: false,
    }));
    let focusCallback: (() => void) | undefined;

    try {
      render(
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{
            checkThreadBranchDrift,
            onWindowFocus: (callback) => {
              focusCallback = callback;
              return () => {
                focusCallback = undefined;
              };
            },
          }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={{
            id: "thread-branch",
            title: "Branch drift",
            titleSource: "explicit",
            source: "codex",
            gitBranch: "feature/old",
            observedGitBranch: "feature/old",
            federation: {
              ref: {
                backend: "codex",
                target: { scope: "remote", instanceId: "owner-one" },
                threadId: "thread-branch",
              },
              instanceLabel: "Owner Mac",
              peerStatus: "connected",
              capabilities: ["thread_navigation", "turn_control"],
            },
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
          }}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />,
      );

      await waitFor(() => {
        expect(checkThreadBranchDrift).toHaveBeenCalledTimes(1);
      });
      expect(checkThreadBranchDrift).toHaveBeenLastCalledWith({
        backend: "codex",
        expectedBranch: "feature/old",
        federationTarget: { scope: "remote", instanceId: "owner-one" },
        threadId: "thread-branch",
      });
      expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 30_000);

      await act(async () => {
        focusCallback?.();
      });

      await waitFor(() => {
        expect(checkThreadBranchDrift).toHaveBeenCalledTimes(2);
      });
      expect(checkThreadBranchDrift).toHaveBeenLastCalledWith({
        backend: "codex",
        expectedBranch: "feature/old",
        federationTarget: { scope: "remote", instanceId: "owner-one" },
        threadId: "thread-branch",
      });
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("accepts branch drift results for ACP thread identities", async () => {
    const checkThreadBranchDrift = vi.fn(async () => ({
      backend: "acp:grok" as const,
      threadId: "grok-thread-branch",
      checkedAt: Date.now(),
      expectedBranch: "feature/old",
      observedBranch: "main",
      drifted: true,
    }));

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ checkThreadBranchDrift }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "grok-thread-branch",
          title: "Grok branch drift",
          titleSource: "explicit",
          source: "acp:grok",
          gitBranch: "feature/old",
          observedGitBranch: "feature/old",
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        onRefreshNavigation={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    expect(
      await screen.findByRole("dialog", { name: "Thread branch changed" }),
    ).toHaveTextContent(/Worktree is on\s*main/);
    expect(checkThreadBranchDrift).toHaveBeenCalledWith({
      backend: "acp:grok",
      expectedBranch: "feature/old",
      federationTarget: undefined,
      threadId: "grok-thread-branch",
    });
  });

  it.each(["cancel", "failure"])("retains the remote draft on send-time branch check %s", async (outcome) => {
    const result = { backend: "codex" as const, threadId: "thread-branch", drifted: false,
      expectedBranch: "feature/current", observedBranch: "feature/current", checkedAt: 1 };
    let resolveCheck!: (value: typeof result) => void;
    let rejectCheck!: (error: Error) => void;
    const pendingCheck = new Promise<typeof result>((resolve, reject) => {
      resolveCheck = resolve;
      rejectCheck = reject;
    });
    const checkThreadBranchDrift = vi.fn().mockResolvedValueOnce(result).mockReturnValueOnce(pendingCheck);
    const startTurn = vi.fn();
    render(<ThreadView
      addOptimisticUserMessage={() => "optimistic-1"}
      backends={[]}
      composerDisabled={false}
      desktopApi={{ checkThreadBranchDrift, startTurn }}
      loading={false} loadingMore={false} messageCount={0}
      selectedThread={{ id: "thread-branch", title: "Remote branch", titleSource: "explicit", source: "codex",
        executionMode: "default", gitBranch: "feature/current", observedGitBranch: "feature/current",
        federation: { ref: { backend: "codex", target: { scope: "remote", instanceId: "owner-one" },
          threadId: "thread-branch" }, instanceLabel: "Owner Mac", peerStatus: "connected",
          capabilities: ["thread_navigation", "turn_control"] }, linkedDirectories: [], inbox: { inInbox: false } }}
      skills={[]} transcriptEntries={[]} clearPendingRequest={() => undefined}
      onLoadOlder={async () => undefined} removeOptimisticMessage={() => undefined}
    />);
    await waitFor(() => expect(checkThreadBranchDrift).toHaveBeenCalledTimes(1));
    const input = screen.getByRole("textbox", { name: "Reply" });
    fireEvent.change(input, { target: { value: "Keep my remote draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveAttribute("aria-readonly", "true"));
    if (outcome === "cancel") {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await act(async () => { resolveCheck({ ...result, drifted: true, observedBranch: "another-branch" }); });
    } else {
      await act(async () => { rejectCheck(new Error("Remote check disconnected")); });
      expect(screen.getByRole("alert")).toHaveTextContent("Remote check disconnected");
    }
    expect(startTurn).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Thread branch changed" })).not.toBeInTheDocument();
    expect(input).toHaveValue("Keep my remote draft");
    expect(input).toHaveAttribute("contenteditable", "true");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("allows a remote send when an older owner lacks branch drift RPC", async () => {
    const checkThreadBranchDrift = vi.fn(async () => {
      throw Object.assign(new Error(
        "method_not_found: No federation handler registered for backend.checkThreadBranchDrift",
      ), { code: "method_not_found" });
    });
    const startTurn = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      turnId: "turn-1",
    }));

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ checkThreadBranchDrift, startTurn }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-branch",
          title: "Remote branch",
          titleSource: "explicit",
          source: "codex",
          executionMode: "default",
          gitBranch: "feature/current",
          observedGitBranch: "feature/current",
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "owner-one" },
              threadId: "thread-branch",
            },
            instanceLabel: "Owner Mac",
            peerStatus: "connected",
            capabilities: ["thread_navigation", "turn_control"],
          },
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    fireEvent.change(screen.getByLabelText("Reply"), {
      target: { value: "Send despite the older peer" },
    });
    fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(expect.objectContaining({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "owner-one" },
        threadId: "thread-branch",
        input: [{ type: "text", text: "Send despite the older peer" }],
      }));
    });
    expect(
      screen.queryByRole("dialog", { name: "Thread branch changed" }),
    ).not.toBeInTheDocument();
  });

  it("suppresses the branch drift dialog while a turn is active", async () => {
    const driftThread = {
      id: "thread-branch",
      title: "Branch drift",
      titleSource: "explicit" as const,
      source: "codex" as const,
      gitBranch: "feature/old",
      observedGitBranch: "main",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: false },
    };

    function Harness({ activeTurnId }: { activeTurnId?: string }) {
      return (
        <ThreadView
          activeTurnId={activeTurnId}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{}}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={driftThread}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    const { rerender } = render(<Harness activeTurnId="turn-1" />);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      screen.queryByRole("dialog", { name: "Thread branch changed" }),
    ).not.toBeInTheDocument();

    rerender(<Harness activeTurnId={undefined} />);

    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Thread branch changed" }),
      ).toBeInTheDocument();
    });
  });

  it("suppresses the branch drift dialog when another top-level dialog is active", async () => {
    const driftThread = {
      id: "thread-branch",
      title: "Branch drift",
      titleSource: "explicit" as const,
      source: "codex" as const,
      gitBranch: "feature/old",
      observedGitBranch: "main",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: false },
    };

    function Harness({ suppress }: { suppress?: boolean }) {
      return (
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{}}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={driftThread}
          suppressBranchDriftDialog={suppress}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    const { rerender } = render(<Harness />);

    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Thread branch changed" }),
      ).toBeInTheDocument();
    });

    rerender(<Harness suppress />);

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Thread branch changed" }),
      ).not.toBeInTheDocument();
    });

    rerender(<Harness />);

    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Thread branch changed" }),
      ).toBeInTheDocument();
    });
  });

  it("refreshes branch drift state while the branch drift dialog is suppressed", async () => {
    const checkThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      checkedAt: Date.now(),
      expectedBranch: "feature/old",
      observedBranch: "main",
      drifted: true,
    }));
    const refreshNavigation = vi.fn(async () => undefined);

    const baseThread = {
      id: "thread-branch",
      title: "Branch drift",
      titleSource: "explicit" as const,
      source: "codex" as const,
      gitBranch: "feature/old",
      updatedAt: Date.now(),
      linkedDirectories: [],
      inbox: { inInbox: false },
    };

    function Harness({
      observedGitBranch,
      suppress,
    }: {
      observedGitBranch: string;
      suppress?: boolean;
    }) {
      return (
        <ThreadView
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{ checkThreadBranchDrift }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={{ ...baseThread, observedGitBranch }}
          suppressBranchDriftDialog={suppress}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          onRefreshNavigation={refreshNavigation}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    const { rerender } = render(
      <Harness observedGitBranch="feature/old" suppress />
    );

    await waitFor(() => {
      expect(refreshNavigation).toHaveBeenCalled();
    });
    expect(
      screen.queryByRole("dialog", { name: "Thread branch changed" }),
    ).not.toBeInTheDocument();

    rerender(<Harness observedGitBranch="main" />);

    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Thread branch changed" }),
      ).toBeInTheDocument();
    });
  });

  it("re-checks branch drift on end-of-turn falling edge", async () => {
    const checkThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-branch",
      checkedAt: Date.now(),
      expectedBranch: "feature/old",
      observedBranch: "main",
      drifted: true,
    }));

    function Harness({ activeTurnId }: { activeTurnId?: string }) {
      return (
        <ThreadView
          activeTurnId={activeTurnId}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{ checkThreadBranchDrift }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={{
            id: "thread-branch",
            title: "Branch drift",
            titleSource: "explicit",
            source: "codex",
            gitBranch: "feature/old",
            observedGitBranch: "feature/old",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: { inInbox: false },
          }}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    const { rerender } = render(<Harness activeTurnId="turn-1" />);

    // Mount triggers the focus check, but the gate suppresses the
    // dialog while activeTurnId is set.
    await waitFor(() => {
      expect(checkThreadBranchDrift).toHaveBeenCalled();
    });
    expect(
      screen.queryByRole("dialog", { name: "Thread branch changed" }),
    ).not.toBeInTheDocument();

    const callsBeforeEnd = checkThreadBranchDrift.mock.calls.length;

    rerender(<Harness activeTurnId={undefined} />);

    await waitFor(() => {
      expect(checkThreadBranchDrift.mock.calls.length).toBeGreaterThan(callsBeforeEnd);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("dialog", { name: "Thread branch changed" }),
      ).toBeInTheDocument();
    });
  });

  it("ignores retained pairs where expected branch is HEAD (R14)", async () => {
    // Thread overlay has a retained (HEAD, fix/foo) pair from an older
    // client version. The dialog must STILL surface a (HEAD, fix/foo)
    // drift because R14 ignores HEAD-expected retained pairs on read.
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-head-retention",
          title: "HEAD retention",
          titleSource: "explicit",
          source: "codex",
          gitBranch: "HEAD",
          observedGitBranch: "fix/foo",
          retainedBranchDriftPairs: [
            { expectedBranch: "HEAD", observedBranch: "fix/foo", retainedAt: 1 },
          ],
          updatedAt: Date.now(),
          linkedDirectories: [],
          inbox: { inInbox: false },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />,
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Thread branch changed",
    });
    expect(dialog).toBeInTheDocument();
  });

  it("does not fire end-of-turn drift check when both thread and activeTurnId change in one render", async () => {
    const checkThreadBranchDrift = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-b",
      checkedAt: Date.now(),
      expectedBranch: "feature/b",
      observedBranch: "feature/b",
      drifted: false,
    }));

    function Harness({
      activeTurnId,
      threadId,
    }: {
      activeTurnId?: string;
      threadId: string;
    }) {
      return (
        <ThreadView
          activeTurnId={activeTurnId}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{ checkThreadBranchDrift }}
          loading={false}
          loadingMore={false}
          messageCount={1}
          selectedThread={{
            id: threadId,
            title: threadId,
            titleSource: "explicit",
            source: "codex",
            gitBranch: "feature/b",
            observedGitBranch: "feature/b",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: { inInbox: false },
          }}
          skills={[]}
          transcriptEntries={[]}
          clearPendingRequest={() => undefined}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    // Thread A with active turn.
    const { rerender } = render(<Harness activeTurnId="turn-1" threadId="thread-a" />);
    await waitFor(() => {
      expect(checkThreadBranchDrift).toHaveBeenCalled();
    });
    const callsAfterMount = checkThreadBranchDrift.mock.calls.length;

    // Same render: switch to thread B AND clear activeTurnId. The
    // falling-edge guard requires threadKey unchanged, so no extra
    // recheck should fire from the falling-edge effect (only the
    // normal focus-on-selection check).
    rerender(<Harness activeTurnId={undefined} threadId="thread-b" />);

    await new Promise((resolve) => setTimeout(resolve, 50));
    // One additional call from the focus-path effect (selection change)
    // is acceptable. The falling-edge effect should NOT have added a
    // separate one for thread A.
    const callsAfterSwitch = checkThreadBranchDrift.mock.calls.length;
    expect(callsAfterSwitch - callsAfterMount).toBeLessThanOrEqual(1);

    // No dialog should appear because the IPC reports no drift on B.
    expect(
      screen.queryByRole("dialog", { name: "Thread branch changed" }),
    ).not.toBeInTheDocument();
  });

  it("defers completed live transcript publishing outside the render phase", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onPublished = vi.fn();
    let agentEventHandler:
      | ((event: {
          backend: "codex";
          notification: AppServerNotification;
        }) => void)
      | undefined;

    function Harness() {
      const [entries, setEntries] = useState<AppServerThreadEntry[]>([]);

      return (
        <ThreadView
          activeTurnId="turn-1"
          activeTurnStartedAt={1_000}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{
            onAgentEvent: (callback) => {
              agentEventHandler = callback as typeof agentEventHandler;
              return () => undefined;
            },
          }}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          selectedThread={{
            id: "thread-live",
            title: "Live turn",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
          }}
          skills={[]}
          transcriptEntries={entries}
          clearPendingRequest={() => undefined}
          onLiveTranscriptEntry={(entry) => {
            onPublished(entry);
            setEntries((current) => [...current, entry]);
          }}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    try {
      render(<Harness />);

      await act(async () => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "mcpServer/startupStatus/updated",
            params: {
              name: "context7",
              status: "ready",
            },
          },
        });
      });

      await act(async () => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-live",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                completedAt: 2_000,
                output: [],
              },
            },
          },
        });
      });

      await waitFor(() => {
        expect(onPublished).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "live-mcp-protocol-status@turn-1",
            turn: expect.objectContaining({
              id: "turn-1",
              status: "completed",
            }),
          }),
        );
      });
      expect(
        consoleErrorSpy.mock.calls.some((call) =>
          call.some(
            (part) =>
              typeof part === "string" &&
              part.includes("Cannot update a component"),
          ),
        ),
      ).toBe(false);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("shows a content-filter block Codex reported as a reconnect", async () => {
    let agentEventHandler:
      | ((event: { backend: "codex"; notification: AppServerNotification }) => void)
      | undefined;

    function Harness() {
      const [entries, setEntries] = useState<AppServerThreadEntry[]>([]);
      return (
        <ThreadView
          activeTurnId="turn-1"
          activeTurnStartedAt={1_000}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{
            onAgentEvent: (callback) => {
              agentEventHandler = callback as typeof agentEventHandler;
              return () => undefined;
            },
          }}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          selectedThread={{
            id: "thread-live",
            title: "Live turn",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: { inInbox: false },
          }}
          skills={[]}
          transcriptEntries={entries}
          clearPendingRequest={() => undefined}
          onLiveTranscriptEntry={(entry) => {
            setEntries((current) => [...current.filter((item) => item.id !== entry.id), entry]);
          }}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    render(<Harness />);
    // The normalized retry, as Codex 0.163 sends it for a filtered response.
    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "error",
          params: {
            threadId: "thread-live",
            turnId: "turn-1",
            willRetry: true,
            error: {
              message: "Reconnecting... 1/5",
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
              additionalDetails:
                "stream disconnected before completion: Incomplete response returned, reason: content_filter",
              block: "contentFilter",
            },
          },
        },
      });
    });

    expect(await screen.findByText(/Blocked by content filter/)).toBeInTheDocument();
  });

  it.each([false, true])("gates setup-failure continuation on authoritative composer readiness (disabled=%s)", async (disabled) => {
    const startTurn = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-env-failure",
      turnId: "turn-1",
    }));
    const onActiveTurnIdChange = vi.fn();
    const onPendingStatusChange = vi.fn();

    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={disabled}
        desktopApi={{ startTurn }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          model: "gpt-5.5",
          reasoningEffort: "high",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          linkedDirectories: [
            {
              id: "/repo",
              kind: "worktree",
              label: "repo",
              path: "/repo",
              worktreePath: "/repo/.worktrees/thread-env-failure",
            },
          ],
          optimisticUserMessage: {
            text: "Fix the failed setup",
            imageParts: [{ type: "image", url: "data:image/png;base64,abc" }],
            createdAt: 1_000,
          },
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onActiveTurnIdChange={onActiveTurnIdChange}
        onLoadOlder={async () => undefined}
        onPendingStatusChange={onPendingStatusChange}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    if (disabled) {
      expect(screen.getByRole("button", { name: "Continue anyway" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
      expect(startTurn).not.toHaveBeenCalled();
      expect(onPendingStatusChange).not.toHaveBeenCalled();
      return;
    }
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-env-failure",
        input: [
          { type: "text", text: "Fix the failed setup" },
          { type: "image", url: "data:image/png;base64,abc" },
        ],
        executionMode: "full-access",
        model: "gpt-5.5",
        reasoningEffort: "high",
        serviceTier: undefined,
        fastMode: undefined,
      });
    });
    expect(onPendingStatusChange).toHaveBeenCalledWith("Thinking");
    expect(onActiveTurnIdChange).toHaveBeenCalledWith("turn-1");
  });

  it("hides the environment setup failure choice while the transcript is still loading", () => {
    // The zombie: `messageCount` is the loaded transcript's length, so it is
    // also 0 for a thread with weeks of history that has not hydrated yet.
    // Before this gate, opening such a thread raised the whole decision panel
    // for the entire hydration window, every time, forever.
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        loading={true}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(
      screen.queryByRole("button", { name: "Continue anyway" }),
    ).not.toBeInTheDocument();
  });

  it("hides the environment setup failure choice once the failure has been acknowledged", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
            // The durable half: a dismissal recorded in a previous run of the
            // app, which the in-memory dismissal set could never survive.
            setupFailureAcknowledgedAt: 1_000,
          },
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(
      screen.queryByRole("button", { name: "Continue anyway" }),
    ).not.toBeInTheDocument();
  });

  it.each([undefined, "other", "original"])("scopes retained environment action failures to selection %s", (environmentId) => {
    render(
      <ThreadView
        backends={[]}
        composerDisabled={false}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          id: `retained-failure-${environmentId ?? "none"}`,
          title: "Environment actions",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true },
          codexEnvironmentRuntime: {
            environmentId,
            environmentName: environmentId,
            executionTarget: "local",
            actionRuns: [{
              runId: `retained-failure-run-${environmentId ?? "none"}`,
              actionId: "dev", actionName: "Dev", command: "pnpm dev",
              environmentId: "original", environmentName: "Original",
              status: "failed", startedAt: Date.now(), exitedAt: Date.now(), exitCode: 1,
              output: "server failed",
            }],
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        addOptimisticUserMessage={() => "optimistic-1"}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    expect(screen.getAllByLabelText("Env action failed")
      .some((row) => row.textContent?.includes("server failed"))).toBe(true);
    if (environmentId === "original") {
      expect(screen.getByRole("button", { name: "Continue anyway" })).toBeInTheDocument();
    } else {
      expect(screen.queryByRole("button", { name: "Continue anyway" })).not.toBeInTheDocument();
    }
  });

  it.each(["owner-turn", undefined])("continues a remote environment launch without a viewer-local prompt (turn: %s)", async (turnId) => {
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({
      acknowledged: true,
      backend: "codex" as const,
      threadId: "thread-env-failure",
    }));

    const continueThreadEnvironmentStartup = vi.fn(async () => ({
      backend: "codex" as const, threadId: "thread-env-failure", turnId,
    }));
    const onActiveTurnIdChange = vi.fn();
    const onPendingStatusChange = vi.fn();
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ acknowledgeThreadEnvironmentFailure, continueThreadEnvironmentStartup }}
        onActiveTurnIdChange={onActiveTurnIdChange}
        onPendingStatusChange={onPendingStatusChange}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          federation: { ref: { backend: "codex", threadId: "thread-env-failure", target: { scope: "remote", instanceId: "windows-owner" } }, instanceLabel: "Windows" },
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // Another viewer does not have the creating window's optimistic prompt.
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));

    await waitFor(() => {
      expect(continueThreadEnvironmentStartup).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-env-failure",
        federationTarget: { scope: "remote", instanceId: "windows-owner" },
      });
      expect(onActiveTurnIdChange).toHaveBeenCalledWith(turnId);
      if (!turnId) expect(onPendingStatusChange).toHaveBeenLastCalledWith(undefined);
    });
    expect(acknowledgeThreadEnvironmentFailure).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Continue anyway" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the startup decision visible when the original request is unavailable", async () => {
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({
      acknowledged: true,
      backend: "codex" as const,
      threadId: "thread-env-failure",
    }));

    const continueThreadEnvironmentStartup = vi.fn(async () => {
      throw new Error("The original request is unavailable. Send your prompt again to start this thread.");
    });
    const onActiveTurnIdChange = vi.fn();
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ acknowledgeThreadEnvironmentFailure, continueThreadEnvironmentStartup }}
        onActiveTurnIdChange={onActiveTurnIdChange}
        loading={false}
        loadingMore={false}
        messageCount={0}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          federation: { ref: { backend: "codex", threadId: "thread-env-failure", target: { scope: "remote", instanceId: "windows-owner" } }, instanceLabel: "Windows" },
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // Another viewer does not have the creating window's optimistic prompt.
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));

    await screen.findByText("The original request is unavailable. Send your prompt again to start this thread.");
    expect(acknowledgeThreadEnvironmentFailure).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Continue anyway" })).toBeInTheDocument();
    expect(onActiveTurnIdChange).not.toHaveBeenCalledWith("owner-turn");
  });

  it("retires a stale environment failure once the thread's transcript has loaded", async () => {
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({
      acknowledged: true,
      backend: "codex" as const,
      threadId: "thread-env-failure",
    }));

    // The thread that failed setup before the acknowledgement existed: it has
    // real turns now, so the prompt is long moot — retire it durably rather
    // than flashing it during hydration on every future open.
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ acknowledgeThreadEnvironmentFailure }}
        loading={false}
        loadingMore={false}
        messageCount={4}
        selectedThread={{
          id: "thread-env-failure",
          title: "A thread that moved on",
          titleSource: "derived",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "updated-since-seen" },
        }}
        skills={[]}
        transcriptEntries={[
          { type: "message", id: "message-1", role: "user", text: "hi" },
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    await waitFor(() => {
      expect(acknowledgeThreadEnvironmentFailure).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-env-failure",
      });
    });
    expect(acknowledgeThreadEnvironmentFailure).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge failed setup from a failed history read's local message", () => {
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({
      acknowledged: true, backend: "codex" as const, threadId: "failed-setup",
    }));
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ acknowledgeThreadEnvironmentFailure }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        transcriptError="invalid paginated history lineage: missing source rollout"
        selectedThread={{
          id: "failed-setup",
          source: "codex",
          title: "Untitled thread",
          titleSource: "fallback",
          updatedAt: 1,
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "Fixture",
            executionTarget: "local",
            setupStatus: "failed",
          },
        }}
        skills={[]}
        transcriptEntries={[{ type: "message", id: "local-prompt", role: "user", text: "Unsent prompt" }]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    expect(acknowledgeThreadEnvironmentFailure).not.toHaveBeenCalled();
  });

  it("keeps Continue anyway available after a history error and retries the original input", async () => {
    const acknowledgeThreadEnvironmentFailure = vi.fn(async () => ({
      acknowledged: true, backend: "codex" as const, threadId: "failed-setup",
    }));
    const startTurn = vi.fn()
      .mockRejectedValueOnce(new Error("Thread could not be resumed"))
      .mockResolvedValueOnce({ backend: "codex", threadId: "failed-setup", turnId: "recovered-turn" });
    render(
      <ThreadView
        addOptimisticUserMessage={() => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{ acknowledgeThreadEnvironmentFailure, startTurn }}
        loading={false}
        loadingMore={false}
        messageCount={1}
        transcriptError="invalid paginated history lineage: missing source rollout"
        selectedThread={{
          id: "failed-setup",
          source: "codex",
          title: "Untitled thread",
          titleSource: "fallback",
          updatedAt: 1,
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
          optimisticUserMessage: {
            text: "Original unsent prompt",
            imageParts: [{ type: "image", url: "data:image/png;base64,fixture" }],
          },
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "Fixture",
            executionTarget: "local",
            setupStatus: "failed",
          },
        }}
        skills={[]}
        transcriptEntries={[{ type: "message", id: "local-prompt", role: "user", text: "Original unsent prompt" }]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    await screen.findByText("Thread could not be resumed");
    expect(acknowledgeThreadEnvironmentFailure).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => expect(acknowledgeThreadEnvironmentFailure).toHaveBeenCalledTimes(1));
    expect(startTurn).toHaveBeenNthCalledWith(2, expect.objectContaining({
      threadId: "failed-setup",
      input: [
        { type: "text", text: "Original unsent prompt" },
        { type: "image", url: "data:image/png;base64,fixture" },
      ],
    }));
    expect(screen.queryByRole("button", { name: "Continue anyway" })).not.toBeInTheDocument();
  });

  it("puts the new-thread setup failure decision in the composer band, visible while collapsed", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={0}
        pendingThreadStartFailure={{ message: "Setup exited 1", phase: "setup", worktreeCleanupAvailable: true }}
        selectedThread={{
          id: "thread-env-failure",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
            setupCommand: "nvm install\ncorepack enable\npnpm install",
            setupExitCode: 1,
            setupOutput: "nvm is not compatible with the npm config prefix",
          },
          linkedDirectories: [
            {
              id: "/repo",
              kind: "worktree",
              label: "repo",
              path: "/repo",
              worktreePath: "/repo/.worktrees/thread-env-failure",
            },
          ],
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
        }}
        skills={[]}
        transcriptEntries={[]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    // The decision is the operator's only way out of this state. It used to
    // be a panel above the transcript; it is now a row in the composer band,
    // which is height-capped and scrolls (see `composer-band-bounds.test.ts`),
    // and the buttons sit outside the disclosure so they show while the
    // output is collapsed.
    const row = screen.getByLabelText("Env setup failed");
    expect(row.closest(".composer__band")).not.toBeNull();
    expect(document.querySelector(".thread-view__primary > [aria-label='Env setup failed']")).toBeNull();
    expect(within(row).getByRole("button", { expanded: false })).toBeInTheDocument();
    expect(screen.queryByLabelText("Env setup output")).not.toBeInTheDocument();
    for (const name of ["Delete worktree and close", "Continue anyway"]) {
      expect(within(row).getByRole("button", { name })).toBeVisible();
    }
    expect(row).toHaveTextContent("The new worktree is ready, but its setup command failed.");

    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(screen.getByLabelText("Env setup output")).toHaveTextContent(
      "nvm is not compatible with the npm config prefix",
    );
    expect(within(row).getByText(/\$ nvm install/)).toHaveTextContent("pnpm install");
  });

  it("hides the environment setup failure choice after the thread has messages", () => {
    render(
      <ThreadView
        addOptimisticUserMessage={(_text) => "optimistic-1"}
        backends={[]}
        composerDisabled={false}
        desktopApi={{}}
        loading={false}
        loadingMore={false}
        messageCount={1}
        selectedThread={{
          id: "thread-env-failure",
          title: "A new problem I ran into really bit me last night",
          titleSource: "derived",
          source: "codex",
          executionMode: "full-access",
          updatedAt: Date.now(),
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "PwrAgent",
            executionTarget: "local",
            setupStatus: "failed",
          },
          linkedDirectories: [
            {
              id: "/repo",
              kind: "worktree",
              label: "repo",
              path: "/repo",
              worktreePath: "/repo/.worktrees/thread-env-failure",
            },
          ],
          inbox: {
            inInbox: true,
            reason: "updated-since-seen",
          },
        }}
        skills={[]}
        transcriptEntries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "What is the CWD?",
          },
        ]}
        clearPendingRequest={() => undefined}
        onLoadOlder={async () => undefined}
        removeOptimisticMessage={(_id) => undefined}
      />
    );

    expect(
      screen.queryByRole("button", { name: "Continue anyway" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Environment setup failed"),
    ).not.toBeInTheDocument();
  });

  it("keeps the edited-files entry visible exactly once after turn/completed (no duplicate-row regression — issue #495)", async () => {
    // Reproduces the duplicate-row bug from issue #495: prior to the
    // fix, `turn/completed` deferred the pending entry into
    // optimisticEntries (and thus the transcript) AND left it as the
    // pending entry — two rows for the same diff. After the fix, the
    // rail owns the pending entry, the transcript owns the deferred
    // entry, and there is exactly one rendering at any given time.
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const liveDiff = [
      "diff --git a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "@@ -113,2 +113,1 @@",
      "-<<<<<<< HEAD",
      "-function appendMessageEntries(",
      "+function messageMatchesOptimisticEntry(",
    ].join("\n");

    function Harness() {
      // Mirrors the real upstream lifecycle: the hook clears
      // `activeTurnId` on `turn/completed` so the rail flips from
      // live → pinned. The Harness simulates that here.
      const [activeTurnId, setActiveTurnId] = useState<string | undefined>("turn-1");
      const [entries, setEntries] = useState<AppServerThreadEntry[]>([]);
      return (
        <ThreadView
          activeTurnId={activeTurnId}
          activeTurnStartedAt={1_000}
          addOptimisticUserMessage={(_text) => "optimistic-1"}
          backends={[]}
          composerDisabled={false}
          desktopApi={{
            onAgentEvent: (callback) => {
              const wrapped: typeof callback = (event) => {
                callback(event);
                if (event.notification.method === "turn/completed") {
                  setActiveTurnId(undefined);
                }
              };
              agentEventHandler = wrapped as typeof agentEventHandler;
              return () => undefined;
            },
          }}
          loading={false}
          loadingMore={false}
          messageCount={entries.length}
          selectedThread={{
            id: "thread-dupe",
            title: "Dupe-fix regression",
            titleSource: "explicit",
            source: "codex",
            updatedAt: Date.now(),
            linkedDirectories: [],
            inbox: { inInbox: false },
          }}
          skills={[]}
          transcriptEntries={entries}
          clearPendingRequest={() => undefined}
          onLiveTranscriptEntry={(entry) => {
            setEntries((current) => [...current, entry]);
          }}
          onLoadOlder={async () => undefined}
          removeOptimisticMessage={(_id) => undefined}
        />
      );
    }

    try {
      render(<Harness />);

      // During the active turn, the rail (h3 heading) is the single
      // display surface for the cumulative diff.
      await act(async () => {
        agentEventHandler?.(
          buildRendererLiveDiffEvent({
            additions: 1,
            diff: liveDiff,
            path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
            removals: 2,
            threadId: "thread-dupe",
            turnId: "turn-1",
          }),
        );
      });
      // Rail title carries the summary (the section h3 was merged into
      // the rail title in the #495 follow-up).
      expect(
        screen.getAllByRole("complementary", { name: /Edited 1 file/ }),
      ).toHaveLength(1);

      // turn/completed → pending cleared, snapshot keeps the rail
      // showing, deferred entry settles into the transcript via
      // optimisticEntries. The rail's `complementary` landmark stays
      // exactly one; the transcript may render zero or one
      // TranscriptActivity toggle button as the persisted record.
      await act(async () => {
        agentEventHandler?.({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-dupe",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                completedAt: 2_000,
                output: [],
              },
            },
          },
        });
      });
      // Wait for the deferred microtask + state flushes to settle.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Rail stays (pinned snapshot). The transcript also receives the
      // deferred entry, which renders TranscriptActivity's toggle
      // button — separate display surface. Two displays of the same
      // conceptual entry across rail + transcript is the
      // user-approved post-#495 model; what we strictly forbid is
      // *duplication within a single surface*. Scope the transcript
      // check inside its region so the rail's own collapse button
      // (now also labeled with the summary) isn't counted.
      expect(
        screen.getAllByRole("complementary", { name: /Edited 1 file/ }),
      ).toHaveLength(1);
      const transcriptRegion = screen.getByRole("region", { name: "Transcript" });
      expect(
        within(transcriptRegion)
          .queryAllByRole("button", { name: /^Edited 1 file/i })
          .length,
      ).toBeLessThanOrEqual(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("keeps the prior turn's uncommitted edits in the rail when a new turn starts", async () => {
    let agentEventHandler: ((event: AgentEvent) => void) | undefined;
    const liveDiff = [
      "diff --git a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
      "@@ -1,1 +1,2 @@",
      " existing line",
      "+added by turn 1",
    ].join("\n");

    function Harness() {
      const [activeTurnId, setActiveTurnId] = useState<string | undefined>("turn-1");
      const [entries, setEntries] = useState<AppServerThreadEntry[]>([]);
      return (
        <>
          <button type="button" onClick={() => setActiveTurnId("turn-2")}>
            Start turn 2
          </button>
          <ThreadView
            activeTurnId={activeTurnId}
            activeTurnStartedAt={1_000}
            addOptimisticUserMessage={(_text) => "optimistic-1"}
            backends={[]}
            composerDisabled={false}
            desktopApi={{
              onAgentEvent: (callback) => {
                const wrapped: typeof callback = (event) => {
                  callback(event);
                  if (event.notification.method === "turn/completed") {
                    setActiveTurnId(undefined);
                  }
                };
                agentEventHandler = wrapped as typeof agentEventHandler;
                return () => undefined;
              },
            }}
            loading={false}
            loadingMore={false}
            messageCount={entries.length}
            selectedThread={{
              id: "thread-pin",
              title: "Pin lifecycle",
              titleSource: "explicit",
              source: "codex",
              updatedAt: Date.now(),
              linkedDirectories: [],
              inbox: { inInbox: false },
            }}
            skills={[]}
            transcriptEntries={entries}
            clearPendingRequest={() => undefined}
            onLiveTranscriptEntry={(entry) => {
              setEntries((current) => [...current, entry]);
            }}
            onLoadOlder={async () => undefined}
            removeOptimisticMessage={(_id) => undefined}
          />
        </>
      );
    }

    render(<Harness />);

    await act(async () => {
      agentEventHandler?.(
        buildRendererLiveDiffEvent({
          additions: 1,
          diff: liveDiff,
          path: "apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
          removals: 0,
          threadId: "thread-pin",
          turnId: "turn-1",
        }),
      );
    });
    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-pin",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              completedAt: 2_000,
              output: [],
            },
          },
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Rail shows the pinned snapshot from turn 1.
    expect(
      screen.getByRole("complementary", { name: /\(last turn\)/i }),
    ).toBeInTheDocument();

    // Simulate the next turn starting.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start turn 2" }));
    });

    // Turn 1's edits were not committed, so they stay in the rail when
    // turn 2 starts — edits accumulate across turns until a successful
    // `git commit` lands (the turn AFTER the commit clears them; see
    // edited-file-groups.test.ts for the commit-boundary cases). The
    // "(last turn)" pinned suffix drops because a turn is active again.
    expect(
      screen.getByRole("complementary", { name: /Edited 1 file/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: /\(last turn\)/i }),
    ).not.toBeInTheDocument();
  });

  it.each(["failed", "cancelled"] as const)(
    "retains a %s turn's edits with terminal turn metadata",
    async (status) => {
      let agentEventHandler: ((event: AgentEvent) => void) | undefined;
      const onPublished = vi.fn();
      const threadId = `thread-${status}`;
      const liveDiff = [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1,1 +1,2 @@",
        " existing line",
        "+added before the failure",
      ].join("\n");

      function Harness() {
        const [entries, setEntries] = useState<AppServerThreadEntry[]>([]);
        return (
          <ThreadView
            activeTurnId="turn-1"
            activeTurnStartedAt={1_000}
            addOptimisticUserMessage={(_text) => "optimistic-1"}
            backends={[]}
            composerDisabled={false}
            desktopApi={{
              onAgentEvent: (callback) => {
                agentEventHandler = callback as typeof agentEventHandler;
                return () => undefined;
              },
            }}
            loading={false}
            loadingMore={false}
            messageCount={entries.length}
            selectedThread={{
              id: threadId,
              title: "Terminal turn lifecycle",
              titleSource: "explicit",
              source: "codex",
              updatedAt: Date.now(),
              linkedDirectories: [],
              inbox: { inInbox: false },
            }}
            skills={[]}
            transcriptEntries={entries}
            clearPendingRequest={() => undefined}
            onLiveTranscriptEntry={(entry) => {
              onPublished(entry);
              setEntries((current) => [...current, entry]);
            }}
            onLoadOlder={async () => undefined}
            removeOptimisticMessage={(_id) => undefined}
          />
        );
      }

      render(<Harness />);

      await act(async () => {
        agentEventHandler?.(
          buildRendererLiveDiffEvent({
            additions: 1,
            diff: liveDiff,
            path: "src/example.ts",
            removals: 0,
            threadId,
            turnId: "turn-1",
          }),
        );
      });
      await act(async () => {
        const notification: AppServerNotification = status === "failed"
          ? {
              method: "turn/failed",
              params: {
                threadId,
                turnId: "turn-1",
                turn: {
                  id: "turn-1",
                  status,
                  error: { message: "boom" },
                },
              },
            }
          : {
              method: "turn/cancelled",
              params: {
                threadId,
                turnId: "turn-1",
                turn: {
                  id: "turn-1",
                  status,
                },
              },
            };
        agentEventHandler?.({
          backend: "codex",
          notification,
        });
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // A terminal turn's edit is deferred into the transcript with terminal
      // metadata so paged-history projection can keep it beside that turn.
      expect(onPublished).toHaveBeenCalledWith(
        expect.objectContaining({
          turn: expect.objectContaining({ id: "turn-1", status }),
        }),
      );
      expect(
        screen.getByRole("complementary", { name: /Edited 1 file/ }),
      ).toBeInTheDocument();
    },
  );
});
