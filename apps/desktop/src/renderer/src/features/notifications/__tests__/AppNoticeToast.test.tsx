import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { AppNoticeToast } from "../AppNoticeToast";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AppNoticeToast", () => {
  const notice = {
    id: "notice-1",
    title: "Worktree kept",
    message: "Thread archived. The worktree was kept because another active thread is still using it.",
    detail: "/repo/.worktrees/shared: Worktree is still used by another active thread.",
  };

  it.each([false, true])("copies a code block and unchanged plain text (custom handoff: %s)", (customHandoff) => {
    const copyRichText = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => undefined);
    const desktopApi = { copyRichText, copyText };
    const diagnosticNotice = {
      id: "hot-cpu:1",
      title: "Main CPU profile captured",
      status: { label: "Capture complete", state: "success" as const },
      message: "Spike (1 sample >= 50%) saved main-hot-0001.cpuprofile.",
      detail: "Profile: <fixture> & diagnostics",
      facts: [{ label: "Session", value: "hot-cpu-fixture" }],
      copyText: customHandoff ? "Inspect <profile> & report\n\n  Path: /tmp/main.cpuprofile" : undefined,
    };
    const text = customHandoff
      ? "Inspect <profile> & report\n\n  Path: /tmp/main.cpuprofile"
      : "Main CPU profile captured\nCapture complete\nSpike (1 sample >= 50%) saved main-hot-0001.cpuprofile.\nProfile: <fixture> & diagnostics\nSession: hot-cpu-fixture";
    const html = customHandoff
      ? "<pre><code>Inspect &lt;profile&gt; &amp; report\n\n  Path: /tmp/main.cpuprofile</code></pre>"
      : "<pre><code>Main CPU profile captured\nCapture complete\nSpike (1 sample &gt;= 50%) saved main-hot-0001.cpuprofile.\nProfile: &lt;fixture&gt; &amp; diagnostics\nSession: hot-cpu-fixture</code></pre>";

    render(
      <AppNoticeToast
        desktopApi={desktopApi}
        notice={diagnosticNotice}
        onDismiss={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
    expect(copyRichText).toHaveBeenCalledExactlyOnceWith({ text, html });
    expect(copyText).not.toHaveBeenCalled();
  });

  it("renders selectable notice text with copy and dismiss controls", () => {
    const copyText = vi.fn(async () => undefined);
    const onDismiss = vi.fn();

    render(
      <AppNoticeToast
        desktopApi={{ copyText }}
        notice={notice}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText("Worktree kept")).toBeInTheDocument();
    expect(screen.getByText(notice.message)).toBeInTheDocument();
    expect(screen.getByText(notice.detail)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
    expect(copyText).toHaveBeenCalledWith(
      [notice.title, notice.message, notice.detail].join("\n"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("includes the visible status in the default copy value", () => {
    const copyText = vi.fn(async () => undefined);
    const repairNotice = {
      ...notice,
      status: {
        label: "Automatic repair failed: rollout belongs to another thread",
        state: "error" as const,
      },
      title: "Codex repair failed",
    };

    render(
      <AppNoticeToast
        desktopApi={{ copyText }}
        notice={repairNotice}
        onDismiss={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
    expect(copyText).toHaveBeenCalledWith(
      [
        repairNotice.title,
        repairNotice.status.label,
        repairNotice.message,
        repairNotice.detail,
      ].join("\n"),
    );
  });

  it("renders machine-state facts as label/value rows and copies them", () => {
    const copyText = vi.fn(async () => undefined);
    const factsNotice = {
      id: "heap-snapshot:1",
      title: "Heap snapshot captured",
      message: "Captured the renderer heap.",
      facts: [
        { label: "Session", value: "heap-2026-09-29-1904-5f9159" },
        { label: "Source", value: "Local app on fixture-m5.local" },
      ],
    };

    render(
      <AppNoticeToast
        desktopApi={{ copyText }}
        notice={factsNotice}
        onDismiss={vi.fn()}
      />,
    );

    const terms = screen.getAllByRole("term").map((term) => term.textContent);
    const values = screen.getAllByRole("definition").map((value) => value.textContent);
    expect(terms).toEqual(["Session", "Source"]);
    expect(values).toEqual([
      "heap-2026-09-29-1904-5f9159",
      "Local app on fixture-m5.local",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
    expect(copyText).toHaveBeenCalledWith(
      [
        factsNotice.title,
        factsNotice.message,
        "Session: heap-2026-09-29-1904-5f9159",
        "Source: Local app on fixture-m5.local",
      ].join("\n"),
    );
  });

  it("shows the notice's state on one title-row dot", () => {
    const { container, rerender } = render(
      <AppNoticeToast notice={notice} onDismiss={vi.fn()} />,
    );
    const dot = () => container.querySelector(".app-notice-toast__dot");
    expect(dot()).toHaveClass("status-dot--neutral");

    rerender(
      <AppNoticeToast notice={{ ...notice, tone: "error" }} onDismiss={vi.fn()} />,
    );
    expect(dot()).toHaveClass("status-dot--error");

    // A reported status outranks the tone, and the status line draws no
    // second dot of its own.
    rerender(
      <AppNoticeToast
        notice={{
          ...notice,
          tone: "error",
          status: { label: "Repairing saved thread history.", state: "progress" },
        }}
        onDismiss={vi.fn()}
      />,
    );
    expect(dot()).toHaveClass("status-dot--warning", "status-dot--blink");
    expect(container.querySelectorAll(".status-dot")).toHaveLength(1);
  });

  it("folds a minimizable notice to its title row and body", () => {
    const onToggle = vi.fn();
    const minimizable = {
      ...notice,
      status: { label: "3 of 16 done", state: "progress" as const },
      body: <span data-testid="notice-body">track</span>,
      minimize: { minimized: false, onToggle, title: "Cleaning up worktrees · 3 of 16" },
    };
    const { rerender } = render(<AppNoticeToast notice={minimizable} onDismiss={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Minimize notice" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByText("3 of 16 done")).toBeInTheDocument();

    rerender(
      <AppNoticeToast
        notice={{ ...minimizable, minimize: { ...minimizable.minimize, minimized: true } }}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Expand notice" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Cleaning up worktrees · 3 of 16")).toBeInTheDocument();
    expect(screen.queryByText("3 of 16 done")).not.toBeInTheDocument();
    expect(screen.getByTestId("notice-body")).toBeInTheDocument();
  });

  it("renders an originating thread as an actionable thread chip", () => {
    const onOpenThread = vi.fn();
    const threadLink = {
      backend: "codex" as const,
      threadId: "thread-1",
      title: "Fix the flaky test",
    };

    render(
      <AppNoticeToast
        notice={{
          ...notice,
          detail: threadLink.title,
          threadLink,
        }}
        onDismiss={vi.fn()}
        onOpenThread={onOpenThread}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open thread Fix the flaky test" }),
    );
    expect(onOpenThread).toHaveBeenCalledWith(threadLink);
  });

  it("opens its thread-chip context menu above the toast layer", () => {
    const threadLink = {
      backend: "codex" as const,
      threadId: "thread-1",
      title: "Fix the flaky test",
    };

    render(
      <AppNoticeToast
        notice={{
          ...notice,
          detail: threadLink.title,
          threadLink,
        }}
        onDismiss={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    fireEvent.contextMenu(
      screen.getByRole("button", { name: "Open thread Fix the flaky test" }),
    );
    expect(screen.getByRole("menu")).toHaveClass(
      "app-notice-toast__thread-menu",
    );
  });

  it("names its thread and pull request as chips that open them, and copies their titles and links", () => {
    const copyText = vi.fn(async () => undefined);
    const onOpenThread = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const threadLink = {
      backend: "codex" as const,
      threadId: "thread-1",
      title: "Fix the flaky test",
    };
    const pullRequest = {
      provider: "github.com" as const,
      number: 11,
      org: "acme",
      repo: "orbit",
      title: "Change 11",
      url: "https://github.com/acme/orbit/pull/11",
      state: "failing" as const,
    };
    try {
      const { container } = render(
        <AppNoticeToast
          desktopApi={{ copyText }}
          notice={{
            id: "merge",
            tone: "error",
            title: "Could not merge #11",
            message: "gh pr merge failed: not mergeable",
            threadLink,
            pullRequest,
          }}
          onDismiss={vi.fn()}
          onOpenThread={onOpenThread}
        />,
      );

      // The chips name the repository; no prose line repeats it.
      expect(container.querySelector(".app-notice-toast__detail")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Open thread Fix the flaky test" }));
      expect(onOpenThread).toHaveBeenCalledWith(threadLink);
      fireEvent.click(screen.getByRole("button", { name: /^Open acme\/orbit#11 / }));
      expect(open).toHaveBeenCalledWith(pullRequest.url, "_blank", "noopener,noreferrer");

      fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
      expect(copyText).toHaveBeenCalledWith([
        "Could not merge #11",
        "gh pr merge failed: not mergeable",
        "",
        "Thread: Fix the flaky test",
        `Thread URL: ${buildThreadUrl(threadLink)}`,
        "PR: acme/orbit#11 Change 11",
        `PR URL: ${pullRequest.url}`,
      ].join("\n"));
    } finally {
      open.mockRestore();
    }
  });

  // Found by a headless-Chromium layout search over merge toasts (Hebrew,
  // Arabic, CJK, Thai, emoji and unbroken titles at 360-1600px): a cut
  // Hebrew or Arabic title in a left-to-right label showed its last words
  // and lost its first ones. jsdom cannot lay text out, so this pins the
  // mechanism: the label's direction comes from the title itself.
  it("lets a right-to-left thread title set its chip's direction, so a cut keeps its start", () => {
    const title = "תקן את רשימת השחרור לפני הפריסה של הגרסה הבאה";
    render(
      <AppNoticeToast
        notice={{ ...notice, threadLink: { backend: "codex", threadId: "thread-1", title } }}
        onDismiss={vi.fn()}
        onOpenThread={vi.fn()}
      />,
    );

    const label = screen.getByRole("button", { name: `Open thread ${title}` })
      .querySelector(".thread-chip__label");
    expect(label).toHaveTextContent(`#${title}`);
    expect(label).toHaveAttribute("dir", "auto");
  });

  it("marks warning notices for high-contrast styling", () => {
    render(
      <AppNoticeToast
        notice={{ ...notice, tone: "warning" }}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveAttribute("data-tone", "warning");
  });

  it("saves a Skill Questions warning dismissal when the checked toast is closed", async () => {
    const onDismiss = vi.fn();
    const onSuppressSkillQuestionsWarning = vi.fn(async () => true);
    render(
      <AppNoticeToast
        notice={{ ...notice, skillQuestionsWarning: true }}
        onDismiss={onDismiss}
        onSuppressSkillQuestionsWarning={onSuppressSkillQuestionsWarning}
      />,
    );

    const checkbox = screen.getByRole("checkbox", { name: "Don't show again" });
    await act(async () => {
      fireEvent.click(checkbox);
    });
    expect(checkbox).toBeChecked();
    expect(onSuppressSkillQuestionsWarning).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(onSuppressSkillQuestionsWarning).toHaveBeenCalledTimes(1);
  });

  it("saves a Codex warning's suppression id when the checked toast is closed", async () => {
    const onDismiss = vi.fn();
    const onSuppressCodexWarning = vi.fn(async (_id: string) => true);
    render(
      <AppNoticeToast
        notice={{ ...notice, warningSuppressionId: "warning-id" }}
        onDismiss={onDismiss}
        onSuppressCodexWarning={onSuppressCodexWarning}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    expect(onSuppressCodexWarning).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
    expect(onSuppressCodexWarning).toHaveBeenCalledWith("warning-id");
  });

  it("offers no Don't show again for a notice without a suppression", () => {
    render(
      <AppNoticeToast
        notice={notice}
        onDismiss={vi.fn()}
        onSuppressCodexWarning={vi.fn(async () => true)}
        onSuppressSkillQuestionsWarning={vi.fn(async () => true)}
      />,
    );
    expect(screen.queryByRole("checkbox", { name: "Don't show again" })).not.toBeInTheDocument();
  });

  it("closes an unchecked Skill Questions warning without saving", () => {
    const onDismiss = vi.fn();
    const onSuppressSkillQuestionsWarning = vi.fn(async () => true);
    render(
      <AppNoticeToast
        notice={{ ...notice, skillQuestionsWarning: true }}
        onDismiss={onDismiss}
        onSuppressSkillQuestionsWarning={onSuppressSkillQuestionsWarning}
      />,
    );

    const checkbox = screen.getByRole("checkbox", { name: "Don't show again" });
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSuppressSkillQuestionsWarning).not.toHaveBeenCalled();
  });

  it("holds its countdown while the pointer reads a chip's card, until it leaves the card", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    // A chip's enterable card (the PR chip's) is a portal on the body: outside
    // the toast in the DOM, inside it in React's tree.
    const { container } = render(
      <AppNoticeToast
        notice={{ ...notice, body: createPortal(<div data-testid="chip-card" />, document.body) }}
        onDismiss={onDismiss}
      />,
    );
    const card = screen.getByTestId("chip-card");
    const toast = screen.getByRole("status");
    const timer = container.querySelector(".app-notice-toast__timer");
    expect(toast.contains(card)).toBe(false);

    fireEvent.mouseEnter(toast);
    fireEvent.mouseLeave(toast, { relatedTarget: card });
    expect(timer).toHaveAttribute("data-paused", "true");
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(card, { relatedTarget: document.body });
    expect(timer).not.toHaveAttribute("data-paused");
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it.each([true, false])("resumes a Codex warning countdown after hover (suppress: %s)", async (checked) => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onSuppressCodexWarning = vi.fn(async () => true);
    const { container } = render(
      <AppNoticeToast
        notice={{ ...notice, warningSuppressionId: "warning-id" }}
        onDismiss={onDismiss}
        onSuppressCodexWarning={onSuppressCodexWarning}
      />,
    );

    const toast = screen.getByRole("status");
    const checkbox = screen.getByRole("checkbox", { name: "Don't show again" });
    const timer = container.querySelector(".app-notice-toast__timer");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    fireEvent.mouseEnter(toast);
    fireEvent.click(checkbox);
    if (!checked) fireEvent.click(checkbox);
    expect(timer).toHaveAttribute("data-paused", "true");
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    fireEvent.mouseLeave(toast);
    expect(timer).not.toHaveAttribute("data-paused");
    act(() => {
      vi.advanceTimersByTime(8_998);
    });
    expect(onSuppressCodexWarning).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(onSuppressCodexWarning.mock.calls).toEqual(checked ? [["warning-id"]] : []);
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("keeps a checked Skill Questions warning open for a manual retry when saving at expiry fails", async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const save = Promise.withResolvers<boolean>();
    const onSuppressSkillQuestionsWarning = vi.fn(async () => true).mockReturnValueOnce(save.promise);
    render(
      <AppNoticeToast
        notice={{ ...notice, skillQuestionsWarning: true }}
        onDismiss={onDismiss}
        onSuppressSkillQuestionsWarning={onSuppressSkillQuestionsWarning}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    const close = screen.getByRole("button", { name: "Dismiss notice" });
    expect(close).toBeDisabled();
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => {
      save.resolve(false);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Could not save this preference.");
    expect(screen.getByRole("checkbox", { name: "Don't show again" })).toBeChecked();
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onSuppressSkillQuestionsWarning).toHaveBeenCalledOnce();
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(close);
    });
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("lets a replacement notice expire when the previous warning's save fails", async () => {
    vi.useFakeTimers();
    const save = Promise.withResolvers<boolean>();
    const onSuppressCodexWarning = vi.fn(() => save.promise);
    const onDismissWarning = vi.fn();
    const onDismissReplacement = vi.fn();
    const { rerender } = render(
      <AppNoticeToast
        notice={{ ...notice, warningSuppressionId: "warning-id" }}
        onDismiss={onDismissWarning}
        onSuppressCodexWarning={onSuppressCodexWarning}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onSuppressCodexWarning).toHaveBeenCalledOnce();

    rerender(<AppNoticeToast notice={{ ...notice, id: "replacement" }} onDismiss={onDismissReplacement} />);
    await act(async () => {
      save.resolve(false);
    });
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onDismissWarning).not.toHaveBeenCalled();
    expect(onDismissReplacement).toHaveBeenCalledOnce();
  });

  it("copies an explicit handoff value without rendering it", () => {
    const copyText = vi.fn(async () => undefined);
    const handoff = [
      "PwrAgent captured a renderer CPU profile.",
      "Heap snapshot start path: /Users/test/.pwragent/diagnostics/renderer-hot-0001-start.heapsnapshot",
      "Heap snapshot stop path: /Users/test/.pwragent/diagnostics/renderer-hot-0001-stop.heapsnapshot",
    ].join("\n");

    render(
      <AppNoticeToast
        desktopApi={{ copyText }}
        notice={{
          ...notice,
          copyText: handoff,
          detail: "Session: hot-cpu-2026-06-10-2211-bd972c",
        }}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByText("Session: hot-cpu-2026-06-10-2211-bd972c")).toBeInTheDocument();
    expect(screen.queryByText(/Heap snapshot start path/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy notice" }));
    expect(copyText).toHaveBeenCalledWith(handoff);
  });

  it("auto-dismisses unless the notice is hovered", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();

    render(<AppNoticeToast notice={notice} onDismiss={onDismiss} />);

    const toast = screen.getByRole("status");
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("stays visible without a countdown when auto-dismiss is disabled", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();

    const { container } = render(
      <AppNoticeToast
        notice={{ ...notice, autoDismiss: false }}
        onDismiss={onDismiss}
      />,
    );

    expect(container.querySelector(".app-notice-toast__timer")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders ordered navigation controls for a durable notice stack", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <AppNoticeToast
        notice={{ ...notice, autoDismiss: false }}
        navigation={{
          current: 2,
          total: 3,
          onPrevious,
          onNext,
        }}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByText("2 of 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Previous notice" }));
    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("keeps copy and dismiss controls alongside supplied operator actions", () => {
    vi.useFakeTimers();
    const leaveDisabled = vi.fn();
    const resume = vi.fn();
    const onDismiss = vi.fn();

    const { container } = render(
      <AppNoticeToast
        notice={{
          ...notice,
          actions: [
            {
              label: "Leave disabled",
              onClick: leaveDisabled,
              tone: "secondary",
            },
            { label: "Resume", onClick: resume, tone: "primary" },
          ],
          autoDismiss: false,
        }}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getAllByRole("button")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "Copy notice" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss notice" }))
      .toBeInTheDocument();
    expect(
      container.querySelector(".app-notice-toast__custom-actions"),
    ).toBeInTheDocument();
    expect(container.querySelector(".app-notice-toast__timer")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Leave disabled" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(leaveDisabled).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps durable actions in the footer but outside navigation", () => {
    const onExamine = vi.fn();
    const onMute = vi.fn();
    const { container } = render(
      <AppNoticeToast
        navigation={{ current: 1, total: 1 }}
        notice={{
          ...notice,
          actions: [
            {
              label: "Examine 20 cases",
              onClick: onExamine,
              tone: "primary",
            },
            {
              label: "Don't warn again",
              onClick: onMute,
              tone: "secondary",
            },
          ],
          autoDismiss: false,
        }}
        onDismiss={vi.fn()}
      />,
    );

    const navigation = screen.getByRole("navigation", {
      name: "Durable notices",
    });
    const footer = container.querySelector<HTMLElement>(
      ".app-notice-toast__footer",
    );
    const actionGroup = footer?.querySelector<HTMLElement>(
      ".app-notice-toast__custom-actions",
    ) ?? null;
    const examineButton = screen.getByRole("button", {
      name: "Examine 20 cases",
    });
    const muteButton = screen.getByRole("button", {
      name: "Don't warn again",
    });

    expect(footer).toBeInTheDocument();
    expect(actionGroup).toBeInTheDocument();
    expect(navigation).not.toContainElement(actionGroup);
    expect(navigation).not.toContainElement(examineButton);
    expect(navigation).not.toContainElement(muteButton);
    expect(navigation).toContainElement(
      screen.getByRole("button", { name: "Previous notice" }),
    );
    expect(navigation).toContainElement(
      screen.getByRole("button", { name: "Next notice" }),
    );
    expect(container.querySelector(
      ".app-notice-toast > .app-notice-toast__custom-actions",
    )).toBeNull();

    fireEvent.click(examineButton);
    fireEvent.click(muteButton);
    expect(onExamine).toHaveBeenCalledTimes(1);
    expect(onMute).toHaveBeenCalledTimes(1);
  });

  it("uses a notice-specific durable dismissal when supplied", () => {
    const durableDismiss = vi.fn();
    const stackDismiss = vi.fn();

    render(
      <AppNoticeToast
        notice={{ ...notice, autoDismiss: false, onDismiss: durableDismiss }}
        onDismiss={stackDismiss}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(durableDismiss).toHaveBeenCalledOnce();
    expect(stackDismiss).not.toHaveBeenCalled();
  });

  it("resumes the countdown from what the bar had left, not from the start", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const { container } = render(<AppNoticeToast notice={notice} onDismiss={onDismiss} />);

    const toast = screen.getByRole("status");
    const timer = () => container.querySelector(".app-notice-toast__timer");
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    fireEvent.mouseEnter(toast);
    expect(timer()).toHaveAttribute("data-paused", "true");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    fireEvent.mouseLeave(toast);
    expect(timer()).not.toHaveAttribute("data-paused");

    act(() => {
      vi.advanceTimersByTime(2_999);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("gives a replacement notice in the same slot a full countdown and a new bar", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const { container, rerender } = render(<AppNoticeToast notice={notice} onDismiss={onDismiss} />);
    const firstBar = container.querySelector(".app-notice-toast__timer");
    act(() => {
      vi.advanceTimersByTime(6_000);
    });

    rerender(<AppNoticeToast notice={{ ...notice, id: "notice-2" }} onDismiss={onDismiss} />);
    expect(container.querySelector(".app-notice-toast__timer")).not.toBe(firstBar);
    act(() => {
      vi.advanceTimersByTime(8_999);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it.each(["focus", "hover"])("keeps a checked warning paused while %s remains", async (remaining) => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onSuppressCodexWarning = vi.fn(async () => true);
    render(<AppNoticeToast
      notice={{ ...notice, warningSuppressionId: "warning-id" }}
      onDismiss={onDismiss}
      onSuppressCodexWarning={onSuppressCodexWarning}
    />);
    const toast = screen.getByRole("status");
    const checkbox = screen.getByRole("checkbox", { name: "Don't show again" });
    act(() => checkbox.focus());
    fireEvent.mouseEnter(toast);
    fireEvent.click(checkbox);

    const leaveHover = () => fireEvent.mouseLeave(toast);
    const leaveFocus = () => act(() => checkbox.blur());
    if (remaining === "focus") leaveHover();
    else leaveFocus();
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    expect(onSuppressCodexWarning).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();

    if (remaining === "focus") leaveFocus();
    else leaveHover();
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    expect(onSuppressCodexWarning).toHaveBeenCalledWith("warning-id");
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("starts a hover-paused countdown when repair progress flips to success", () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const repairingNotice = {
      ...notice,
      autoDismiss: false,
      id: "codex-invalid-id-recovery:codex:thread-1:turn-9",
      status: {
        label: "Repairing saved thread history.",
        state: "progress" as const,
      },
      title: "Known Codex issue",
      tone: "warning" as const,
    };
    const { container, rerender } = render(
      <AppNoticeToast notice={repairingNotice} onDismiss={onDismiss} />,
    );

    expect(screen.getByText("Repairing saved thread history.")).toBeInTheDocument();
    expect(container.querySelector(".app-notice-toast__timer")).toBeNull();

    rerender(
      <AppNoticeToast
        notice={{
          ...repairingNotice,
          autoDismiss: true,
          status: {
            label: "Saved history repaired. Your message was retried.",
            state: "success",
          },
          title: "Codex thread repaired",
          tone: "success",
        }}
        onDismiss={onDismiss}
      />,
    );

    const toast = screen.getByRole("status");
    expect(container.querySelector(".app-notice-toast__timer")).not.toBeNull();
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  describe("a fixed-shape notice with texts", () => {
    const question = "Approve apple-signing for this run? PwrAgent checks GitHub again first.";
    const texts = ["GitHub holds this run.", question, "Approving…"];
    const shaped = (over: Record<string, unknown>) => ({
      id: "gate", title: "Deployment approval gate reached", message: "GitHub holds this run.", autoDismiss: false,
      fixedShape: { factRows: 5, texts }, ...over,
    });

    it("sizes its text for every text it can show, without reading them out", () => {
      const { container } = render(<AppNoticeToast notice={shaped({ message: question })} onDismiss={() => {}} />);
      const sizers = [...container.querySelectorAll(".app-notice-toast__text-sizer")];
      expect(sizers.map((sizer) => sizer.getAttribute("data-text"))).toEqual(texts);
      // Generated content only: one copy of the shown text, and none read aloud.
      expect(sizers.every((sizer) => sizer.getAttribute("aria-hidden") === "true" && sizer.textContent === "")).toBe(true);
      expect(screen.getAllByText(question)).toHaveLength(1);
    });

    it("shows a status in the same block, in place of the message", () => {
      const { container } = render(<AppNoticeToast
        notice={shaped({ status: { label: "Approving…", state: "progress" } })} onDismiss={() => {}} />);
      const slot = container.querySelector(".app-notice-toast__text-slot")!;
      expect(slot.querySelector(".app-notice-toast__message")).toHaveTextContent("Approving…");
      expect(screen.queryByText("GitHub holds this run.")).not.toBeInTheDocument();
    });

    it("names a text cut to fewer lines than it wraps to", () => {
      const refusal = "GitHub returned HTTP 422 and a reason longer than any text the block is sized for.";
      render(<AppNoticeToast notice={shaped({ status: { label: refusal, state: "error" } })} onDismiss={() => {}} />);
      const line = screen.getByText(refusal);
      // jsdom has no layout: a line one row tall holding two rows.
      Object.defineProperty(line, "clientHeight", { configurable: true, value: 17 });
      Object.defineProperty(line, "scrollHeight", { configurable: true, value: 34 });
      fireEvent.pointerOver(line);
      expect(line).toHaveAttribute("data-tooltip", refusal);
    });

    it("holds a button's place for each of its labels, and disables one in place", () => {
      const { container } = render(<AppNoticeToast notice={shaped({ actions: [
        { label: "Cancel", tone: "secondary", onClick: () => {}, labels: ["Review on GitHub", "Cancel"] },
        { label: "Approve", tone: "primary", onClick: () => {}, disabled: true },
      ] })} onDismiss={() => {}} />);
      const cancel = screen.getByRole("button", { name: "Cancel" });
      expect([...cancel.querySelectorAll(".app-notice-toast__label-sizer")].map((sizer) => sizer.getAttribute("data-text")))
        .toEqual(["Review on GitHub", "Cancel"]);
      expect(screen.queryByRole("button", { name: /Review on GitHub/ })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      expect(container.querySelectorAll(".app-notice-toast__footer button")).toHaveLength(2);
    });

    it("disables a split pill in place, as a plain button", () => {
      const onClick = vi.fn();
      render(<AppNoticeToast notice={shaped({ actions: [
        { label: "Review", onClick, disabled: true, menu: { label: "Answer options",
          entries: [{ kind: "item", id: "allow", label: "Allow once", onSelect: () => {} }] } },
      ] })} onDismiss={() => {}} />);
      const review = screen.getByRole("button", { name: "Review" });
      expect(review).toBeDisabled();
      fireEvent.click(review);
      expect(onClick).not.toHaveBeenCalled();
    });

    it("sizes a repeated text or label once", () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { container } = render(<AppNoticeToast notice={shaped({
          fixedShape: { factRows: 5, texts: [...texts, question] },
          actions: [{ label: "Cancel", onClick: () => {}, labels: ["Cancel", "Cancel"] }],
        })} onDismiss={() => {}} />);
        expect([...container.querySelectorAll(".app-notice-toast__text-sizer")].map((sizer) => sizer.getAttribute("data-text")))
          .toEqual(texts);
        expect(container.querySelectorAll(".app-notice-toast__label-sizer")).toHaveLength(1);
        expect(error).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });
  });
});
