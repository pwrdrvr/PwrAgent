import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ThreadPrAutoFixState,
  ThreadPrWatchHistoryEntry,
} from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { DesktopApi } from "../../../../lib/desktop-api";
import { PullRequestLinkProvider } from "../../../../lib/pull-request-links";
import {
  summarizeThreadPrWatches,
  ThreadPrWatchIndicatorsContext,
  type ThreadPrWatchIndicatorsValue,
} from "../../../pr-watches/useThreadPrWatchIndicators";
import { PullRequestsPanel } from "../PullRequestsPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseThread: NavigationThreadSummary = {
  id: "thread-1",
  title: "Thread",
  titleSource: "explicit",
  source: "codex",
  linkedDirectories: [],
  inbox: { inInbox: false },
};

function threadWithPrs(prs: PrSummary[]): NavigationThreadSummary {
  return { ...baseThread, prs };
}

describe("PullRequestsPanel", () => {
  it("reports a failed continuation and retries the stack from the first page", async () => {
    let timedOut = false;
    const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async ({ ref, collection }) => {
      if (collection?.cursor && !timedOut) {
        timedOut = true;
        throw new Error("fixture cursor expired");
      }
      return {
        protocol: 2, ref, revision: "stack-revision", readiness: "ready", identity: "present",
        collectionPage: {
          name: "stackLayers", revision: "stack-revision", complete: Boolean(collection?.cursor),
          ...(!collection?.cursor ? { nextCursor: "next" } : {}),
          values: { stackLayers: [{
            stackKey: "fixture", position: collection?.cursor ? 2 : 1,
            ...(!collection?.cursor ? { stack: { key: "fixture", name: "Fixture stack", trunk: "main",
              repository: "github.com:fixture/project", inferred: false } } : {}),
            layer: { branch: collection?.cursor ? "top-layer" : "bottom-layer", parent: "main", health: "in_sync", role: "layer" },
          }] },
        },
      };
    });
    render(<PullRequestsPanel desktopApi={{ getNavigationSelectedDetail: read }} thread={{
      ...baseThread, linkedDirectories: [{ id: "work", kind: "local", label: "Fixture", path: "/fixture" }],
    }} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Could not load stack details.");
    expect(screen.queryByText("bottom-layer")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry stack details" }));
    expect(await screen.findByText("top-layer")).toBeVisible();
    expect(screen.getByText("bottom-layer")).toBeVisible();
    expect(read.mock.calls.map(([request]) => request.collection?.cursor)).toEqual([undefined, "next", undefined, "next"]);
  });

  it("loads the selected stack layers from the thread's owning peer", async () => {
    const target = { scope: "remote" as const, instanceId: "peer-123" };
    const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async ({ ref, collection }) => ({
      protocol: 2, ref, revision: "stack-revision", readiness: "ready", identity: "present",
      collectionPage: {
        name: "stackLayers", revision: "stack-revision", complete: Boolean(collection?.cursor),
        ...(!collection?.cursor ? { nextCursor: "second-layer" } : {}),
        values: { stackLayers: [{
          stackKey: "stack",
          ...(!collection?.cursor ? { stack: { key: "stack", name: "Example", trunk: "main",
            repository: "github.com:example/project", inferred: false } } : {}),
          position: collection?.cursor ? 2 : 1,
          layer: { branch: collection?.cursor ? "top-layer" : "bottom-layer", parent: "main", health: "in_sync", role: "layer" },
        }] },
      },
    }));
    render(<PullRequestsPanel desktopApi={{ getNavigationSelectedDetail: read }} thread={{
      ...baseThread, linkedDirectories: [{ id: "work", kind: "local", label: "Project", path: "/example" }],
      federation: { instanceLabel: "Owner", ref: { backend: baseThread.source, threadId: baseThread.id, target } },
    }} />);
    await screen.findByText("top-layer");
    expect(screen.getByText("bottom-layer")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
      ref: { backend: "codex", threadId: baseThread.id, ownerInstanceId: target.instanceId },
      federationTarget: target, collection: { name: "stackLayers", cursor: "second-layer" },
    }));
  });

  it("holds an unpinned rail open while a chip's card, which sits outside it, is open", () => {
    // The rail hides once the pointer leaves its rect. The chip's enterable
    // card portals to document.body and opens beside the chip, partly
    // outside the rail, so the rail must hold while the card is up.
    const onPrCardOpenChange = vi.fn();
    render(
      <PullRequestsPanel
        onPrCardOpenChange={onPrCardOpenChange}
        thread={threadWithPrs([{
          provider: "github.com", number: 233, org: "pwrdrvr", repo: "PwrSnap",
          state: "passing", checkState: "passing", lifecycleState: "open", reviewState: "ready_for_review",
          url: "https://github.com/pwrdrvr/PwrSnap/pull/233",
        }])}
      />,
    );
    const chip = screen.getByRole("button", { name: /Open pwrdrvr\/PwrSnap#233/ });

    fireEvent.focus(chip);
    expect(document.querySelector(".pr-status-card")).not.toBeNull();
    expect(onPrCardOpenChange).toHaveBeenLastCalledWith(true);

    fireEvent.blur(chip);
    expect(document.querySelector(".pr-status-card")).toBeNull();
    expect(onPrCardOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("shows Status unknown pill and unknown chip for a newly attached PR whose details have not loaded", () => {
    const stubPr: PrSummary = {
      provider: "github.com",
      number: 497,
      org: "acme",
      repo: "storefront",
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      url: "https://github.com/acme/storefront/pull/497",
    };
    const { container } = render(<PullRequestsPanel thread={threadWithPrs([stubPr])} />);
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    expect(chip).toHaveClass("pr-chip--unknown");
    expect(chip).not.toHaveClass("pr-chip--pending");
    expect(chip).toHaveAttribute("aria-label", expect.stringContaining("status unknown"));
    expect(screen.getByText("Status unknown")).toBeInTheDocument();
    expect(screen.queryByText("Checks pending")).toBeNull();
  });

  it("keeps the check-status pill aligned with PrChip when a local primary thread owns a PR also pinned on a remote thread", () => {
    const titledAttachStub: PrSummary = {
      provider: "github.com",
      number: 512,
      org: "acme",
      repo: "storefront",
      title: "Caller supplied title before live poll",
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      url: "https://github.com/acme/storefront/pull/512",
    };
    const localThread: NavigationThreadSummary = {
      ...baseThread,
      id: "local-owner",
      primaryGitRepository: "github.com/acme/storefront",
      prs: [titledAttachStub],
    };
    const remoteThread: NavigationThreadSummary = {
      ...baseThread,
      id: "remote-pinned",
      prs: [titledAttachStub],
      federation: {
        instanceLabel: "Peer",
        ref: { backend: "codex", threadId: "remote-pinned", target: { scope: "remote", instanceId: "peer_1" } },
      },
    };
    const { container } = render(
      <PullRequestLinkProvider threads={[localThread, remoteThread]} activeThread={remoteThread}>
        <PullRequestsPanel thread={remoteThread} />
      </PullRequestLinkProvider>,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    expect(chip).toHaveClass("pr-chip--unknown");
    expect(screen.getByText("Status unknown")).toBeInTheDocument();
    expect(screen.queryByText("Checks pending")).toBeNull();
  });

  it("renders a card with a clickable PrChip, status pills, title, and repo", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 233,
            org: "pwrdrvr",
            repo: "PwrSnap",
            title: "fix(desktop): polish the PR panel",
            state: "passing",
            checkState: "passing",
            lifecycleState: "open",
            reviewState: "ready_for_review",
            url: "https://github.com/pwrdrvr/PwrSnap/pull/233",
          },
        ])}
      />,
    );

    const card = screen.getByRole("listitem");
    // #number is the same clickable PrChip used in the sidebar.
    expect(within(card).getByText("#233")).toHaveClass("pr-chip__label");
    // Status reads as a pill with a colored dot (no competing inline status).
    const checksPill = within(card).getByText("Checks passing");
    expect(checksPill).toHaveClass("rail-chip");
    expect(checksPill.querySelector(".rail-chip__dot--ok")).not.toBeNull();
    expect(within(card).getByText("fix(desktop): polish the PR panel")).toBeInTheDocument();
    expect(within(card).getByText("github.com/pwrdrvr/PwrSnap")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: /Open pwrdrvr\/PwrSnap#233/ }));
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrSnap/pull/233",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("tints failing + conflicting PRs so they stand out", () => {
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 12,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "wip",
            state: "failing",
            checkState: "failing",
            lifecycleState: "open",
            reviewState: "ready_for_review",
            mergeState: "conflicting",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/12",
          },
        ])}
      />,
    );

    expect(screen.getByText("Merge conflict")).toHaveClass("rail-chip--alert");
    expect(screen.getByText("Checks failing")).toHaveClass("rail-chip--alert");
  });

  it("labels and pulses a failure while checks are still running", () => {
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 13,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "mixed CI state",
            state: "failing",
            checkState: "failing",
            checksStillRunning: true,
            lifecycleState: "open",
            reviewState: "ready_for_review",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/13",
          },
        ])}
      />,
    );

    const checksPill = screen.getByText("Checks failing · still running");
    expect(checksPill.querySelector(".rail-chip__dot--blink")).not.toBeNull();
    expect(screen.getByRole("button", {
      name: /checks failing · checks still running/,
    })).toHaveClass("pr-chip--checks-running");
  });

  it("defers draft + conflict to the pills — the card's chip stays check-state", () => {
    // Regression guard for `withStatusPills`: a draft + conflicting PR whose
    // checks pass would, on a standalone chip, render a red dot + draft bar.
    // Inside the card the chip must instead mirror the CHECK state (green) so
    // it agrees with the "Checks passing" pill — draft + conflict are carried
    // by the pills, never duplicated on the chip.
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 77,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "draft + conflict, checks passing",
            state: "passing",
            checkState: "passing",
            lifecycleState: "open",
            reviewState: "draft",
            mergeState: "conflicting",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/77",
          },
        ])}
      />,
    );

    const card = screen.getByRole("listitem");
    const chip = within(card).getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#77/,
    });
    expect(chip).toHaveClass("pr-chip--passing");
    expect(chip).not.toHaveClass("pr-chip--conflicting");
    expect(chip).not.toHaveClass("pr-chip--draft");
    expect(chip.querySelector(".pr-chip__draft-bar")).toBeNull();
    // The dimensions surface as pills instead.
    expect(within(card).getByText("Draft")).toHaveClass("rail-chip");
    expect(within(card).getByText("Merge conflict")).toHaveClass("rail-chip");
    expect(within(card).getByText("Checks passing")).toHaveClass("rail-chip");
  });

  it("labels merged PRs (no checks pill) and falls back to a generic title", () => {
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 99,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "merged",
            lifecycleState: "merged",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/99",
          },
        ])}
      />,
    );

    const merged = screen.getByText("Merged");
    expect(merged).toHaveClass("rail-chip");
    expect(merged.querySelector(".rail-chip__dot--merged")).not.toBeNull();
    expect(screen.getByText("Pull request #99")).toBeInTheDocument();
    expect(screen.queryByText(/Checks/)).not.toBeInTheDocument();
  });

  it("orders PRs newest first by number", () => {
    render(
      <PullRequestsPanel
        thread={threadWithPrs([
          {
            provider: "github.com",
            number: 386,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "closed",
            lifecycleState: "closed",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/386",
          },
          {
            provider: "github.com",
            number: 691,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "failing",
            checkState: "failing",
            lifecycleState: "open",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/691",
          },
        ])}
      />,
    );

    const cards = screen.getAllByRole("listitem");
    expect(within(cards[0]!).getByText("#691")).toBeInTheDocument();
    expect(within(cards[1]!).getByText("#386")).toBeInTheDocument();
  });

  it("renders an empty state when there are no PRs", () => {
    render(<PullRequestsPanel thread={baseThread} />);

    expect(
      screen.getByText("No pull requests linked to this thread yet."),
    ).toBeInTheDocument();
  });

  describe("Wakes this thread", () => {
    const openPr: PrSummary = {
      provider: "github.com",
      number: 3174,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "fix(desktop): arm CI watches after re-runs",
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3174",
    };
    const ciWatch: ThreadPullRequestWatchSummary = {
      watchId: "watch-ci",
      backend: "codex",
      threadId: "thread-1",
      prKey: "github.com/pwrdrvr/pwragent#3174",
      prUrl: openPr.url,
      prNumber: 3174,
      headSha: "9f2c41a0000000000000000000000000000000000",
      notifyOn: ["success", "failure"],
      createdAt: Date.now(),
      failureHandledByAutoFix: false,
      kind: "checks",
      baseline: { outcome: "failure", observedAt: Date.now(), runAttempt: 2 },
    };
    const terminalWatch: ThreadPullRequestWatchSummary = {
      ...ciWatch,
      watchId: "watch-merge",
      notifyOn: ["merged", "closed"],
      kind: "terminal",
      baseline: undefined,
    };

    function autoFixThread(prs: PrSummary[]): NavigationThreadSummary {
      return { ...threadWithPrs(prs), prAutoDispatchEnabled: true, primaryGitRepository: "github.com/pwrdrvr/pwragent" };
    }

    function renderPanel(options: {
      thread?: NavigationThreadSummary;
      watches?: ThreadPullRequestWatchSummary[];
      autoFix?: ThreadPrAutoFixState[];
      context?: Partial<ThreadPrWatchIndicatorsValue>;
      desktopApi?: Pick<DesktopApi, "manageThreadPrWatches">;
    } = {}) {
      const stop = vi.fn(async () => undefined);
      const askAgentToWatchCi = vi.fn();
      const onSetThreadPrAutoDispatch = vi.fn(async () => undefined);
      const thread = options.thread ?? autoFixThread([openPr]);
      render(
        <ThreadPrWatchIndicatorsContext.Provider value={{
          byThreadKey: summarizeThreadPrWatches(options.watches ?? [], options.autoFix),
          stop,
          askAgentToWatchCi,
          ...options.context,
        }}>
          <PullRequestsPanel
            desktopApi={options.desktopApi}
            onSetThreadPrAutoDispatch={onSetThreadPrAutoDispatch}
            thread={thread}
          />
        </ThreadPrWatchIndicatorsContext.Provider>,
      );
      return { stop, askAgentToWatchCi, onSetThreadPrAutoDispatch, thread };
    }

    it("lists each watch and Auto-fix with a way to stop each", async () => {
      const { stop, onSetThreadPrAutoDispatch, thread } = renderPanel({ watches: [ciWatch, terminalWatch] });
      const card = screen.getByRole("listitem");
      expect(within(card).getByText("Wakes this thread")).toBeInTheDocument();
      expect(within(card).getByText("Waiting for CI · attempt 2")).toBeInTheDocument();
      const ciSub = within(card).getByText(/^On pass or fail\. Agent, /);
      expect(ciSub).toHaveTextContent("Attempt 1's failure will not wake it.");
      expect(within(card).getByText("Waiting for merge or close")).toBeInTheDocument();
      expect(within(card).getByText("Starts a repair turn when a new push fails CI.")).toBeInTheDocument();
      expect(within(card).queryByText("Not waiting for CI.")).toBeNull();
      // The chip in the card wears the eye too.
      expect(card.querySelector(".pr-chip .pr-chip__watch")).not.toBeNull();

      // Each Stop disables itself until the stop settles.
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "Stop waiting for CI on #3174" }));
      });
      expect(stop).toHaveBeenCalledWith(ciWatch, thread);
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "Stop watching #3174 for merge" }));
      });
      expect(stop).toHaveBeenCalledWith(terminalWatch, thread);
      // The setting is the thread's, so the button says so.
      fireEvent.click(within(card).getByRole("button", { name: "Turn off Auto-fix for this thread" }));
      expect(onSetThreadPrAutoDispatch).toHaveBeenCalledWith(false);
    });

    it("lists Auto-fix only where it can wake the thread", () => {
      const linkedPr: PrSummary = {
        ...openPr,
        number: 12,
        repo: "docs.pwragent.ai",
        url: "https://github.com/pwrdrvr/docs.pwragent.ai/pull/12",
      };
      renderPanel({ thread: autoFixThread([openPr, linkedPr]), context: { autoFixAvailable: true } });
      const cards = screen.getAllByRole("listitem");
      const docsCard = cards.find((card) => card.textContent?.includes("docs.pwragent.ai"))!;
      const primaryCard = cards.find((card) => card !== docsCard)!;
      expect(within(primaryCard).getByText("Auto-fix")).toBeInTheDocument();
      // Auto-fix never polls a linked directory's PR.
      expect(within(docsCard).queryByText("Auto-fix")).toBeNull();
      cleanup();

      // Git settings turned Auto-fix off: the thread's saved opt-in wakes nothing.
      renderPanel({ context: { autoFixAvailable: false } });
      expect(within(screen.getByRole("listitem")).queryByText("Auto-fix")).toBeNull();
      expect(screen.queryByRole("button", { name: "Turn off Auto-fix for this thread" })).toBeNull();
    });

    it("says Auto-fix is paused or handled by another thread instead of claiming a wake", () => {
      const state: ThreadPrAutoFixState = {
        backend: "codex", threadId: "thread-1", prKey: ciWatch.prKey, state: "paused",
      };
      const paused = renderPanel({ autoFix: [state], context: { autoFixAvailable: true } });
      let card = screen.getByRole("listitem");
      expect(within(card).getByText("Auto-fix paused")).toBeInTheDocument();
      expect(within(card).queryByText("Starts a repair turn when a new push fails CI.")).toBeNull();
      // Paused, the opt-in still resumes here, so it can still be turned off.
      fireEvent.click(within(card).getByRole("button", { name: "Turn off Auto-fix for this thread" }));
      expect(paused.onSetThreadPrAutoDispatch).toHaveBeenCalledWith(false);
      cleanup();

      renderPanel({
        autoFix: [{ ...state, state: "active", hold: "PR Late recovery held in observe mode." }],
        context: { autoFixAvailable: true },
      });
      card = screen.getByRole("listitem");
      expect(within(card).getByText("Auto-fix held")).toBeInTheDocument();
      expect(within(card).getByText("PR Late recovery held in observe mode.")).toBeInTheDocument();
      expect(within(card).queryByText("Starts a repair turn when a new push fails CI.")).toBeNull();
      expect(within(card).getByRole("button", { name: "Turn off Auto-fix for this thread" })).toBeInTheDocument();
      cleanup();

      renderPanel({
        autoFix: [{
          ...state, state: "handled_by_other_thread",
          handledBy: { backend: "codex", threadId: "thread-2", title: "Owns the repairs" },
        }],
        context: { autoFixAvailable: true },
      });
      card = screen.getByRole("listitem");
      expect(within(card).getByText("Auto-fix handled by Owns the repairs")).toBeInTheDocument();
      expect(within(card).queryByText("Starts a repair turn when a new push fails CI.")).toBeNull();
      expect(within(card).queryByRole("button", { name: "Turn off Auto-fix for this thread" })).toBeNull();
    });

    it("arms a CI watch from the hint when nothing waits for CI on a primary PR", async () => {
      let finish!: () => void;
      const watchCi = vi.fn(() => new Promise<void>((resolve) => {
        finish = resolve;
      }));
      const thread = { ...threadWithPrs([openPr]), primaryGitRepository: "github.com/pwrdrvr/pwragent" };
      renderPanel({ thread, watches: [terminalWatch], context: { watchCi } });
      let card = screen.getByRole("listitem");
      expect(within(card).getByText("Not waiting for CI.")).toBeInTheDocument();
      expect(within(card).queryByText("Auto-fix")).toBeNull();
      // The rail arms the watch itself; asking the agent stays in the chip menu.
      expect(within(card).queryByRole("button", { name: "Ask Agent to Watch CI" })).toBeNull();
      const watchButton = within(card).getByRole("button", { name: "Watch CI on #3174" });
      await act(async () => {
        fireEvent.click(watchButton);
      });
      expect(watchCi).toHaveBeenCalledWith(thread, openPr);
      expect(watchButton).toBeDisabled();
      await act(async () => {
        finish();
      });
      expect(watchButton).not.toBeDisabled();
      cleanup();

      // Main watches only the primary workspace's PRs.
      renderPanel({ thread: threadWithPrs([openPr]), watches: [terminalWatch], context: { watchCi } });
      card = screen.getByRole("listitem");
      expect(within(card).getByText("Not waiting for CI.")).toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: /Watch CI/ })).toBeNull();
    });

    it("names who armed a watch and who stopped one", async () => {
      const operatorWatch: ThreadPullRequestWatchSummary = { ...ciWatch, createdBy: "operator", baseline: undefined };
      const history: ThreadPrWatchHistoryEntry[] = [
        { ...ciWatch, watchId: "ended-agent", status: "cancelled", updatedAt: Date.now(), endedReason: "cancelled_by_agent" },
        { ...ciWatch, watchId: "ended-you", status: "cancelled", updatedAt: Date.now() - 1, endedReason: "cancelled_by_operator" },
      ];
      const manageThreadPrWatches = vi.fn(async () => ({ ok: true as const, history }));
      renderPanel({ watches: [operatorWatch], desktopApi: { manageThreadPrWatches } });
      const card = screen.getByRole("listitem");
      expect(within(card).getByText(/^On pass or fail\. You, /)).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "History" }));
      });
      expect(screen.getByText("Stopped by the agent")).toBeInTheDocument();
      expect(screen.getByText("Stopped by you")).toBeInTheDocument();
    });

    it("loads the history on first expand and counts this PR's ended watches", async () => {
      const history: ThreadPrWatchHistoryEntry[] = [
        { ...ciWatch, watchId: "ended-1", status: "dispatched", updatedAt: Date.now(), endedReason: "woke", wokeOn: "failure" },
        { ...ciWatch, watchId: "ended-2", status: "superseded", updatedAt: Date.now() - 1, endedReason: "moved", movedTo: "watch-ci" },
        { ...ciWatch, watchId: "other-pr", prKey: "github.com/pwrdrvr/pwragent#1", status: "cancelled", updatedAt: 1 },
      ];
      const manageThreadPrWatches = vi.fn(async () => ({ ok: true as const, history }));
      renderPanel({ watches: [ciWatch], desktopApi: { manageThreadPrWatches } });
      expect(manageThreadPrWatches).not.toHaveBeenCalled();
      const toggle = screen.getByRole("button", { name: "History" });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await act(async () => {
        fireEvent.click(toggle);
      });
      expect(manageThreadPrWatches).toHaveBeenCalledWith({
        action: "history",
        backend: "codex",
        threadId: "thread-1",
        limit: 20,
      });
      expect(screen.getByRole("button", { name: "History (2)" })).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("Woke the thread · CI failed")).toBeInTheDocument();
      expect(screen.getByText("Moved to new head · 9f2c41a")).toBeInTheDocument();
      expect(screen.queryByText("Stopped")).toBeNull();
    });

    it("says the history could not load instead of claiming none ended, and retries on the next expand", async () => {
      const manageThreadPrWatches = vi.fn()
        .mockResolvedValueOnce({ ok: false, error: { code: "invalid_arguments", message: "state is closing" } })
        .mockResolvedValueOnce({ ok: true, history: [
          { ...ciWatch, watchId: "ended-1", status: "dispatched", updatedAt: Date.now(), endedReason: "another_thread_woke", wokeOn: "success" },
        ] });
      renderPanel({ watches: [ciWatch], desktopApi: { manageThreadPrWatches } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "History" }));
      });
      expect(screen.getByText("Couldn't load history.")).toBeInTheDocument();
      expect(screen.queryByText("No watch has ended yet.")).toBeNull();
      expect(screen.queryByRole("button", { name: /History \(/ })).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "History" }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "History" }));
      });
      expect(manageThreadPrWatches).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "History (1)" })).toBeInTheDocument();
      expect(screen.getByText("Another thread was woken · CI passed")).toBeInTheDocument();
    });

    it("shows a peer's watches read-only and names where to stop them", () => {
      renderPanel({
        thread: {
          ...threadWithPrs([openPr]),
          prAutoDispatchEnabled: true,
          // The peer's operator armed it, who need not be this window's.
          activePrWatches: [{ ...ciWatch, createdBy: "operator" }],
          federation: {
            ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
            instanceLabel: "Laptop",
            peerStatus: "connected",
            capabilities: [],
          },
        } as NavigationThreadSummary,
        // A local list for the same id must not leak onto the peer's card.
        watches: [terminalWatch],
      });
      const card = screen.getByRole("listitem");
      expect(within(card).getByText("Waiting for CI · attempt 2")).toBeInTheDocument();
      expect(within(card).getByText(/^On pass or fail\. Operator, /)).toBeInTheDocument();
      expect(within(card).queryByText("Waiting for merge or close")).toBeNull();
      expect(within(card).getByText("Watches run on Laptop. Stop them there.")).toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: /^Stop|^Turn off|History|Ask Agent|Watch CI/ })).toBeNull();
    });

    it("puts a peer owner's CI watch mark on the rail chip, as the sidebar does", () => {
      renderPanel({
        thread: {
          ...threadWithPrs([openPr]),
          activePrWatches: [ciWatch],
          prCiWatches: [{
            prKey: ciWatch.prKey,
            watchId: ciWatch.watchId,
            notifyOn: ["success", "failure"],
            createdAt: ciWatch.createdAt,
            runAttempt: 2,
          }],
          federation: {
            ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
            instanceLabel: "Laptop",
            peerStatus: "connected",
            capabilities: [],
          },
        } as NavigationThreadSummary,
      });
      const card = screen.getByRole("listitem");
      expect(within(card).getByRole("button", {
        name: /^Open pwrdrvr\/PwrAgent#3174 \(.+\) in browser, waiting for CI$/,
      })).toBeInTheDocument();
      expect(within(card).getByText("Waiting for CI · attempt 2")).toBeInTheDocument();
    });

    const capablePeer = {
      ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
      instanceLabel: "Laptop",
      peerStatus: "connected",
      capabilities: ["thread_navigation", "turn_control", "thread_pr_watch_control_v1"],
    } as NonNullable<NavigationThreadSummary["federation"]>;

    it("stops a peer's watch and reads its history on the owner that accepts it", async () => {
      const manageThreadPrWatches = vi.fn(async () => ({ ok: true as const, history: [] }));
      const { stop, thread } = renderPanel({
        thread: {
          ...autoFixThread([openPr]),
          activePrWatches: [{ ...ciWatch, createdBy: "operator" }],
          federation: capablePeer,
        },
        desktopApi: { manageThreadPrWatches },
      });
      const card = screen.getByRole("listitem");
      expect(within(card).getByText(/^On pass or fail\. Operator, /)).toBeInTheDocument();
      expect(within(card).queryByText("Watches run on Laptop. Stop them there.")).toBeNull();
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "Stop waiting for CI on #3174" }));
      });
      expect(stop).toHaveBeenCalledWith({ ...ciWatch, createdBy: "operator" }, thread);
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "History" }));
      });
      expect(manageThreadPrWatches).toHaveBeenCalledExactlyOnceWith({
        action: "history",
        backend: "codex",
        threadId: "thread-1",
        federationTarget: { scope: "remote", instanceId: "peer" },
        limit: 20,
      });
      expect(within(card).getByText("No watch has ended yet.")).toBeInTheDocument();
    });

    it("offers Watch CI on a peer that accepts it and sent no watch", async () => {
      const watchCi = vi.fn(async () => undefined);
      const { thread } = renderPanel({
        thread: { ...autoFixThread([openPr]), federation: capablePeer },
        context: { watchCi },
      });
      const card = screen.getByRole("listitem");
      expect(within(card).getByText("Not waiting for CI.")).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(within(card).getByRole("button", { name: "Watch CI on #3174" }));
      });
      expect(watchCi).toHaveBeenCalledWith(thread, openPr);
    });

    it("keeps an owner's watches read-only when it predates control or grants no turn control", () => {
      for (const capabilities of [["turn_control"], ["thread_pr_watch_control_v1"]] as const) {
        renderPanel({
          thread: {
            ...autoFixThread([openPr]),
            activePrWatches: [ciWatch],
            federation: { ...capablePeer, capabilities: [...capabilities] },
          },
          context: { watchCi: vi.fn(async () => undefined) },
        });
        const card = screen.getByRole("listitem");
        expect(within(card).getByText("Watches run on Laptop. Stop them there.")).toBeInTheDocument();
        expect(within(card).queryByRole("button", { name: /^Stop|History|Watch CI/ })).toBeNull();
        cleanup();
      }
    });

    it("draws no watch list on a merged PR", () => {
      renderPanel({
        thread: threadWithPrs([{ ...openPr, lifecycleState: "merged", state: "merged" }]),
        watches: [terminalWatch],
      });
      expect(screen.queryByText("Wakes this thread")).toBeNull();
    });
  });

  describe("GitHub Pull Request Artifacts section", () => {
    it("loads artifacts strictly on demand, shows count and browser links without rendering raw HTML, and opens GitHub URLs externally", async () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const listPullRequestArtifacts = vi.fn<NonNullable<DesktopApi["listPullRequestArtifacts"]>>(async () => ({
        ok: true,
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
        artifacts: [
          {
            number: 1,
            name: "Visual Diff Report",
            type: "embedded_html",
            creator: "octocat",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/1",
          },
          {
            number: 2,
            name: "PwrAgent Code Review",
            type: "generic",
            creator: "huntharo",
            url: "https://evil.example/should-be-sanitized",
          },
        ],
      }));

      render(
        <PullRequestsPanel
          desktopApi={{ listPullRequestArtifacts }}
          thread={threadWithPrs([{
            provider: "github.com",
            org: "pwrdrvr",
            repo: "PwrAgent",
            number: 5489,
            title: "Add PR artifacts",
            state: "passing",
            checkState: "passing",
            lifecycleState: "open",
            reviewState: "ready_for_review",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
          }])}
        />,
      );

      // Opening the Pull requests panel must NEVER auto-fetch artifacts (zero background fanout).
      expect(listPullRequestArtifacts).not.toHaveBeenCalled();

      // Direct "Open tab" button works even before listing.
      fireEvent.click(screen.getByRole("button", { name: /Open tab on GitHub for #5489 artifacts/ }));
      expect(openSpy).toHaveBeenLastCalledWith(
        "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
        "_blank",
        "noopener,noreferrer",
      );

      // Expanding the Artifacts disclosure fetches once on demand and displays the count.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Artifacts" }));
      });
      expect(listPullRequestArtifacts).toHaveBeenCalledTimes(1);
      expect(await screen.findByRole("button", { name: "Artifacts (2)" })).toHaveAttribute("aria-expanded", "true");
      expect(document.querySelector("iframe")).toBeNull();

      // Clicking each artifact opens its sanitized HTTPS GitHub URL in the system browser.
      fireEvent.click(screen.getByRole("button", { name: /Visual Diff Report/ }));
      expect(openSpy).toHaveBeenLastCalledWith(
        "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/1",
        "_blank",
        "noopener,noreferrer",
      );

      fireEvent.click(screen.getByRole("button", { name: /PwrAgent Code Review/ }));
      expect(openSpy).toHaveBeenLastCalledWith(
        "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/2",
        "_blank",
        "noopener,noreferrer",
      );

      // Refresh triggers a single explicit re-read.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh artifacts for #5489" }));
      });
      expect(listPullRequestArtifacts).toHaveBeenCalledTimes(2);
    });

    it("surfaces Feature Preview or API errors cleanly with a Retry button", async () => {
      let attempt = 0;
      const listPullRequestArtifacts = vi.fn<NonNullable<DesktopApi["listPullRequestArtifacts"]>>(async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            code: "not_found",
            message: "Enable Feature preview → Pull Request Artifacts on GitHub.",
            artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
          };
        }
        return {
          ok: true,
          hasMore: false,
          artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
          artifacts: [],
        };
      });

      render(
        <PullRequestsPanel
          desktopApi={{ listPullRequestArtifacts }}
          thread={threadWithPrs([{
            provider: "github.com",
            org: "pwrdrvr",
            repo: "PwrAgent",
            number: 5489,
            state: "passing",
            checkState: "passing",
            lifecycleState: "open",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
          }])}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Artifacts" }));
      });
      expect(await screen.findByRole("alert")).toHaveTextContent("Feature preview → Pull Request Artifacts");

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(await screen.findByText("No artifacts published for this PR yet.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Artifacts (0)" })).toBeInTheDocument();
    });

    it("omits the Artifacts section on GitLab merge requests and hides IPC listing for remote peer threads", () => {
      const listPullRequestArtifacts = vi.fn();
      render(
        <PullRequestsPanel
          desktopApi={{ listPullRequestArtifacts }}
          thread={threadWithPrs([{
            provider: "gitlab.com",
            org: "pwrdrvr",
            repo: "PwrAgent",
            number: 18,
            state: "passing",
            checkState: "passing",
            lifecycleState: "open",
            url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/18",
          }])}
        />,
      );
      expect(document.querySelector("[data-pr-artifacts-section]")).toBeNull();

      cleanup();

      render(
        <PullRequestsPanel
          desktopApi={{ listPullRequestArtifacts }}
          thread={{
            ...threadWithPrs([{
              provider: "github.com",
              org: "pwrdrvr",
              repo: "PwrAgent",
              number: 5489,
              state: "passing",
              checkState: "passing",
              lifecycleState: "open",
              url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
            }]),
            federation: {
              instanceLabel: "Laptop",
              ref: { backend: "codex", threadId: "thread-1", target: { scope: "remote", instanceId: "peer-1" } },
            },
          }}
        />,
      );
      // Remote peer cards still offer direct external link, without local IPC toggle.
      expect(screen.getByRole("button", { name: /Open tab on GitHub for #5489 artifacts/ })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Artifacts" })).toBeNull();
      expect(listPullRequestArtifacts).not.toHaveBeenCalled();
    });
  });
});
