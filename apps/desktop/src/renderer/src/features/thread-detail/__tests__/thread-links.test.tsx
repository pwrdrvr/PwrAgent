import "@testing-library/jest-dom/vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { getDesktopApi, type DesktopApi } from "../../../lib/desktop-api";
import { readThreadLinkRow } from "../../../lib/thread-link-rows";
import { ThreadLinkProvider, useThreadLinks } from "../../../lib/thread-links";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { ThreadChip, threadCopyTargets } from "../ThreadChip";
import { ThreadMarkdown } from "../ThreadMarkdown";
import { AppNoticeToast } from "../../notifications/AppNoticeToast";
import { resolveCodexStreamNotice } from "../../notifications/codex-stream-notice";

const CHILD_THREAD_ID = "019f5d79-a595-73f2-84d9-a0976762c303";
const copyText = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../../lib/copy-text", () => ({ copyText }));

afterEach(() => {
  copyText.mockClear();
});

function threadSummary(
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: CHILD_THREAD_ID,
    title: "RELATED query deranking issue",
    titleSource: "generated",
    source: "codex",
    linkedDirectories: [],
    inbox: { unread: false },
    ...overrides,
  } as NavigationThreadSummary;
}

function renderWithLinks(
  text: string,
  options: {
    localInstanceId?: string;
    onOpenRemoteViewer?: (request: {
      backend: AppServerBackendKind;
      instanceId: string;
      messageId?: string;
      threadId: string;
    }) => void;
    onShowThread?: (request: {
      backend: AppServerBackendKind;
      instanceId?: string;
      threadId: string;
    }) => void;
    threadLinkSource?: {
      backend: AppServerBackendKind;
      instanceId: string;
    };
    threads?: NavigationThreadSummary[];
  } = {},
) {
  const onOpenRemoteViewer = options.onOpenRemoteViewer ?? vi.fn();
  const onShowThread = options.onShowThread ?? vi.fn();
  return render(
    <ThreadLinkProvider
      localInstanceId={options.localInstanceId}
      onOpenRemoteViewer={onOpenRemoteViewer}
      onShowThread={onShowThread}
      threads={options.threads ?? [threadSummary()]}
    >
      <ThreadMarkdown
        text={text}
        threadLinkSource={options.threadLinkSource}
      />
    </ThreadLinkProvider>,
  );
}

describe("thread links in transcript markdown", () => {
  it("keeps an unanchored link separate from a mounted off-page message link", () => {
    const { result } = renderHook(useThreadLinks, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ThreadLinkProvider onShowThread={() => undefined} threads={[]}>
          {children}
        </ThreadLinkProvider>
      ),
    });
    const links = result.current!;
    const thread = { backend: "codex" as const, threadId: CHILD_THREAD_ID };
    const anchored = links.resolve({ ...thread, messageId: "message-before-load" })!;
    const unsubscribe = links.subscribe(anchored, () => undefined);
    try {
      expect(links.resolve(thread)?.messageId).toBeUndefined();
      expect(links.resolve({ ...thread, messageId: "other-message" })?.messageId).toBe("other-message");
    } finally {
      unsubscribe();
    }
  });

  it("replaces partial text selection with thread-specific copy actions", () => {
    renderWithLinks(
      `Created [the handoff](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`,
      {
        threads: [threadSummary({
          gitBranch: "agent/thread-chip-menu",
          linkedDirectories: [
            {
              id: "dir-worktree",
              kind: "worktree",
              label: "PwrAgent",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent",
              worktreePath: "/Users/fixture-user/.codex/worktrees/thread-menu/PwrAgent",
            },
          ],
        })],
      },
    );
    const chip = screen.getByRole("button", {
      name: "Open thread RELATED query deranking issue",
    });
    const contextMenuEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 80,
    });

    fireEvent(chip, contextMenuEvent);

    expect(contextMenuEvent.defaultPrevented).toBe(true);
    expect(chip).toHaveAttribute("draggable", "false");
    expect(chip).toHaveAttribute("aria-haspopup", "menu");
    expect(screen.getByRole("menuitem", {
      name: "Copy Thread Link",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Thread ID",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Thread Name",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Branch Name",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Thread Directory",
    })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Thread Link" }));
    expect(copyText).toHaveBeenCalledWith(
      `pwragent://thread/${CHILD_THREAD_ID}?backend=codex`,
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(chip).toHaveFocus();
  });

  it("keeps one copy menu open and restores focus on Escape", () => {
    const secondThreadId = "019f5d79-a595-73f2-84d9-a0976762c304";
    renderWithLinks(
      [
        `[first](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`,
        `[second](pwragent://thread/${secondThreadId}?backend=codex)`,
      ].join(" "),
      {
        threads: [
          threadSummary({ title: "First thread" }),
          threadSummary({ id: secondThreadId, title: "Second thread" }),
        ],
      },
    );
    const firstChip = screen.getByRole("button", { name: "Open thread First thread" });
    const secondChip = screen.getByRole("button", { name: "Open thread Second thread" });

    fireEvent.contextMenu(firstChip, { clientX: 80, clientY: 60 });
    expect(screen.getAllByRole("menu")).toHaveLength(1);

    act(() => {
      secondChip.focus();
    });
    fireEvent.contextMenu(secondChip, { clientX: 160, clientY: 90 });
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "Copy Thread Link" })).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(secondChip).toHaveFocus();
  });

  it("builds exact copy values from live thread metadata", () => {
    expect(threadCopyTargets({
      backend: "codex",
      threadId: CHILD_THREAD_ID,
      title: "RELATED query deranking issue",
      gitBranch: "agent/thread-chip-menu",
      linkedDirectories: [
        {
          id: "dir-worktree",
          kind: "worktree",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          worktreePath: "/Users/fixture-user/.codex/worktrees/thread-menu/PwrAgent",
        },
      ],
    }, "RELATED query deranking issue")).toEqual([
      {
        label: "Copy Thread Link",
        copyValue: `pwragent://thread/${CHILD_THREAD_ID}?backend=codex`,
      },
      {
        label: "Copy Thread ID",
        copyValue: CHILD_THREAD_ID,
        separated: true,
      },
      {
        label: "Copy Thread Name",
        copyValue: "RELATED query deranking issue",
      },
      {
        label: "Copy Branch Name",
        copyValue: "agent/thread-chip-menu",
      },
      {
        label: "Copy Thread Directory",
        copyValue: "/Users/fixture-user/.codex/worktrees/thread-menu/PwrAgent",
      },
    ]);
  });

  it("offers each distinct thread directory when a thread links several", () => {
    expect(threadCopyTargets({
      backend: "codex",
      threadId: CHILD_THREAD_ID,
      linkedDirectories: [
        {
          id: "dir-local",
          kind: "local",
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
        },
        {
          id: "dir-worktree",
          kind: "worktree",
          label: "Docs",
          path: "/Users/fixture-user/pwrdrvr/docs.pwragent.ai",
          worktreePath: "/Users/fixture-user/.codex/worktrees/docs/docs.pwragent.ai",
        },
        {
          id: "dir-duplicate",
          kind: "local",
          label: "Duplicate",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
        },
      ],
    }, "RELATED query deranking issue").slice(3)).toEqual([
      {
        label: "Copy Thread Directory — PwrAgent (local)",
        copyValue: "/Users/fixture-user/pwrdrvr/PwrAgent",
      },
      {
        label: "Copy Thread Directory — Docs (worktree)",
        copyValue: "/Users/fixture-user/.codex/worktrees/docs/docs.pwragent.ai",
      },
    ]);
  });

  it("renders a pwragent thread link as a chip showing the thread's live title", () => {
    renderWithLinks(
      `Created [the handoff](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`,
    );

    // The chip prefers the thread's current title over whatever the author
    // wrote, so a renamed thread does not keep showing a stale label.
    expect(
      screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }),
    ).toHaveTextContent("#RELATED query deranking issue");
    expect(screen.queryByRole("link", { name: "the handoff" })).not.toBeInTheDocument();
  });

  it("navigates to the thread when the chip is clicked", () => {
    const onShowThread = vi.fn();
    renderWithLinks(`See [handoff](pwragent://thread/${CHILD_THREAD_ID})`, {
      onShowThread,
    });

    fireEvent.click(screen.getByRole("button", { name: /Open thread/ }));

    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: CHILD_THREAD_ID,
    });
  });

  it.each([true, false])("resolves an explicit viewer-owned return link locally (loaded: %s)", (loaded) => {
    const onShowThread = vi.fn();
    const onOpenRemoteViewer = vi.fn();
    renderWithLinks(
      `See [parent thread](pwragent://thread/${CHILD_THREAD_ID}`
        + "?backend=codex&instanceId=pwr_viewer&messageId=parent-message)",
      {
        localInstanceId: "pwr_viewer",
        threadLinkSource: { backend: "codex", instanceId: "pwr_remote" },
        threads: loaded ? [threadSummary()] : [],
        onShowThread,
        onOpenRemoteViewer,
      },
    );

    fireEvent.click(screen.getByRole("button", {
      name: `Open thread ${loaded ? "RELATED query deranking issue" : "parent thread"}`,
    }));
    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: CHILD_THREAD_ID,
      messageId: "parent-message",
    });
    expect(screen.queryByRole("button", { name: /Open remote viewer/ })).not.toBeInTheDocument();
    expect(onOpenRemoteViewer).not.toHaveBeenCalled();
  });

  it("re-resolves a return link when the viewer identity arrives after navigation", () => {
    const onShowThread = vi.fn();
    const threads = [threadSummary()];
    const markdown = <ThreadMarkdown
      text={`[parent](pwragent://thread/${CHILD_THREAD_ID}?backend=codex&instanceId=pwr_viewer)`}
      threadLinkSource={{ backend: "codex", instanceId: "pwr_remote" }}
    />;
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={threads}>
        {markdown}
      </ThreadLinkProvider>,
    );
    expect(screen.getByRole("button", { name: "Open thread parent" })).toBeInTheDocument();
    rerender(
      <ThreadLinkProvider localInstanceId="pwr_viewer" onShowThread={onShowThread} threads={threads}>
        {markdown}
      </ThreadLinkProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }));
    expect(onShowThread).toHaveBeenCalledWith({ backend: "codex", threadId: CHILD_THREAD_ID });
  });

  it("keeps an arbitrary remote thread actionable with its owning instance", () => {
    const onShowThread = vi.fn();
    const onOpenRemoteViewer = vi.fn();
    renderWithLinks(
      `See [Remote handoff](pwragent://thread/${CHILD_THREAD_ID}`
        + "?backend=codex&instanceId=pwr_harold&messageId=assistant-message-7)",
      {
        onOpenRemoteViewer,
        onShowThread,
        localInstanceId: "pwr_viewer",
        threads: [],
      },
    );

    fireEvent.click(screen.getByRole("button", {
      name: "Open thread Remote handoff",
    }));

    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "pwr_harold",
      messageId: "assistant-message-7",
      threadId: CHILD_THREAD_ID,
    });
    expect(onOpenRemoteViewer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", {
      name: "Open remote viewer for pwr_harold",
    }));

    expect(onOpenRemoteViewer).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "pwr_harold",
      messageId: "assistant-message-7",
      threadId: CHILD_THREAD_ID,
    });
    expect(onShowThread).toHaveBeenCalledTimes(1);
  });

  it("keeps an unqualified handoff link actionable in a remote transcript", () => {
    const onShowThread = vi.fn();
    renderWithLinks(
      `See [Remote handoff](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`,
      {
        onShowThread,
        localInstanceId: "pwr_viewer",
        threadLinkSource: {
          backend: "codex",
          instanceId: "pwr_harold",
        },
        threads: [],
      },
    );

    fireEvent.click(screen.getByRole("button", {
      name: "Open thread Remote handoff",
    }));

    expect(onShowThread).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "pwr_harold",
      threadId: CHILD_THREAD_ID,
    });
  });

  it("does not treat unrelated inline code as a remote thread", () => {
    renderWithLinks("Use `useState` for local component state.", {
      threadLinkSource: {
        backend: "codex",
        instanceId: "pwr_harold",
      },
      threads: [],
    });

    expect(screen.queryByRole("button", { name: /Open thread/ }))
      .not.toBeInTheDocument();
    expect(screen.getByText("useState")).toBeInTheDocument();
  });

  it("labels a remote thread's pop-out action with its instance name", () => {
    const onOpenRemoteViewer = vi.fn();
    renderWithLinks(
      `See [Remote handoff](pwragent://thread/${CHILD_THREAD_ID}?backend=codex&instanceId=pwr_harold)`,
      {
        onOpenRemoteViewer,
        threads: [threadSummary({
          federation: {
            ref: {
              backend: "codex",
              target: { scope: "remote", instanceId: "pwr_harold" },
              threadId: CHILD_THREAD_ID,
            },
            instanceLabel: "Studio Mac",
            peerStatus: "connected",
          },
        })],
      },
    );

    const popout = screen.getByRole("button", {
      name: "Open remote viewer for Studio Mac",
    });
    fireEvent.mouseEnter(popout);

    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Open this thread in the remote viewer window for Studio Mac",
    );
  });

  it("retains mounted federated link metadata across page omission and releases it on unmount", () => {
    const text =
      `See [Remote handoff](pwragent://thread/${CHILD_THREAD_ID}?backend=codex&instanceId=pwr_harold)`;
    const onShowThread = vi.fn();
    const remoteThread = threadSummary({
      title: "Old remote title",
      gitBranch: "agent/old-remote-branch",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "pwr_harold" },
          threadId: CHILD_THREAD_ID,
        },
        instanceLabel: "Harold",
        peerStatus: "connected",
      },
    });
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[remoteThread]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Open thread Old remote title" }),
    ).toBeInTheDocument();

    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread Old remote title" }));
    expect(onShowThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      instanceId: "pwr_harold",
      threadId: CHILD_THREAD_ID,
    }));

    rerender(<ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
      <span>No transcript mounted</span>
    </ThreadLinkProvider>);
    rerender(<ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
      <ThreadMarkdown text={text} />
    </ThreadLinkProvider>);
    expect(screen.getByRole("button", { name: "Open thread Remote handoff" }))
      .toBeInTheDocument();
  });

  it("keeps a mounted local child actionable when its directory page is collapsed", () => {
    const text = `Open [linked child](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`;
    const onShowThread = vi.fn();
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[threadSummary()]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );
    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }));
    expect(onShowThread).toHaveBeenCalledWith({ backend: "codex", threadId: CHILD_THREAD_ID });
  });

  it.each(["warning", "error"])("keeps the retained thread title on an off-page stream %s notice", (method) => {
    const onShowThread = vi.fn();
    const text = `See [related thread](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`;
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[threadSummary()]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );
    const result = resolveCodexStreamNotice({
      threadLabel: `Codex thread ${CHILD_THREAD_ID}`,
      notification: { method, params: {
        threadId: CHILD_THREAD_ID, message: "Model fallback in use.",
        error: { message: "Stream interrupted." }, willRetry: true,
      } },
    }, []);
    if (!result || !("notice" in result)) throw new Error("Expected a stream notice");
    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <ThreadMarkdown text={text} />
        <AppNoticeToast notice={result.notice} onDismiss={() => {}} onOpenThread={onShowThread} />
      </ThreadLinkProvider>,
    );
    expect(screen.getAllByRole("button", { name: "Open thread RELATED query deranking issue" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: `Open thread Codex thread ${CHILD_THREAD_ID}` })).not.toBeInTheDocument();
  });

  it.each([false, true])("accepts updated owner titles on off-page chips (previously loaded=%s)", (previouslyLoaded) => {
    const onShowThread = vi.fn();
    const chip = (title: string) => <ThreadChip
      link={{ backend: "codex", threadId: CHILD_THREAD_ID, title, titleOrigin: "owner" }} onOpen={onShowThread}
    />;
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={previouslyLoaded ? [threadSummary()] : []}>
        {chip("Warm CI dependencies")}
        {chip("Warm CI dependencies")}
      </ThreadLinkProvider>,
    );
    if (previouslyLoaded) {
      expect(screen.getAllByRole("button", { name: "Open thread RELATED query deranking issue" })).toHaveLength(2);
    }
    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        {chip("Fix CI install hangs")}
        {chip("Fix CI install hangs")}
      </ThreadLinkProvider>,
    );
    expect(screen.getAllByRole("button", { name: "Open thread Fix CI install hangs" })).toHaveLength(2);
  });

  it("opens explicit local identities that have never been admitted to a page", () => {
    const onShowThread = vi.fn();
    renderWithLinks(`Open [off-page child](pwragent://thread/${CHILD_THREAD_ID}?backend=codex)`, {
      onShowThread,
      threads: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "Open thread off-page child" }));
    expect(onShowThread).toHaveBeenCalledWith({ backend: "codex", threadId: CHILD_THREAD_ID });
  });

  it("linkifies a bare thread id written as inline code", () => {
    // The shape every pre-protocol handoff message used.
    renderWithLinks(`Created the PwrAgent handoff thread: \`${CHILD_THREAD_ID}\``);

    expect(
      screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }),
    ).toBeInTheDocument();
  });

  it.each(["codex", "claude", "acp:antigravity"] as const)(
    "opens an inline %s thread key at the same target as its thread URL",
    (backend) => {
      const target = { backend, threadId: CHILD_THREAD_ID };
      const key = buildThreadIdentityKey(backend, CHILD_THREAD_ID);
      const title = "Optimize Quinn fork";
      const onShowThread = vi.fn();
      renderWithLinks(`See \`${key}\` or [handoff](${buildThreadUrl(target)})`, {
        onShowThread,
        threads: [
          threadSummary({ source: backend === "codex" ? "claude" : "codex" }),
          threadSummary({ source: backend, title }),
        ],
      });

      const chips = screen.getAllByRole("button", { name: `Open thread ${title}` });
      expect(chips).toHaveLength(2);
      for (const chip of chips) fireEvent.click(chip);
      expect(onShowThread.mock.calls).toEqual([[target], [target]]);
    },
  );

  it.each(["acp:antigravity", "acp%3Aantigravity"])(
    "opens an off-page %s thread key on the transcript's owner",
    (prefix) => {
      const threadId = "session:native-id";
      const onShowThread = vi.fn();
      renderWithLinks(`See \`${prefix}:${threadId}\``, {
        onShowThread,
        threads: [],
        localInstanceId: "pwr_viewer",
        threadLinkSource: { backend: "codex", instanceId: "pwr_remote" },
      });

      fireEvent.click(screen.getByRole("button", { name: `Open thread ${threadId}` }));
      expect(onShowThread).toHaveBeenCalledWith({
        backend: "acp:antigravity",
        instanceId: "pwr_remote",
        threadId,
      });
    },
  );

  it("shares a pending title read when the transcript streams another reference to the same thread", async () => {
    const title = "Owner's title";
    const ownerRead = Promise.withResolvers<void>();
    const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      if (request.query.kind !== "exact" || request.query.identities[0].threadId !== CHILD_THREAD_ID) {
        return navigationQueryFixture(request, {});
      }
      await ownerRead.promise;
      return navigationQueryFixture(request, { threads: [threadSummary({ title })] });
    });
    const target = { backend: "codex", threadId: CHILD_THREAD_ID } as const;
    const code = `\`${buildThreadIdentityKey(target.backend, target.threadId)}\``;
    const onShowThread = vi.fn();
    const view = (text: string) => (
      <ThreadLinkProvider threads={[]} onShowThread={onShowThread}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>
    );

    vi.stubGlobal("pwragent", { getNavigationQueryPage: read });
    try {
      const { rerender } = render(view(`First ${code}`));
      const api = getDesktopApi()!;
      await Promise.all(Array.from({ length: 256 }, (_, index) =>
        readThreadLinkRow(api, { backend: "codex", threadId: `other-${index}` }, undefined)));
      rerender(view(`First ${code}\n\nAgain ${code}`));
      await act(async () => ownerRead.resolve());

      expect(screen.getAllByRole("button", { name: `Open thread ${title}` })).toHaveLength(2);
      expect(read).toHaveBeenCalledTimes(257);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves inline code alone when it is not a known thread id", () => {
    const tokens = [
      "pnpm lint:eslint",
      "019f0000-not-a-thread",
      "codex:",
      "claude:invalid/id",
      `other:${CHILD_THREAD_ID}`,
    ];
    renderWithLinks(tokens.map((token) => `\`${token}\``).join(" "));

    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();
    for (const token of tokens) expect(screen.getByText(token)).toBeInTheDocument();
  });

  it("does not linkify a thread id inside a fenced code block", () => {
    renderWithLinks(["```", CHILD_THREAD_ID, `codex:${CHILD_THREAD_ID}`, "```"].join("\n"));

    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();
  });

  it("degrades an unresolvable thread link to plain text, never a dead anchor", () => {
    // A thread from another profile, or one since deleted. It must not become
    // an <a> — `pwragent:` is absent from the external-open allowlist, so the
    // click would silently do nothing.
    const { container } = renderWithLinks(
      "See [other profile's thread](pwragent://thread/unknown-thread-id)",
    );

    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(container.textContent).toContain("See other profile's thread");
  });

  it("renders plain text on surfaces that have no thread navigation", () => {
    // Activity / Changelog / markdown-file windows mount ThreadMarkdown with
    // no ThreadLinkProvider above it.
    const { container } = render(
      <ThreadMarkdown text={`See [handoff](pwragent://thread/${CHILD_THREAD_ID}) or \`codex:${CHILD_THREAD_ID}\``} />,
    );

    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(container.textContent).toContain("See handoff");
    expect(screen.getByText(`codex:${CHILD_THREAD_ID}`)).toBeInTheDocument();
  });

  it("prefers the backend named in the link when two backends share a thread id", () => {
    const onShowThread = vi.fn();
    renderWithLinks(`[t](pwragent://thread/${CHILD_THREAD_ID}?backend=acp%3Aclaude-code)`, {
      onShowThread,
      threads: [
        threadSummary({ source: "codex", title: "Codex thread" }),
        threadSummary({ source: "acp:claude-code", title: "ACP thread" }),
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Open thread ACP thread" }));

    expect(onShowThread).toHaveBeenCalledWith({
      backend: "acp:claude-code",
      threadId: CHILD_THREAD_ID,
    });
  });

  it("upgrades a link to a chip once its thread appears in the snapshot", () => {
    // The provider keys its context on thread *membership*, not on the churny
    // array reference, so this proves a newly-hydrated thread (the handoff
    // case) still flips a plain-text link into a chip.
    const text = `See [handoff](pwragent://thread/${CHILD_THREAD_ID})`;
    const onShowThread = vi.fn();
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();

    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={[threadSummary()]}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Open thread RELATED query deranking issue" }),
    ).toBeInTheDocument();
  });

  it("updates only the referenced chip metadata when a thread is renamed", () => {
    const text = `See [Untitled thread](pwragent://thread/${CHILD_THREAD_ID})`;
    const onShowThread = vi.fn();
    const { rerender } = render(
      <ThreadLinkProvider
        onShowThread={onShowThread}
        threads={[threadSummary({ title: "Untitled thread", titleSource: "fallback" })]}
      >
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    const markdownNode = screen.getByText("See").parentElement;
    expect(
      screen.getByRole("button", { name: "Open thread Untitled thread" }),
    ).toBeInTheDocument();

    rerender(
      <ThreadLinkProvider
        onShowThread={onShowThread}
        threads={[threadSummary({ title: "EMR JDK 17 guidance" })]}
      >
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Open thread EMR JDK 17 guidance" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open thread Untitled thread" }))
      .not.toBeInTheDocument();
    expect(screen.getByText("See").parentElement).toBe(markdownNode);
  });

  it("updates when navigation reuses its thread collection across a rename", () => {
    const text = `See [Untitled thread](pwragent://thread/${CHILD_THREAD_ID})`;
    const onShowThread = vi.fn();
    const threads = [
      threadSummary({ title: "Untitled thread", titleSource: "fallback" }),
    ];
    const { rerender } = render(
      <ThreadLinkProvider onShowThread={onShowThread} threads={threads}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Open thread Untitled thread" }),
    ).toBeInTheDocument();
    const markdownNode = screen.getByText("See").parentElement;

    // A snapshot producer may retain its collection while replacing a changed
    // summary. Consumers reading the collection directly see the new title;
    // the chip metadata store must also resync.
    threads[0] = threadSummary({ title: "Named child thread" });
    rerender(
      <ThreadLinkProvider onShowThread={onShowThread} threads={threads}>
        <ThreadMarkdown text={text} />
      </ThreadLinkProvider>,
    );

    expect(
      screen.getByRole("button", { name: "Open thread Named child thread" }),
    ).toBeInTheDocument();
    expect(screen.getByText("See").parentElement).toBe(markdownNode);
  });
});
