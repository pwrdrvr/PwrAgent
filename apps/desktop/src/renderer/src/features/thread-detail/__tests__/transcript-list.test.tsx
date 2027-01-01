import "@testing-library/jest-dom/vitest";
import { buildThreadPricingDisplay } from "@pwragent/shared/thread-pricing-display";
import { parseCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { withRendererSequence } from "../live-transcript-activity";
import { buildPreviewSnapshot } from "../../resources/preview/resource-checkouts-preview";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useTranscriptWindow } from "../useTranscriptWindow";
import { TranscriptList } from "../TranscriptList";

const compactMarkdownTable = `| Key | Value |
|---|---|
| Mode | Shadow |
| Owner | Billing |`;

const wideMarkdownTable = `| # | Sev | File | Issue | Fix |
|---:|:---:|---|---|---|
| 1 | P1 | [InvoiceDispatcher.scala (line 48)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:48) | A retry-suppressed invoice falls through to the standard path because fallback only checks \`queuedInvoices.isEmpty\`. | Distinguish terminal states like \`Retry suppressed\`; only fallback on intentional misses. |`;

const oversizedMarkdownTable = `| Metric | North America | Europe | Asia Pacific | South America | Middle East | Reliability Notes |
|---|---|---|---|---|---|---|
| Request fingerprint | \`north-america-invoice-pacing-window-retry-suppressed-001\` | \`europe-invoice-pacing-window-retry-suppressed-002\` | \`asia-pacific-invoice-pacing-window-retry-suppressed-003\` | \`south-america-invoice-pacing-window-retry-suppressed-004\` | \`middle-east-invoice-pacing-window-retry-suppressed-005\` | Keep the table horizontally scrollable rather than compressing prose or token cells into unreadable slivers. |`;

describe("TranscriptList", () => {
  let scrollHeight = 480;
  let clientHeight = 240;
  let clientWidth = 320;
  let offsetWidth = 336;
  let scrollToMock: ReturnType<typeof vi.fn>;
  let createObjectURLMock: ReturnType<typeof vi.fn>;
  let revokeObjectURLMock: ReturnType<typeof vi.fn>;

  function scrollAwayWithScrollbar(element: HTMLElement, scrollTop: number) {
    fireEvent.pointerDown(element, {
      clientX: clientWidth + 8,
      clientY: 24,
    });
    element.scrollTop = scrollTop;
    fireEvent.scroll(element);
  }

  function mockMessageBox(list: HTMLElement, id: string, top: () => number) {
    const box = list.querySelector(`[data-entry-id="${id}"]`)!.firstElementChild!;
    vi.spyOn(box, "getBoundingClientRect")
      .mockImplementation(() => new DOMRect(0, top() - list.scrollTop, 160, 60));
  }

  beforeEach(() => {
    scrollHeight = 480;
    clientHeight = 240;
    clientWidth = 320;
    offsetWidth = 336;
    scrollToMock = vi.fn(function scrollTo(
      this: HTMLElement,
      options?: number | ScrollToOptions,
      y?: number
    ) {
      if (typeof options === "number") {
        this.scrollTop = y ?? 0;
        return;
      }

      this.scrollTop = options?.top ?? 0;
    });

    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return scrollHeight;
      }
    });

    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return clientHeight;
      }
    });

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        return clientWidth;
      }
    });

    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return offsetWidth;
      }
    });

    Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
      configurable: true,
      value() {
        return {
          bottom: clientHeight,
          height: clientHeight,
          left: 0,
          right: offsetWidth,
          top: 0,
          width: offsetWidth,
          x: 0,
          y: 0,
          toJSON: () => undefined,
        };
      }
    });

    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollToMock
    });

    createObjectURLMock = vi.fn(() => "blob:transcript-image");
    revokeObjectURLMock = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURLMock
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURLMock
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("opens the Antigravity edit group and shows each patch in the transcript", () => {
    const entries: AppServerThreadActivityEntry[] = ["draft", "final"].map((text, index) => ({
      type: "activity",
      id: `edit-${index}`,
      summary: "Edited rules.md",
      status: "completed",
      turn: { id: "turn-edits", status: "in_progress" },
      details: [{
        id: `edit-${index}:detail`,
        kind: "write",
        label: "Edited rules.md",
        path: "/work/rules.md",
        fileDiff: {
          kind: "update", additions: 1, removals: 1,
          diff: `--- a/rules.md\n+++ b/rules.md\n@@ -1,1 +1,1 @@\n-old rule\n+${text} rule`,
        },
      }],
    }));

    render(
      <TranscriptList
        entries={entries}
        parentThreadBackend="acp:antigravity"
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edited 1 file · 2 edits" }));
    const patchToggles = screen.getAllByRole("button", { name: "Edited /work/rules.md" });
    expect(patchToggles).toHaveLength(2);
    fireEvent.click(patchToggles[0]!);
    fireEvent.click(patchToggles[1]!);
    expect(
      screen.getByText(
        (_, element) => element?.tagName === "CODE" && /draft rule/.test(element.textContent ?? ""),
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, element) => element?.tagName === "CODE" && /final rule/.test(element.textContent ?? ""),
      ),
    ).toBeInTheDocument();
  });

  it("does not offer an edit expansion that only repeats its heading", () => {
    const { container } = render(
      <TranscriptList
        entries={[{
          type: "activity", id: "edit-without-patch", summary: "Edited rules.md",
          status: "completed",
          details: [{
            id: "edit-without-patch:detail", kind: "write",
            label: "Edited rules.md", path: "/work/rules.md",
          }],
        }]}
        parentThreadBackend="acp:antigravity"
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );
    expect(container.querySelector(".transcript-activity__label")).toHaveTextContent(
      "Edited /work/rules.md",
    );
    expect(screen.queryByRole("button", { name: "Edited /work/rules.md" })).not.toBeInTheDocument();
  });

  it.each([false, true])("keeps the owner diagnostic off screen and offers Retry with cached rows %s", async (hasHistory) => {
    const diagnostic = "Error invoking remote method 'app-server:read-thread': Error: PWF3 request failed (772)";
    const copyText = vi.fn(async () => undefined);
    const retry = vi.fn(async () => undefined);
    const loadOlder = vi.fn(async () => undefined);
    const reload = vi.fn(async () => undefined);
    const { container } = render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={hasHistory ? [{ type: "message", id: "saved", role: "user", text: "Saved message" }] : []}
        error={{ diagnostic, message: "The owner is busy.", retry }}
        loading={false}
        loadingMore={false}
        pagination={{ supportsPagination: true, hasPreviousPage: true, previousCursor: "previous" }}
        onLoadOlder={loadOlder}
        onRetryLoad={reload}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("The owner is busy.");
    expect(container.textContent).not.toMatch(/PWF3|772|read-thread/);
    if (hasHistory) expect(screen.getByText("Saved message")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy error" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(diagnostic));
    const button = screen.getByRole("button", { name: "Retry" });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
    expect(loadOlder).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("leaves unrelated navigation errors alone", () => {
    render(
      <TranscriptList
        entries={[]} error="Queue unavailable" loading={false} loadingMore={false}
        onLoadOlder={async () => undefined} onRetryLoad={vi.fn()}
      />,
    );
    expect(screen.getByText("Queue unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it.each([false, true])("copies the full error with history present: %s", async (hasHistory) => {
    const error = "Error invoking remote method 'app-server:read-thread':\ninvalid paginated history lineage for fixture-thread: missing source rollout";
    const copyText = vi.fn(async () => undefined);
    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={hasHistory ? [{ type: "message", id: "fixture-message", role: "user", text: "Fixture message" }] : []}
        error={error}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    const button = screen.getByRole("button", { name: "Copy error" });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(error);
      expect(screen.getByRole("button", { name: "Copied error" })).toHaveAttribute("data-copied", "true");
    });
  });

  it("renders messaging binding transitions without transcript history", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        messagingBindingTransitions={[
          {
            id: "bind-1",
            action: "bound",
            bindingId: "binding-1",
            platform: "telegram",
            conversationKind: "topic",
            conversationTitle: "PwrDrvr/Topic",
            parentTitle: "PwrDrvr",
            occurredAt: 1_000,
          },
        ]}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.queryByText("No thread history yet.")).not.toBeInTheDocument();
    expect(
      screen.getByText("Channel bound: Telegram - PwrDrvr / PwrDrvr/Topic")
    ).toBeInTheDocument();
  });

  it("keeps a turn total below its final message in a channel-bound thread", () => {
    // Codex stamps the final message with its second-truncated completion
    // time, or a live read carries the receipt time forward, while the
    // renderer stamps the turn total when it mints it. The final message can
    // therefore read as later than the total that follows it. A Telegram
    // binding adds a synthetic row, which once re-sorted the whole transcript
    // by those timestamps and moved the total above the reply.
    const turn = { id: "turn-1", status: "completed" as const };
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "from-thread",
            role: "user",
            text: "Handled stale train PR dependency wake.",
            createdAt: 2_000_000,
            turn,
          },
          {
            type: "message",
            id: "acknowledged",
            role: "assistant",
            phase: "final",
            text: "Acknowledged: PR65 is reported merged.",
            createdAt: 2_005_400,
            turn,
          },
          {
            type: "activity",
            id: "live-turn-usage-turn-1",
            summary: "Turn usage: 94,799 uncached in · 0 cached · 149 out",
            status: "completed",
            details: [],
            createdAt: 2_005_000,
            turn,
          },
        ]}
        loading={false}
        loadingMore={false}
        messagingBindingTransitions={[
          {
            id: "bind-1",
            action: "bound",
            bindingId: "binding-1",
            platform: "telegram",
            conversationKind: "topic",
            conversationTitle: "PwrDrvr/Topic",
            parentTitle: "PwrDrvr",
            occurredAt: 1_000,
          },
        ]}
        onLoadOlder={async () => undefined}
      />
    );

    const text = container.textContent ?? "";
    const reply = text.indexOf("Acknowledged: PR65 is reported merged.");
    const usage = text.indexOf("Turn usage: 94,799 uncached in");
    expect(reply).toBeGreaterThan(-1);
    expect(usage).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(usage);
  });

  describe("turn usage placement", () => {
    // Real clocks: the user message carries the turn start, commentary and
    // tool rows no time, the final reply the second-truncated completion, and
    // the turn total and late live rows the millisecond the renderer saw them.
    const turn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_792_852_051_000,
      completedAt: 1_792_852_200_000,
      durationMs: 149_000,
    };
    const completedTurnEntries: AppServerThreadEntry[] = [
      { type: "message", id: "from-thread", role: "user", text: "Handled stale train PR dependency wake.", createdAt: turn.startedAt, turn },
      { type: "message", id: "commentary", role: "assistant", phase: "commentary", text: "Checking the merge train.", turn },
      { type: "activity", id: "activity-exec-1", summary: "Ran 3 commands", status: "completed", details: [], turn },
      { type: "activity", id: "activity-exec-2", summary: "Ran 2 commands", status: "completed", details: [], turn },
      { type: "message", id: "acknowledged", role: "assistant", phase: "final", text: "Acknowledged: PR65 is reported merged.", createdAt: turn.completedAt, turn },
      // Minted when usage arrived, before Codex wrote the final reply.
      { type: "activity", id: "live-turn-usage-turn-1", summary: "Turn usage: 94,799 uncached in · 0 cached · 149 out", status: "completed", details: [], createdAt: turn.completedAt - 600, turn },
    ];
    // A late live row of the same turn, received after its completion.
    const lateLiveRow: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-protocol-1",
      summary: "MCP server pwragent ready",
      status: "completed",
      details: [],
      createdAt: turn.completedAt + 400,
      turn,
    };
    const telegramBinding = {
      id: "bind-1",
      action: "bound" as const,
      bindingId: "binding-1",
      platform: "telegram" as const,
      conversationKind: "topic" as const,
      conversationTitle: "PwrDrvr/Topic",
      parentTitle: "PwrDrvr",
      occurredAt: turn.completedAt + 100,
    };

    it("keeps the total last in its turn with a channel transition and a late live row", () => {
      // Both work groups expanded, so every row of the turn renders inline.
      const { container } = render(
        <TranscriptList
          entries={completedTurnEntries}
          expandedWorkPhaseGroupIds={[
            "work:turn-1:commentary:complete",
            "work:turn-1:live-protocol-1:complete",
          ]}
          loading={false}
          loadingMore={false}
          messagingBindingTransitions={[telegramBinding]}
          pendingProtocolActivityEntries={[lateLiveRow]}
          onLoadOlder={async () => undefined}
        />
      );

      const text = container.textContent ?? "";
      const reply = text.indexOf("Acknowledged: PR65 is reported merged.");
      const late = text.indexOf("MCP server pwragent ready");
      const usage = text.indexOf("Turn usage: 94,799 uncached in");
      expect(reply).toBeGreaterThan(-1);
      expect(late).toBeGreaterThan(-1);
      expect(usage).toBeGreaterThan(reply);
      expect(usage).toBeGreaterThan(late);
      expect(text.indexOf("Turn usage:", usage + 1)).toBe(-1);
    });

    it("keeps a late work row in the turn's work group, above the answer and the total", () => {
      const { container } = render(
        <TranscriptList
          entries={completedTurnEntries}
          loading={false}
          loadingMore={false}
          pendingActivityEntry={{ ...lateLiveRow, id: "live-tools-1", summary: "Ran 1 command" }}
          onLoadOlder={async () => undefined}
        />
      );

      // The late row is the turn's work: it joins the work group above the
      // answer. Below the answer it would make the answer read as interim and
      // fold it into the group.
      const group = screen.getByRole("button", { name: /Worked for 2m 29s · 3 tool updates/ });
      expect(group).toBeInTheDocument();
      const text = container.textContent ?? "";
      const worked = text.indexOf("Worked for 2m 29s");
      const reply = text.indexOf("Acknowledged: PR65 is reported merged.");
      const usage = text.indexOf("Turn usage: 94,799 uncached in");
      expect(reply).toBeGreaterThan(worked);
      expect(usage).toBeGreaterThan(reply);
      expect(text.indexOf("More work")).toBe(-1);
    });

    it("keeps a sequenced late work row above the answer when a later-sequenced diff follows it", () => {
      // The Edited Files row stays below the answer; the work row must not
      // land between them just because the renderer saw it before the diff.
      const editedFiles = withRendererSequence<AppServerThreadActivityEntry>({
        type: "activity",
        id: "live-file-change-1",
        summary: "Changed 1 file",
        status: "completed",
        details: [{
          id: "diff-1",
          kind: "write",
          label: "src/a.ts",
          fileDiff: { kind: "update", diff: "+a", additions: 1, removals: 0 },
        }],
        createdAt: turn.completedAt + 500,
        turn,
      }, 9);
      const { container } = render(
        <TranscriptList
          entries={[...completedTurnEntries.slice(0, 5), editedFiles]}
          loading={false}
          loadingMore={false}
          pendingActivityEntry={withRendererSequence(
            { ...lateLiveRow, id: "live-tools-1", summary: "Ran 1 command" },
            5,
          )}
          onLoadOlder={async () => undefined}
        />
      );

      const text = container.textContent ?? "";
      const reply = text.indexOf("Acknowledged: PR65 is reported merged.");
      expect(reply).toBeGreaterThan(text.indexOf("Worked for 2m 29s"));
    });

    it("keeps work the renderer saw after an agent's reply below that reply", () => {
      // A finished turn: only the observed order keeps the row below. The
      // reply is tagged final, so it stays the answer and the late row folds
      // into its own group after it.
      const reply = withRendererSequence(completedTurnEntries[4]!, 4);
      const { container } = render(
        <TranscriptList
          entries={[...completedTurnEntries.slice(0, 4), reply]}
          expandedWorkPhaseGroupIds={[
            "work:turn-1:commentary:complete",
            "work:turn-1:live-tools-1:complete",
          ]}
          loading={false}
          loadingMore={false}
          pendingActivityEntry={withRendererSequence(
            { ...lateLiveRow, id: "live-tools-1", summary: "Ran 1 command" },
            5,
          )}
          onLoadOlder={async () => undefined}
        />
      );

      const text = container.textContent ?? "";
      expect(text.indexOf("Ran 1 command")).toBeGreaterThan(
        text.indexOf("Acknowledged: PR65 is reported merged."),
      );
    });
  });

  it("attributes an injected Agent message and links its source thread", () => {
    const onShowThread = vi.fn();
    const sourceThread = {
      id: "source-thread",
      title: "Branch picker error handling",
      titleSource: "derived",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: true, unread: false },
    } as NavigationThreadSummary;

    const { container } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[sourceThread]}>
        <TranscriptList
          entries={[
            {
              type: "message",
              id: "message-injected",
              role: "user",
              text: "Please take this through publication now.",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  threadId: "source-thread",
                },
              },
            },
          ]}
          loading={false}
          loadingMore={false}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>,
    );

    expect(screen.getByText("From thread")).toBeInTheDocument();
    expect(screen.queryByText("User")).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-message--injected")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open thread Branch picker error handling",
      }),
    );
    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "source-thread",
    });
  });

  it("links an unmounted remote Agent source thread by hydrated provenance", () => {
    const onShowThread = vi.fn();

    render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <TranscriptList
          entries={[
            {
              type: "message",
              id: "remote-message-injected",
              role: "user",
              text: "Please report the remote audit findings.",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "pwr_remote",
                  threadId: "remote-source-thread",
                  title: "Remote pagination audit",
                },
              },
            },
          ]}
          loading={false}
          loadingMore={false}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open thread Remote pagination audit",
      }),
    );
    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "pwr_remote",
      threadId: "remote-source-thread",
    });
  });

  describe("to-do dispatched prompts", () => {
    const raisingThread = {
      id: "source-thread",
      title: "Branch picker error handling",
      titleSource: "derived",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: true, unread: false },
    } as NavigationThreadSummary;

    const renderTodoMessage = (
      origin: AppServerThreadMessageOrigin,
      threads: NavigationThreadSummary[] = [raisingThread],
    ) => {
      const onShowThread = vi.fn();
      const view = render(
        <ThreadLinkProvider onShowThread={onShowThread} threads={threads}>
          <TranscriptList
            entries={[
              {
                type: "message",
                id: "message-todo",
                role: "user",
                text: "Stabilize the sync test before the release branch.",
                origin,
              },
            ]}
            loading={false}
            loadingMore={false}
            onLoadOlder={async () => undefined}
          />
        </ThreadLinkProvider>,
      );
      return { ...view, onShowThread };
    };

    it("says a to-do from the raising thread sent it and links that thread", () => {
      const { container, onShowThread } = renderTodoMessage({
        kind: "agent",
        sourceThread: { backend: "codex", threadId: "source-thread" },
        threadTodo: { id: "todo-1", title: "Fix flaky sync test" },
      });

      const role = screen.getByText("To-do from");
      expect(screen.queryByText("From thread")).not.toBeInTheDocument();
      expect(screen.queryByText("User")).not.toBeInTheDocument();
      expect(container.querySelector(".transcript-message--injected")).toBeInTheDocument();
      expect(role).toHaveAttribute("data-tooltip", "Sent from the to-do “Fix flaky sync test”.");
      expect(role).toHaveClass("tooltip-target");
      // The card is resolved by now: nothing links or expands it.
      expect(container.querySelector("[aria-expanded]")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Open thread Branch picker error handling" }));
      expect(onShowThread).toHaveBeenCalledWith({ backend: "codex", threadId: "source-thread" });
    });

    it("adds no tooltip for a card without a title", () => {
      renderTodoMessage({
        kind: "agent",
        sourceThread: { backend: "codex", threadId: "source-thread" },
        threadTodo: { id: "todo-1" },
      });

      expect(screen.getByText("To-do from")).not.toHaveAttribute("data-tooltip");
    });

    it("says only To-do when no raising thread can be shown", () => {
      // No thread links and no source title: nothing can follow "from".
      render(
        <TranscriptList
          entries={[
            {
              type: "message",
              id: "message-todo",
              role: "user",
              text: "Stabilize the sync test before the release branch.",
              origin: {
                kind: "agent",
                sourceThread: { backend: "codex", threadId: "unknown-thread" },
                threadTodo: { id: "todo-1", title: "Fix flaky sync test" },
              },
            },
          ]}
          loading={false}
          loadingMore={false}
          onLoadOlder={async () => undefined}
        />,
      );

      expect(screen.getByText("To-do")).toBeInTheDocument();
      expect(screen.queryByText("To-do from")).not.toBeInTheDocument();
    });

    it("names a remote raising thread's instance", () => {
      renderTodoMessage({
        kind: "agent",
        sourceThread: {
          backend: "codex",
          instanceId: "pwr_remote",
          instanceLabel: "Studio Mac",
          threadId: "remote-source-thread",
          title: "Remote pagination audit",
        },
        threadTodo: { id: "todo-1", title: "Fix flaky sync test" },
      }, []);

      expect(screen.getByText("To-do from")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open thread Remote pagination audit" })).toBeInTheDocument();
      expect(screen.getByLabelText("Runs on Studio Mac")).toBeInTheDocument();
    });

    it("reads a malformed marker as an ordinary thread message", () => {
      renderTodoMessage({
        kind: "agent",
        sourceThread: { backend: "codex", threadId: "source-thread" },
        threadTodo: { id: 7 } as never,
      });

      expect(screen.getByText("From thread")).toBeInTheDocument();
      expect(screen.queryByText("To-do from")).not.toBeInTheDocument();
    });
  });

  it("qualifies links in every markdown-bearing remote transcript entry", () => {
    const onShowThread = vi.fn();
    render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <TranscriptList
          entries={[
            {
              type: "activity",
              id: "activity-link",
              summary: "Activity reference",
              details: [{
                id: "activity-detail",
                kind: "command",
                label: "Activity child",
                markdown:
                  "[Activity child](pwragent://thread/activity-child?backend=codex)",
              }],
              turn: { id: "remote-turn", status: "completed" },
            },
            {
              type: "plan",
              id: "plan-link",
              markdown: "[Plan child](pwragent://thread/plan-child?backend=codex)",
              steps: [],
              turn: { id: "remote-turn", status: "completed" },
            },
            {
              type: "review",
              id: "review-link",
              review: "[Review child](pwragent://thread/review-child?backend=codex)",
            },
          ]}
          loading={false}
          loadingMore={false}
          threadLinkSource={{ backend: "codex", instanceId: "pwr_remote" }}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous work" }));
    fireEvent.click(screen.getByRole("button", { name: "Activity reference" }));
    for (const title of ["Activity child", "Plan child", "Review child"]) {
      fireEvent.click(screen.getByRole("button", { name: `Open thread ${title}` }));
    }

    expect(onShowThread).toHaveBeenNthCalledWith(1, {
      backend: "codex",
      instanceId: "pwr_remote",
      threadId: "activity-child",
    });
    expect(onShowThread).toHaveBeenNthCalledWith(2, {
      backend: "codex",
      instanceId: "pwr_remote",
      threadId: "plan-child",
    });
    expect(onShowThread).toHaveBeenNthCalledWith(3, {
      backend: "codex",
      instanceId: "pwr_remote",
      threadId: "review-child",
    });
  });

  it("reads tracking only for the owner's review result while a local submission header is still visible", async () => {
    const owner = { scope: "remote" as const, instanceId: "peer" };
    const prompt = "Review https://github.com/example/atlas/pull/1";
    const listThreadReviews = vi.fn(async (request: { federationTarget?: { instanceId: string } }) => {
      if (request.federationTarget?.instanceId !== owner.instanceId) {
        throw new Error("This viewer is disconnected.");
      }
      return { reviews: [] };
    });
    vi.stubGlobal("pwragent", { listThreadReviews });
    onTestFinished(() => { vi.unstubAllGlobals(); });

    const header = { type: "review" as const, id: "optimistic-review-1", review: prompt, displayText: prompt };
    const pinnedPrompt = `${prompt} at 0123456789`;
    const started = {
      ...header, id: "managed-review:turn:started",
      review: pinnedPrompt, displayText: pinnedPrompt,
      turn: { id: "turn", status: "in_progress" as const },
    };
    const renderEntries = (entries: AppServerThreadEntry[]) => (
      <ThreadLinkProvider localInstanceId="viewer" onShowThread={vi.fn()} threads={[]}>
        <TranscriptList
          entries={entries}
          loading={false}
          loadingMore={false}
          parentThreadId="thread"
          parentThreadBackend="acp:antigravity"
          threadLinkSource={{ backend: "acp:antigravity", instanceId: owner.instanceId }}
          fileViewerContext={{ key: "thread", title: "Thread", federationTarget: owner }}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>
    );

    const view = render(renderEntries([header, started]));
    await act(async () => {});
    // Only a result can have a tracking record. The author of the
    // optimistic header is the viewer, even though the peer owns the thread.
    expect(listThreadReviews).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    view.rerender(renderEntries([header, {
      type: "review", id: "managed-review:turn:completed", review: "The patch is ready.",
      turn: { id: "turn", status: "completed" },
    }]));
    await waitFor(() => expect(listThreadReviews).toHaveBeenCalledExactlyOnceWith({
      backend: "acp:antigravity", threadId: "thread", status: "all", federationTarget: owner,
    }));
  });

  it("reads and disarms a locally authored launchpad review on the mounted thread's owner", async () => {
    const owner = { scope: "remote" as const, instanceId: "peer" };
    const readReviewAutoFix = vi.fn(async () => ({ status: { armedTurnIds: ["turn"], runs: {} } }));
    const disarmReviewAutoFix = vi.fn(async () => ({ disarmed: true, status: { armedTurnIds: [], runs: {} } }));
    vi.stubGlobal("pwragent", { readReviewAutoFix, disarmReviewAutoFix });
    onTestFinished(() => { vi.unstubAllGlobals(); });

    render(
      <ThreadLinkProvider localInstanceId="viewer" onShowThread={vi.fn()} threads={[]}>
        <TranscriptList
          entries={[{
            type: "review", id: "optimistic-launchpad-review-thread",
            review: "Review current changes", displayText: "Review current changes",
            turn: { id: "turn", status: "in_progress" },
          }]}
          loading={false}
          loadingMore={false}
          parentThreadId="thread"
          parentThreadBackend="acp:antigravity"
          threadLinkSource={{ backend: "acp:antigravity", instanceId: owner.instanceId }}
          fileViewerContext={{ key: "thread", title: "Thread", federationTarget: owner }}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>,
    );

    const disarm = await screen.findByRole("button", { name: "Don't auto-fix" });
    const identity = { backend: "acp:antigravity", threadId: "thread", federationTarget: owner };
    // The optimistic entry's link author is the viewer. Only the owner can
    // report or change the review's Auto-fix state.
    expect(readReviewAutoFix).toHaveBeenCalledExactlyOnceWith(identity);
    await act(async () => { fireEvent.click(disarm); });
    expect(disarmReviewAutoFix).toHaveBeenCalledExactlyOnceWith({ ...identity, turnId: "turn" });
    expect(disarm).not.toBeInTheDocument();
  });

  it("prefers hydrated provenance over a cached fallback thread title", () => {
    const sourceThreadId = "019fde92-318a-7541-9281-029bdc1508b5";
    const sourceThread = {
      id: sourceThreadId,
      title: sourceThreadId,
      titleSource: "fallback",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: true, unread: false },
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "pwr_remote" },
          threadId: sourceThreadId,
        },
        instanceLabel: "Remote Mac",
        peerStatus: "connected",
      },
    } as NavigationThreadSummary;

    render(
      <ThreadLinkProvider onShowThread={vi.fn()} threads={[sourceThread]}>
        <TranscriptList
          entries={[
            {
              type: "message",
              id: "remote-message-after-title-hydration",
              role: "user",
              text: "The remote audit is complete.",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "pwr_remote",
                  instanceLabel: "Harold-MBP-2018",
                  celestialIcon: "moon",
                  threadId: sourceThreadId,
                  title: "Cloudflare Tunnel connector audit",
                },
              },
            },
          ]}
          loading={false}
          loadingMore={false}
          onLoadOlder={async () => undefined}
        />
      </ThreadLinkProvider>,
    );

    expect(screen.getByRole("button", {
      name: "Open thread Cloudflare Tunnel connector audit",
    })).toBeInTheDocument();
    expect(screen.queryByRole("button", {
      name: `Open thread ${sourceThreadId}`,
    })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Runs on Harold-MBP-2018")).toHaveTextContent(
      "Harold-MBP-2018",
    );
  });

  it.each([undefined, "pwr_remote"])(
    "links only durable sub-agent handoffs before lazy details load (owner %s)",
    (instanceId) => {
      const task = "Monitor release checks";
      const onShowThread = vi.fn();
      const { rerender } = render(<></>);
      for (const { backend, monitorId, durable } of [
        { backend: "codex", monitorId: "monitor-1", durable: false },
        { backend: "codex", monitorId: "codex-native:worker-1", durable: true },
        { backend: "acp:gemini", monitorId: "monitor-1", durable: true },
      ] as const) {
        rerender(
          <ThreadLinkProvider
            onShowThread={onShowThread}
            threads={[]}
          >
            <TranscriptList
              entries={[{
                type: "message",
                id: "monitor-handoff",
                role: "user",
                text: "Checks passed.",
                origin: {
                  kind: "sub-agent",
                  sourceThread: {
                    backend,
                    threadId: "worker-thread",
                    title: task,
                    ...(instanceId ? { instanceId, instanceLabel: "Fixture machine" } : {}),
                  },
                  subAgent: {
                    kind: "monitor",
                    monitorId,
                    task,
                    outcome: "success",
                    summary: "Checks passed.",
                  },
                },
              }]}
              loading={false}
              loadingMore={false}
              parentThreadId="parent-thread"
              onLoadOlder={async () => undefined}
            />
          </ThreadLinkProvider>,
        );

        expect(screen.getByText("Monitor sub-agent").parentElement).toHaveTextContent(task);
        const threadLink = screen.queryByRole("button", { name: `Open thread ${task}` });
        const popout = screen.queryByRole("button", { name: /^Open remote viewer for / });
        if (durable) {
          expect(threadLink).toBeInTheDocument();
          fireEvent.click(threadLink!);
          expect(onShowThread).toHaveBeenLastCalledWith(
            expect.objectContaining({ backend, threadId: "worker-thread", ...(instanceId ? { instanceId } : {}) }),
          );
          expect(Boolean(popout)).toBe(Boolean(instanceId));
        } else {
          expect(threadLink).not.toBeInTheDocument();
          expect(popout).not.toBeInTheDocument();
          expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
          expect(onShowThread).not.toHaveBeenCalled();
        }
      }
    },
  );

  it("attributes monitor handoffs and keeps their raw payload collapsed", () => {
    const task = "Monitor GitHub CI for PR #1107 until all checks finish.";
    const rawHandoff = [
      "A lightweight PwrAgent monitor subagent finished a long-running task.",
      "",
      `Task: ${task}`,
      "Outcome: success",
      "Summary: All required checks passed.",
      "Details:",
      "Install Dependencies SUCCESS; Desktop E2E SUCCESS.",
    ].join("\n");
    const subAgent = {
      monitorId: "monitor-1",
      task,
      status: "success" as const,
      createdAt: 1_000,
      updatedAt: 2_000,
      completedAt: 2_000,
      backend: "codex" as const,
      monitorThreadId: "monitor-thread",
      outcome: "success" as const,
      lastMessage: "All required checks passed.",
    };

    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "monitor-handoff",
            role: "user",
            text: rawHandoff,
            origin: {
              kind: "sub-agent",
              sourceThread: {
                backend: "codex",
                threadId: "monitor-thread",
                title: task,
              },
              subAgent: {
                kind: "monitor",
                monitorId: "monitor-1",
                task,
                outcome: "success",
                summary: "All required checks passed.",
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        parentThreadId="parent-thread"
        subAgents={[subAgent]}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("Monitor sub-agent")).toBeInTheDocument();
    expect(screen.queryByText("User")).not.toBeInTheDocument();
    expect(screen.getByText("Monitor sub-agent completed")).toBeInTheDocument();
    expect(screen.getByText("Success")).toBeInTheDocument();
    const attribution = container.querySelector(
      ".transcript-message__attribution--stacked",
    );
    expect(attribution).toContainElement(screen.getByText("Monitor sub-agent"));
    expect(attribution).toContainElement(screen.getByText(task));
    expect(
      screen.queryByText("Install Dependencies SUCCESS; Desktop E2E SUCCESS."),
    ).not.toBeInTheDocument();
    expect(
      container.querySelector(".transcript-message--monitor-result"),
    ).toBeInTheDocument();

    const toggle = screen.getByRole("button", {
      name: "Monitor sub-agent completed",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      container.querySelector(".transcript-monitor-result__content"),
    ).toHaveTextContent("Install Dependencies SUCCESS; Desktop E2E SUCCESS.");
    expect(
      container.querySelector(
        ".transcript-monitor-result__content > .transcript-message__text",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const dialog = screen.getByRole("dialog", {
      name: "Sub-agent details: PwrAgent task monitor",
    });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(task)).toBeInTheDocument();
    expect(
      within(dialog).getByText("All required checks passed."),
    ).toBeInTheDocument();
  });

  it.each(["codex", "acp:grok"] as const)("reads lazy monitor details using the parent backend (%s)", async (backend) => {
    const readThread = vi.fn(async (request): Promise<AppServerReadThreadResponse> => ({
      backend: request.backend, threadId: request.threadId, fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
      display: { revision: "monitor-details", pricing: buildThreadPricingDisplay({}), subAgent: {
        monitorId: "monitor-1", task: "Check CI", status: "success", createdAt: 1, updatedAt: 2,
        backend: "codex", monitorThreadId: "codex-child", lastMessage: "Checks passed",
      } },
    }));
    render(<TranscriptList
      desktopApi={{ readThread }}
      entries={[{
        type: "message", id: "handoff", role: "user", text: "Monitor completed",
        origin: { kind: "sub-agent", sourceThread: { backend: "codex", threadId: "codex-child" },
          subAgent: { kind: "monitor", monitorId: "monitor-1", task: "Check CI", outcome: "success", summary: "Checks passed" } },
      }]}
      loading={false} loadingMore={false} parentThreadId="parent-thread" parentThreadBackend={backend}
      onLoadOlder={async () => undefined}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(await screen.findByRole("dialog", { name: "Sub-agent details: PwrAgent task monitor" })).toBeVisible();
    expect(readThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      backend, threadId: "parent-thread", display: { resource: "subagent", monitorId: "monitor-1" },
      includeTurns: false, viewOnly: true,
    }));
  });

  it("attributes monitor suggestions to PwrAgent System rather than the operator", () => {
    render(<TranscriptList
      entries={[{ type: "message", id: "suggestion", role: "user", text: "Consider a monitor job.",
        origin: { kind: "pwragent", systemReason: "monitor-job-suggestion" } }]}
      loading={false} loadingMore={false} onLoadOlder={async () => undefined}
    />);
    expect(screen.getByText("PwrAgent System - Monitor Job Suggestion")).toBeInTheDocument();
    expect(screen.queryByText("User")).not.toBeInTheDocument();
  });

  it("labels a dependency continuation by the prerequisite feature, not as PwrAgent", () => {
    render(<TranscriptList
      entries={[{ type: "message", id: "continuation", role: "user", text: "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
        origin: { kind: "pwragent", dependencyId: "dependency-1" } }]}
      loading={false} loadingMore={false} onLoadOlder={async () => undefined}
    />);
    expect(screen.getByText("Continue after")).toBeInTheDocument();
    expect(screen.queryByText("PwrAgent")).not.toBeInTheDocument();
  });

  it("collapses a dependency continuation to its prerequisite, outcome, and plan", () => {
    const prompt = [
      "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
      "- \"Focused counters\" finishes its turn: Turn abc completed",
      "",
      "Do what was planned when this dependency was registered:",
      "Review the new profile once.",
      "",
      "Recheck the prerequisite head before using it; a new commit can arrive after this notification.",
      "Do not poll this dependency or start a Job Monitor for it.",
    ].join("\n");
    render(<TranscriptList
      entries={[{ type: "message", id: "continuation", role: "user", text: prompt,
        origin: { kind: "pwragent", dependencyId: "dependency-1" } }]}
      loading={false} loadingMore={false} onLoadOlder={async () => undefined}
    />);
    const toggle = screen.getByRole("button", { name: "\"Focused counters\" finishes its turn" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Met")).toBeInTheDocument();
    expect(screen.getByText("Next:")).toBeInTheDocument();
    expect(screen.getByText(/Review the new profile once\./)).toBeInTheDocument();
    expect(screen.queryByText(/Do not poll this dependency/)).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/Do not poll this dependency/)).toBeInTheDocument();
  });

  it("reports an unverified checkout without claiming that the grant was lost", () => {
    const text = [
      "PwrAgent resumed this thread because a prerequisite failed.",
      '- "Resource checkout" is granted: The authority could not verify a current checkout grant.',
      "Dependency abc (mode all, outcome failure); prerequisites: codex: (resource_checkout).",
    ].join("\n");
    render(<TranscriptList
      entries={[{ type: "message", id: "unverified", role: "user", text, origin: { kind: "pwragent", dependencyId: "abc" } }]}
      loading={false} loadingMore={false} onLoadOlder={async () => undefined}
    />);
    expect(screen.getByRole("button", { name: "Checkout verification failed" })).toBeVisible();
  });

  it("reuses the catalog for prepended checkouts and refreshes a live append even with an older timestamp", async () => {
    const snapshot = buildPreviewSnapshot(100);
    const resource = snapshot.resources[0]!;
    const unrelated = snapshot.resources[1]!;
    const visits = vi.fn(() => "unrelated-allocation");
    unrelated.allocations = [{ ...resource.allocations[0]!, get allocationId() { return visits(); } }];
    const read = vi.fn(async () => snapshot);
    const api = { readResourceCheckouts: read } as unknown as DesktopApi;
    const message = (id: string, createdAt: number) => ({
      type: "message" as const, id, role: "user" as const, createdAt, origin: { kind: "pwragent" as const, dependencyId: id },
      text: [
        "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
        `- "Resource checkout" is granted: Allocation ${id}, generation 2, authority epoch 1.`,
        `Before using the resource, verify the current grant with resource_checkout_status for resource "${resource.resourceId}" and request key "${id}".`,
        `Dependency ${id} (mode all, outcome success); prerequisites: codex: (resource_checkout).`,
      ].join("\n"),
    });
    const list = (entries: ReturnType<typeof message>[]) => <TranscriptList entries={entries} desktopApi={api}
      loading={false} loadingMore={false} onLoadOlder={async () => undefined} />;
    const current = message("current", 200);
    const older = message("older", 200);
    const view = render(list([current]));
    await act(async () => {});
    await act(async () => view.rerender(list([older, current])));
    expect(screen.getAllByRole("button", { name: new RegExp(resource.displayName) })).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => view.rerender(list([older, current, message("late", 100)])));
    expect(read).toHaveBeenCalledTimes(2);
    expect(visits).not.toHaveBeenCalled();
  });

  it("opens the exact checkout from a replayed continuation without expanding the prompt or rereading the catalog for each click", async () => {
    const snapshot = buildPreviewSnapshot(1);
    const resource = snapshot.resources[1]!;
    const prompt = [
      "PwrAgent resumed this thread because its prerequisites were met (all of 1).",
      '- "Resource checkout" is granted: Allocation a1, generation 2, authority epoch 1.',
      "Do not poll this dependency or start a Job Monitor for it.",
      `Before using the resource, verify the current grant with resource_checkout_status for resource ${JSON.stringify(resource.resourceId)} and request key "bench-2".`,
      "Dependency abc (mode all, outcome success); prerequisites: codex: (resource_checkout).",
    ].join("\n");
    const api = {
      readResourceCheckouts: vi.fn(async () => snapshot),
      openResourceCheckoutsWindow: vi.fn(async () => undefined),
    };
    render(<TranscriptList
      entries={[{ type: "message", id: "checkout", role: "user", text: prompt, origin: { kind: "pwragent", dependencyId: "abc" } }]}
      desktopApi={api as unknown as DesktopApi} loading={false} loadingMore={false} onLoadOlder={async () => undefined}
    />);
    const chip = await screen.findByRole("button", { name: new RegExp(resource.displayName) });
    expect(api.readResourceCheckouts).toHaveBeenCalledTimes(1);
    fireEvent.click(chip);
    const details = screen.getByRole("dialog");
    expect(within(details).getByText("bench-2")).toBeVisible();
    for (const [label, value] of [["allocation id", "a1"], ["request key", "bench-2"], ["resource id", resource.resourceId]]) {
      expect(within(details).getByRole("button", { name: `Copy ${label}` })).toHaveAttribute("data-tooltip", value);
    }
    expect(screen.getByRole("button", { name: "Checkout granted" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(details, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(chip).toHaveFocus();
    fireEvent.click(chip);
    const open = await screen.findByRole("button", { name: "Open in Resources" });
    await act(async () => { fireEvent.click(open); });
    expect(api.openResourceCheckoutsWindow).toHaveBeenCalledExactlyOnceWith({ resourceId: resource.resourceId });
    expect(api.readResourceCheckouts).toHaveBeenCalledTimes(1);
  });

  it("renders PR automation prompts as compact expandable PwrAgent cards", () => {
    const rawPrompt = [
      "PwrAgent scheduled this bounded repair turn because an attached pull request needs attention.",
      "",
      "Pull request event",
      "- PR: github.com/pwrdrvr/pwragent#1128",
      "- Event kinds: ci-failure",
      "- Dedupe fingerprint: fingerprint-1",
    ].join("\n");
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "pr-auto-fix",
            role: "user",
            text: rawPrompt,
            origin: {
              kind: "pwragent",
              prAutomation: {
                kind: "auto-fix",
                prKey: "github.com/pwrdrvr/pwragent#1128",
                prNumber: 1128,
                prTitle: "Wake threads on PR completion",
                failedCheckUrl: "https://github.com/pwrdrvr/PwrAgent/actions/runs/123",
                headSha: "a".repeat(40),
                eventKinds: ["ci-failure"],
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("PwrAgent")).toBeInTheDocument();
    expect(
      screen.getByText(
        "github.com/pwrdrvr/pwragent#1128 · Wake threads on PR completion",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("CI failed")).toBeInTheDocument();
    const failedRunLink = screen.getByRole("link", { name: "View failed run" });
    expect(failedRunLink).toHaveAttribute(
      "href",
      "https://github.com/pwrdrvr/PwrAgent/actions/runs/123",
    );
    expect(
      screen.queryByText("Pull request event"),
    ).not.toBeInTheDocument();
    expect(
      container.querySelector(".transcript-message--pr-automation"),
    ).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "Auto-fix PR started" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(failedRunLink).toBeInTheDocument();
    expect(screen.getByText("Pull request event")).toBeInTheDocument();
    expect(screen.getByText(/Dedupe fingerprint/)).toBeInTheDocument();
  });

  it("omits the failed-run link for merge-conflict auto-fix cards", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "pr-auto-fix-conflict",
            role: "user",
            text: "PwrAgent scheduled this bounded repair turn because an attached pull request needs attention.",
            origin: {
              kind: "pwragent",
              prAutomation: {
                kind: "auto-fix",
                prKey: "github.com/pwrdrvr/pwragent#1128",
                prNumber: 1128,
                headSha: "a".repeat(40),
                eventKinds: ["merge-conflict"],
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("Conflict")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "View failed run" }),
    ).not.toBeInTheDocument();
  });

  it("renders a completed PR watch with its result pill", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "pr-watch",
            role: "user",
            text: "PwrAgent resumed this thread because its one-shot pull request watch completed.",
            origin: {
              kind: "pwragent",
              prAutomation: {
                kind: "watch",
                prKey: "github.com/pwrdrvr/pwragent#1128",
                prNumber: 1128,
                headSha: "a".repeat(40),
                outcome: "success",
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("PR watch completed")).toBeInTheDocument();
    expect(screen.getByText("Success")).toBeInTheDocument();
  });

  it("shows a linked messaging origin with its full value in a tooltip", async () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-from-discord",
            role: "user",
            text: "Go for it. Do what is necessary.",
            origin: {
              kind: "messaging",
              messaging: {
                platform: "discord",
                sourceUrl:
                  "https://discord.com/channels/1480556454498009353/1480556454498009352/1480556454498009354",
                surface: {
                  id: "thread-1",
                  kind: "channel",
                  title: "api-search circuit breaker timeout",
                  parentTitle: "signals-chat",
                  ancestorTitle: "PwrAgent",
                },
                actor: {
                  platformUserId: "U012345",
                  displayName: "Hunter",
                  username: "fixtureuser",
                },
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("Messaging")).toBeInTheDocument();
    const origin = screen.getByLabelText(
      "Discord: PwrAgent / #signals-chat / api-search circuit breaker timeout · Hunter (@fixtureuser)",
    );
    expect(origin).toHaveTextContent(
      "PwrAgent / #signals-chat / api-search circuit breaker timeout",
    );
    expect(
      origin.querySelector(".transcript-message__messaging-actor"),
    ).toHaveTextContent("Hunter");
    expect(
      origin.querySelectorAll(".transcript-message__messaging-surface-segment"),
    ).toHaveLength(3);
    expect(origin.querySelector("img")).toBeInTheDocument();
    expect(origin).toHaveAttribute(
      "href",
      "https://discord.com/channels/1480556454498009353/1480556454498009352/1480556454498009354",
    );
    fireEvent.mouseEnter(origin);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      [
        "Discord",
        "PwrAgent / #signals-chat / api-search circuit breaker timeout",
        "Hunter (@fixtureuser)",
        "Open in Discord",
      ].join("\n"),
    );
    expect(container.querySelector(".transcript-message--injected")).toBeInTheDocument();
  });

  it("collapses a single-user DM to its peer's full name and handle", async () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-from-slack-dm",
            role: "user",
            text: "Bro this is literally a DM",
            origin: {
              kind: "messaging",
              messaging: {
                platform: "slack",
                sourceUrl:
                  "https://example.slack.com/archives/D012ABCDEF0/p1785945048967109",
                surface: {
                  id: "D012ABCDEF0",
                  kind: "dm",
                  title: "Harold Hunt",
                },
                actor: {
                  platformUserId: "U079K80HTGS",
                  displayName: "Harold Hunt",
                  username: "hhunt",
                },
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    const origin = screen.getByLabelText(
      "Slack: DM with Harold Hunt (@hhunt)",
    );
    expect(
      origin.querySelector(".transcript-message__messaging-surface"),
    ).toHaveTextContent("DM with Harold Hunt");
    expect(origin.querySelector(".transcript-message__messaging-actor")).toBeNull();
    expect(origin.querySelector(".transcript-message__messaging-separator")).toBeNull();
    fireEvent.mouseEnter(origin);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      [
        "Slack",
        "DM with Harold Hunt (@hhunt)",
        "Open in Slack",
      ].join("\n"),
    );
    expect(container.querySelector(".transcript-message--injected")).toBeInTheDocument();
  });

  it("does not duplicate a historical DM origin without a saved handle", async () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "historical-message-from-slack-dm",
            role: "user",
            text: "Bro this is literally a DM",
            origin: {
              kind: "messaging",
              messaging: {
                platform: "slack",
                surface: {
                  id: "D012ABCDEF0",
                  kind: "dm",
                  title: "Harold",
                },
                actor: {
                  platformUserId: "U079K80HTGS",
                  displayName: "Harold",
                },
              },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />,
    );

    const origin = screen.getByLabelText("Slack: DM with Harold");
    expect(
      origin.querySelector(".transcript-message__messaging-surface"),
    ).toHaveTextContent("DM with Harold");
    expect(origin.querySelector(".transcript-message__messaging-actor")).toBeNull();
    expect(origin.querySelector(".transcript-message__messaging-separator")).toBeNull();
    fireEvent.mouseEnter(origin);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      ["Slack", "DM with Harold"].join("\n"),
    );
  });

  it("renders transcript history without a persistent older-history button", () => {
    const loadOlder = vi.fn(async () => undefined);

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Open [`ce:work`](/Users/fixture-user/.codex/skills/ce-work/SKILL.md)\n\n- **Check Unit 4**\n- Keep Unit 3 isolated"
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Explored 2 files, ran 1 command",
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
              },
              {
                id: "detail-3",
                kind: "command",
                label: "pwd && rg --files"
              }
            ]
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "The desktop shell is live.\n\nRun `pnpm test -- --project desktop-renderer` next."
          }
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "cursor-1"
        }}
        threadId="thread-1"
        onLoadOlder={loadOlder}
      />
    );

    const skillChip = screen.getByText("ce:work").closest("[data-skill-chip]");
    expect(skillChip).toBeInTheDocument();
    expect(skillChip).toHaveAttribute("draggable", "false");
    expect(screen.queryByRole("link", { name: "ce:work" })).not.toBeInTheDocument();
    expect(screen.getByText("Check Unit 4", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByText("Keep Unit 3 isolated")).toBeInTheDocument();
    expect(screen.getByText("pnpm test -- --project desktop-renderer")).toBeInTheDocument();
    expect(
      skillChip?.closest("article")
    ).toHaveClass("transcript-message--user");
    expect(
      screen.getByText("pnpm test -- --project desktop-renderer").closest("article")
    ).toHaveClass("transcript-message--assistant");
    expect(screen.getByText("Explored 2 files, ran 1 command")).toBeInTheDocument();
    expect(screen.queryByText("Read TranscriptList.tsx")).not.toBeInTheDocument();
    expect(screen.queryByText("Read ThreadView.tsx")).not.toBeInTheDocument();
    expect(screen.queryByText("pwd && rg --files")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /Explored 2 files, ran 1 command/i })
    );

    expect(screen.getByText("Read TranscriptList.tsx")).toBeInTheDocument();
    expect(screen.getByText("Read ThreadView.tsx")).toBeInTheDocument();
    expect(screen.getByText("pwd && rg --files")).toBeInTheDocument();

    expect(
      screen.queryByRole("button", { name: "Load older messages" })
    ).not.toBeInTheDocument();
    expect(document.querySelector(".transcript-list__items")).toHaveAttribute(
      "tabindex",
      "0",
    );
    expect(loadOlder).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Jump to latest message" })
    ).not.toBeInTheDocument();
  });

  it("loads one older page when the operator scrolls near the top", async () => {
    const loadOlder = vi.fn(async () => undefined);

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "Recent history",
          },
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "cursor-1",
        }}
        threadId="thread-1"
        onLoadOlder={loadOlder}
      />,
    );

    const list = screen.getByRole("list");
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(loadOlder).not.toHaveBeenCalled();

    list.scrollTop = 120;
    await act(async () => {
      fireEvent.scroll(list);
    });
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it("skips underflow geometry while an older page is loading", () => {
    const entries: AppServerThreadEntry[] = [
      { type: "message", id: "current", role: "assistant", text: "Current page" },
    ];
    const props = {
      entries,
      loading: false,
      pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" },
      onLoadOlder: vi.fn(() => new Promise<void>(() => {})),
    };
    const view = render(<TranscriptList {...props} loadingMore={false} />);
    const list = screen.getByRole("list");
    list.scrollTop = 0;
    fireEvent.scroll(list);
    expect(props.onLoadOlder).toHaveBeenCalledTimes(1);

    const readViewport = vi.spyOn(list, "clientHeight", "get");
    const readContent = vi.spyOn(list, "scrollHeight", "get");
    view.rerender(<TranscriptList {...props} loadingMore />);
    expect(readViewport).not.toHaveBeenCalled();
    expect(readContent).not.toHaveBeenCalled();
  });

  it("loads older history when the transcript is too short to scroll", async () => {
    scrollHeight = 200;
    clientHeight = 240;
    const loadOlder = vi.fn(async () => undefined);

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "Short recent history",
          },
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "cursor-1",
        }}
        threadId="thread-underflow"
        onLoadOlder={loadOlder}
      />,
    );

    expect(loadOlder).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: "Load older messages" }),
    ).not.toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it("does not carry an in-flight older-page lock into another thread", async () => {
    let resolveFirstLoad: (() => void) | undefined;
    const firstLoad = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstLoad = resolve;
        }),
    );
    const secondLoad = vi.fn(async () => undefined);
    const commonProps = {
      entries: [
        {
          type: "message" as const,
          id: "message-1",
          role: "assistant" as const,
          text: "Recent history",
        },
      ],
      loading: false,
      loadingMore: false,
      pagination: {
        supportsPagination: true,
        hasPreviousPage: true,
        previousCursor: "cursor-1",
      },
    };
    const { rerender } = render(
      <TranscriptList
        {...commonProps}
        threadId="thread-1"
        onLoadOlder={firstLoad}
      />,
    );

    const firstList = screen.getByRole("list");
    firstList.scrollTop = 120;
    fireEvent.scroll(firstList);
    expect(firstLoad).toHaveBeenCalledTimes(1);

    rerender(
      <TranscriptList
        {...commonProps}
        threadId="thread-2"
        onLoadOlder={secondLoad}
      />,
    );
    const secondList = screen.getByRole("list");
    secondList.scrollTop = 120;
    fireEvent.scroll(secondList);

    expect(secondLoad).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirstLoad?.();
    });
  });

  it("releases an in-flight older-page lock when loading is superseded", async () => {
    const firstLoad = vi.fn(() => new Promise<void>(() => undefined));
    const secondLoad = vi.fn(async () => undefined);
    const commonProps = {
      entries: [
        {
          type: "message" as const,
          id: "message-1",
          role: "assistant" as const,
          text: "Recent history",
        },
      ],
      loading: false,
      pagination: {
        supportsPagination: true,
        hasPreviousPage: true,
        previousCursor: "cursor-1",
      },
      threadId: "thread-1",
    };
    const { rerender } = render(
      <TranscriptList
        {...commonProps}
        loadingMore={false}
        onLoadOlder={firstLoad}
      />,
    );

    const list = screen.getByRole("list");
    list.scrollTop = 120;
    fireEvent.scroll(list);
    expect(firstLoad).toHaveBeenCalledTimes(1);

    rerender(
      <TranscriptList
        {...commonProps}
        loadingMore={true}
        onLoadOlder={firstLoad}
      />,
    );
    rerender(
      <TranscriptList
        {...commonProps}
        loadingMore={false}
        onLoadOlder={secondLoad}
        pagination={{
          ...commonProps.pagination,
          previousCursor: "cursor-after-refresh",
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    list.scrollTop = 120;
    await act(async () => {
      fireEvent.scroll(list);
      await secondLoad.mock.results[0]?.value;
    });
    expect(secondLoad).toHaveBeenCalledTimes(1);
  });

  it("retries canceled older-page loading when the transcript still underflows", async () => {
    scrollHeight = 200;
    clientHeight = 240;
    const firstLoad = vi.fn(() => new Promise<void>(() => undefined));
    const secondLoad = vi.fn(async () => undefined);
    const commonProps = {
      entries: [
        {
          type: "message" as const,
          id: "message-1",
          role: "assistant" as const,
          text: "Short recent history",
        },
      ],
      loading: false,
      pagination: {
        supportsPagination: true,
        hasPreviousPage: true,
        previousCursor: "cursor-1",
      },
      threadId: "thread-underflow",
    };
    const { rerender } = render(
      <TranscriptList
        {...commonProps}
        loadingMore={false}
        onLoadOlder={firstLoad}
      />,
    );

    expect(firstLoad).toHaveBeenCalledTimes(1);
    rerender(
      <TranscriptList
        {...commonProps}
        loadingMore={true}
        onLoadOlder={firstLoad}
      />,
    );
    rerender(
      <TranscriptList
        {...commonProps}
        loading={true}
        loadingMore={false}
        onLoadOlder={secondLoad}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(secondLoad).not.toHaveBeenCalled();

    rerender(
      <TranscriptList
        {...commonProps}
        loadingMore={false}
        onLoadOlder={secondLoad}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(secondLoad).toHaveBeenCalledTimes(1);
  });

  it("renders activity entry details as markdown in the transcript", () => {
    const automationMarkdown = `| Priority | Service | Next step |
|---|---|---|
| P1 | \`transcoding-worker\` | Triage failing traces. |`;
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "activity",
            id: "activity-1",
            summary: "Daily health: found actionable outliers",
            createdAt: 1_000,
            status: "completed",
            details: [
              {
                id: "activity-1:details",
                kind: "read",
                label: automationMarkdown,
                markdown: automationMarkdown,
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /Daily health: found actionable outliers/i,
      })
    );

    expect(container.querySelector("table.thread-markdown__table")).toBeInTheDocument();
    expect(screen.getByText("Priority")).toBeInTheDocument();
    expect(screen.getByText("transcoding-worker")).toHaveClass(
      "transcript-message__code"
    );
    expect(screen.queryByText(automationMarkdown)).not.toBeInTheDocument();
  });

  it("renders skill mentions as chips when present alongside markdown text", () => {
    const loadOlder = vi.fn(async () => undefined);

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Load [$frontend-design](/Users/fixture-user/.codex/skills/frontend-design/SKILL.md) and **keep** the current styling."
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "The desktop shell is live and listing Codex threads."
          }
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "cursor-1"
        }}
        skills={[
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
            enabled: true,
          },
        ]}
        threadId="thread-1"
        onLoadOlder={loadOlder}
      />
    );

    expect(screen.getByText("$frontend-design")).toBeInTheDocument();
    expect(screen.getByText("keep", { selector: "strong" })).toBeInTheDocument();
    expect(
      screen.getByText("$frontend-design").closest("article")
    ).toHaveClass("transcript-message--user");
  });

  it("keeps prose in readable bubbles while wide markdown tables get their own wide bubble", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-table",
            role: "assistant",
            text: `Intro prose should stay in the normal readable assistant bubble.\n\n${wideMarkdownTable}\n\nFollow-up prose should not inherit the table width.`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    expect(articles).toHaveLength(3);
    expect(articles[0]).not.toHaveClass("transcript-message--table");
    expect(articles[0]).not.toHaveClass("transcript-message--table-wide");
    expect(articles[1]).toHaveClass("transcript-message--table");
    expect(articles[1]).toHaveClass("transcript-message--table-wide");
    expect(articles[2]).not.toHaveClass("transcript-message--table");
    expect(articles[2]).not.toHaveClass("transcript-message--table-wide");
    expect(screen.getAllByText("Assistant")).toHaveLength(1);
    expect(screen.getByText("Intro prose should stay", { exact: false })).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "InvoiceDispatcher.scala (line 48)" })
    ).toBeInTheDocument();
    expect(screen.getByText("Follow-up prose should not inherit", { exact: false })).toBeInTheDocument();
  });

  it("draws an agent message's pipe rows that have no delimiter row as a table", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-pipe-rows",
            role: "user",
            text: [
              "Cold and warm matched in the same-workload A/B fixture:",
              "MRs/repos | attempts base→head | peak | fixture bytes | simulated ms",
              "1/1 | 5→1 | 3→1 | 4,278→1,767 | 50→25",
              "40/1 | 200→1 | 3→1 | 171,616→28,404 | 1,675→25",
              "400/4 | 2,000→4 | 3→1 | 1,717,088→277,800 | 16,675→100",
              "The original research-derived fixture measured the same reduction.",
            ].join("\n"),
            origin: {
              kind: "agent",
              sourceThread: { backend: "codex", threadId: "source-thread" },
            },
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const table = container.querySelector("table");
    expect(table).toBeInTheDocument();
    expect(
      [...table!.querySelectorAll("th")].map((cell) => cell.textContent),
    ).toEqual(["MRs/repos", "attempts base→head", "peak", "fixture bytes", "simulated ms"]);
    expect(table!.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(table).not.toHaveTextContent("Cold and warm matched");
    expect(table).not.toHaveTextContent("The original research-derived fixture");
    expect(screen.getByText("The original research-derived fixture", { exact: false }))
      .toBeInTheDocument();
  });

  it("draws pipe rows that end an assistant reply as a table, last row included", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-trailing-pipe-rows",
            role: "assistant",
            text: [
              "Sweep finished. Results:",
              "Repos | requests | peak",
              "1 | 6→1 | 3→1",
              "20 | 120→2 | 3→1",
              "200 | 1,200→5 | 3→1",
            ].join("\n"),
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const table = container.querySelector("table");
    expect(table).toBeInTheDocument();
    expect(
      [...table!.querySelectorAll("tbody tr")].map((row) => row.firstElementChild?.textContent),
    ).toEqual(["1", "20", "200"]);
    expect(table).not.toHaveTextContent("Sweep finished");
  });

  it("keeps a trailing heading and separators with its wide table split block", async () => {
    const copyText = vi.fn(async () => undefined);
    const tableBlock = `## Quick matrix

---

${wideMarkdownTable}`;
    const messageText = `Research is complete. The concise guide follows.

${tableBlock}

Implementation notes remain in a readable bubble.`;

    const { container } = render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-table-heading",
            role: "assistant",
            text: messageText,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    const tableArticle = screen.getByRole("heading", { name: "Quick matrix" }).closest("article");
    expect(articles).toHaveLength(3);
    expect(articles[0]).toHaveTextContent("Research is complete");
    expect(articles[0]).not.toHaveTextContent("Quick matrix");
    expect(tableArticle).toHaveClass("transcript-message--table-wide");
    expect(tableArticle?.querySelector(".transcript-message__rule")).toBeInTheDocument();
    expect(tableArticle?.querySelector("table.thread-markdown__table")).toBeInTheDocument();
    expect(articles[2]).toHaveTextContent("Implementation notes remain");

    // The split-off table has no header Copy of its own: its toolbar Copy
    // copies the table, and the message's Copy copies everything.
    expect(screen.queryByRole("button", { name: "Copy table block" })).toBeNull();
    fireEvent.click(within(tableArticle!).getByRole("button", { name: "Copy table" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(wideMarkdownTable);
    });
    expect(copyText).not.toHaveBeenCalledWith(messageText);
  });

  it("copies the full original message when the rendered message is split into segments", async () => {
    const copyText = vi.fn(async () => undefined);
    const messageText = `Intro prose should stay in the normal readable assistant bubble.\n\n${wideMarkdownTable}\n\nFollow-up prose should not inherit the table width.`;

    const { container } = render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-table",
            role: "assistant",
            text: messageText,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getAllByRole("button", { name: "Copy message" })).toHaveLength(1);
    expect(container.querySelector(".transcript-copy-button svg")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(messageText);
    });
  });

  it("opens the file a Codex citation names and copies it as a link", async () => {
    const copyText = vi.fn(async () => undefined);
    const path = "/Users/example/Projects/game/output/pdf/playtest 100%.pdf";
    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-file-citation",
            role: "assistant",
            text: `I also made a summary.\n\n:codex-file-citation{path="${path}" purpose="output"}`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const link = screen.getByRole("link", { name: "playtest 100%.pdf" });
    expect(decodeURIComponent(link.getAttribute("href") ?? "")).toBe(`file://${path}`);
    expect(screen.queryByText(/codex-file-citation/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "I also made a summary.\n\n[playtest 100%.pdf](</Users/example/Projects/game/output/pdf/playtest 100%25.pdf>)",
      );
    });
  });

  it("shows and copies a Codex follow-up as its label", async () => {
    const copyText = vi.fn(async () => undefined);
    const { container } = render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-followup",
            role: "assistant",
            text: "Next:\n\n- :codex-followup[Format `Sheet1`]{prompt=\"Format the sheet\"}\n- :codex-followup[List drive]{prompt=\"List C:\\\"}",
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("Sheet1").closest("li")).toHaveTextContent(/^Format Sheet1$/);
    expect(screen.getByText("List drive").closest("li")).toHaveTextContent(/^List drive$/);
    expect(container).not.toHaveTextContent(/codex-followup|Format the sheet|List C:/);

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("Next:\n\n- Format `Sheet1`\n- List drive");
    });
  });

  it("hides a cut-off follow-up while the message streams, and keeps its text once it is complete", async () => {
    const copyText = vi.fn(async () => undefined);
    const text = "Try :codex-followup[fix [x]{prompt=\"a\"} and then read the last paragraph";
    const message = { type: "message" as const, id: "message-cut-off", role: "assistant" as const, text };
    const list = (streaming: boolean) => (
      <TranscriptList
        desktopApi={{ copyText }}
        entries={streaming ? [] : [message]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
        pendingAssistantMessage={streaming ? message : undefined}
        threadId="thread-1"
      />
    );
    const copied = async (expected: string) => {
      fireEvent.click(screen.getByRole("button", { name: /^(Copy|Copied) message$/ }));
      await waitFor(() => expect(copyText).toHaveBeenLastCalledWith(expected));
    };
    const { container, rerender } = render(list(true));
    expect(container).toHaveTextContent("Try");
    expect(container).not.toHaveTextContent(/codex-followup|last paragraph/);
    await copied("Try ");

    rerender(list(false));
    expect(container).toHaveTextContent(text);
    await copied(text);
  });

  it("hides Codex Desktop git directives from assistant messages and copied text", async () => {
    const copyText = vi.fn(async () => undefined);
    const visibleText =
      "Committed and pushed `5b286a74da` to `codex/migrate-media-fingerprint-sessions`.";
    const messageText = `${visibleText}

::git-stage{cwd="/Users/example/Projects/catalog-service"}
::git-commit{cwd="/Users/example/Projects/catalog-service"}
::git-push{cwd="/Users/example/Projects/catalog-service" branch="codex/migrate-media-fingerprint-sessions"}`;

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-git-directives",
            role: "assistant",
            text: messageText,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("Committed and pushed", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/::git-stage/)).not.toBeInTheDocument();
    expect(screen.queryByText(/::git-commit/)).not.toBeInTheDocument();
    expect(screen.queryByText(/::git-push/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(visibleText);
    });
  });

  it("copies both markdown text and rendered HTML when the rich clipboard bridge exists", async () => {
    const copyText = vi.fn(async () => undefined);
    const copyRichText = vi.fn(async () => undefined);
    const messageText = "Yes — but **not via** a second official path.";

    render(
      <TranscriptList
        desktopApi={{ copyText, copyRichText }}
        entries={[
          {
            type: "message",
            id: "message-rich-copy",
            role: "assistant",
            text: messageText,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledWith({
        text: messageText,
        html: expect.stringContaining("<strong>not via</strong>"),
      });
    });
    expect(copyText).not.toHaveBeenCalled();
  });

  it("preserves boundary whitespace when copying a full message", async () => {
    const copyText = vi.fn(async () => undefined);
    const messageText = "\n  Replay this prompt exactly.  \n\n";

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-whitespace",
            role: "user",
            text: messageText,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(messageText);
    });
  });

  it("preserves whitespace-only text parts when copying a multipart message", async () => {
    const copyText = vi.fn(async () => undefined);

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-whitespace-parts",
            role: "assistant",
            text: "",
            parts: [
              {
                type: "text",
                text: "  ",
              },
              {
                type: "text",
                text: "\nkeep this boundary\n",
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("  \n\n\nkeep this boundary\n");
    });
  });

  it("copies failed activity details from the transcript", async () => {
    const copyText = vi.fn(async () => undefined);

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "activity",
            id: "turn-failed:turn-1",
            summary: "Turn failed",
            status: "failed",
            tone: "warning",
            details: [
              {
                id: "turn-failed:turn-1:detail",
                kind: "read",
                label: "json-rpc error (-32603): Internal error: invalid API key",
                status: "failed",
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const activity = screen.getByText("Turn failed").closest(".transcript-activity");
    expect(activity).toHaveClass("transcript-activity--warning");

    fireEvent.click(screen.getByRole("button", { name: "Copy activity" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "Turn failed\njson-rpc error (-32603): Internal error: invalid API key"
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Turn failed/i }));

    expect(
      screen.getByText("json-rpc error (-32603): Internal error: invalid API key")
    ).toBeInTheDocument();
  });

  it("preserves reference-style links inside split wide markdown tables", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-reference-table",
            role: "assistant",
            text: `Review summary.\n\n| # | Sev | File | Issue | Fix |
|---:|:---:|---|---|---|
| 1 | P1 | [Invoice dispatcher][invoice-dispatcher] | A retry-suppressed invoice falls through to the standard path because fallback only checks \`queuedInvoices.isEmpty\`. | Keep reference-style file links clickable after table splitting. |

[invoice-dispatcher]: /Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:48`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    expect(articles).toHaveLength(2);
    expect(articles[1]).toHaveClass("transcript-message--table-wide");
    expect(screen.getByRole("link", { name: "Invoice dispatcher" })).toHaveAttribute(
      "href",
      "file:///Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:48"
    );
    expect(container).not.toHaveTextContent("[invoice-dispatcher]:");
  });

  it("preserves indented code blocks around split wide markdown tables", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-indented-code-table",
            role: "assistant",
            text: `Before:\n\n    pnpm test before\n\n${wideMarkdownTable}\n\nAfter:\n\n    pnpm test after`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    expect(articles).toHaveLength(3);
    expect(articles[1]).toHaveClass("transcript-message--table-wide");
    expect(container.querySelectorAll("pre code")).toHaveLength(2);
    expect(screen.getByText("pnpm test before", { selector: "pre code" })).toBeInTheDocument();
    expect(screen.getByText("pnpm test after", { selector: "pre code" })).toBeInTheDocument();
  });

  it("leaves compact markdown tables inside normal readable bubbles", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-compact-table",
            role: "assistant",
            text: `Compact summary:\n\n${compactMarkdownTable}`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    expect(articles).toHaveLength(1);
    expect(articles[0]).not.toHaveClass("transcript-message--table");
    expect(articles[0]).not.toHaveClass("transcript-message--table-wide");
    expect(container.querySelector("table.thread-markdown__table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Key" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Billing" })).toBeInTheDocument();
  });

  it("marks oversized markdown tables as wide so they can scroll inside the table bubble", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-oversized-table",
            role: "assistant",
            text: oversizedMarkdownTable,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const tableArticle = container.querySelector("article.transcript-message--table");
    expect(tableArticle).toHaveClass("transcript-message--table-wide");
    expect(container.querySelector(".thread-markdown__table-scroll")).toBeInTheDocument();
    expect(
      screen.getByText("north-america-invoice-pacing-window-retry-suppressed-001")
    ).toBeInTheDocument();
  });

  it("does not split table-looking text inside fenced code blocks", () => {
    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-code-table",
            role: "assistant",
            text: "```md\n| Key | Value |\n|---|---|\n| Mode | Shadow |\n```",
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    expect(container.querySelectorAll("article.transcript-message--assistant")).toHaveLength(1);
    expect(container.querySelector("article.transcript-message--table")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("pre code")).toHaveTextContent("| Key | Value |");
  });

  it("marks wide GFM tables with short single-dash delimiters and escaped pipes as wide", () => {
    const shortDelimiterTable = [
      "| Metric \\| Scope | Col A | Col B | Col C |",
      "| - | :-: | -: | :- |",
      "| Latency | 12ms | 18ms | OK |",
    ].join("\n");

    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-short-delim-table",
            role: "assistant",
            text: `Summary:\n\n${shortDelimiterTable}`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const tableArticle = container.querySelector("article.transcript-message--table");
    expect(tableArticle).toHaveClass("transcript-message--table-wide");
    expect(tableArticle?.querySelector("table.thread-markdown__table")).toBeInTheDocument();
  });

  it("keeps compact 3-column tables with CRLF endings or surrounding spaces out of wide-table breakout", () => {
    const compactCrlfTable = [
      "  | Key | Env | Mode |  ",
      "  | --- | --- | --- |  ",
      "  | API | Prod | On |  ",
    ].join("\r\n");

    const { container } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-compact-crlf-table",
            role: "assistant",
            text: `Summary:\r\n\r\n${compactCrlfTable}`,
          },
        ]}
        loading={false}
        loadingMore={false}
        onLoadOlder={async () => undefined}
      />
    );

    const articles = container.querySelectorAll("article.transcript-message--assistant");
    expect(articles).toHaveLength(1);
    expect(articles[0]).not.toHaveClass("transcript-message--table");
    expect(articles[0]).not.toHaveClass("transcript-message--table-wide");
    expect(container.querySelector("table.thread-markdown__table")).toBeInTheDocument();
  });

  it("opens transcript file links with the OS default and provides a separate editor action", async () => {
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const openPath = vi.fn(async () => ({ opened: true as const }));

    render(
      <TranscriptList
        applications={{
          editors: [
            {
              id: "vscode",
              kind: "editor",
              name: "VS Code",
              source: "application",
              appPath: "/Applications/Visual Studio Code.app",
              canOpenWorkspace: true,
            },
            {
              id: "zed",
              kind: "editor",
              name: "Zed",
              source: "application",
              appPath: "/Applications/Zed.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "zed", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication, openPath }}
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "I updated [AGENTS.md](/repo/PwrAgent/AGENTS.md:17).",
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }));
    expect(openPath).toHaveBeenCalledExactlyOnceWith({ path: "/repo/PwrAgent/AGENTS.md" });
    expect(openApplication).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }), { altKey: true });

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        applicationId: "zed",
        kind: "editor",
        targetPath: "/repo/PwrAgent/AGENTS.md",
        targetLine: 17,
        targetColumn: undefined,
      });
    });
    expect(openPath).toHaveBeenCalledTimes(1);
  });

  it("does not turn pasted plan paths into transcript links", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Use docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md for the fix.",
          },
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: false,
          hasPreviousPage: false,
        }}
        threadId="thread-1"
        onLoadOlder={vi.fn(async () => undefined)}
      />
    );

    expect(
      screen.getByText(
        "Use docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md for the fix."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("renders inline image previews and opens them on demand", () => {
    const onOpenImage = vi.fn();
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    const secondDataUrl = "data:image/png;base64,d29ybGQ=";

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Describe this image",
            parts: [
              {
                type: "text",
                text: "Describe this image"
              },
              {
                type: "image",
                url: dataUrl,
                alt: "Transcript screenshot"
              },
              {
                type: "image",
                url: secondDataUrl,
                alt: "Second transcript screenshot"
              }
            ]
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "",
            parts: [
              {
                type: "image",
                url: "https://example.com/thread-image.png",
                alt: "Assistant image"
              }
            ]
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onOpenImage={onOpenImage}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("Describe this image")).toBeInTheDocument();
    expect(screen.getByAltText("Transcript screenshot")).toHaveAttribute(
      "src",
      "blob:transcript-image"
    );
    expect(screen.getByAltText("Second transcript screenshot")).toHaveAttribute(
      "src",
      "blob:transcript-image"
    );
    expect(screen.getByAltText("Assistant image")).toBeInTheDocument();
    expect(createObjectURLMock).toHaveBeenCalledTimes(2);
    expect(
      screen.getByAltText("Transcript screenshot").closest(".transcript-message__image-grid")
    ).toBe(
      screen.getByAltText("Second transcript screenshot").closest(".transcript-message__image-grid")
    );

    fireEvent.click(screen.getByAltText("Transcript screenshot").closest("button")!);

    expect(onOpenImage).toHaveBeenCalledWith({
      type: "image",
      url: dataUrl,
      alt: "Transcript screenshot"
    });
  });

  it("shows a copyable source when an inline image fails to load", async () => {
    const copyText = vi.fn(async () => undefined);
    const fileUrl =
      "file:///Users/test/.pwragent/profiles/dev/state/image-inputs/missing.png";
    const renderUrl = `pwragent-image://file/${encodeURIComponent(fileUrl)}`;

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "What's in this?",
            parts: [
              {
                type: "text",
                text: "What's in this?",
              },
              {
                type: "image",
                url: renderUrl,
                alt: "Missing transcript image",
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const image = screen.getByAltText("Missing transcript image");
    expect(image).toHaveAttribute("src", renderUrl);

    fireEvent.error(image);

    await waitFor(() => {
      expect(screen.getByText("Image failed to load")).toBeInTheDocument();
    });
    expect(
      screen.getByText("/Users/test/.pwragent/profiles/dev/state/image-inputs/missing.png")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy image path" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "/Users/test/.pwragent/profiles/dev/state/image-inputs/missing.png"
      );
    });
  });

  it("shows an unavailable image's reason without loading its URL", () => {
    const onOpenImage = vi.fn();
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "Here it is.",
            parts: [
              { type: "text", text: "Here it is." },
              {
                type: "image",
                url: "pwrsnap://capture/cap_1/composite",
                alt: "composite capture",
                unavailableReason: "PwrSnap image unavailable. The PwrSnap session that returned it has ended.",
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
        onOpenImage={onOpenImage}
      />
    );

    expect(screen.getByText(
      "PwrSnap image unavailable. The PwrSnap session that returned it has ended.",
    )).toBeInTheDocument();
    expect(screen.queryByAltText("composite capture")).toBeNull();
    expect(document.querySelector('img[src^="pwrsnap:"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand transcript image/ })).toBeNull();
  });

  // An older federation peer forwards these raw, without a reason.
  it("never loads a raw PwrSnap or legacy loopback image URL", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "Here it is.",
            parts: [
              { type: "text", text: "Here it is." },
              { type: "image", url: "http://127.0.0.1:51729/media?grant=old&signature=old", alt: "old capture" },
              { type: "image", url: "pwrsnap://capture/cap_1/composite", alt: "new capture" },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getAllByText("PwrSnap image unavailable.")).toHaveLength(2);
    expect(document.querySelectorAll("img")).toHaveLength(0);
  });

  it("shows the owner path when a federated inline image fails to load", async () => {
    const fileUrl =
      "file:///Users/owner/.pwragent/profiles/default/state/image-inputs/missing.png";
    const ownerUrl = `pwragent-image://file/${encodeURIComponent(fileUrl)}`;
    const renderUrl =
      `pwragent-image://federation/owner_one/${encodeURIComponent(ownerUrl)}`;

    render(
      <TranscriptList
        entries={[{
          type: "message",
          id: "message-1",
          role: "user",
          text: "What's in this?",
          parts: [{
            type: "image",
            url: renderUrl,
            alt: "Missing federated transcript image",
          }],
        }]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.error(screen.getByAltText("Missing federated transcript image"));

    await waitFor(() => {
      expect(
        screen.getByText(
          "/Users/owner/.pwragent/profiles/default/state/image-inputs/missing.png"
        )
      ).toBeInTheDocument();
    });
  });

  it("renders pending status inside the transcript list", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "What can this skill do?"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Waiting for the app server…"
        runningTurnUsageText="Usage so far: 1,100 uncached in · 1,900 cached · 50 out"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("status")).toHaveTextContent("Waiting for the app server…");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Usage so far: 1,100 uncached in · 1,900 cached · 50 out"
    );
    expect(screen.getByRole("status").querySelector(".thinking-scanner")).not.toBeNull();
    // The scroll container is a role="list", and role="status" is not a
    // permitted owned element of a list — bare, it fails axe's
    // aria-required-children for the whole transcript (the a11y gate's
    // active-thread block covers it end to end). The live region has to
    // sit inside a listitem wrapper, and that wrapper is what the
    // bottom-padding rule in app.css keys off, so it also has to be the
    // last child of the content wrapper when nothing follows it.
    const pendingItem = screen.getByRole("status").closest('[role="listitem"]');
    expect(pendingItem).toHaveClass("transcript-list__pending-item");
    expect(pendingItem).toBe(
      document.querySelector(".transcript-list__content")?.lastElementChild
    );
  });

  it("shows a timer only while waiting and restores Thinking when work resumes", () => {
    const at = Date.now() + 960_000;
    const view = (waiting: boolean) => (
      <TranscriptList
        entries={[{ type: "message", id: "start", role: "user", text: "Check the build" }]}
        prContextThread={{
          id: "timer", source: "acp:antigravity", title: "Build", titleSource: "explicit",
          inbox: { inInbox: false }, linkedDirectories: [], scheduledReturn: { at, recurring: false, waiting },
        }}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="timer"
        onLoadOlder={async () => undefined}
      />
    );
    const { rerender } = render(view(true));
    expect(screen.getByRole("status")).toHaveTextContent("Coming back in about 16 min");
    expect(screen.getByRole("status").querySelector(".thinking-scanner")).toBeNull();
    rerender(view(false));
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
  });

  it("sweeps the pending line in neutral for a peer's turn", () => {
    // Same vocabulary as the thread row's mark and the Attention readouts:
    // the accent holds the app open, a peer's turn does not. The scanner
    // still mounts — the turn is running, just not here — and only its
    // tokens change, through the modifier class.
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Keep going.",
          },
        ]}
        loading={false}
        loadingMore={false}
        pendingRemoteWork
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveClass("transcript-list__pending--remote");
    expect(status.querySelector(".thinking-scanner")).not.toBeNull();
  });

  // The other half of that contract. `.transcript-list__pending-item` is what
  // the bottom-padding override in app.css tests for `:last-child`, and the
  // wrapper made the pre-wrapper `.transcript-list__pending:last-child` form
  // unusable: the pending element is always the only child of its wrapper, so
  // that selector would have trimmed the over-scroll reserve even with an
  // approval card sitting below the thinking line. Assert the wrapper stops
  // being last-of-content as soon as something follows it, or nothing catches
  // a regression back to a selector that matches unconditionally.
  it("keeps the pending wrapper off the content tail when an approval follows", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "What can this skill do?"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Waiting for the app server…"
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            command: "node --version",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const pendingItem = screen.getByRole("status").closest('[role="listitem"]');
    expect(pendingItem).toHaveClass("transcript-list__pending-item");
    const contentTail =
      document.querySelector(".transcript-list__content")?.lastElementChild;
    expect(contentTail).not.toBe(pendingItem);
    expect(contentTail).toBe(
      screen.getByRole("group", { name: "Pending approval" })
    );
  });

  it("renders replayed plan progress inline in the transcript", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Show the desktop task list."
          },
          {
            type: "plan",
            id: "plan-1",
            explanation: "Keep the renderer and replay contract aligned.",
            markdown: "## Final plan\n\nUse the transcript plan renderer for durable output.",
            steps: [
              { step: "Normalize replay", status: "pending" },
              { step: "Render transcript plan card", status: "pending" },
              { step: "Verify with tests", status: "pending" }
            ]
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("0 out of 3 tasks completed")).toBeInTheDocument();
    expect(
      screen.getByText("Keep the renderer and replay contract aligned.")
    ).toBeInTheDocument();
    expect(screen.getByText("Normalize replay")).toBeInTheDocument();
    expect(screen.getByText("Render transcript plan card")).toBeInTheDocument();
    expect(screen.getByText("Verify with tests")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Final plan" })).toBeInTheDocument();
    expect(
      screen.getByText("Use the transcript plan renderer for durable output.")
    ).toBeInTheDocument();
    expect(screen.getAllByText("Pending")).toHaveLength(3);
  });

  it("renders a live assistant message before the turn is persisted", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Run npm view dive"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "pending-assistant-1",
          role: "assistant",
          text: "I ran `npm view dive`"
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("I ran")).toBeInTheDocument();
    expect(screen.getByText("npm view dive")).toBeInTheDocument();
    expect(screen.getByText("I ran").closest("article")).toHaveClass(
      "transcript-message--assistant"
    );
  });

  describe("Codex async questions", () => {
    const freeTextQuestion = {
      type: "message" as const,
      id: "call-question",
      role: "assistant" as const,
      text: "Which endpoints does the failing profile list?",
      delivery: "async" as const,
      questions: [{
        title: "Which endpoints does the failing profile list?",
        options: null,
      }],
    };
    const choiceQuestion = {
      type: "message" as const,
      id: "call-choice",
      role: "assistant" as const,
      text: "Which install policy should I use?\n- Allow one command\n- Keep policy",
      delivery: "async" as const,
      questions: [{
        title: "Which install policy should I use?",
        options: ["Allow one command", "Keep policy"],
      }],
    };
    const replyText = (itemId: string, question: string, answer: string) =>
      `<send_user_message_question_reply>\n${JSON.stringify([{
        answer,
        question,
        questionItemId: JSON.stringify(["request_user_input_async", itemId, 0]),
      }])}\n</send_user_message_question_reply>`;
    const renderList = (
      entries: AppServerThreadEntry[],
      props: Partial<Parameters<typeof TranscriptList>[0]> = {},
    ) => render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
        {...props}
      />
    );

    it("asks a free-text question with an answer field and sends a structured reply", async () => {
      // ThreadView records what the composer took and passes it back.
      const view = renderList([freeTextQuestion]);
      const onAnswerAsyncQuestions = vi.fn(async (text: string) => {
        view.rerender(
          <TranscriptList
            entries={[freeTextQuestion]}
            loading={false}
            loadingMore={false}
            threadId="thread-1"
            onLoadOlder={async () => undefined}
            onAnswerAsyncQuestions={onAnswerAsyncQuestions}
            sentAsyncQuestionAnswers={new Map(
              (parseCodexAsyncQuestionReply(text) ?? []).map((reply) => [
                reply.questionItemId,
                reply.answer,
              ]),
            )}
          />
        );
        return true;
      });
      view.rerender(
        <TranscriptList
          entries={[freeTextQuestion]}
          loading={false}
          loadingMore={false}
          threadId="thread-1"
          onLoadOlder={async () => undefined}
          onAnswerAsyncQuestions={onAnswerAsyncQuestions}
        />
      );

      const card = screen.getByRole("group", { name: "Question from Codex" });
      expect(within(card).getByText("Question")).toBeInTheDocument();
      expect(within(card).queryByText(/Choose an option/)).not.toBeInTheDocument();
      const answer = within(card).getByRole("button", { name: "Answer" });
      expect(answer).toBeDisabled();

      fireEvent.change(within(card).getByLabelText("Your answer"), {
        target: { value: "ws://mini.example:47830 first" },
      });
      fireEvent.click(answer);

      await waitFor(() => expect(onAnswerAsyncQuestions).toHaveBeenCalledWith(
        replyText(
          "call-question",
          "Which endpoints does the failing profile list?",
          "ws://mini.example:47830 first",
        ),
      ));
      expect(await within(card).findByText("Sent")).toBeInTheDocument();
      expect(within(card).getByText("ws://mini.example:47830 first")).toBeInTheDocument();
      expect(within(card).queryByLabelText("Your answer")).not.toBeInTheDocument();
    });

    it("answers on Enter, as the composer sends, and keeps Shift+Enter for a newline", async () => {
      const onAnswerAsyncQuestions = vi.fn(async () => false);
      renderList([freeTextQuestion], { onAnswerAsyncQuestions });
      const card = screen.getByRole("group", { name: "Question from Codex" });
      const field = within(card).getByLabelText("Your answer");

      // Nothing typed yet, so Enter has nothing to send.
      fireEvent.keyDown(field, { key: "Enter" });
      fireEvent.change(field, { target: { value: "First line" } });
      expect(fireEvent.keyDown(field, { key: "Enter", shiftKey: true })).toBe(true);
      expect(onAnswerAsyncQuestions).not.toHaveBeenCalled();

      expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
      await waitFor(() => expect(onAnswerAsyncQuestions).toHaveBeenCalledExactlyOnceWith(
        replyText("call-question", "Which endpoints does the failing profile list?", "First line"),
      ));
    });

    it("preselects the recommended option and lets typed text replace it", async () => {
      const onAnswerAsyncQuestions = vi.fn(async () => false);
      renderList([choiceQuestion], { onAnswerAsyncQuestions });

      const card = screen.getByRole("group", { name: "Question from Codex" });
      const recommended = within(card).getByRole("button", { name: /Allow one command/ });
      expect(recommended).toHaveAttribute("aria-pressed", "true");
      expect(recommended).toHaveTextContent("Recommended");

      fireEvent.click(within(card).getByRole("button", { name: /Keep policy/ }));
      fireEvent.click(within(card).getByRole("button", { name: "Answer" }));
      await waitFor(() => expect(onAnswerAsyncQuestions).toHaveBeenLastCalledWith(
        replyText("call-choice", "Which install policy should I use?", "Keep policy"),
      ));

      fireEvent.change(within(card).getByLabelText("Or type an answer"), {
        target: { value: "Ask me each time" },
      });
      expect(within(card).getByRole("button", { name: /Keep policy/ }))
        .toHaveAttribute("aria-pressed", "false");
      fireEvent.click(within(card).getByRole("button", { name: "Answer" }));
      await waitFor(() => expect(onAnswerAsyncQuestions).toHaveBeenLastCalledWith(
        replyText("call-choice", "Which install policy should I use?", "Ask me each time"),
      ));
      // The composer did not take either reply, so the controls stay.
      expect(within(card).getByLabelText("Or type an answer")).toHaveValue("Ask me each time");

      // Pressing the chosen option again leaves the question unanswered.
      fireEvent.click(within(card).getByRole("button", { name: /Keep policy/ }));
      fireEvent.click(within(card).getByRole("button", { name: /Keep policy/ }));
      expect(within(card).getByRole("button", { name: /Keep policy/ }))
        .toHaveAttribute("aria-pressed", "false");
      expect(within(card).getByRole("button", { name: "Answer" })).toBeDisabled();
    });

    it("shows a reply from the transcript as the answer, not as raw envelope text", () => {
      renderList([
        choiceQuestion,
        {
          type: "message",
          id: "user-reply",
          role: "user",
          text: replyText("call-choice", "Which install policy should I use?", "Keep policy"),
        },
      ], { onAnswerAsyncQuestions: vi.fn(async () => true) });

      const card = screen.getByRole("group", { name: "Question from Codex" });
      expect(within(card).getByText("Answered")).toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
      expect(screen.queryByText(/send_user_message_question_reply/)).not.toBeInTheDocument();
      const replyMessage = screen.getAllByText("Keep policy")
        .map((element) => element.closest("article"))
        .find((article) => article?.classList.contains("transcript-message--user"));
      expect(replyMessage).toHaveTextContent("Which install policy should I use?");
    });

    it("dismisses the questions and brings them back", () => {
      const onAsyncQuestionsDismissedChange = vi.fn();
      const onAnswerAsyncQuestions = vi.fn(async () => true);
      const view = renderList([freeTextQuestion], {
        onAnswerAsyncQuestions,
        onAsyncQuestionsDismissedChange,
      });

      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(onAsyncQuestionsDismissedChange).toHaveBeenCalledWith("call-question", true);

      view.rerender(
        <TranscriptList
          entries={[freeTextQuestion]}
          loading={false}
          loadingMore={false}
          threadId="thread-1"
          dismissedAsyncQuestionMessageIds={new Set(["call-question"])}
          onAnswerAsyncQuestions={onAnswerAsyncQuestions}
          onAsyncQuestionsDismissedChange={onAsyncQuestionsDismissedChange}
          onLoadOlder={async () => undefined}
        />
      );
      const card = screen.getByRole("group", { name: "Question from Codex" });
      expect(within(card).getByText("Dismissed")).toBeInTheDocument();
      expect(within(card).queryByLabelText("Your answer")).not.toBeInTheDocument();
      fireEvent.click(within(card).getByRole("button", { name: "Show questions" }));
      expect(onAsyncQuestionsDismissedChange).toHaveBeenLastCalledWith("call-question", false);
    });

    it("lists the options without controls where the thread cannot be answered", () => {
      renderList([choiceQuestion]);

      const card = screen.getByRole("group", { name: "Question from Codex" });
      expect(within(card).getAllByRole("listitem").map((item) => item.textContent))
        .toEqual(["Allow one command", "Keep policy"]);
      expect(within(card).queryByRole("button")).not.toBeInTheDocument();
    });

    it("keeps a commentary question in view, answerable, and reachable from its To-dos link", async () => {
      // Codex can tag the question commentary, between a finished turn's tools.
      // Folded into its work group, the card lost its controls and the To-dos
      // row had no transcript entry to scroll to.
      const turn = { id: "turn-1", status: "completed" as const, durationMs: 284_000 };
      const scrollIntoView = vi.fn();
      const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: scrollIntoView,
      });
      onTestFinished(() => {
        if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
        else delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
      });
      const onLinkedMessageHandled = vi.fn();
      renderList([
        { type: "message", id: "c1", role: "assistant", phase: "commentary", text: "Checking the lab.", turn },
        { type: "activity", id: "tool-1", summary: "Bash", details: [], turn },
        { ...freeTextQuestion, phase: "commentary", turn },
        { type: "activity", id: "tool-2", summary: "Bash", details: [], turn },
        { type: "message", id: "f1", role: "assistant", phase: "final", text: "Blocked on the lab config.", turn },
      ], {
        linkedMessageId: "call-question",
        linkedMessageRequestKey: 3,
        onAnswerAsyncQuestions: vi.fn(async () => true),
        onLinkedMessageHandled,
      });

      const card = screen.getByRole("group", { name: "Question from Codex" });
      expect(within(card).getByLabelText("Your answer")).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Answer" })).toBeInTheDocument();
      await waitFor(() => {
        expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
      });
      const item = card.closest("[data-entry-id]");
      expect(item).toHaveAttribute("data-entry-id", "call-question");
      // Not the `display: contents` list item, which has no box to scroll to.
      expect(scrollIntoView.mock.contexts).toEqual([item?.firstElementChild]);
      expect(onLinkedMessageHandled).toHaveBeenCalledTimes(1);
    });
  });

  it("replaces a transient assistant message in transcript order", () => {
    const entries = [
      {
        type: "message" as const,
        id: "message-1",
        role: "user" as const,
        text: "Inspect the image support logic",
      },
    ];
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        transientMessage={{
          type: "transientMessage",
          id: "transient-thought:turn-1",
          role: "assistant",
          phase: "commentary",
          text: "So the key logic is:",
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("So the key logic is:").closest("article")).toHaveClass(
      "transcript-message--assistant"
    );

    rerender(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        transientMessage={{
          type: "transientMessage",
          id: "transient-thought:turn-1",
          role: "assistant",
          phase: "commentary",
          text: "Tracing the image support flags.",
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.queryByText("So the key logic is:")).not.toBeInTheDocument();
    expect(screen.getByText("Tracing the image support flags.")).toBeVisible();
  });

  it("keeps settled transient segments ordered between tool invocations", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "activity",
            id: "tool-1",
            summary: "Read Composer.tsx",
            details: [],
            createdAt: 20,
            turn: { id: "turn-1", status: "in_progress" },
          },
          {
            type: "activity",
            id: "tool-2",
            summary: "Searched image support",
            details: [],
            createdAt: 40,
            turn: { id: "turn-1", status: "in_progress" },
          },
        ]}
        loading={false}
        loadingMore={false}
        transientMessages={[
          {
            type: "transientMessage",
            id: "transient-thought:turn-1:settled:1",
            role: "assistant",
            phase: "commentary",
            text: "I will inspect the composer first.",
            createdAt: 10,
            turn: { id: "turn-1", status: "in_progress" },
          },
          {
            type: "transientMessage",
            id: "transient-thought:turn-1:settled:3",
            role: "assistant",
            phase: "commentary",
            text: "The image check is in the next branch.",
            createdAt: 30,
            turn: { id: "turn-1", status: "in_progress" },
          },
        ]}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const firstThought = screen
      .getByText("I will inspect the composer first.")
      .closest("article");
    const firstTool = screen
      .getByText("Read Composer.tsx")
      .closest(".transcript-activity");
    const secondThought = screen
      .getByText("The image check is in the next branch.")
      .closest("article");
    const secondTool = screen
      .getByText("Searched image support")
      .closest(".transcript-activity");

    expect(firstThought).not.toBeNull();
    expect(firstTool).not.toBeNull();
    expect(secondThought).not.toBeNull();
    expect(secondTool).not.toBeNull();
    expect(
      firstThought!.compareDocumentPosition(firstTool!)
      & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      firstTool!.compareDocumentPosition(secondThought!)
      & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      secondThought!.compareDocumentPosition(secondTool!)
      & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("collapses completed assistant commentary before the final answer", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "commentary-1",
            role: "assistant",
            phase: "commentary",
            text: "First commentary.",
          },
          {
            type: "message",
            id: "commentary-2",
            role: "assistant",
            phase: "commentary",
            text: "Second commentary.",
          },
          {
            type: "message",
            id: "commentary-3",
            role: "assistant",
            phase: "commentary",
            text: "Third commentary.",
          },
          {
            type: "message",
            id: "final-1",
            role: "assistant",
            phase: "final",
            text: "Final answer.",
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const toggle = screen.getByRole("button", { name: "3 previous messages" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Final answer.")).toBeVisible();
    expect(screen.queryByText("First commentary.")).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("First commentary.")).toBeVisible();
    expect(screen.getByText("Second commentary.")).toBeVisible();
    expect(screen.getByText("Third commentary.")).toBeVisible();
  });

  it("keeps clickable image previews when a running turn completes and its work folds", () => {
    const image = { type: "image" as const, url: "https://example.com/after.png", alt: "After screenshot" };
    const messageImage = { type: "image" as const, url: "https://example.com/before.png", alt: "Before screenshot" };
    const turn = { id: "image-turn", status: "in_progress" as const, startedAt: Date.now() };
    const entries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "image-tool",
        summary: "Inspected screenshots",
        details: [
          { id: "image-detail", kind: "read", label: "Read screenshot", images: [image, image] },
        ],
        turn,
      },
      {
        type: "message",
        id: "image-commentary",
        role: "assistant",
        phase: "commentary",
        text: "Comparing the screenshots.",
        parts: [messageImage],
        turn,
      },
    ];
    const onOpenImage = vi.fn();
    const props = { loading: false, loadingMore: false, onLoadOlder: async () => undefined, onOpenImage };
    const view = render(<TranscriptList {...props} entries={entries} activeTurnId={turn.id} />);
    expect(screen.getAllByRole("img", { name: "After screenshot" })).toHaveLength(2);

    const completedTurn = { ...turn, status: "completed" as const, durationMs: 90_000 };
    const completedEntries: AppServerThreadEntry[] = [
      ...entries.map((entry) => ({ ...entry, turn: completedTurn })),
      { type: "message", id: "image-final", role: "assistant", phase: "final", text: "The screenshots look right.", turn: completedTurn },
    ];
    view.rerender(<TranscriptList {...props} entries={completedEntries} />);

    const toggle = screen.getByRole("button", { name: /Worked for 1m 30s/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Inspected screenshots")).not.toBeInTheDocument();
    expect(screen.getByText("The screenshots look right.")).toBeVisible();
    const previews = screen.getByRole("group", { name: "Images from previous work" });
    expect(within(previews).getAllByRole("img")).toHaveLength(2);
    fireEvent.click(within(previews).getByRole("button", { name: "Expand transcript image 1" }));
    expect(onOpenImage).toHaveBeenCalledWith(image);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("group", { name: "Images from previous work" })).not.toBeInTheDocument();
    expect(screen.getByText("Inspected screenshots")).toBeVisible();

    fireEvent.click(toggle);
    expect(screen.getAllByRole("img", { name: "After screenshot" })).toHaveLength(1);
    expect(screen.getByRole("img", { name: "Before screenshot" })).toBeVisible();
  });

  it("keeps a stopped turn's work open until the operator folds it", () => {
    const turn = { id: "stopped-turn", status: "cancelled" as const, durationMs: 430_000 };
    const entries: AppServerThreadEntry[] = [
      { type: "activity", id: "tool-1", summary: "Read AGENTS.md", details: [], turn },
      { type: "activity", id: "tool-2", summary: "Ran cargo test", details: [], turn },
    ];
    const onExpandedWorkPhaseGroupIdsChange = vi.fn();
    const props = {
      entries,
      loading: false,
      loadingMore: false,
      threadId: "thread-1",
      onExpandedWorkPhaseGroupIdsChange,
      onLoadOlder: async () => undefined,
    };
    const view = render(<TranscriptList {...props} expandedWorkPhaseGroupIds={[]} />);

    const toggle = screen.getByRole("button", { name: /Worked for 7m 10s · 2 tool updates/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Ran cargo test")).toBeVisible();

    fireEvent.click(toggle);
    const foldedGroupIds = onExpandedWorkPhaseGroupIdsChange.mock.calls[0]?.[0];
    expect(foldedGroupIds).toHaveLength(1);

    view.rerender(<TranscriptList {...props} expandedWorkPhaseGroupIds={foldedGroupIds} />);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Ran cargo test")).not.toBeInTheDocument();
  });

  it("restores expanded work and the viewport after the transcript remounts", () => {
    const entries = [
      {
        type: "message" as const,
        id: "commentary-1",
        role: "assistant" as const,
        phase: "commentary" as const,
        text: "First commentary.",
      },
      {
        type: "message" as const,
        id: "commentary-2",
        role: "assistant" as const,
        phase: "commentary" as const,
        text: "Second commentary.",
      },
      {
        type: "message" as const,
        id: "commentary-3",
        role: "assistant" as const,
        phase: "commentary" as const,
        text: "Third commentary.",
      },
      {
        type: "message" as const,
        id: "final-1",
        role: "assistant" as const,
        phase: "final" as const,
        text: "Final answer.",
      },
    ];
    const onExpandedWorkPhaseGroupIdsChange = vi.fn();
    const firstRender = render(
      <TranscriptList
        entries={entries}
        expandedWorkPhaseGroupIds={[]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onExpandedWorkPhaseGroupIdsChange={onExpandedWorkPhaseGroupIdsChange}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "3 previous messages" }));
    const restoredGroupIds = onExpandedWorkPhaseGroupIdsChange.mock.calls[0]?.[0];
    expect(restoredGroupIds).toHaveLength(1);

    firstRender.unmount();
    render(
      <TranscriptList
        entries={entries}
        expandedWorkPhaseGroupIds={restoredGroupIds}
        loading={false}
        loadingMore={false}
        restoredViewport={{
          distanceFromBottom: 168,
          isGluedToBottom: false,
          scrollTop: 72,
        }}
        threadId="thread-1"
        onExpandedWorkPhaseGroupIdsChange={onExpandedWorkPhaseGroupIdsChange}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("button", { name: "3 previous messages" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("First commentary.")).toBeVisible();
    expect(screen.getByRole("list").scrollTop).toBe(72);
  });

  it("keeps Previous work expanded when post-turn replay replaces live entry IDs", () => {
    const turn = {
      id: "acp-turn-1",
      status: "completed" as const,
      startedAt: 1_779_400_000_000,
      completedAt: 1_779_400_002_500,
    };
    const liveEntries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "user:acp-turn-1",
        role: "user",
        text: "Inspect the project README.",
        turn,
      },
      {
        type: "activity",
        id: "live-tools-acp-turn-1-1",
        summary: "Read README.md",
        status: "completed",
        details: [
          {
            id: "read_file_1",
            kind: "read",
            label: "README.md",
            status: "completed",
          },
        ],
        turn,
      },
      {
        type: "message",
        id: "live-assistant-acp-turn-1",
        role: "assistant",
        phase: "final",
        text: "Done inspecting README.md.",
        turn,
      },
    ];
    const replayedEntries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "user:acp-turn-1",
        role: "user",
        text: "Inspect the project README.",
        turn,
      },
      {
        type: "activity",
        id: "read_file_1",
        summary: "README.md",
        status: "completed",
        details: [
          {
            id: "read_file_1:detail",
            kind: "read",
            label: "Read lines 1-80 of 200 from README.md",
            status: "completed",
          },
        ],
        turn,
      },
      {
        type: "message",
        id: "assistant:acp-turn-1:1",
        role: "assistant",
        phase: "final",
        text: "Done inspecting README.md.",
        turn,
      },
    ];

    let expandedGroupIds: string[] = [];
    const onExpandedWorkPhaseGroupIdsChange = vi.fn((next: string[]) => {
      expandedGroupIds = next;
    });
    const baseProps = {
      loading: false,
      loadingMore: false,
      threadId: "acp:gemini:acp-live-tool-thread",
      onExpandedWorkPhaseGroupIdsChange,
      onLoadOlder: async () => undefined,
    };

    const view = render(
      <TranscriptList
        {...baseProps}
        entries={liveEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
      />,
    );

    // Operator opens "Previous work" right after turn/completed while live entries are shown.
    fireEvent.click(screen.getByRole("button", { name: "Previous work" }));
    view.rerender(
      <TranscriptList
        {...baseProps}
        entries={liveEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
      />,
    );
    expect(screen.getByRole("button", { name: "Previous work" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Read README.md" })).toBeVisible();

    // Post-turn replay replaces live-tools-acp-turn-1-1 with durable read_file_1.
    view.rerender(
      <TranscriptList
        {...baseProps}
        entries={replayedEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
      />,
    );
    expect(screen.getByRole("button", { name: "Previous work" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Read lines 1-80 of 200 from README.md")).toBeVisible();

    // Clicking "Previous work" again still collapses cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Previous work" }));
    view.rerender(
      <TranscriptList
        {...baseProps}
        entries={replayedEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
      />,
    );
    expect(screen.getByRole("button", { name: "Previous work" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("anchors one active Working-for group at turn start, preserves manual collapse across streaming and revisit, and settles cleanly", () => {
    vi.useFakeTimers();
    const startedAt = 1_000_000;
    const elapsedMs = (20 * 60 + 12) * 1_000;
    vi.setSystemTime(startedAt + elapsedMs);
    const activeTurn = {
      id: "turn-long",
      status: "in_progress" as const,
      startedAt,
    };
    const userPrompt: AppServerThreadEntry = {
      type: "message",
      id: "user:turn-long",
      role: "user",
      text: "Refactor the transcript grouping.",
      turn: activeTurn,
    };
    const makeLiveEntries = (extraTool = false): AppServerThreadEntry[] => [
      userPrompt,
      {
        type: "message",
        id: "commentary-1",
        role: "assistant",
        phase: "commentary",
        text: "Inspecting active-turn grouping rules.",
        turn: activeTurn,
      },
      {
        type: "activity",
        id: "live-tools-turn-long-1",
        summary: "Edited 1 file, +8, -3",
        status: "completed",
        details: [
          {
            id: "edit-1",
            kind: "write",
            label: "Update transcript-render-items.ts",
            path: "/repo/transcript-render-items.ts",
            fileDiff: { kind: "update", additions: 8, removals: 3, diff: "@@ -1 +1 @@\n-old\n+new\n" },
          },
        ],
        turn: activeTurn,
      },
      ...(extraTool
        ? [
            {
              type: "activity" as const,
              id: "live-tools-turn-long-2",
              summary: "Ran pnpm test",
              status: "completed" as const,
              details: [
                {
                  id: "cmd-2",
                  kind: "command" as const,
                  label: "pnpm test",
                  status: "completed" as const,
                },
              ],
              turn: activeTurn,
            },
          ]
        : []),
    ];
    const replayedActiveEntries: AppServerThreadEntry[] = [
      userPrompt,
      {
        type: "message",
        id: "commentary-1",
        role: "assistant",
        phase: "commentary",
        text: "Inspecting active-turn grouping rules.",
        turn: activeTurn,
      },
      {
        type: "activity",
        id: "call_persisted_edit_1",
        summary: "Edited 1 file, +8, -3",
        status: "completed",
        details: [
          {
            id: "edit-1",
            kind: "write",
            label: "Update transcript-render-items.ts",
            path: "/repo/transcript-render-items.ts",
            fileDiff: { kind: "update", additions: 8, removals: 3, diff: "@@ -1 +1 @@\n-old\n+new\n" },
          },
        ],
        turn: activeTurn,
      },
      {
        type: "activity",
        id: "call_persisted_cmd_2",
        summary: "Ran pnpm test",
        status: "completed",
        details: [
          {
            id: "cmd-2",
            kind: "command",
            label: "pnpm test",
            status: "completed",
          },
        ],
        turn: activeTurn,
      },
    ];

    let expandedGroupIds: string[] = [];
    const onExpandedWorkPhaseGroupIdsChange = vi.fn((next: string[]) => {
      expandedGroupIds = next;
    });
    const baseProps = {
      loading: false,
      loadingMore: false,
      threadId: "thread-pwr-275",
      onExpandedWorkPhaseGroupIdsChange,
      onLoadOlder: async () => undefined,
    };

    const view = render(
      <TranscriptList
        {...baseProps}
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={startedAt}
        entries={makeLiveEntries(false)}
        expandedWorkPhaseGroupIds={expandedGroupIds}
        pendingStatusText="Thinking"
      />,
    );

    // Single top-anchored Working-for group immediately beneath the user prompt,
    // expanded by default, with only the lightweight bottom "Thinking" pulse.
    const activeToggles = screen.getAllByRole("button", { name: /^Working for 20m 12s/ });
    expect(activeToggles).toHaveLength(1);
    expect(activeToggles[0]).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Inspecting active-turn grouping rules.")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(
      screen.getByText("Refactor the transcript grouping.").compareDocumentPosition(activeToggles[0]!)
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Operator collapses the active group.
    fireEvent.click(activeToggles[0]!);
    view.rerender(
      <TranscriptList
        {...baseProps}
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={startedAt}
        entries={makeLiveEntries(true)}
        expandedWorkPhaseGroupIds={expandedGroupIds}
        pendingStatusText="Thinking"
      />,
    );
    expect(screen.getByRole("button", { name: "Working for 20m 12s · 2 tool updates" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Inspecting active-turn grouping rules.")).not.toBeInTheDocument();

    // Revisit replay replaces live-tools-* IDs with persisted IDs while still active:
    // still ONE top-anchored group, and manual collapse state stays preserved.
    view.rerender(
      <TranscriptList
        {...baseProps}
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={startedAt}
        entries={replayedActiveEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
        pendingStatusText="Thinking"
      />,
    );
    expect(screen.getAllByRole("button", { name: /^Working for 20m 12s/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Working for 20m 12s · 2 tool updates" }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");

    // Turn settles with final answer: transitions cleanly to folded "Worked for ..."
    // with the final assistant reply visible below it.
    const settledTurn = {
      id: "turn-long",
      status: "completed" as const,
      startedAt,
      completedAt: startedAt + elapsedMs,
      durationMs: elapsedMs,
    };
    const settledEntries: AppServerThreadEntry[] = [
      ...replayedActiveEntries.map((entry) => ({ ...entry, turn: settledTurn })),
      {
        type: "message",
        id: "final-answer",
        role: "assistant",
        phase: "final",
        text: "Transcript grouping is now unified.",
        turn: settledTurn,
      },
    ];
    view.rerender(
      <TranscriptList
        {...baseProps}
        entries={settledEntries}
        expandedWorkPhaseGroupIds={expandedGroupIds}
      />,
    );
    const settledToggle = screen.getByRole("button", { name: "Worked for 20m 12s · 2 tool updates" });
    expect(settledToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Transcript grouping is now unified.")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps all active commentary messages visible", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "commentary-1",
            role: "assistant",
            phase: "commentary",
            text: "First commentary.",
          },
          {
            type: "message",
            id: "commentary-2",
            role: "assistant",
            phase: "commentary",
            text: "Second commentary.",
          },
          {
            type: "message",
            id: "commentary-3",
            role: "assistant",
            phase: "commentary",
            text: "Third commentary.",
          },
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "commentary-4",
          role: "assistant",
          phase: "commentary",
          text: "Fourth commentary.",
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.queryByRole("button", { name: /previous message/ })).not.toBeInTheDocument();
    expect(screen.getByText("First commentary.")).toBeVisible();
    expect(screen.getByText("Second commentary.")).toBeVisible();
    expect(screen.getByText("Third commentary.")).toBeVisible();
    expect(screen.getByText("Fourth commentary.")).toBeVisible();
  });

  it("renders a live activity entry before the turn is persisted", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Fix the merge markers"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "pending-activity-1",
          summary: "Edited 1 file, +1, -2",
          details: [
            {
              id: "pending-detail-1",
              kind: "write",
              label: "Update useThreadSessionState.ts",
              path: "/repo/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
              fileDiff: {
                kind: "update",
                additions: 1,
                removals: 2,
                diff: [
                  "--- a/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
                  "+++ b/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
                  "@@ -1,3 +1,2 @@",
                  "-<<<<<<< HEAD",
                  "-function appendMessageEntries(",
                  "+function messageMatchesOptimisticEntry("
                ].join("\n")
              }
            }
          ]
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const toggle = screen.getByRole("button", { name: /Edited 1 file, \+1, -2/i });
    expect(toggle).toBeInTheDocument();

    fireEvent.click(toggle);

    const detailToggle = screen.getByRole("button", {
      name: /Update \/repo\/apps\/desktop\/src\/renderer\/src\/lib\/useThreadSessionState\.ts/i,
    });
    expect(detailToggle).toBeInTheDocument();
    expect(screen.getAllByText("-2")[0]).toBeInTheDocument();
    expect(screen.getAllByText("+1")[0]).toBeInTheDocument();
    expect(screen.queryByText("function messageMatchesOptimisticEntry(")).not.toBeInTheDocument();

    fireEvent.click(detailToggle);

    expect(screen.getByText("function messageMatchesOptimisticEntry(")).toBeInTheDocument();
  });

  it("inserts pending activity by event time among optimistic turn entries", () => {
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };

    render(
      <TranscriptList
        activeTurnId="turn-1"
        activeTurnStartedAt={1_000}
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Keep testing the composer."
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Used 2 tools",
            createdAt: 1_500,
            details: [
              {
                id: "detail-1",
                kind: "command",
                label: "pnpm --filter @pwragent/desktop typecheck"
              }
            ],
            turn: activeTurn
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            phase: "commentary",
            text: "The focused composer tests are green.",
            createdAt: 3_000,
            turn: activeTurn
          },
          {
            type: "activity",
            id: "activity-2",
            summary: "pnpm --filter @pwragent/desktop test",
            createdAt: 4_000,
            details: [
              {
                id: "detail-2",
                kind: "command",
                label: "pnpm --filter @pwragent/desktop test:e2e -- directory-launchpad-skills.spec.ts"
              }
            ],
            turn: activeTurn
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "pending-file-change-1",
          summary: "Changed 1 file",
          createdAt: 2_000,
          details: [
            {
              id: "pending-detail-1",
              kind: "write",
              label: "Update Composer.tsx",
              path: "/repo/apps/desktop/src/renderer/src/features/composer/Composer.tsx"
            }
          ],
          turn: activeTurn
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(
      screen.getByRole("button", { name: /Working/i }),
    ).toHaveAttribute("aria-expanded", "true");

    const transcriptText = document.body.textContent ?? "";
    const firstActivityIndex = transcriptText.indexOf("Used 2 tools");
    const changedIndex = transcriptText.indexOf("Changed 1 file");
    const commentaryIndex = transcriptText.indexOf("The focused composer tests are green.");
    const laterActivityIndex = transcriptText.indexOf("pnpm --filter @pwragent/desktop test");

    expect(firstActivityIndex).toBeGreaterThanOrEqual(0);
    expect(changedIndex).toBeGreaterThan(firstActivityIndex);
    expect(commentaryIndex).toBeGreaterThan(changedIndex);
    expect(laterActivityIndex).toBeGreaterThan(commentaryIndex);
  });

  it("waits until the earliest active work threshold before ticking elapsed labels", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const activeTurn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 10_000,
    };

    render(
      <TranscriptList
        activeTurnId="turn-1"
        activeTurnStartedAt={20_000}
        entries={[
          {
            type: "activity",
            id: "activity-1",
            summary: "Read one file",
            details: [],
            turn: activeTurn,
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.queryByText(/Working for/)).not.toBeInTheDocument();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_001);

    act(() => {
      vi.advanceTimersByTime(60_001);
    });

    expect(screen.getByText("Working for 1m 00s")).toBeInTheDocument();
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(screen.getByText("Working for 1m 01s")).toBeInTheDocument();
  });

  it("keeps just-finished live tool activity reachable when the final message arrives", async () => {
    const completedTurn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 72_000,
      durationMs: 71_000,
    };

    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Fix the transcript activity."
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Fixed.",
            turn: completedTurn,
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "tool-usage-1",
          summary: "Used 2 tools",
          details: [
            {
              id: "tool-detail-1",
              kind: "command",
              label: "rg -n transcript activity"
            },
            {
              id: "tool-detail-2",
              kind: "read",
              label: "Read TranscriptList.tsx"
            }
          ],
          turn: completedTurn,
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const workGroup = screen.getByRole("button", { name: /Worked for 1m 11s/i });
    expect(workGroup).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Used 2 tools")).not.toBeInTheDocument();

    fireEvent.click(workGroup);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Used 2 tools/i })).toBeVisible();
    });
  });

  it("copies grouped work activity details through the injected desktop API", async () => {
    const copyText = vi.fn(async () => undefined);
    const completedTurn = {
      id: "turn-1",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 72_000,
      durationMs: 71_000,
    };

    render(
      <TranscriptList
        desktopApi={{ copyText }}
        entries={[
          {
            type: "activity",
            id: "tool-usage-1",
            summary: "Used 2 tools",
            details: [
              {
                id: "tool-detail-1",
                kind: "command",
                label: "rg -n transcript activity",
              },
            ],
            turn: completedTurn,
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Fixed.",
            turn: completedTurn,
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Worked for 1m 11s/i }));
    fireEvent.click(screen.getByRole("button", { name: "Copy activity" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "Used 2 tools\nrg -n transcript activity"
      );
    });
  });

  it("passes directory paths to ungrouped activities", () => {
    const absolutePath = "/repo/worktree/PwrAgnt/apps/desktop/src/main.ts";

    render(
      <TranscriptList
        directoryPaths={["/repo/PwrAgnt", "/repo/worktree/PwrAgnt"]}
        entries={[
          {
            type: "activity",
            id: "ungrouped-relative-path",
            summary: `Read \`${absolutePath}\``,
            details: [
              {
                id: "ungrouped-relative-path:detail",
                kind: "read",
                label: `Read \`${absolutePath}\``,
                path: absolutePath,
              },
            ],
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Read `apps/desktop/src/main.ts`" }),
    ).toBeInTheDocument();
  });

  it("passes directory paths to activities inside a work phase group", async () => {
    const absolutePath = "/repo/worktrees/PwrAgnt/apps/desktop/src/renderer/App.tsx";
    const completedTurn = {
      id: "turn-relative-path",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 3_000,
      durationMs: 2_000,
    };

    render(
      <TranscriptList
        directoryPaths={["/repo/PwrAgnt", "/repo/worktrees/PwrAgnt"]}
        entries={[
          {
            type: "activity",
            id: "read-relative-path",
            summary: `Read \`${absolutePath}\``,
            details: [
              {
                id: "read-relative-path:detail",
                kind: "read",
                label: `Read \`${absolutePath}\``,
                path: absolutePath,
              },
            ],
            turn: completedTurn,
          },
          {
            type: "message",
            id: "message-relative-path",
            role: "assistant",
            text: "Done.",
            turn: completedTurn,
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous work" }));

    // A one-call activity in a group is a row of the group, not a header.
    await waitFor(() => {
      expect(
        screen.getByText("Read `apps/desktop/src/renderer/App.tsx`"),
      ).toBeVisible();
    });
    expect(screen.queryByText(absolutePath, { exact: false })).toBeNull();
  });

  it("anchors a freshly loaded transcript to the newest entry", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Show me the current desktop thread shell"
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Explored 2 files, ran 1 command",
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
              },
              {
                id: "detail-3",
                kind: "command",
                label: "pwd && rg --files"
              }
            ]
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "The desktop shell is live and listing Codex threads."
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");

    expect(list.scrollTop).toBe(480);
    expect(scrollToMock).not.toHaveBeenCalled();
  });

  it("collapses activity details by default and toggles them inline", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "activity",
            id: "activity-1",
            summary: "Explored 3 files",
            details: [
              {
                id: "detail-1",
                kind: "read",
                label: "Read TranscriptActivity.tsx"
              },
              {
                id: "detail-2",
                kind: "read",
                label: "Read TranscriptList.tsx"
              },
              {
                id: "detail-3",
                kind: "command",
                label: "Searched transcript-activity"
              }
            ]
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const toggle = screen.getByRole("button", { name: /Explored 3 files/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Read TranscriptActivity.tsx")).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Read TranscriptActivity.tsx")).toBeInTheDocument();
    expect(screen.getByText("Read TranscriptList.tsx")).toBeInTheDocument();
    expect(screen.getByText("Searched transcript-activity")).toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Read TranscriptActivity.tsx")).not.toBeInTheDocument();
  });

  it("restores a session-owned activity disclosure after remount", () => {
    const entry = {
      type: "activity" as const,
      id: "turn-usage-1",
      summary: "Turn usage: 1,000 uncached in · 2,000 cached",
      details: [
        {
          id: "usage-detail-1",
          kind: "read" as const,
          label: "Input: 3,000 tokens",
        },
      ],
    };
    const onExpandedActivityIdsChange = vi.fn();
    const firstRender = render(
      <TranscriptList
        entries={[entry]}
        expandedActivityIds={[]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onExpandedActivityIdsChange={onExpandedActivityIdsChange}
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Turn usage/i }));
    expect(onExpandedActivityIdsChange).toHaveBeenCalledWith(["turn-usage-1"]);

    firstRender.unmount();
    render(
      <TranscriptList
        entries={[entry]}
        expandedActivityIds={["turn-usage-1"]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onExpandedActivityIdsChange={onExpandedActivityIdsChange}
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("button", { name: /Turn usage/i }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Input: 3,000 tokens")).toBeInTheDocument();
  });

  it("renders pending same-turn work before a persisted final assistant reply", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Are there two websocket layers?",
            turn: { id: "turn-1", status: "completed" }
          },
          {
            type: "message",
            id: "assistant-final-1",
            role: "assistant",
            phase: "final",
            text: "Yes, there are two separate websocket layers.",
            turn: { id: "turn-1", status: "completed" }
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingProtocolActivityEntries={[{
          type: "activity",
          id: "protocol-activity-1",
          summary: "MCP status updates (3)",
          status: "completed",
          details: [
            {
              id: "mcp-status-1",
              kind: "command",
              label: "MCP server status updated",
              status: "completed"
            }
          ],
          turn: { id: "turn-1", status: "completed" }
        }]}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const workGroup = screen.getByRole("button", { name: /Previous work/i });
    const finalReply = screen.getByText("Yes, there are two separate websocket layers.");

    expect(
      workGroup.compareDocumentPosition(finalReply) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(workGroup).toHaveAttribute("aria-expanded", "false");
  });

  it("replaces a persisted entry when pending protocol activity has the same id", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "activity",
            id: "live-mcp-protocol-status",
            summary: "MCP server starting",
            status: "in_progress",
            details: [
              {
                id: "mcp-status-context7",
                kind: "command",
                label: "MCP context7 starting",
                status: "in_progress"
              }
            ]
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingProtocolActivityEntries={[{
          type: "activity",
          id: "live-mcp-protocol-status",
          summary: "MCP server ready",
          status: "completed",
          details: [
            {
              id: "mcp-status-context7",
              kind: "command",
              label: "MCP context7 ready",
              status: "completed"
            }
          ]
        }]}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getAllByRole("button", { name: /MCP server ready/i })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /MCP server starting/i })).not.toBeInTheDocument();
  });

  it("keeps a pending tool below the earlier pending assistant message that started first", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Run npm view dive pls",
            turn: { id: "turn-1", status: "in_progress" }
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "live-tools-turn-1",
          createdAt: 1_777_480_902_942,
          summary: "Ran 1 command",
          status: "completed",
          details: [
            {
              id: "call-dive",
              kind: "command",
              label: "npm view dive (419ms)",
              status: "completed"
            }
          ],
          turn: { id: "turn-1", status: "in_progress" }
        }}
        pendingAssistantMessage={{
          type: "message",
          id: "commentary-1",
          role: "assistant",
          createdAt: 1_777_480_901_377,
          text: "I’ll run the package lookup directly and relay the useful parts of the output.",
          turn: { id: "turn-1", status: "in_progress" }
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const commentary = screen.getByText(
      "I’ll run the package lookup directly and relay the useful parts of the output."
    );
    const tool = screen.getByRole("button", { name: /Ran 1 command/i });

    expect(
      commentary.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("keeps later pending assistant text below an earlier final same-turn message", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Keep the visible transcript chronological.",
            createdAt: 1_777_480_900_000,
            turn: { id: "turn-1", status: "completed" }
          },
          {
            type: "message",
            id: "assistant-final-1",
            role: "assistant",
            phase: "final",
            text: "First visible assistant update.",
            createdAt: 1_777_480_902_000,
            turn: { id: "turn-1", status: "completed" }
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-pending-2",
          role: "assistant",
          text: "Second visible assistant update.",
          createdAt: 1_777_480_903_000,
          turn: { id: "turn-1", status: "completed" }
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const first = screen.getByText("First visible assistant update.");
    const second = screen.getByText("Second visible assistant update.");

    expect(
      first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("collapses completed work groups when a final message arrives while live work is still pending", async () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Investigate transcript ordering.",
            turn: {
              id: "turn-1",
              status: "completed",
              durationMs: 956_000
            }
          },
          {
            type: "message",
            id: "commentary-1",
            role: "assistant",
            phase: "commentary",
            text: "I’ll trace this from the protocol capture.",
            turn: {
              id: "turn-1",
              status: "completed",
              durationMs: 956_000
            }
          },
          {
            type: "message",
            id: "final-1",
            role: "assistant",
            phase: "final",
            text: "Found and fixed the transcript ordering issue.",
            turn: {
              id: "turn-1",
              status: "completed",
              durationMs: 956_000
            }
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "live-tools-turn-1",
          summary: "Ran 1 command",
          status: "completed",
          details: [
            {
              id: "call-1",
              kind: "command",
              label: "rg -n transcript apps/desktop",
              status: "completed"
            }
          ],
          turn: {
            id: "turn-1",
            status: "completed",
            durationMs: 956_000
          }
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const workGroup = screen.getByRole("button", { name: /Worked for 15m 56s/i });

    await waitFor(() => {
      expect(workGroup).toHaveAttribute("aria-expanded", "false");
    });
  });

  it("renders simple write diffs fully without zoom controls", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "activity",
            id: "activity-1",
            summary: "Edited 1 file",
            details: [
              {
                id: "detail-1",
                kind: "write",
                label: "Update TranscriptList.tsx",
                path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                fileDiff: {
                  kind: "update",
                  additions: 1,
                  removals: 1,
                  diff: [
                    "--- a/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                    "+++ b/apps/desktop/src/renderer/src/features/thread-detail/TranscriptList.tsx",
                    "@@ -10,6 +10,6 @@",
                    " export function TranscriptList() {",
                    "   const a = 1;",
                    "   const b = 2;",
                    "   const c = 3;",
                    "-  return a + b;",
                    "+  return a + b + c;",
                    " }"
                  ].join("\n")
                }
              }
            ]
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /Edited 1 file/i }));

    const detailToggle = screen.getByRole("button", {
      name: /Update \/repo\/apps\/desktop\/src\/renderer\/src\/features\/thread-detail\/TranscriptList\.tsx/i,
    });
    expect(detailToggle).toBeInTheDocument();
    fireEvent.click(detailToggle);

    expect(screen.getByText("const b = 2;")).toBeInTheDocument();
    expect(screen.getByText("const c = 3;")).toBeInTheDocument();
    expect(screen.queryByText("2 unmodified lines skipped")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
  });

  it("preserves the reader position when a prepend coincides with growth below it", () => {
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-2",
            role: "user",
            text: "Second message"
          },
          {
            type: "message",
            id: "message-3",
            role: "assistant",
            text: "Third message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    let prependedHeight = 0;
    mockMessageBox(list, "message-2", () => 100 + prependedHeight);
    mockMessageBox(list, "message-3", () => 170 + prependedHeight);
    list.scrollTop = 80;
    fireEvent.scroll(list);

    // The inserted rows add 160px above the reader. An image adds another
    // 60px below them in the same layout, which must not affect scrollTop.
    prependedHeight = 160;
    scrollHeight = 700;

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "user",
            text: "Second message"
          },
          {
            type: "message",
            id: "message-3",
            role: "assistant",
            text: "Third message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(240);
  });

  it("holds the reading position when an image load changes offsets without changing total height", () => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    scrollHeight = 720;
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "earlier",
            role: "user",
            text: "Earlier screenshot",
            parts: [{ type: "image", url: "https://example.invalid/load.png", alt: "Earlier screenshot" }],
          },
          { type: "message", id: "reading", role: "assistant", text: "Reading here" },
          { type: "message", id: "later", role: "user", text: "Later screenshot" },
        ]}
        loading={false}
        loadingMore={false}
        threadId="image-wrap"
        onLoadOlder={async () => undefined}
      />,
    );
    const list = screen.getByRole("list");
    let shift = 0;
    mockMessageBox(list, "earlier", () => 0);
    mockMessageBox(list, "reading", () => 100 + shift);
    mockMessageBox(list, "later", () => 170 + shift);
    scrollAwayWithScrollbar(list, 80);

    // Growing a photo line above can shrink a line below by the same amount.
    // There is no content ResizeObserver delivery for that layout.
    shift = 72;
    const frames: FrameRequestCallback[] = [];
    const animationFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      frames.push(callback));
    try {
      fireEvent.load(screen.getByAltText("Earlier screenshot"));
      act(() => {
        for (const frame of frames) frame(0);
      });
      expect(list.scrollTop).toBe(152);
    } finally {
      animationFrame.mockRestore();
    }
  });

  it("updates the folded gallery index as previews fail or arrive", () => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const turn = { id: "gallery", status: "completed" as const, startedAt: 100, completedAt: 900 };
    const entries = (names: string[]): AppServerThreadEntry[] => [
      { type: "message", id: "capture", role: "user", text: "Capture the dashboards.", turn },
      {
        type: "activity",
        id: "screenshots",
        summary: "Captured the dashboards",
        status: "completed",
        turn,
        details: [{
          id: "screenshot-result",
          kind: "read",
          label: "Screenshots",
          images: names.map((name) => ({
            type: "image",
            url: `https://example.invalid/${name}.png`,
            alt: name,
          })),
        }],
      },
      { type: "message", id: "done", role: "assistant", phase: "final", text: "Done.", turn },
    ];
    const props = {
      loading: false,
      loadingMore: false,
      threadId: "failed-gallery-images",
      onLoadOlder: async () => undefined,
    };
    const view = render(<TranscriptList {...props} entries={entries(["first", "second", "third"])} />);
    const list = screen.getByRole("list");
    const gallery = screen.getByRole("group", { name: "Images from previous work" });
    const row = gallery.closest(".transcript-list__item")!;
    const indexBuilds = vi.spyOn(row, "querySelectorAll");
    let lastTileShift = 0;
    const defaultRect = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.parentElement === gallery) {
          const index = Array.from(gallery.children).indexOf(this);
          const top = 64 * index + (index >= 2 ? lastTileShift : 0);
          return new DOMRect(0, top - list.scrollTop, 160, 60);
        }
        if (this.parentElement?.getAttribute("data-entry-id") === "done") {
          return new DOMRect(0, 350 - list.scrollTop, 160, 60);
        }
        return defaultRect.call(this);
      });
    onTestFinished(() => {
      rect.mockRestore();
    });
    scrollAwayWithScrollbar(list, 80);
    expect(indexBuilds).toHaveBeenCalledTimes(1);

    fireEvent.error(within(gallery).getByAltText("first"));
    scrollAwayWithScrollbar(list, 90);
    fireEvent.error(within(gallery).getByAltText("second"));
    scrollAwayWithScrollbar(list, 100);

    expect(within(gallery).getAllByText("Image failed to load")).toHaveLength(2);
    // Replacing one tile must do work proportional to the change.
    expect.soft(indexBuilds).toHaveBeenCalledTimes(1);

    indexBuilds.mockClear();
    fireEvent.error(within(gallery).getByAltText("third"));
    // The replacement is still the tile on the reading line. A simultaneous
    // reflow above it must be compensated even though its DOM node changed.
    lastTileShift = 48;
    view.rerender(<TranscriptList {...props} entries={entries(["first", "second", "third", "fourth"])} />);
    fireEvent.scroll(list);
    expect.soft(list.scrollTop).toBe(148);
    expect(within(gallery).getByAltText("fourth")).toBeInTheDocument();
    scrollAwayWithScrollbar(list, 172);
    // An appended tile must leave the existing block index in place.
    expect(indexBuilds).not.toHaveBeenCalled();
  });

  it("preserves the reader position when entries expand behind a pinned prompt", () => {
    const prompt = {
      type: "message" as const,
      id: "message-prompt",
      role: "user" as const,
      text: "Prompt pinned outside the contiguous window",
    };
    const lastMessage = {
      type: "message" as const,
      id: "message-last",
      role: "assistant" as const,
      text: "Newest response",
    };
    const { rerender } = render(
      <TranscriptList
        entries={[
          prompt,
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Old contiguous boundary",
          },
          lastMessage,
        ]}
        loading={false}
        loadingMore={false}
        prependAnchorId="message-2"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    let prependedHeight = 0;
    mockMessageBox(list, prompt.id, () => 0);
    mockMessageBox(list, "message-2", () => 100 + prependedHeight);
    mockMessageBox(list, lastMessage.id, () => 170 + prependedHeight);
    list.scrollTop = 80;
    fireEvent.scroll(list);

    prependedHeight = 160;
    scrollHeight = 640;

    rerender(
      <TranscriptList
        entries={[
          prompt,
          {
            type: "message",
            id: "message-1",
            role: "assistant",
            text: "New contiguous boundary",
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Old contiguous boundary",
          },
          lastMessage,
        ]}
        loading={false}
        loadingMore={false}
        prependAnchorId="message-1"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(240);
  });

  it("shows the jump-to-latest control only when the newest entry is below the viewport", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");

    expect(
      screen.queryByRole("button", { name: "Jump to latest message" })
    ).not.toBeInTheDocument();

    list.scrollTop = 0;
    fireEvent.scroll(list);

    expect(screen.getByRole("button", { name: "Jump to latest message" })).toBeInTheDocument();
  });

  it("jumps instantly to the bottom when jump-to-latest is clicked", () => {
    render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 0;
    fireEvent.scroll(list);
    scrollToMock.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Jump to latest message" }));

    // Clicking jump-to-latest goes all the way to the bottom NOW, not
    // via a smooth animation that captures a stale scrollHeight target
    // and stops partway when content grows mid-animation. The user
    // contract is single-click → at the bottom → glued.
    expect(list.scrollTop).toBe(480);
    expect(scrollToMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ behavior: "smooth" })
    );
    expect(
      screen.queryByRole("button", { name: "Jump to latest message" })
    ).not.toBeInTheDocument();
  });

  it.each(["claude", "codex"])("does not replay an old send request when restoring a %s transcript", (backend) => {
    const entries: AppServerThreadEntry[] = [
      { type: "message", id: "prompt", role: "user", text: "A previous prompt" },
      { type: "message", id: "answer", role: "assistant", text: "A completed answer" },
    ];
    const onViewportChange = vi.fn();
    const props = {
      entries,
      loading: false,
      loadingMore: false,
      onLoadOlder: async () => undefined,
      onViewportChange,
      pagination: { supportsPagination: backend === "codex", hasPreviousPage: false },
      reglueRequestKey: 1,
      threadId: `${backend}:thread-1`,
    };
    const view = render(<TranscriptList {...props} />);
    scrollAwayWithScrollbar(screen.getByRole("list"), 72);
    view.unmount();
    const restoredViewport = onViewportChange.mock.calls.at(-1)?.[0];
    expect(restoredViewport).toMatchObject({ scrollTop: 72, isGluedToBottom: false });

    const restored = render(<TranscriptList {...props} restoredViewport={restoredViewport} />);
    expect(screen.getByRole("list").scrollTop).toBe(72);
    restored.rerender(<TranscriptList {...props} restoredViewport={restoredViewport} reglueRequestKey={2} />);
    expect(screen.getByRole("list").scrollTop).toBe(scrollHeight);
  });

  it("restores the previous viewport when switching back to a cached thread", () => {
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          },
          {
            type: "message",
            id: "thread-1-message-3",
            role: "assistant",
            text: "Thread one third message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    scrollAwayWithScrollbar(list, 72);

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-2-message-1",
            role: "user",
            text: "Thread two first message"
          },
          {
            type: "message",
            id: "thread-2-message-2",
            role: "assistant",
            text: "Thread two second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-2"
        onLoadOlder={async () => undefined}
      />
    );

    list.scrollTop = 18;
    fireEvent.scroll(list);

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          },
          {
            type: "message",
            id: "thread-1-message-3",
            role: "assistant",
            text: "Thread one third message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(72);
  });

  it("restores a scrolled-away thread to its saved viewport", () => {
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 60;
    fireEvent.scroll(list);

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-2-message-1",
            role: "user",
            text: "Thread two first message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-2"
        onLoadOlder={async () => undefined}
      />
    );

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(60);
  });

  it("does not re-arm auto-scroll while a cached transcript is refreshing", () => {
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          },
          {
            type: "message",
            id: "thread-1-message-3",
            role: "assistant",
            text: "Thread one third message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    scrollAwayWithScrollbar(list, 72);
    scrollToMock.mockClear();

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          },
          {
            type: "message",
            id: "thread-1-message-3",
            role: "assistant",
            text: "Thread one third message"
          }
        ]}
        loading={true}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    scrollHeight = 640;

    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "thread-1-message-1",
            role: "user",
            text: "Thread one first message"
          },
          {
            type: "message",
            id: "thread-1-message-2",
            role: "assistant",
            text: "Thread one second message"
          },
          {
            type: "message",
            id: "thread-1-message-3",
            role: "assistant",
            text: "Thread one third message"
          },
          {
            type: "message",
            id: "thread-1-message-4",
            role: "assistant",
            text: "Thread one fourth message"
          }
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(72);
    expect(scrollToMock).not.toHaveBeenCalled();
  });

  it("keeps following the bottom while a streamed turn grows in place", () => {
    const longEntries = Array.from({ length: 24 }, (_, index) => ({
      type: "message" as const,
      id: `history-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `History message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={longEntries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);

    scrollHeight = 840;
    const entriesWithUserPrompt = [
      ...longEntries,
      {
        type: "message" as const,
        id: "user-prompt-1",
        role: "user" as const,
        text: "Please continue from here."
      }
    ];
    rerender(
      <TranscriptList
        entries={entriesWithUserPrompt}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );
    expect(list.scrollTop).toBe(840);

    list.scrollTop = 600;
    fireEvent.scroll(list);
    scrollHeight = 980;
    rerender(
      <TranscriptList
        entries={entriesWithUserPrompt}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "tool-usage-1",
          summary: "Searched 12 files",
          details: [
            {
              id: "tool-detail-1",
              kind: "command",
              label: "rg -n scroll apps/desktop/src"
            }
          ]
        }}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-1",
          role: "assistant",
          phase: "commentary",
          text: "I found the transcript scroll handling."
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );
    expect(list.scrollTop).toBe(980);

    list.scrollTop = 740;
    fireEvent.scroll(list);
    scrollHeight = 1120;
    rerender(
      <TranscriptList
        entries={entriesWithUserPrompt}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "tool-usage-1",
          summary: "Searched 12 files and read 3 files",
          details: [
            {
              id: "tool-detail-1",
              kind: "command",
              label: "rg -n scroll apps/desktop/src"
            },
            {
              id: "tool-detail-2",
              kind: "read",
              label: "Read TranscriptList.tsx"
            }
          ]
        }}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-1",
          role: "assistant",
          phase: "commentary",
          text: [
            "I found the transcript scroll handling.",
            "The pending assistant message is still streaming, so the same message id grows taller.",
            "When the viewport was already pinned to the bottom, that growth should keep moving the viewport."
          ].join(" ")
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(1120);
  });

  it("preserves selected assistant text across equivalent live transcript refreshes", () => {
    const stableSkills: [] = [];
    const assistantMessage = {
      type: "message" as const,
      id: "assistant-selection-1",
      role: "assistant" as const,
      phase: "final" as const,
      parts: [
        {
          type: "text" as const,
          text: "Selected assistant text must remain selected while the turn keeps running."
        }
      ],
      text: "Selected assistant text must remain selected while the turn keeps running."
    };
    const { rerender } = render(
      <TranscriptList
        entries={[assistantMessage]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 100 uncached in"
        skills={stableSkills}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const paragraph = screen.getByText(assistantMessage.text);
    const selectedTextNode = paragraph.firstChild;
    expect(selectedTextNode).toBeInstanceOf(Text);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(selection?.toString()).toBe(assistantMessage.text);

    rerender(
      <TranscriptList
        entries={[
          {
            ...assistantMessage,
            parts: assistantMessage.parts.map((part) => ({ ...part }))
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 100 uncached in · 200 cached"
        skills={stableSkills}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("Usage so far: 100 uncached in · 200 cached")).toBeVisible();
    expect(screen.getByText(assistantMessage.text).firstChild).toBe(selectedTextNode);
    expect(selection?.toString()).toBe(assistantMessage.text);
  });

  it("keeps following after a new prompt is appended to a long bottom-pinned chat", () => {
    vi.useFakeTimers();
    const entries = Array.from({ length: 32 }, (_, index) => ({
      type: "message" as const,
      id: `long-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Long transcript message ${index + 1}`
    }));
    scrollHeight = 960;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 720;
    fireEvent.scroll(list);

    const entriesWithNextPrompt = [
      ...entries,
      {
        type: "message" as const,
        id: "user-prompt-2",
        role: "user" as const,
        text: "Add one more answer at the bottom."
      }
    ];
    scrollHeight = 1080;
    rerender(
      <TranscriptList
        entries={entriesWithNextPrompt}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );
    expect(list.scrollTop).toBe(1080);

    list.scrollTop = 840;
    fireEvent.scroll(list);
    scrollHeight = 1200;
    rerender(
      <TranscriptList
        entries={entriesWithNextPrompt}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-2",
          role: "assistant",
          phase: "final",
          text: "Here is the beginning of the answer."
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );
    expect(list.scrollTop).toBe(1200);

    list.scrollTop = 960;
    fireEvent.scroll(list);
    scrollHeight = 1340;
    rerender(
      <TranscriptList
        entries={entriesWithNextPrompt}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-2",
          role: "assistant",
          phase: "final",
          text: [
            "Here is the beginning of the answer.",
            "More streamed content arrived after the prompt, and following mode should keep the latest line visible."
          ].join(" ")
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    // The growing assistant preview is admitted on its next render interval.
    // Assert follow after that DOM update, rather than after raw input alone.
    expect(list.scrollTop).toBe(960);
    act(() => vi.advanceTimersByTime(100));
    expect(list.scrollTop).toBe(1340);
  });

  it("stops following the bottom as soon as the reader scrolls away", () => {
    const entries = Array.from({ length: 24 }, (_, index) => ({
      type: "message" as const,
      id: `generic-scroll-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Generic scroll transcript message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);

    list.scrollTop = 120;
    fireEvent.scroll(list);

    scrollHeight = 880;
    rerender(
      <TranscriptList
        entries={[
          ...entries,
          {
            type: "message",
            id: "assistant-live-append",
            role: "assistant",
            text: "This live append should still pull the glued transcript to the bottom."
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(120);
  });

  it("does not pull the reader back down when a streamed assistant message grows after scroll-away", () => {
    const entries = Array.from({ length: 24 }, (_, index) => ({
      type: "message" as const,
      id: `stream-scroll-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Stream scroll transcript message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-scroll-away",
          role: "assistant",
          phase: "final",
          text: "Streaming starts."
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);

    list.scrollTop = 120;
    fireEvent.scroll(list);

    scrollHeight = 920;
    rerender(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-scroll-away",
          role: "assistant",
          phase: "final",
          text: [
            "Streaming starts.",
            "More text arrived while the reader was inspecting older transcript content."
          ].join(" ")
        }}
        pendingStatusText="Thinking"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(120);
  });

  it("reglues and scrolls to bottom when a send request arrives", () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      type: "message" as const,
      id: `reglue-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Reglue transcript message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    scrollAwayWithScrollbar(list, 96);

    rerender(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        reglueRequestKey={1}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );
    expect(list.scrollTop).toBe(720);

    scrollHeight = 840;
    rerender(
      <TranscriptList
        entries={[
          ...entries,
          {
            type: "message",
            id: "reglued-user-prompt",
            role: "user",
            text: "This prompt should stay at the bottom after send."
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        reglueRequestKey={1}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(840);
  });

  it("does not reuse a consumed reglue request after the reader scrolls away", () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      type: "message" as const,
      id: `consumed-reglue-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Consumed reglue transcript message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        reglueRequestKey={1}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    expect(list.scrollTop).toBe(720);

    list.scrollTop = 120;
    fireEvent.scroll(list);

    scrollHeight = 920;
    rerender(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "consumed-reglue-stream",
          role: "assistant",
          phase: "final",
          text: "Streaming should not reuse the old send-time reglue request."
        }}
        pendingStatusText="Thinking"
        reglueRequestKey={1}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(120);
  });

  it("retains the resize subscription across streamed updates and uses current callbacks", () => {
    const callbacks: ResizeObserverCallback[] = [];
    const observe = vi.fn();
    const disconnect = vi.fn();
    const original = globalThis.ResizeObserver;
    class ResizeObserverMock {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: ResizeObserverMock,
    });
    try {
      const onLoadOlder = vi.fn(async () => undefined);
      const entries = [{ type: "message" as const, id: "prompt", role: "user" as const, text: "Hello" }];
      const view = render(
        <TranscriptList entries={[]} loading={false} loadingMore={false}
          threadId="stream" onLoadOlder={onLoadOlder} />,
      );
      expect(callbacks).toHaveLength(0);
      view.rerender(
        <TranscriptList entries={entries} loading={false} loadingMore={false}
          threadId="stream" onLoadOlder={onLoadOlder} />,
      );
      for (let index = 0; index < 50; index += 1) {
        view.rerender(
          <TranscriptList entries={entries} loading={false} loadingMore={false}
            threadId="stream" onLoadOlder={onLoadOlder}
            pendingAssistantMessage={{ type: "message", id: "reply", role: "assistant", text: `Reply ${index}` }} />,
        );
      }
      expect(callbacks).toHaveLength(1);
      expect(observe).toHaveBeenCalledTimes(2);
      expect(disconnect).not.toHaveBeenCalled();

      // The retained subscription must use the latest pagination and thread,
      // not the props captured when it was first installed.
      view.rerender(
        <TranscriptList entries={entries} loading={false} loadingMore={false}
          threadId="next" onLoadOlder={onLoadOlder}
          pagination={{ supportsPagination: true, hasPreviousPage: true }} />,
      );
      scrollHeight = 100;
      act(() => callbacks[0]([], {} as ResizeObserver));
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("list").scrollTop).toBe(100);
      view.rerender(
        <TranscriptList entries={[]} loading={false} loadingMore={false}
          threadId="empty" onLoadOlder={onLoadOlder} />,
      );
      expect(disconnect).toHaveBeenCalledTimes(1);
      view.rerender(
        <TranscriptList entries={[]} loading={false} loadingMore={false}
          pendingStatusText="Thinking" threadId="empty" onLoadOlder={onLoadOlder} />,
      );
      expect(callbacks).toHaveLength(2);
      expect(observe).toHaveBeenCalledTimes(4);
      view.unmount();
      expect(disconnect).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: original });
    }
  });

  it("keeps the bottom pinned when rendered content grows after layout", () => {
    let resizeCallback: ResizeObserverCallback | undefined;
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class ResizeObserverMock {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }

      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: ResizeObserverMock,
    });

    try {
      const entries = Array.from({ length: 18 }, (_, index) => ({
        type: "message" as const,
        id: `resize-message-${index + 1}`,
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        text: `Resize transcript message ${index + 1}`
      }));
      scrollHeight = 720;
      render(
        <TranscriptList
          entries={entries}
          loading={false}
          loadingMore={false}
          threadId="thread-1"
          onLoadOlder={async () => undefined}
        />
      );

      const list = screen.getByRole("list");
      list.scrollTop = 480;
      fireEvent.scroll(list);

      scrollHeight = 860;
      resizeCallback?.([], {} as ResizeObserver);

      expect(list.scrollTop).toBe(860);
    } finally {
      Object.defineProperty(globalThis, "ResizeObserver", {
        configurable: true,
        value: OriginalResizeObserver,
      });
    }
  });

  it.each([1, 24, 140])("keeps exact bottom alignment after remount layout shifts by %i pixels", (shift) => {
    scrollHeight = 720;
    const onViewportChange = vi.fn();
    const view = render(
      <TranscriptList entries={[{ type: "message", id: "tail", role: "assistant", text: "Cached transcript" }]}
        loading={false} loadingMore={false} threadId="restored"
        restoredViewport={{ scrollTop: 480, distanceFromBottom: 0, isGluedToBottom: true }}
        onViewportChange={onViewportChange} onLoadOlder={async () => undefined} />,
    );
    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);
    // Chromium scroll anchoring moves the viewport while hydrated rows reflow,
    // before ResizeObserver gets its turn. No user scroll occurred.
    scrollHeight += shift;
    list.scrollTop = 480 - shift;
    fireEvent.scroll(list);
    expect(list.scrollTop).toBe(scrollHeight);
    view.unmount();
    expect(onViewportChange).toHaveBeenLastCalledWith(expect.objectContaining({ isGluedToBottom: true }));
  });

  it("cancels a pending bottom-follow animation frame when bottom-glue is disabled", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    try {
      scrollHeight = 720;
      render(
        <TranscriptList
          entries={[{ type: "message", id: "tail", role: "assistant", text: "Latest reply" }]}
          loading={false}
          loadingMore={false}
          threadId="cancel-raf"
          onLoadOlder={async () => undefined}
        />,
      );
      const list = screen.getByRole("list");
      expect(frames.size).toBeGreaterThan(0);

      fireEvent.wheel(list, { deltaY: -10 });

      expect(cafSpy).toHaveBeenCalled();
      expect(frames.size).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it("detaches bottom-glue before markdown fragment links scroll while content grows", () => {
    scrollHeight = 720;
    const onViewportChange = vi.fn();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const view = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "doc",
            role: "assistant",
            text: "## Overview\n\nEarlier text.\n\n[Jump to overview](#overview)",
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="markdown-fragment-glue"
        onLoadOlder={async () => undefined}
        onViewportChange={onViewportChange}
      />,
    );
    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);

    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        scrollHeight = 840;
        list.scrollTop = 40;
        fireEvent.scroll(list);
      }),
    });
    try {
      fireEvent.click(screen.getByRole("link", { name: "Jump to overview" }));

      expect(list.scrollTop).toBe(40);
      view.unmount();
      expect(onViewportChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ scrollTop: 40, isGluedToBottom: false }),
      );
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      } else {
        delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
      }
    }
  });

  it("keeps the bottom pinned when the transcript viewport shrinks without user scroll", () => {
    const entries = Array.from({ length: 18 }, (_, index) => ({
      type: "message" as const,
      id: `viewport-resize-message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Viewport resize transcript message ${index + 1}`
    }));
    scrollHeight = 720;
    clientHeight = 240;
    render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 480;
    fireEvent.scroll(list);

    clientHeight = 154;
    fireEvent.scroll(list);

    expect(list.scrollTop).toBe(720);
    expect(screen.queryByRole("button", { name: "Jump to latest message" })).not.toBeInTheDocument();
  });

  it("does not move the reader when new messages arrive below an older viewport", () => {
    const entries = Array.from({ length: 16 }, (_, index) => ({
      type: "message" as const,
      id: `message-${index + 1}`,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Message ${index + 1}`
    }));
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    scrollAwayWithScrollbar(list, 96);

    scrollHeight = 920;
    rerender(
      <TranscriptList
        entries={[
          ...entries,
          {
            type: "message",
            id: "new-message-1",
            role: "assistant",
            text: "This arrived out of view."
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "new-message-2",
          role: "assistant",
          phase: "commentary",
          text: "This is still below the reader."
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(96);
  });

  it("re-enters bottom-following mode after the jump-to-latest button is clicked", () => {
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-3",
          role: "assistant",
          phase: "commentary",
          text: "Streaming starts."
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 80;
    fireEvent.scroll(list);
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest message" }));
    // Instant scroll: lands at scrollHeight in a single click, no
    // smooth animation that could stop partway.
    expect(list.scrollTop).toBe(720);

    fireEvent.scroll(list);
    scrollHeight = 860;
    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-3",
          role: "assistant",
          phase: "commentary",
          text: "Streaming starts. More content arrives after the jump button re-entered following mode."
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(860);
  });

  it("re-enters bottom-following mode after manually scrolling to the bottom", () => {
    scrollHeight = 720;
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-4",
          role: "assistant",
          phase: "commentary",
          text: "Streaming starts."
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    list.scrollTop = 80;
    fireEvent.scroll(list);
    list.scrollTop = 480;
    fireEvent.scroll(list);

    scrollHeight = 860;
    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "First message"
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "Second message"
          }
        ]}
        loading={false}
        loadingMore={false}
        pendingAssistantMessage={{
          type: "message",
          id: "assistant-stream-4",
          role: "assistant",
          phase: "commentary",
          text: "Streaming starts. Manual scrolling reached the bottom, so the next streamed chunk should stay visible."
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(860);
  });

  it("re-anchors to the bottom when navigation preview entries are replaced by the full transcript", () => {
    // Regression: opening a thread for the first time briefly shows a
    // single navigation-preview entry (lastAssistantMessage) before
    // readThread resolves with the full transcript. The preview's
    // synthetic id never appears in the full entries, so the
    // first→full transition rewrites BOTH firstMessageId and
    // lastMessageId. Previously hasGrownWhileFollowingBottom required
    // firstMessageId equality, which made the renderer conclude "no
    // change worth re-anchoring," leaving the user looking at the top
    // of a thread they expected to open at the bottom.
    scrollHeight = 240;
    const { rerender } = render(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "preview-assistant",
            role: "assistant",
            text: "Preview of the last assistant message from the navigation snapshot.",
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const list = screen.getByRole("list");
    // No assertion about the initial scrollTop here: jsdom doesn't clamp
    // scrollTop to (scrollHeight - clientHeight) the way Chromium does,
    // so the value after the preview-only render isn't meaningful. The
    // contract under test is the AFTER-rerender scrollTop, below.

    scrollHeight = 4800;
    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "msg-1",
            role: "user",
            text: "Real first message",
          },
          {
            type: "message",
            id: "msg-2",
            role: "assistant",
            text: "Real assistant reply",
          },
          {
            type: "message",
            id: "msg-3",
            role: "user",
            text: "Real follow-up",
          },
          {
            type: "message",
            id: "msg-final",
            role: "assistant",
            text: "Real last message — different id than the preview.",
          },
        ]}
        loading={false}
        loadingMore={false}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(list.scrollTop).toBe(4800);
    expect(
      screen.queryByRole("button", { name: "Jump to latest message" })
    ).not.toBeInTheDocument();
  });

  it("renders a reported ACP MCP operation as a tool approval", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            prompt: "Antigravity wants to use an MCP tool.\n\nRead pull request #42.",
            acpMcpToolName: "mcp_pwragent_get_pull_request",
            acpPermissionOptions: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("MCP tool approval")).toBeInTheDocument();
    expect(screen.getByText("mcp_pwragent_get_pull_request")).toBeInTheDocument();
    expect(screen.getByText("Read pull request #42.")).toBeInTheDocument();
    expect(screen.queryByText("Command:")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });

  it("renders unwrapped MCP tool name, redacted arguments, and scoped conversation grant", () => {
    const { container } = render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-wrapped-1",
            prompt: "Antigravity wants to use the PwrAgent tool update_review_item.\n\nSettle finding 1 as addressed",
            acpMcpToolName: "update_review_item",
            acpMcpToolDetail: JSON.stringify({ id: "review-1", itemId: "finding-1", status: "addressed" }, null, 2),
            acpPermissionOptions: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              {
                optionId: "pwragent_allow_tool_for_thread",
                name: "Allow update_review_item for this conversation",
                kind: "allow_always",
              },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByText("MCP tool approval")).toBeInTheDocument();
    const codeText = container.querySelector(".transcript-request pre code")?.textContent ?? "";
    expect(codeText).toContain("update_review_item");
    expect(codeText).toContain("\"status\": \"addressed\"");
    expect(codeText).not.toContain("mcp_pwragent_call_pwragent_tool");
    expect(
      screen.getByRole("button", { name: "Allow update_review_item for this conversation" }),
    ).toBeInTheDocument();
  });

  it("shows command approval reason and command when no prompt is provided", () => {
    const { container } = render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            reason: "Network access is required.",
            command: "/bin/zsh -lc 'npm view dive'",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.getByText("Run command")).toBeInTheDocument();
    expect(screen.getByText(/Network access is required/)).toBeInTheDocument();
    expect(screen.queryByText("Command:")).not.toBeInTheDocument();
    expect(screen.queryByText("item/commandExecution/requestApproval")).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-request pre code")).toHaveTextContent(
      "npm view dive"
    );
    expect(screen.queryByText(/\/bin\/zsh -lc/)).not.toBeInTheDocument();
  });

  it("shows command approval prompt and command when both are provided", () => {
    const { container } = render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            prompt: "Kimi Code CLI wants to run Bash",
            command: "node --version && pnpm --version",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.getByText("Kimi Code CLI wants to run Bash")).toBeInTheDocument();
    expect(screen.queryByText("Command:")).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-request pre code")).toHaveTextContent(
      "node --version && pnpm --version"
    );
  });

  it("renders a durable command prefix inside the overflow menu as a structured action", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            command: "python -m unittest package.tests.test_first package.tests.test_second",
            availableDecisions: [
              "accept",
              {
                acceptWithExecpolicyAmendment: {
                  execpolicy_amendment: [
                    "python",
                    "-m",
                    "unittest",
                    "package.tests.test_first",
                    "package.tests.test_second",
                  ],
                },
              },
              "cancel",
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("button", { name: "Decline" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More" }));

    const action = screen.getByRole("menuitem", {
      name: "Always allow prefix: python -m unittest package.tests.test_first package.tests.test_second",
    });
    expect(action.querySelector(".transcript-request__menu-item-label")).toHaveTextContent(
      "Always allow prefix"
    );
    expect(action.querySelector(".transcript-request__menu-item-detail")).toHaveTextContent(
      "python -m unittest package.tests.test_first package.tests.test_second"
    );
  });

  it("keeps a Windows durable command prefix bounded and leads with the command", () => {
    const powershell =
      "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.4.0_x64__8wekyb3d8bbwe\\pwsh.exe";
    const command =
      "Get-ChildItem -Force | Select-Object Name,Mode; Get-ChildItem -Recurse -Filter AGENTS.md";

    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            command,
            availableDecisions: [
              "accept",
              {
                acceptWithExecpolicyAmendment: {
                  execpolicy_amendment: [powershell, "-Command", command],
                },
              },
              "cancel",
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const action = screen.getByRole("menuitem", {
      name: `Always allow prefix: ${powershell} -Command ${command}`,
    });
    expect(action.querySelector(".transcript-request__menu-item-label")).toHaveTextContent(
      "Always allow prefix"
    );
    expect(action.querySelector(".transcript-request__menu-item-detail")).toHaveTextContent(
      command
    );
    expect(action.querySelector(".transcript-request__menu-item-detail")).not.toHaveTextContent(
      powershell
    );
  });

  it("derives Kimi approval commands from prompt text when command is a shell title without duplicating it", () => {
    const { container } = render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            prompt: "Requesting approval to Running: npm view pnpm",
            command: "Bash",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(card).toBeInTheDocument();
    expect(screen.queryByText(/Requesting approval to Running:/)).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-request pre code")).toHaveTextContent(
      "npm view pnpm"
    );
    expect(container.querySelector(".transcript-request pre code")).not.toHaveTextContent(
      "Bash"
    );
  });

  it("prefers parsed command actions for command approval display", () => {
    const { container } = render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            reason: "Network access is required.",
            command: "/bin/zsh -lc 'npm view dive'",
            commandActions: [
              {
                type: "search",
                command: "npm view dive",
              },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.queryByText("Command:")).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-request pre code")).toHaveTextContent(
      "npm view dive"
    );
    expect(screen.queryByText(/\/bin\/zsh -lc/)).not.toBeInTheDocument();
  });

  it("shows file-change approval paths relative to the thread directory", () => {
    render(
      <TranscriptList
        directoryPaths={["/repo/pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            reason: "Write access is required.",
            grantRoot: "/repo/pwragent",
            path: "/repo/pwragent/.github/PULL_REQUEST_TEMPLATE.md",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.getByText("Edit file")).toBeInTheDocument();
    expect(screen.getByText(/Write access is required/)).toBeInTheDocument();
    expect(screen.getByText(".github/PULL_REQUEST_TEMPLATE.md")).toBeInTheDocument();
    expect(screen.getByText("Write root")).toBeInTheDocument();
    expect(screen.getByText(".")).toBeInTheDocument();
  });

  it("shows file-change approval context carried by the request before activity exists", () => {
    render(
      <TranscriptList
        directoryPaths={["/repo/pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            prompt: "Approve file edit?",
            changes: [
              {
                path: "/Users/fixture-user/fixtureuser_rocks.txt",
                kind: {
                  type: "update",
                  unified_diff:
                    "@@ -1 +1 @@\n-old dumb sentence\n+new dumb sentence",
                },
              },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.getByText("/Users/fixture-user/fixtureuser_rocks.txt")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Hide diff/ })).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === "CODE" && /new dumb sentence/.test(element.textContent ?? ""),
      ),
    ).toBeInTheDocument();
  });

  it("does not render an empty diff disclosure for a placeholder file add", () => {
    render(
      <TranscriptList
        directoryPaths={["C:\\repo\\pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            changes: [
              {
                path: "breakfasts/eggs/sunny-side-up.md",
                kind: {
                  type: "add",
                  content: "",
                },
              },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(
      screen.getByText("breakfasts\\eggs\\sunny-side-up.md"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /diff/ })).not.toBeInTheDocument();
  });

  it("renders raw Codex Windows Markdown lists as added lines", () => {
    render(
      <TranscriptList
        directoryPaths={["C:\\repo\\pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "approval-1",
            changes: [
              {
                path: "C:\\repo\\pwragent\\breakfasts\\eggs\\sunny-side-up.md",
                kind: { type: "add" },
                diff: [
                  "- Fry the eggs until their edges are crisp.",
                  "- Serve with toast.",
                  "",
                ].join("\n"),
              },
            ],
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(
      screen.getByText("breakfasts\\eggs\\sunny-side-up.md"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Hide diff.*\+2.*-0/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Fry the eggs until their edges are crisp/)).toBeInTheDocument();
  });

  it("shows file-change approval context inferred from the matching activity", () => {
    render(
      <TranscriptList
        directoryPaths={["/repo/pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "activity-call_123",
          summary: "Added 1 file, +1, -0",
          status: "in_progress",
          turn: { id: "turn-1", status: "in_progress" },
          details: [
            {
              id: "call_123-1",
              kind: "write",
              label: "Add pwragent-pr-refresh-body.md",
              path: "/repo/pwragent/pwragent-pr-refresh-body.md",
              status: "in_progress",
                fileDiff: {
                  kind: "add",
                  diff: "@@ -0,0 +1 @@\n+Draft PR body",
                  additions: 1,
                  removals: 0,
                },
            },
          ],
        }}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            requestId: "approval-1",
            itemId: "call_123",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending approval" })).toBeInTheDocument();
    expect(screen.getByText("Create file")).toBeInTheDocument();
    expect(screen.getByText("add")).toBeInTheDocument();
    expect(screen.getByText("pwragent-pr-refresh-body.md")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Hide diff/ })).toBeInTheDocument();
    expect(screen.getByText(/Draft PR body/)).toBeInTheDocument();
  });

  it("keeps large approval diffs collapsed until the user expands them", () => {
    const longLine = `+${"x".repeat(320)}`;

    render(
      <TranscriptList
        directoryPaths={["/repo/pwragent"]}
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingActivityEntry={{
          type: "activity",
          id: "activity-call_123",
          summary: "Updated 1 file, +1, -0",
          status: "in_progress",
          turn: { id: "turn-1", status: "in_progress" },
          details: [
            {
              id: "call_123-1",
              kind: "write",
              label: "Update pwragent-pr-refresh-body.md",
              path: "/repo/pwragent/pwragent-pr-refresh-body.md",
              status: "in_progress",
              fileDiff: {
                kind: "update",
                diff: `@@ -1 +1 @@\n${longLine}`,
                additions: 1,
                removals: 0,
              },
            },
          ],
        }}
        pendingRequest={{
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            requestId: "approval-1",
            itemId: "call_123",
          },
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("button", { name: /Show diff/ })).toBeInTheDocument();
    expect(screen.queryByText(longLine.slice(1))).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Show diff/ }));

    expect(screen.getByRole("button", { name: /Hide diff/ })).toBeInTheDocument();
    expect(screen.getByText(longLine.slice(1))).toBeInTheDocument();
  });

  it("renders pending user input without approval actions", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingUserInput={{
          method: "item/tool/requestUserInput",
          threadId: "thread-1",
          requestId: "input-request-1",
          currentIndex: 0,
          phase: "answering",
          answers: [null],
          questions: [
            {
              id: "approach",
              header: "Approach",
              question: "Which path should I take?",
              options: [
                {
                  key: "A",
                  label: "Small patch (Recommended)",
                  description: "Keep this scoped.",
                  recommended: true,
                },
              ],
              allowFreeform: false,
              secret: false,
            },
          ],
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(screen.getByRole("group", { name: "Pending input" })).toBeInTheDocument();
    expect(screen.getByText("Question 1 of 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline" })).not.toBeInTheDocument();
  });

  it("renders pending MCP interaction without shell approval actions", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pendingMcpInteraction={{
          method: "mcpServer/elicitation/request",
          threadId: "thread-1",
          requestId: "mcp-request-1",
          serverName: "playwright",
          message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
          mode: "form",
          turnId: "turn-1",
          purpose: "confirmation",
          _meta: {
            tool_description: "List, create, close, or select a browser tab.",
          },
          form: {
            empty: true,
            fields: [],
          },
          url: null,
        }}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />
    );

    expect(
      screen.getByRole("group", { name: "Pending MCP interaction" })
    ).toBeInTheDocument();
    expect(screen.getByText("MCP confirmation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  it("scrolls a thread deep link to its message and marks it for emphasis", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const onLinkedMessageHandled = vi.fn();
    render(
      <TranscriptList
        entries={[{
          type: "message",
          id: "message-to-reveal",
          role: "assistant",
          text: "Linked transcript message",
        }]}
        linkedMessageId="message-to-reveal"
        linkedMessageRequestKey={7}
        loading={false}
        loadingMore={false}
        threadId="codex:thread-1"
        onLinkedMessageHandled={onLinkedMessageHandled}
        onLoadOlder={async () => undefined}
      />,
    );

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({
        behavior: "smooth",
        block: "center",
      });
    });
    const item = screen.getByRole("listitem");
    expect(item).toHaveAttribute("data-linked-message", "true");
    // The list item is `display: contents` and has no box, so Chromium does
    // not scroll to it. The message it holds is what scrolls into view.
    expect(scrollIntoView.mock.contexts).toEqual([item.firstElementChild]);
    expect(onLinkedMessageHandled).toHaveBeenCalledTimes(1);
  });

  it("pages a receipt to its exact turn despite identical text and an entry with the same ID", async () => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    const load = vi.fn(async () => undefined);
    const handled = vi.fn();
    const view = (ids: string[]) => <TranscriptList
      entries={ids.map(id => ({ type: "message", id, role: "assistant", text: "Same output",
        turn: { id: id === "target-entry" ? "target-turn" : "other", status: "completed" } }))}
      linkedTurnId="target-turn" linkedMessageRequestKey={5} threadId="codex:thread-1"
      loading={false} loadingMore={false} onLinkedMessageHandled={handled} onLoadOlder={load}
      pagination={{ supportsPagination: true, hasPreviousPage: true, previousCursor: "page" }} />;
    const { rerender, container } = render(view(["target-turn"]));
    await waitFor(() => expect(load).toHaveBeenCalledOnce());
    expect(handled).not.toHaveBeenCalled();
    rerender(view(["target-entry", "target-turn"]));
    await waitFor(() => expect(handled).toHaveBeenCalledOnce());
    expect(container.querySelector('[data-linked-message="true"]')?.getAttribute("data-entry-id")).toBe("target-entry");
    expect(load).toHaveBeenCalledOnce();
  });

  it.each([undefined, "held-cursor"])("finds the linked turn behind local windows with cursor %s", async previousCursor => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    const load = vi.fn();
    const handled = vi.fn();
    const entries = Array.from({ length: 100 }, (_, i) => ({
      type: "message" as const, id: "entry-" + i, role: "assistant" as const, text: "Output " + i,
      turn: { id: "turn-" + i, status: "completed" as const },
    }));
    function Windowed() {
      const visible = useTranscriptWindow({
        entries, onLoadOlder: load, threadKey: "codex:thread-1",
        pagination: { supportsPagination: true, hasPreviousPage: !!previousCursor, previousCursor },
      });
      return <TranscriptList entries={visible.visibleEntries} pagination={visible.visiblePagination}
        linkedTurnId="turn-0" linkedMessageRequestKey={5} threadId="codex:thread-1"
        loading={false} loadingMore={false} onLinkedMessageHandled={handled} onLoadOlder={visible.loadOlder} />;
    }
    render(<Windowed />);
    await waitFor(() => expect(handled).toHaveBeenCalledOnce());
    expect(load).not.toHaveBeenCalled();
  });

  it("stops automatic turn lookup on a repeated server cursor and bounds a progressing server", async () => {
    const load = vi.fn(async () => undefined);
    const view = (cursor: string) => <TranscriptList
      entries={[{ type: "message", id: "new", role: "assistant", text: "Output" }]}
      linkedTurnId="unavailable" linkedMessageRequestKey={6} threadId="codex:thread-1"
      loading={false} loadingMore={false} onLoadOlder={load}
      pagination={{ supportsPagination: true, hasPreviousPage: true, previousCursor: cursor }} />;
    const { rerender } = render(view("1"));
    await screen.findByText("Search older turns");
    expect(load).toHaveBeenCalledOnce();
    for (let i = 2; i <= 6; i++) {
      rerender(view(String(i)));
      await waitFor(() => expect(load).toHaveBeenCalledTimes(Math.min(i, 5)));
    }
    expect(load).toHaveBeenCalledTimes(5);
  });

  it("loads older transcript pages while resolving a message deep link", async () => {
    const onLoadOlder = vi.fn(async () => undefined);
    render(
      <TranscriptList
        entries={[{
          type: "message",
          id: "newer-message",
          role: "assistant",
          text: "Newer message",
        }]}
        linkedMessageId="older-message"
        linkedMessageRequestKey={8}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "older-cursor",
        }}
        threadId="codex:thread-1"
        onLoadOlder={onLoadOlder}
      />,
    );

    await waitFor(() => {
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    });
  });
});

describe("TranscriptList agent commands line", () => {
  const entries = [{ type: "message" as const, id: "message-1", role: "assistant" as const, text: "The dev server is up." }];

  it("says which command is still running and links to Actions", () => {
    const onShowAgentCommands = vi.fn();
    render(
      <TranscriptList
        entries={entries}
        loading={false}
        loadingMore={false}
        agentCommandsStatus={{ count: 1, command: "pnpm dev" }}
        onShowAgentCommands={onShowAgentCommands}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );
    const line = screen.getByText("pnpm dev").closest(".transcript-list__agent-commands");
    expect(line).toHaveTextContent("pnpm dev is still running");
    // The turn is over: no scanner and no live region.
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector(".thinking-scanner")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    expect(onShowAgentCommands).toHaveBeenCalledTimes(1);
  });

  it("names a multi-line command by its first line only", () => {
    render(
      <TranscriptList entries={entries} loading={false} loadingMore={false}
        agentCommandsStatus={{ count: 1, command: "python3 - <<'PY'\nprint('audit')\nPY" }}
        onShowAgentCommands={vi.fn()} threadId="thread-1" onLoadOlder={async () => undefined} />,
    );
    const line = screen.getByText("python3 - <<'PY' …").closest(".transcript-list__agent-commands");
    expect(line).toHaveTextContent("python3 - <<'PY' … is still running");
    expect(line).not.toHaveTextContent("print('audit')");
    expect(screen.getByRole("button", { name: "Actions" })).toBeInTheDocument();
  });

  it("counts commands when it cannot name one", () => {
    const { rerender } = render(
      <TranscriptList entries={entries} loading={false} loadingMore={false}
        agentCommandsStatus={{ count: 1 }} threadId="thread-1" onLoadOlder={async () => undefined} />,
    );
    expect(screen.getByText("An agent command is still running")).toBeInTheDocument();
    rerender(
      <TranscriptList entries={entries} loading={false} loadingMore={false}
        agentCommandsStatus={{ count: 2 }} threadId="thread-1" onLoadOlder={async () => undefined} />,
    );
    expect(screen.getByText("2 agent commands are still running")).toBeInTheDocument();
  });

  it("yields to the thinking line while a turn runs", () => {
    render(
      <TranscriptList entries={entries} loading={false} loadingMore={false}
        pendingStatusText="Thinking" agentCommandsStatus={{ count: 1, command: "pnpm dev" }}
        threadId="thread-1" onLoadOlder={async () => undefined} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(screen.queryByText("pnpm dev")).toBeNull();
  });
});

describe("TranscriptList unified live thinking surface", () => {
  it("suppresses empty in-progress reasoning entries so the transcript never shifts above the pending bar", () => {
    const turn = { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 };
    const user: AppServerThreadEntry = {
      type: "message",
      id: "user-1",
      role: "user",
      text: "Check disk space",
      turn,
    };
    const emptyReasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-empty-1",
      status: "in_progress",
      summary: [],
      content: [],
      turn,
    };

    const { rerender } = render(
      <TranscriptList
        activeTurnId="turn-1"
        entries={[user, emptyReasoning]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 1,000 uncached in"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(document.querySelector(".transcript-reasoning")).toBeNull();
    const listItemsBefore = document.querySelectorAll(".transcript-list__content > [role='listitem']").length;
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");

    // Completing the empty reasoning entry removes it from optimisticEntries;
    // the visible listitem count must stay identical (zero layout shift).
    rerender(
      <TranscriptList
        activeTurnId="turn-1"
        entries={[user]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 1,000 uncached in"
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(document.querySelectorAll(".transcript-list__content > [role='listitem']").length).toBe(listItemsBefore);
  });

  it("unifies streaming tail reasoning into the pending Thinking bar and preserves expansion when settled", () => {
    const activeTurn = { id: "turn-live", status: "in_progress" as const, startedAt: 1_000 };
    const user: AppServerThreadEntry = {
      type: "message",
      id: "user-live-1",
      role: "user",
      text: "Compare hull designs",
      turn: activeTurn,
    };
    const streamingReasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-live-1",
      status: "in_progress",
      summary: ["Checking catamaran hulls and daggerboards."],
      content: [],
      turn: activeTurn,
    };

    const { rerender } = render(
      <TranscriptList
        activeTurnId="turn-live"
        entries={[user, streamingReasoning]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 2,500 uncached in"
        threadId="thread-live"
        onLoadOlder={async () => undefined}
      />,
    );

    // Only one thinking surface: no separate "Thinking…" row above the pending bar.
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(document.querySelectorAll(".transcript-reasoning")).toHaveLength(1);
    const status = screen.getByRole("status");
    expect(status).toHaveClass("transcript-list__pending");
    expect(status.querySelector(".thinking-scanner")).not.toBeNull();
    expect(status).toHaveTextContent("Thinking");
    expect(status).toHaveTextContent("Usage so far: 2,500 uncached in");
    expect(screen.getByRole("region", { name: "Latest thinking" })).toHaveTextContent(
      "Checking catamaran hulls and daggerboards.",
    );

    // Expand the full thought via the pending bar's Thinking toggle.
    const liveToggle = screen.getByRole("button", { name: /Thinking/i });
    expect(liveToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(liveToggle);
    expect(liveToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("region", { name: "Latest thinking" })).toBeNull();
    expect(document.querySelector(".transcript-reasoning__body")).toHaveTextContent(
      "Checking catamaran hulls and daggerboards.",
    );

    // When the reasoning completes and a tool starts, it settles into the
    // transcript as "Thought for 3s" while keeping its expanded state.
    const settledReasoning: AppServerThreadEntry = {
      ...streamingReasoning,
      status: "completed",
      durationMs: 3_000,
    };
    const followUpTool: AppServerThreadEntry = {
      type: "activity",
      id: "tool-after-1",
      summary: "Read hull.md",
      details: [{ id: "d-1", kind: "read", label: "Read hull.md" }],
      turn: activeTurn,
    };
    rerender(
      <TranscriptList
        activeTurnId="turn-live"
        entries={[user, settledReasoning, followUpTool]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        runningTurnUsageText="Usage so far: 2,900 uncached in"
        threadId="thread-live"
        onLoadOlder={async () => undefined}
      />,
    );

    const settledToggle = screen.getByRole("button", { name: /Thought for 3s/i });
    expect(settledToggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".transcript-reasoning__body")).toHaveTextContent(
      "Checking catamaran hulls and daggerboards.",
    );
    // The pending bar returns to plain status without a toggle button.
    expect(screen.getByRole("status").querySelector("button")).toBeNull();
  });

  it("keeps non-empty reasoning in the transcript when pending status is not Thinking or a review is active", () => {
    const activeTurn = { id: "turn-compact", status: "in_progress" as const, startedAt: 1_000 };
    const reasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-compact-1",
      status: "in_progress",
      summary: ["Preparing compaction summary."],
      content: [],
      turn: activeTurn,
    };

    const { rerender } = render(
      <TranscriptList
        activeTurnId="turn-compact"
        entries={[reasoning]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Compacting context"
        threadId="thread-compact"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Compacting context");
    expect(screen.getByRole("status").querySelector("button")).toBeNull();
    expect(screen.getByRole("button", { name: /Thinking…/i })).toBeInTheDocument();

    // Active review turns fold their reasoning inside the collapsed Reviewing group.
    const reviewTurn = { id: "turn-review", status: "in_progress" as const, startedAt: 1_000 };
    rerender(
      <TranscriptList
        activeTurnId="turn-review"
        entries={[
          {
            type: "review",
            id: "review-start-1",
            review: "Review PR #42",
            displayText: "Review PR #42",
            turn: reviewTurn,
          },
          {
            ...reasoning,
            id: "rs-review-1",
            turn: reviewTurn,
          },
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-review"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(screen.getByRole("status").querySelector("button")).toBeNull();
    expect(screen.queryByRole("region", { name: "Latest thinking" })).toBeNull();
  });

  it("hides prior SQLite augmentation markers while loading or before a bounded history window", () => {
    const oldRewind = { id: "rw-old", occurredAt: 1_000, removedTurnCount: 1 };
    const recentRewind = { id: "rw-new", occurredAt: 5_500, removedTurnCount: 2 };
    const oldPermission = {
      id: "perm-old",
      fromExecutionMode: "default" as const,
      toExecutionMode: "full-access" as const,
      status: "applied" as const,
      occurredAt: 1_200,
    };
    const oldBinding = {
      id: "bind-old",
      action: "bound" as const,
      bindingId: "b-1",
      platform: "telegram" as const,
      conversationKind: "topic" as const,
      conversationTitle: "Release",
      occurredAt: 1_300,
    };
    const oldFailure = {
      id: "fail-old",
      turnId: "turn-old",
      error: "Timed out weeks ago",
      occurredAt: 1_400,
    };

    // 1. Before initial thread history loads, do not flash historical SQLite rows
    //    or bypass the loading state.
    const { rerender } = render(
      <TranscriptList
        entries={[]}
        loading={true}
        loadingMore={false}
        messagingBindingTransitions={[oldBinding]}
        permissionTransitions={[oldPermission]}
        rewinds={[oldRewind]}
        threadId="thread-remote-window"
        turnFailures={[oldFailure]}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.queryByText("Rewound 1 turn")).not.toBeInTheDocument();
    expect(screen.queryByText(/Permissions changed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Channel bound/)).not.toBeInTheDocument();
    expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();

    // 2. When a bounded remote tail window loads (hasPreviousPage = true),
    //    markers from before the loaded window stay hidden while markers inside
    //    the window still appear.
    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "msg-latest-user",
            role: "user",
            text: "how many commits since 1.6.47?",
            createdAt: 5_000,
          },
          {
            type: "message",
            id: "msg-latest-assistant",
            role: "assistant",
            text: "Checking origin/main.",
            createdAt: 6_000,
          },
        ]}
        loading={false}
        loadingMore={false}
        messagingBindingTransitions={[oldBinding]}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "pwf3:window:older",
          window: { membership: "now", deferred: false, fragments: [] },
        }}
        permissionTransitions={[oldPermission]}
        rewinds={[oldRewind, recentRewind]}
        threadId="thread-remote-window"
        turnFailures={[oldFailure]}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.queryByText("Rewound 1 turn")).not.toBeInTheDocument();
    expect(screen.queryByText(/Permissions changed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Channel bound/)).not.toBeInTheDocument();
    expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();
    expect(screen.getByText("Rewound 2 turns")).toBeInTheDocument();

    // 3. Once older history loads back past the old markers (or reaches the start),
    //    the old markers appear in their chronological position.
    rerender(
      <TranscriptList
        entries={[
          {
            type: "message",
            id: "msg-early",
            role: "user",
            text: "First prompt",
            createdAt: 500,
          },
          {
            type: "message",
            id: "msg-latest-user",
            role: "user",
            text: "how many commits since 1.6.47?",
            createdAt: 5_000,
          },
        ]}
        loading={false}
        loadingMore={false}
        messagingBindingTransitions={[oldBinding]}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: false,
        }}
        permissionTransitions={[oldPermission]}
        rewinds={[oldRewind, recentRewind]}
        threadId="thread-remote-window"
        turnFailures={[oldFailure]}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("Rewound 1 turn")).toBeInTheDocument();
    expect(screen.getByText("Rewound 2 turns")).toBeInTheDocument();
  });

  it("loads earlier remote history on every upward scroll, including one unbroken run of momentum events", async () => {
    const reads: Array<() => void> = [];
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => reads.push(resolve)));
    render(
      <TranscriptList
        entries={[
          { type: "message", id: "remote-msg-1", role: "assistant", text: "Latest reply", createdAt: 5_000 },
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "pwf3:window:older",
          window: { membership: "now", deferred: true, fragments: [] },
        }}
        threadId="thread-remote-scroll"
        onLoadDetails={async () => undefined}
        onLoadOlder={onLoadOlder}
      />,
    );
    const list = screen.getByRole("list");

    // Opening a short remote thread does not read from its owner.
    fireEvent.scroll(list);
    expect(onLoadOlder).not.toHaveBeenCalled();

    // No event here follows a pause. Each settled page must still be followed
    // by another, and events during a read must not start a second one.
    for (let page = 1; page <= 4; page += 1) {
      list.scrollTop = 0;
      fireEvent.wheel(list, { deltaY: -40 });
      fireEvent.wheel(list, { deltaY: -30 });
      expect(onLoadOlder).toHaveBeenCalledTimes(page);
      await act(async () => reads[page - 1]!());
    }

    // Keys at the top edge move nothing, so they have to ask directly.
    list.scrollTop = 0;
    fireEvent.keyDown(list, { key: "PageUp" });
    expect(onLoadOlder).toHaveBeenCalledTimes(5);
    await act(async () => reads[4]!());
    fireEvent.wheel(list, { deltaY: 40 });
    expect(onLoadOlder).toHaveBeenCalledTimes(5);
  });

  it("loads earlier remote history when the scrollbar or a key scrolls up to the top", async () => {
    const onLoadOlder = vi.fn(async () => undefined);
    render(
      <TranscriptList
        entries={[
          { type: "message", id: "remote-msg-1", role: "assistant", text: "Latest reply", createdAt: 5_000 },
        ]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "pwf3:window:older",
          window: { membership: "now", deferred: false, fragments: [] },
        }}
        threadId="thread-remote-scrollbar"
        onLoadOlder={onLoadOlder}
      />,
    );
    const list = screen.getByRole("list");
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2_000 });
    list.scrollTop = 1_600;
    fireEvent.scroll(list);
    fireEvent.keyDown(list, { key: "Home" });
    list.scrollTop = 900;
    fireEvent.scroll(list);
    expect(onLoadOlder).not.toHaveBeenCalled();

    // A taller window clamps the reader to the new bottom. Nobody scrolled.
    list.scrollTop = 40;
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 440 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 430 });
    list.scrollTop = 10;
    fireEvent.scroll(list);
    expect(onLoadOlder).not.toHaveBeenCalled();

    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2_000 });
    await act(async () => {
      list.scrollTop = 0;
      fireEvent.scroll(list);
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it("keeps remote gap actions accessible instead of showing an empty state when deferred items were omitted", () => {
    render(
      <TranscriptList
        entries={[]}
        loading={false}
        loadingMore={false}
        pagination={{
          supportsPagination: true,
          hasPreviousPage: true,
          previousCursor: "pwf3:window:older",
          window: { membership: "now", deferred: true, fragments: [] },
        }}
        threadId="thread-remote-all-deferred"
        onLoadDetails={async () => undefined}
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.queryByText("No thread history yet.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load earlier" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load details" })).toBeInTheDocument();
  });
});
