import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListPullRequestArtifactsRequest,
  ListPullRequestArtifactsResponse,
  PullRequestArtifactListItem,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import type { PrSummary, TranscriptPullRequestStatuses } from "@pwragent/shared/contracts/navigation";
import { getDesktopApi, type DesktopApi } from "../../../lib/desktop-api";
import { appendAssistantText } from "../../../lib/assistant-text-stream";
import { PullRequestLinkProvider } from "../../../lib/pull-request-links";
import { getPullRequestArtifactsStore, pullRequestArtifactsStoreKey } from "../../../lib/pull-request-artifacts-store";
import { ThreadMarkdown } from "../../thread-detail/ThreadMarkdown";
import { TranscriptMessage } from "../../thread-detail/TranscriptMessage";
import { buildSelectionClipboard } from "../../thread-detail/selection-clipboard";
import { pendingMessagePosition } from "../../thread-detail/usePendingMarkdownPreview";
import { parsePullRequestArtifactUrl } from "@pwragent/shared/contracts/pull-request-artifacts";
import { PrArtifactLinkChip } from "../PrArtifactLinkChip";
import { formatArtifactAge } from "../pr-artifact-format";
import { ArtifactShelfStoreContext, createArtifactShelfStore } from "../pr-artifact-shelf-context";

const ARTIFACT_1: PullRequestArtifactListItem = {
  number: 1,
  name: "Project memory walkthrough",
  type: "generic",
  commitOid: "4ee0a6b35011baf56d7a996b36d0a59072748066",
  creator: "huntharo",
  createdAt: "2026-12-16T12:45:00Z",
  updatedAt: "2026-12-16T12:45:00Z",
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
};

const ARTIFACT_2: PullRequestArtifactListItem = {
  number: 2,
  name: "Consolidation scaling report",
  type: "embedded_html",
  commitOid: "4ee0a6b35011baf56d7a996b36d0a59072748066",
  creator: "huntharo",
  createdAt: "2026-12-16T12:52:00Z",
  updatedAt: "2026-12-16T12:52:00Z",
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2",
};

const ARTIFACT_3_STALE: PullRequestArtifactListItem = {
  number: 3,
  name: "Previous run benchmark",
  type: "generic",
  commitOid: "3c4d5e6789012345678901234567890123456789",
  creator: "huntharo",
  createdAt: "2026-12-16T11:30:00Z",
  updatedAt: "2026-12-16T11:30:00Z",
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/3",
};

const ARTIFACT_4: PullRequestArtifactListItem = {
  number: 4,
  name: "Diff summary",
  type: "generic",
  commitOid: "",
  creator: "huntharo",
  createdAt: "2026-12-16T12:50:00Z",
  updatedAt: "2026-12-16T12:50:00Z",
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/4",
};

function createHarness(options?: {
  artifacts?: PullRequestArtifactListItem[];
  hasMore?: boolean;
  response?: ListPullRequestArtifactsResponse;
}) {
  let publishPrStatuses: ((statuses: TranscriptPullRequestStatuses) => void) | undefined;
  const listPullRequestArtifacts = vi.fn(
    async (_request: ListPullRequestArtifactsRequest): Promise<ListPullRequestArtifactsResponse> =>
      options?.response ?? {
        ok: true,
        artifacts: options?.artifacts ?? [ARTIFACT_1, ARTIFACT_2, ARTIFACT_3_STALE, ARTIFACT_4],
        hasMore: options?.hasMore ?? false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      },
  );
  const openExternalUrl = vi.fn().mockResolvedValue(undefined);
  const copyText = vi.fn().mockResolvedValue(undefined);
  const setTranscriptPullRequests = vi.fn().mockResolvedValue({ statuses: [] });
  const api = {
    listPullRequestArtifacts,
    openExternalUrl,
    copyText,
    setTranscriptPullRequests,
    onTranscriptPullRequestStatuses: (cb: (statuses: TranscriptPullRequestStatuses) => void) => {
      publishPrStatuses = cb;
      return () => {};
    },
  } as unknown as DesktopApi;
  vi.stubGlobal("pwragent", api);
  return {
    api,
    listPullRequestArtifacts,
    openExternalUrl,
    copyText,
    setTranscriptPullRequests,
    publishPr: (overrides?: Partial<PrSummary>) => {
      act(() => {
        publishPrStatuses?.({
          statuses: [
            {
              fetchedAt: Date.now(),
              pr: {
                provider: "github.com",
                org: "pwrdrvr",
                repo: "PwrAgent",
                number: 5517,
                state: "passing",
                lifecycleState: "open",
                title: "feat(desktop): share and consolidate role and project memory (PWR-842)",
                headRefName: "huntharo/pwr-842-scoped-memory",
                headSha: "4ee0a6b35011baf56d7a996b36d0a59072748066",
                additions: 2397,
                deletions: 82,
                changedFiles: 39,
                commitCount: 9,
                url: "https://github.com/pwrdrvr/PwrAgent/pull/5517",
                ...overrides,
              },
            },
          ],
        });
      });
    },
  };
}

function createAssistantMessage(text: string, overrides: Partial<AppServerThreadMessageEntry> = {}): AppServerThreadMessageEntry {
  return {
    type: "message",
    id: "msg-artifact-1",
    role: "assistant",
    phase: "final",
    text,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

describe("PR Artifact inline chips, 2-page hover card, and message preview shelf", () => {
  it("routes evidence thread artifact URLs to artifact chips, preserves authored labels, and keeps PR links as PR chips", async () => {
    const h = createHarness();
    const markdown = [
      "Published on [PR #5517](https://github.com/pwrdrvr/PwrAgent/pull/5517) and [files](https://github.com/pwrdrvr/PwrAgent/pull/5517/files).",
      "GitHub created [artifact #1](https://github.com/pwrdrvr/pwragent/pull/5517/artifacts/1).",
      "- [**Project memory walkthrough**](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1)",
      "- [Consolidation scaling report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)",
      "- Bare URL: https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2",
      "- Tab: [Artifacts tab](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts)",
    ].join("\n\n");

    const { container } = render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={createAssistantMessage(markdown)}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    // Wait for listPullRequestArtifacts promise to settle.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mixed-case `pwrdrvr/pwragent` + `pwrdrvr/PwrAgent` share ONE IPC call.
    expect(h.listPullRequestArtifacts).toHaveBeenCalledTimes(1);

    // 5 artifact chips (item 1 lowercase, item 1 mixed, item 2 authored, item 2 bare, tab).
    const artifactChips = container.querySelectorAll("[data-pr-artifact-chip]");
    expect(artifactChips).toHaveLength(5);

    // Authored labels stay intact after hydration (Rule 1).
    expect(artifactChips[0]).toHaveTextContent("artifact #1");
    expect(artifactChips[0]).toHaveTextContent("#5517");
    expect(artifactChips[1]).toHaveTextContent("Project memory walkthrough");
    expect(artifactChips[2]).toHaveTextContent("Consolidation scaling report");
    // Bare URL hydrates to artifact name (Rule 2).
    expect(artifactChips[3]).toHaveTextContent("Consolidation scaling report");
    // Tab chip keeps authored text + shows hydrated count.
    expect(artifactChips[4]).toHaveTextContent("Artifacts tab");
    expect(artifactChips[4]).toHaveTextContent("4");

    // Plain PR link and /files sub-path remain ordinary PR chips, not artifact chips.
    const ordinaryPrChips = Array.from(container.querySelectorAll("[data-pr-chip]")).filter(
      (el) => !el.hasAttribute("data-pr-artifact-chip"),
    );
    expect(ordinaryPrChips).toHaveLength(2);

    // Shelf deduplicates mixed-case mentions (artifact #1 and #2 -> 2 cards; tab omitted because PR has items).
    const shelf = screen.getByRole("group", { name: "Artifacts linked in this message" });
    const shelfCards = within(shelf).getAllByRole("button");
    expect(shelfCards).toHaveLength(2);
    expect(shelfCards[0]).toHaveTextContent("Project memory walkthrough");
    expect(shelfCards[1]).toHaveTextContent("Consolidation scaling report");

    // Hard boundary: zero iframes anywhere in the renderer for embedded_html artifacts.
    expect(container.querySelectorAll("iframe")).toHaveLength(0);
    expect(document.body.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("makes zero IPC calls while off-screen and exactly one when a message with 3 links scrolls into view", async () => {
    const h = createHarness();
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    class FakeIntersectionObserver {
      private readonly cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        callbacks.set(target, this.cb);
      }
      unobserve(target: Element) {
        callbacks.delete(target);
      }
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);

    const markdown = [
      "[a1](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1)",
      "[a2](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)",
      "[a3](https://github.com/pwrdrvr/pwragent/pull/5517/artifacts/3)",
    ].join(" ");

    render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={createAssistantMessage(markdown)}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    // Nothing visible yet -> zero IPC calls.
    expect(h.listPullRequestArtifacts).toHaveBeenCalledTimes(0);

    // Scroll all observed elements into view.
    await act(async () => {
      for (const [target, cb] of callbacks) {
        cb(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(h.listPullRequestArtifacts).toHaveBeenCalledTimes(1);
  });

  it("falls back to the plain authored link and drops the shelf card when confirmed missing (hasMore=false), but keeps loading look when hasMore=true", async () => {
    const hMissing = createHarness({ artifacts: [ARTIFACT_1], hasMore: false });
    const { container, unmount } = render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={hMissing.api}
          message={createAssistantMessage(
            "Missing [ghost artifact](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99).",
          )}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll("[data-pr-artifact-chip]")).toHaveLength(0);
    const plainLink = screen.getByRole("link", { name: "ghost artifact" });
    expect(plainLink).toHaveClass("transcript-message__link");
    expect(screen.queryByRole("group", { name: "Artifacts linked in this message" })).toBeNull();
    unmount();

    // With hasMore=true, #99 must NOT be declared missing.
    const hMore = createHarness({ artifacts: [ARTIFACT_1], hasMore: true });
    const resMore = render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={hMore.api}
          message={createAssistantMessage(
            "Truncated [artifact 99](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99).",
          )}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chip = resMore.container.querySelector("[data-pr-artifact-chip]");
    expect(chip).not.toBeNull();
    expect(chip).toHaveAttribute("data-state", "loading");
  });

  it("supports keyboard paging, focus preservation, Esc stay-closed, and one-page trackpad fling", async () => {
    const h = createHarness();
    render(
      <PullRequestLinkProvider threads={[]}>
        <ThreadMarkdown
          text="See [Consolidation scaling report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)."
        />
      </PullRequestLinkProvider>,
    );
    h.publishPr();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chip = screen.getByRole("button", { name: /^Consolidation scaling report #5517,/ });
    // Focus chip -> card opens on Page 1.
    fireEvent.focus(chip);
    const dialog = screen.getByRole("dialog");
    const inner = dialog.querySelector(".pr-artifact-card__inner") as HTMLElement;
    expect(inner).toHaveAttribute("data-page", "0");
    expect(dialog).toHaveTextContent("Interactive page. Opens in your browser; PwrAgent never runs artifact HTML.");

    // Tab from chip -> enters first focusable button on page 1 (Copy URL).
    fireEvent.keyDown(chip, { key: "Tab" });
    expect(document.activeElement).toHaveTextContent("Copy URL");

    // ArrowRight -> switches to page 2 and moves focus to the selected dot (not body!).
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(inner).toHaveAttribute("data-page", "1");
    const prTab = within(dialog).getByRole("tab", { name: "Pull request #5517" });
    expect(prTab).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(prTab);
    expect(dialog).toHaveTextContent("huntharo/pwr-842-scoped-memory");

    // Trackpad vertical scroll never pages.
    fireEvent.wheel(inner, { deltaX: 0, deltaY: 120 });
    expect(inner).toHaveAttribute("data-page", "1");

    // Trackpad horizontal fling left turns back to page 0, and a second fling within 160ms is locked.
    fireEvent.wheel(inner, { deltaX: -60, deltaY: 0 });
    expect(inner).toHaveAttribute("data-page", "0");
    fireEvent.wheel(inner, { deltaX: 60, deltaY: 0 });
    expect(inner).toHaveAttribute("data-page", "0");

    // Esc closes card, returns focus to chip, and keeps card closed!
    fireEvent.keyDown(inner, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(chip);

    // Re-focusing without leaving keeps it closed; blurring and returning reopens on page 1.
    fireEvent.focus(chip);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.blur(chip);
    fireEvent.focus(chip);
    expect(screen.getByRole("dialog").querySelector(".pr-artifact-card__inner")).toHaveAttribute("data-page", "0");
  });

  it("keeps one shelf mention per chip when Markdown re-renders with a freshly parsed link", async () => {
    const h = createHarness();
    const href = "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2";
    const store = createArtifactShelfStore();
    const registerMention = vi.spyOn(store, "registerMention");
    const renderChip = () => (
      <PullRequestLinkProvider threads={[]}>
        <ArtifactShelfStoreContext.Provider value={store}>
          <PrArtifactLinkChip
            link={parsePullRequestArtifactUrl(href)!}
            authoredLabel="Consolidation scaling report"
            fallback={<a href={href}>Consolidation scaling report</a>}
          />
        </ArtifactShelfStoreContext.Provider>
      </PullRequestLinkProvider>
    );
    const { rerender } = render(renderChip());
    rerender(renderChip());
    rerender(renderChip());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // A re-registration moves the mention to the end of first-mention order.
    expect(registerMention).toHaveBeenCalledTimes(1);
    expect(store.getMentions()).toHaveLength(1);
    expect(h.listPullRequestArtifacts).toHaveBeenCalledTimes(1);
  });

  it("caps shelf at 3 cards + Show N more, hides shelf for streaming/user/remote-viewer messages, and preserves selection clipboard", async () => {
    const h = createHarness();
    const fourLinks = [
      "[a1](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1)",
      "[a2](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)",
      "[a3](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/3)",
      "[a4](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/4)",
    ].join(" · ");

    const { container, unmount } = render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={createAssistantMessage(fourLinks)}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const shelf = screen.getByRole("group", { name: "Artifacts linked in this message" });
    const moreBtn = within(shelf).getByRole("button", { name: "Show 1 more" });
    expect(moreBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(moreBtn);
    expect(within(shelf).queryByRole("button", { name: "Show 1 more" })).toBeNull();
    expect(within(shelf).getAllByRole("button")).toHaveLength(4);
    // The activated button is gone: focus lands on the first card it revealed,
    // not on <body>.
    expect(document.activeElement).toBe(within(shelf).getAllByRole("button")[3]);

    // Selection clipboard: Rule 1 chip serializes as [label](url).
    const markdownRoot = container.querySelector(".thread-markdown")!;
    const range = document.createRange();
    range.selectNodeContents(markdownRoot);
    const copied = buildSelectionClipboard(range, markdownRoot);
    expect(copied?.text).toContain("[a1](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1)");
    unmount();

    // Streaming assistant message -> no shelf.
    const streamingMsg = appendAssistantText(
      { type: "message", id: "msg-stream", role: "assistant" },
      undefined,
      fourLinks,
    );
    const pendingMsg = Object.assign({}, streamingMsg, { [pendingMessagePosition]: true });
    render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={pendingMsg}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );
    expect(screen.queryByRole("group", { name: "Artifacts linked in this message" })).toBeNull();
    cleanup();

    // User message -> no shelf.
    render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={{ type: "message", id: "msg-user", role: "user", text: fourLinks }}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );
    expect(screen.queryByRole("group", { name: "Artifacts linked in this message" })).toBeNull();
    cleanup();

    // Remote Federation viewer -> link-only chips, 0 IPC calls, no shelf.
    (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "peer-1",
    };
    const hRemote = createHarness();
    const remoteRender = render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={hRemote.api}
          message={createAssistantMessage(fourLinks)}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(hRemote.listPullRequestArtifacts).not.toHaveBeenCalled();
    expect(remoteRender.container.querySelectorAll("[data-pr-artifact-chip]")).toHaveLength(4);
    expect(screen.queryByRole("group", { name: "Artifacts linked in this message" })).toBeNull();
  });

  it("clears visibility interest and dismisses an open hover card when a loading artifact resolves to missing", async () => {
    vi.useFakeTimers();
    try {
      let resolveList!: (response: ListPullRequestArtifactsResponse) => void;
      const h = createHarness();
      h.listPullRequestArtifacts.mockImplementationOnce(
        () => new Promise<ListPullRequestArtifactsResponse>((resolve) => {
          resolveList = resolve;
        }),
      );

      const { container } = render(
        <PullRequestLinkProvider threads={[]}>
          <TranscriptMessage
            desktopApi={h.api}
            message={createAssistantMessage("See [Deleted report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99).")}
            parentThreadId="thread-1"
            skills={[]}
          />
        </PullRequestLinkProvider>,
      );

      // Chip is loading and visible -> PR visibility interest is registered as visible.
      const chip = container.querySelector('[data-pr-artifact-chip="item"]') as HTMLElement;
      expect(chip).not.toBeNull();
      fireEvent.focus(chip);
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      // Flush TranscriptPrStatusStore's 50ms debounce for visible=true.
      await act(async () => {
        vi.advanceTimersByTime(60);
        await Promise.resolve();
      });
      expect(h.setTranscriptPullRequests).toHaveBeenCalled();
      const beforeCall = h.setTranscriptPullRequests.mock.calls.at(-1)?.[0] as {
        updates?: Array<{ url: string; visible: boolean }>;
      };
      expect(beforeCall?.updates?.some((entry) => entry.visible)).toBe(true);

      // Resolve with hasMore=false missing #99 -> chip degrades to plain link,
      // open dialog is dismissed, and PR visibility interest drops to visible=false.
      await act(async () => {
        resolveList({
          ok: true,
          artifacts: [ARTIFACT_1],
          hasMore: false,
          artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(60);
        await Promise.resolve();
      });

      expect(container.querySelector('[data-pr-artifact-chip="item"]')).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      const afterCall = h.setTranscriptPullRequests.mock.calls.at(-1)?.[0] as {
        updates?: Array<{ url: string; visible: boolean }>;
      };
      expect(afterCall?.updates?.some((entry) => entry.visible)).toBe(false);
      expect(afterCall?.updates?.some((entry) => entry.visible === false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unobserves the shelf when all artifacts resolve missing and attaches observer when the shelf later appears", async () => {
    const observed = new Set<Element>();
    const unobserveSpy = vi.fn((el: Element) => {
      observed.delete(el);
    });
    const observeSpy = vi.fn((el: Element) => {
      observed.add(el);
    });
    let ioCallback: IntersectionObserverCallback | undefined;
    class TrackingIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe = observeSpy;
      unobserve = unobserveSpy;
      disconnect = () => {};
      takeRecords = () => [];
    }
    vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver);

    let resolveFirst!: (response: ListPullRequestArtifactsResponse) => void;
    const h = createHarness();
    h.listPullRequestArtifacts
      .mockImplementationOnce(
        () => new Promise<ListPullRequestArtifactsResponse>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        artifacts: [
          {
            ...ARTIFACT_1,
            number: 99,
            name: "Late-arriving report",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99",
          },
        ],
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      });

    render(
      <PullRequestLinkProvider threads={[]}>
        <TranscriptMessage
          desktopApi={h.api}
          message={createAssistantMessage("See [Late-arriving report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99).")}
          parentThreadId="thread-1"
          skills={[]}
        />
      </PullRequestLinkProvider>,
    );

    const shelfEl = screen.getByRole("group", { name: "Artifacts linked in this message" });
    expect(observed.has(shelfEl)).toBe(true);

    // Intersect the shelf so the initial fetch starts.
    act(() => {
      ioCallback?.(
        [{ target: shelfEl, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    // Resolve with missing #99 -> shelf unmounts and its element is unobserved.
    await act(async () => {
      resolveFirst({
        ok: true,
        artifacts: [ARTIFACT_1],
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("group", { name: "Artifacts linked in this message" })).toBeNull();
    expect(unobserveSpy).toHaveBeenCalledWith(shelfEl);
    expect(observed.has(shelfEl)).toBe(false);

    // Refresh populates #99 -> shelf remounts and attaches a fresh observer.
    const store = getPullRequestArtifactsStore(getDesktopApi())!;
    const prRef = parsePullRequestArtifactUrl("https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/99")!.pr;
    await act(async () => {
      store.retry(pullRequestArtifactsStoreKey(prRef)!, prRef);
      await Promise.resolve();
      await Promise.resolve();
    });

    const remountedShelf = screen.getByRole("group", { name: "Artifacts linked in this message" });
    expect(remountedShelf).not.toBe(shelfEl);
    expect(observed.has(remountedShelf)).toBe(true);
  });

  it("updates an already-open hover card when PR lifecycleState changes without changing check state", async () => {
    const h = createHarness();
    const { container } = render(
      <PullRequestLinkProvider threads={[]}>
        <ThreadMarkdown
          text="See [Consolidation scaling report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)."
          desktopApi={h.api}
        />
      </PullRequestLinkProvider>,
    );

    h.publishPr({ lifecycleState: "open", state: "passing" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chip = container.querySelector('[data-pr-artifact-chip="item"]') as HTMLElement;
    fireEvent.focus(chip);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("tab", { name: /Pull request #5517/i }));
    expect(within(dialog).getByText("open")).toBeInTheDocument();

    // PR transitions to merged while check state stays "passing".
    h.publishPr({
      lifecycleState: "merged",
      state: "passing",
      mergedAt: Date.now() - 60_000,
    });
    expect(screen.getByRole("dialog").querySelector(".pr-status-card__phase")).toHaveTextContent("merged");
  });

  it("snaps back to the current page on pointercancel instead of committing a drag", async () => {
    const h = createHarness();
    const { container } = render(
      <PullRequestLinkProvider threads={[]}>
        <ThreadMarkdown
          text="See [Consolidation scaling report](https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2)."
          desktopApi={h.api}
        />
      </PullRequestLinkProvider>,
    );
    h.publishPr();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const chip = container.querySelector('[data-pr-artifact-chip="item"]') as HTMLElement;
    fireEvent.focus(chip);
    const dialog = screen.getByRole("dialog");
    const viewport = dialog.querySelector(".pr-artifact-card__viewport") as HTMLElement;
    Object.defineProperty(viewport, "offsetWidth", { configurable: true, value: 272 });

    // Drag well past the 25% commit threshold, then cancel -> stays on page 0.
    fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, clientX: 200, clientY: 40 });
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerCancel(viewport, { pointerId: 1, clientX: 60, clientY: 40 });
    expect(dialog.querySelector(".pr-artifact-card__inner")).toHaveAttribute("data-page", "0");

    // Same displacement ending in pointerUp commits to page 1.
    fireEvent.pointerDown(viewport, { pointerId: 2, button: 0, clientX: 200, clientY: 40 });
    fireEvent.pointerMove(viewport, { pointerId: 2, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(viewport, { pointerId: 2, clientX: 60, clientY: 40 });
    expect(dialog.querySelector(".pr-artifact-card__inner")).toHaveAttribute("data-page", "1");
  });

  it("respects injected now when formatArtifactAge formats timestamps 7+ days old", () => {
    const nowTimestamp = Date.now();
    const isoNearWallClock = new Date(nowTimestamp).toISOString();
    const tenDaysLater = nowTimestamp + 10 * 24 * 60 * 60 * 1000;
    const expectedCalendarDate = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(nowTimestamp);

    const formatted = formatArtifactAge(isoNearWallClock, tenDaysLater);
    expect(formatted?.relative).toBe(expectedCalendarDate);
    expect(formatted?.relative).not.toBe("now");
    expect(formatted?.relative).not.toBe("just now");
  });
});
