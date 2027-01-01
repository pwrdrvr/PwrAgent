import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NavigationThreadSummary,
  PrSummary,
  PullRequestPollingHealthSnapshot,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PullRequestLinkProvider } from "../../../lib/pull-request-links";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { PrChip } from "../PrChip";
import { pullRequestCopyTargets } from "../PrChipContextMenu";
import {
  PullRequestPollingHealthProvider,
  PullRequestPollingHealthStore,
  usePullRequestPollingHealth,
} from "../pull-request-polling-health";

const copyText = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../../lib/copy-text", () => ({ copyText }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  copyText.mockClear();
});

// New-shape row (post #734): `state` stays check-only while review / lifecycle
// / merge dimensions ride on their own fields. The chip layers draft + conflict
// affordances on top of the check-state dot.
function basePr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 743,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/743",
    ...overrides,
  };
}

function renderChip(pr: PrSummary, opts: { withStatusPills?: boolean } = {}) {
  const { container } = render(
    <PrChip
      pr={pr}
      showRepoPrefix={false}
      onOpen={vi.fn()}
      withStatusPills={opts.withStatusPills}
    />,
  );
  return container.querySelector(".pr-chip") as HTMLElement;
}

describe("PrChip", () => {
  it("splits a repo-prefixed label so the prefix can ellipsize and the number cannot", () => {
    const pr = basePr({ org: "example-organization-name", repo: "example-repository-with-a-very-long-name", number: 123456 });
    const { container } = render(<PrChip pr={pr} showRepoPrefix onOpen={vi.fn()} />);
    const label = container.querySelector(".pr-chip__label")!;
    expect(label.textContent).toBe("example-organization-name/example-repository-with-a-very-long-name#123456");
    expect(label.querySelector(".pr-chip__repo")?.textContent)
      .toBe("example-organization-name/example-repository-with-a-very-long-name");
    cleanup();
    expect(renderChip(basePr()).querySelector(".pr-chip__repo")).toBeNull();
  });

  it("is a non-draggable atomic control", () => {
    const chip = renderChip(basePr());
    expect(chip).toHaveAttribute("draggable", "false");
    expect(chip).toHaveAttribute("aria-haspopup", "menu");
  });

  it("replaces the browser selection menu with PR copy actions", () => {
    const fullUrl =
      "https://github.com/pwrdrvr/PwrAgent/pull/743#discussion_r1234";
    const chip = renderChip(basePr({ url: fullUrl }));
    const contextMenuEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 80,
    });

    fireEvent(chip, contextMenuEvent);

    expect(contextMenuEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Full Comment URL",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Pull Request URL",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Pull Request Number",
    })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", {
      name: "Copy Repository URL",
    })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", {
      name: "Copy Full Comment URL",
    }));
    expect(copyText).toHaveBeenCalledWith(fullUrl);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  describe("detach", () => {
    function renderDetachable() {
      const onDetach = vi.fn();
      const { container } = render(
        <PrChip pr={basePr()} showRepoPrefix={false} onOpen={vi.fn()} onDetach={onDetach} />,
      );
      return { chip: container.querySelector(".pr-chip") as HTMLElement, onDetach };
    }

    // axe's nested-interactive: a focusable widget inside the chip's own
    // role="button". Its 16px box also failed the 24px target-size floor.
    it("draws the ✕ as a pointer shortcut, not a control inside the chip", () => {
      const { chip, onDetach } = renderDetachable();
      expect(chip.querySelectorAll("[role=button], [tabindex]")).toHaveLength(0);
      const detach = chip.querySelector(".pr-chip__detach") as HTMLElement;
      expect(detach).toHaveAttribute("aria-hidden", "true");
      expect(detach).toHaveAttribute("title", "Detach pwrdrvr/PwrAgent#743 from thread");

      fireEvent.click(detach);
      expect(onDetach).toHaveBeenCalledWith(expect.objectContaining({ number: 743 }));
    });

    it("detaches from the keyboard with Delete or Backspace on the chip", () => {
      const { chip, onDetach } = renderDetachable();
      expect(chip).toHaveAttribute("aria-keyshortcuts", "Delete Backspace");

      fireEvent.keyDown(chip, { key: "Delete" });
      fireEvent.keyDown(chip, { key: "Backspace" });
      expect(onDetach).toHaveBeenCalledTimes(2);

      // A chord belongs to whatever owns it, not to the chip.
      fireEvent.keyDown(chip, { key: "Backspace", metaKey: true });
      expect(onDetach).toHaveBeenCalledTimes(2);
    });

    it("offers Detach Pull Request in the chip's own menu", () => {
      const { chip, onDetach } = renderDetachable();
      fireEvent.contextMenu(chip, { clientX: 40, clientY: 40 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Detach Pull Request" }));
      expect(onDetach).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });

    it("takes no Delete and offers no Detach where it cannot detach", () => {
      const chip = renderChip(basePr());
      expect(chip).not.toHaveAttribute("aria-keyshortcuts");
      expect(chip.querySelector(".pr-chip__detach")).toBeNull();
      fireEvent.contextMenu(chip, { clientX: 40, clientY: 40 });
      expect(screen.queryByRole("menuitem", { name: "Detach Pull Request" })).toBeNull();
    });
  });

  it("derives canonical copy values for deep pull request links", () => {
    expect(pullRequestCopyTargets(basePr({
      url: "https://github.com/pwrdrvr/PwrAgent/pull/743/files?diff=split",
    }))).toEqual([
      {
        label: "Copy Full Code Review URL",
        copyValue: "https://github.com/pwrdrvr/PwrAgent/pull/743/files?diff=split",
      },
      {
        label: "Copy Pull Request URL",
        copyValue: "https://github.com/pwrdrvr/PwrAgent/pull/743",
        separated: true,
      },
      {
        label: "Copy Pull Request Number",
        copyValue: "743",
      },
      {
        label: "Copy Repository URL",
        copyValue: "https://github.com/pwrdrvr/PwrAgent",
      },
    ]);
  });

  it("ignores marker-like owner and repository names when deriving PR URLs", () => {
    expect(pullRequestCopyTargets(basePr({
      org: "pull",
      repo: "merge_requests",
      url: "https://github.com/pull/merge_requests/pull/743/files?diff=split",
    }))).toEqual([
      {
        label: "Copy Full Code Review URL",
        copyValue: "https://github.com/pull/merge_requests/pull/743/files?diff=split",
      },
      {
        label: "Copy Pull Request URL",
        copyValue: "https://github.com/pull/merge_requests/pull/743",
        separated: true,
      },
      {
        label: "Copy Pull Request Number",
        copyValue: "743",
      },
      {
        label: "Copy Repository URL",
        copyValue: "https://github.com/pull/merge_requests",
      },
    ]);
  });

  it("colors the dot by check state with no draft affordance for a ready PR", () => {
    const chip = renderChip(basePr({ checkState: "passing" }));
    expect(chip).toHaveClass("pr-chip--passing");
    expect(chip).not.toHaveClass("pr-chip--draft");
    expect(chip).not.toHaveClass("pr-chip--conflicting");
    expect(chip.querySelector(".pr-chip__draft-bar")).toBeNull();
    expect(chip).toHaveAttribute("aria-label", expect.stringContaining("checks passing"));
  });

  it("pulses only a failed-check dot while sibling checks are still running", () => {
    const chip = renderChip(basePr({
      state: "failing",
      checkState: "failing",
      checksStillRunning: true,
    }));

    expect(chip).toHaveClass("pr-chip--failing");
    expect(chip).toHaveClass("pr-chip--checks-running");
    expect(chip).toHaveAttribute(
      "aria-label",
      expect.stringContaining("checks failing · checks still running"),
    );
  });

  it("keeps the check-state dot color and adds a bar for an open draft", () => {
    const chip = renderChip(
      basePr({ reviewState: "draft", checkState: "passing" }),
    );
    // Dot color still reflects checks; draft is a separate affordance.
    expect(chip).toHaveClass("pr-chip--passing");
    expect(chip).toHaveClass("pr-chip--draft");
    // Draft is the PR's state: the bar centers under the dot and number in
    // the chip's lead, not across the badges and ✕ beside them.
    expect(chip.querySelector(".pr-chip__draft-bar")?.parentElement).toHaveClass("pr-chip__lead");
    expect(chip).toHaveAttribute("aria-label", expect.stringContaining("draft · checks passing"));
  });

  it("recolors the dot red and labels the conflict for a conflicting PR", () => {
    const chip = renderChip(basePr({ mergeState: "conflicting" }));
    expect(chip).toHaveClass("pr-chip--conflicting");
    expect(chip).toHaveAttribute("aria-label", expect.stringContaining("merge conflict"));
  });

  it("renders a closed PR distinctly and without a draft affordance", () => {
    // A PR closed while still a draft must NOT show the draft bar — the bar is
    // gated on an OPEN lifecycle.
    const chip = renderChip(
      basePr({ lifecycleState: "closed", reviewState: "draft" }),
    );
    expect(chip).toHaveClass("pr-chip--closed");
    expect(chip).not.toHaveClass("pr-chip--draft");
    expect(chip.querySelector(".pr-chip__draft-bar")).toBeNull();
    expect(chip).toHaveAttribute("aria-label", expect.stringContaining("closed without merge"));
  });

  it("opens a structured status card on hover", () => {
    vi.useFakeTimers();
    const chip = renderChip(basePr({
      title: "fix(desktop): honor selected review project cwd",
      additions: 38,
      deletions: 1204,
      changedFiles: 44,
      commitCount: 23,
      createdAt: Date.now() - (21 * 24 * 60 * 60 * 1000),
    }));

    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));

    const card = document.querySelector(".pr-status-card") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card).toHaveAttribute("role", "tooltip");
    expect(card.textContent).toContain("fix(desktop): honor selected review project cwd");
    expect(card.textContent).toContain("pwrdrvr/PwrAgent#743");
    expect(card.textContent).toContain("+38");
    expect(card.textContent).toContain("1,204");
    expect(card.textContent).toContain("44 files");
    expect(card.textContent).toContain("23 commits");
    expect(card.textContent).toContain("21d ago");

    fireEvent.mouseLeave(chip);
    expect(document.querySelector(".pr-status-card")).toBeNull();
  });

  it("draws a muted eye for a CI watch only, and says so in the chip's name", () => {
    const { container, rerender } = render(
      <PrChip
        pr={basePr()}
        showRepoPrefix={false}
        onOpen={vi.fn()}
        watch={{ ci: { runAttempt: 2, createdAt: 1, notifyOn: ["success", "failure"] } }}
      />,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    expect(chip).toHaveAccessibleName(
      "Open pwrdrvr/PwrAgent#743 (ready for review · checks passing) in browser, waiting for CI",
    );
    const eye = chip.querySelector(".pr-chip__watch") as HTMLElement;
    expect(eye).toHaveAttribute("aria-hidden", "true");
    expect(eye).not.toHaveAttribute("tabindex");
    expect(eye.querySelector("[tabindex], button, [role='button']")).toBeNull();
    // The eye sits between the number (in the chip's lead) and the detach control.
    expect(eye.previousElementSibling).toHaveClass("pr-chip__lead");
    expect(eye.previousElementSibling?.querySelector(".pr-chip__label")).not.toBeNull();

    // A merge watch and Auto-fix are listed on the card, not drawn on the row.
    rerender(
      <PrChip
        pr={basePr()}
        showRepoPrefix={false}
        onOpen={vi.fn()}
        watch={{ terminal: { createdAt: 1 }, autoFix: true }}
      />,
    );
    expect(chip.querySelector(".pr-chip__watch")).toBeNull();
    expect(chip).toHaveAccessibleName(
      "Open pwrdrvr/PwrAgent#743 (ready for review · checks passing) in browser",
    );
  });

  it("lists what wakes the thread on the card, with the stop hint only where a menu can stop it", () => {
    vi.useFakeTimers();
    const watch = { ci: { runAttempt: 2, createdAt: 1, notifyOn: ["success", "failure"] as const } };
    const { container } = render(
      <PrChip
        pr={basePr()}
        showRepoPrefix={false}
        onOpen={vi.fn()}
        onOpenContextMenu={vi.fn()}
        watch={watch}
      />,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const card = document.querySelector(".pr-status-card") as HTMLElement;
    expect(card.textContent).toContain("Wakes this thread");
    expect(card.textContent).toContain("Waiting for CIattempt 2");
    expect(card.textContent).toContain("Right-click the chip to stop a watch.");
    fireEvent.mouseLeave(chip);
    cleanup();

    const standalone = renderChip(basePr());
    expect(standalone.querySelector(".pr-chip__watch")).toBeNull();
    fireEvent.mouseEnter(standalone);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(document.querySelector(".pr-status-card")?.textContent).not.toContain("Wakes this thread");
  });

  it("opens delayed hover content with the latest PR data", () => {
    vi.useFakeTimers();
    const initialPr = basePr({
      title: "Initial pull request title",
      additions: 12,
      deletions: 3,
    });
    const { container, rerender } = render(
      <PrChip
        pr={initialPr}
        showRepoPrefix={false}
        onOpen={vi.fn()}
      />,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;

    fireEvent.mouseEnter(chip);
    rerender(
      <PrChip
        pr={{
          ...initialPr,
          title: "Hydrated pull request title",
          additions: 47,
        }}
        showRepoPrefix={false}
        onOpen={vi.fn()}
      />,
    );
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));

    const card = document.querySelector(".pr-status-card") as HTMLElement;
    expect(card).toHaveTextContent("Hydrated pull request title");
    expect(card).toHaveTextContent("+47");
    expect(card).not.toHaveTextContent("Initial pull request title");
  });

  it("keeps a pending and visible hover card through transcript updates and scrolling", () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const scene = (revision: number) => (
      <div>
        <aside>
          <PrChip
            pr={basePr({ title: `Change revision ${revision}`, additions: revision, deletions: 3 })}
            showRepoPrefix={false}
            onOpen={onOpen}
          />
        </aside>
        <main data-testid="transcript">Streamed update {revision}</main>
      </div>
    );
    const { container, rerender } = render(scene(0));
    const chip = container.querySelector<HTMLElement>("[data-pr-chip]")!;
    fireEvent.mouseEnter(chip);

    // Streaming during the entry delay must not cancel the pending hover.
    rerender(scene(1));
    fireEvent.scroll(screen.getByTestId("transcript"));
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const card = screen.getByRole("tooltip");
    expect(card).toHaveTextContent("Change revision 1");

    rerender(scene(2));
    fireEvent.scroll(screen.getByTestId("transcript"));
    expect(container.querySelector("[data-pr-chip]")).toBe(chip);
    expect(screen.getByRole("tooltip")).toBe(card);
    expect(card).toHaveTextContent("Change revision 2");
    expect(card).toHaveTextContent("+2");
    expect(chip).toHaveAttribute("aria-describedby", card.id);

    fireEvent.scroll(container.querySelector("aside")!);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(chip).not.toHaveAttribute("aria-describedby");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("mounts no card at all until the chip is hovered", () => {
    vi.useFakeTimers();
    // A sidebar renders hundreds of these. The card element is built on every
    // render but must stay an inert object — nothing in the document — until
    // `show` hands it to the portal.
    const chip = renderChip(basePr({
      additions: 412,
      deletions: 198,
      changedFiles: 18,
      commitCount: 7,
    }));
    expect(document.querySelector(".pr-status-card")).toBeNull();

    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(document.querySelector(".pr-status-card")).not.toBeNull();

    fireEvent.mouseLeave(chip);
    expect(document.querySelector(".pr-status-card")).toBeNull();
  });

  it("describes the chip with the card rather than inflating its name", () => {
    // The numbers are a description, not this control's identity: a name
    // carrying them makes every chip in a list read like a paragraph. The
    // portal lives outside the chip's subtree, so the id reference is what
    // makes the card audible at all.
    const chip = renderChip(basePr({ additions: 412, deletions: 198 }));

    expect(chip).toHaveAttribute(
      "aria-label",
      "Open pwrdrvr/PwrAgent#743 (ready for review · checks passing) in browser",
    );
    // Nothing to point at while hidden — a dangling reference is worse than none.
    expect(chip).not.toHaveAttribute("aria-describedby");

    fireEvent.focus(chip);

    const describedBy = chip.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const card = document.getElementById(describedBy!);
    expect(card).toHaveClass("pr-status-card");
    expect(card?.textContent).toContain("412");

    fireEvent.blur(chip);
    expect(chip).not.toHaveAttribute("aria-describedby");
  });

  it("defers draft + conflict to sibling pills when withStatusPills is set", () => {
    // In the Pull Requests card the chip sits next to explicit pills, so the
    // dot must stay the check-state color (agreeing with the "Checks …" pill)
    // and drop the draft bar — no competing inline status.
    const pr = basePr({
      reviewState: "draft",
      mergeState: "conflicting",
      checkState: "passing",
    });

    const standalone = renderChip(pr);
    expect(standalone).toHaveClass("pr-chip--draft");
    expect(standalone).toHaveClass("pr-chip--conflicting");
    expect(standalone.querySelector(".pr-chip__draft-bar")).not.toBeNull();

    cleanup();

    const withPills = renderChip(pr, { withStatusPills: true });
    expect(withPills).toHaveClass("pr-chip--passing");
    expect(withPills).not.toHaveClass("pr-chip--draft");
    expect(withPills).not.toHaveClass("pr-chip--conflicting");
    expect(withPills.querySelector(".pr-chip__draft-bar")).toBeNull();
    // The accessible name still reports the full status for screen readers.
    expect(withPills).toHaveAttribute("aria-label", expect.stringContaining("draft · merge conflict"));
  });

  it("offers Open Artifacts Tab in the context menu for GitHub PRs only", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const githubChip = renderChip(basePr({ number: 5489, url: "https://github.com/pwrdrvr/PwrAgent/pull/5489" }));
    fireEvent.contextMenu(githubChip);
    const openArtifacts = screen.getByRole("menuitem", { name: "Open Artifacts Tab" });
    fireEvent.click(openArtifacts);
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
      "_blank",
      "noopener,noreferrer",
    );

    cleanup();

    const gitlabChip = renderChip(basePr({
      provider: "gitlab.com",
      number: 19,
      url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/19",
    }));
    fireEvent.contextMenu(gitlabChip);
    expect(screen.queryByRole("menuitem", { name: "Open Artifacts Tab" })).toBeNull();
  });

  it("renders an attach-stub PR with the unknown gray dot and status unknown label", () => {
    const stub = basePr({
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
    });
    const chip = renderChip(stub);
    expect(chip).toHaveClass("pr-chip--unknown");
    expect(chip).not.toHaveClass("pr-chip--pending");
    expect(chip).toHaveAttribute(
      "aria-label",
      "Open pwrdrvr/PwrAgent#743 (status unknown) in browser",
    );
  });

  it("updates an open hover card in place when polling health changes and exposes the notice via aria-describedby", () => {
    const pr = basePr({
      title: "feat: improve polling",
      headRefName: "feat/polling",
      additions: 14,
      deletions: 2,
    });
    const now = Date.parse("2026-12-31T20:00:00Z");
    vi.useFakeTimers({ now });
    const healthy: PullRequestPollingHealthSnapshot = {
      outagesByHost: {},
      checkedAtByPrKey: {},
    };
    const outageSnapshot: PullRequestPollingHealthSnapshot = {
      outagesByHost: {
        "github.com": { host: "github.com", reason: "unreachable", startedAt: now - 60_000 },
      },
      checkedAtByPrKey: {
        "github.com/pwrdrvr/pwragent#743": now - (12 * 60_000),
      },
    };
    const { container, rerender } = render(
      <PullRequestPollingHealthProvider snapshot={healthy}>
        <PrChip pr={pr} showRepoPrefix={false} onOpen={vi.fn()} />
      </PullRequestPollingHealthProvider>,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    fireEvent.focus(chip);

    const cardId = chip.getAttribute("aria-describedby")!;
    expect(cardId).toBeTruthy();
    expect(document.getElementById(cardId)?.querySelector(".pr-status-card__notice")).toBeNull();

    // Outage arrives while the card is open.
    rerender(
      <PullRequestPollingHealthProvider snapshot={outageSnapshot}>
        <PrChip pr={pr} showRepoPrefix={false} onOpen={vi.fn()} />
      </PullRequestPollingHealthProvider>,
    );
    const notice = document.getElementById(cardId)?.querySelector(".pr-status-card__notice");
    expect(notice?.textContent).toBe("Can't reach GitHub. Last checked 12 minutes ago.");

    // Outage clears while the card is still open.
    rerender(
      <PullRequestPollingHealthProvider snapshot={healthy}>
        <PrChip pr={pr} showRepoPrefix={false} onOpen={vi.fn()} />
      </PullRequestPollingHealthProvider>,
    );
    expect(document.getElementById(cardId)?.querySelector(".pr-status-card__notice")).toBeNull();
  });

  it("does not let a slow initial polling-health read overwrite a newer live push", async () => {
    let resolveInitial!: (snapshot: PullRequestPollingHealthSnapshot) => void;
    let pushListener: ((snapshot: PullRequestPollingHealthSnapshot) => void) | undefined;
    const mockApi = {
      getPullRequestPollingHealth: () =>
        new Promise<PullRequestPollingHealthSnapshot>((resolve) => {
          resolveInitial = resolve;
        }),
      onPullRequestPollingHealth: (listener: (snapshot: PullRequestPollingHealthSnapshot) => void) => {
        pushListener = listener;
        return () => {
          pushListener = undefined;
        };
      },
    } as unknown as DesktopApi;

    const store = new PullRequestPollingHealthStore(mockApi);
    const onChange = vi.fn();
    const unsubscribe = store.subscribe(onChange);

    // Live outage push arrives before the initial IPC fetch resolves.
    const liveOutage: PullRequestPollingHealthSnapshot = {
      outagesByHost: {
        "github.com": { host: "github.com", reason: "rate_limited", startedAt: 1000 },
      },
      checkedAtByPrKey: {},
    };
    pushListener?.(liveOutage);
    expect(store.getSnapshot()).toEqual(liveOutage);

    // Stale initial fetch resolves with empty health — must NOT clobber liveOutage.
    resolveInitial({ outagesByHost: {}, checkedAtByPrKey: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot()).toEqual(liveOutage);

    unsubscribe();
  });

  it("re-renders only chips affected by a polling-health update and shares one IPC subscription", () => {
    let pushListener: ((snapshot: PullRequestPollingHealthSnapshot) => void) | undefined;
    const getPullRequestPollingHealth = vi.fn(async () => ({
      outagesByHost: {},
      checkedAtByPrKey: {},
    }));
    const onPullRequestPollingHealth = vi.fn(
      (listener: (snapshot: PullRequestPollingHealthSnapshot) => void) => {
        pushListener = listener;
        return () => {
          pushListener = undefined;
        };
      },
    );
    const originalApi = (window as Window & { pwragent?: DesktopApi }).pwragent;
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      getPullRequestPollingHealth,
      onPullRequestPollingHealth,
    } as unknown as DesktopApi;

    try {
      let rendersTarget = 0;
      let rendersSibling = 0;
      let rendersOtherHost = 0;
      const targetPr = basePr({ number: 1, url: "https://github.com/pwrdrvr/PwrAgent/pull/1" });
      const siblingPr = basePr({ number: 2, url: "https://github.com/pwrdrvr/PwrAgent/pull/2" });
      const otherHostPr = basePr({
        provider: "github.corp.example",
        number: 3,
        url: "https://github.corp.example/pwrdrvr/PwrAgent/pull/3",
      });
      function TrackedChip(props: { pr: PrSummary; onRender: () => void }) {
        usePullRequestPollingHealth(props.pr);
        props.onRender();
        return <PrChip pr={props.pr} showRepoPrefix={false} onOpen={vi.fn()} />;
      }
      render(
        <>
          <TrackedChip pr={targetPr} onRender={() => { rendersTarget += 1; }} />
          <TrackedChip pr={siblingPr} onRender={() => { rendersSibling += 1; }} />
          <TrackedChip pr={otherHostPr} onRender={() => { rendersOtherHost += 1; }} />
        </>,
      );

      // All 3 chips share ONE initial read and ONE IPC subscription.
      expect(getPullRequestPollingHealth).toHaveBeenCalledTimes(1);
      expect(onPullRequestPollingHealth).toHaveBeenCalledTimes(1);

      // Outage starts on github.com -> github.com chips update; unaffected host chip stays idle.
      const beforeOutage = { rendersTarget, rendersSibling, rendersOtherHost };
      act(() => {
        pushListener?.({
          outagesByHost: {
            "github.com": { host: "github.com", reason: "unreachable", startedAt: 1000 },
          },
          checkedAtByPrKey: {},
        });
      });
      expect(rendersOtherHost).toBe(beforeOutage.rendersOtherHost);

      // Checked-at advances for PR #1 only -> PR #2 and other-host PR #3 do NOT re-render.
      const beforeCheckedAt = { rendersTarget, rendersSibling, rendersOtherHost };
      act(() => {
        pushListener?.({
          outagesByHost: {
            "github.com": { host: "github.com", reason: "unreachable", startedAt: 1000 },
          },
          checkedAtByPrKey: { "github.com/pwrdrvr/pwragent#1": 5000 },
        });
      });
      expect(rendersTarget).toBeGreaterThan(beforeCheckedAt.rendersTarget);
      expect(rendersSibling).toBe(beforeCheckedAt.rendersSibling);
      expect(rendersOtherHost).toBe(beforeCheckedAt.rendersOtherHost);
    } finally {
      (window as Window & { pwragent?: DesktopApi }).pwragent = originalApi;
    }
  });

  it("suppresses local outages for remote PRs outside PullRequestLinkProvider's indexed preview and for explicit remote chips", () => {
    const now = Date.parse("2026-12-31T20:00:00Z");
    vi.useFakeTimers({ now });
    const localOutage: PullRequestPollingHealthSnapshot = {
      outagesByHost: {
        "github.com": { host: "github.com", reason: "unreachable", startedAt: now - 60_000 },
      },
      checkedAtByPrKey: {},
    };
    const remoteThread: NavigationThreadSummary = {
      id: "remote-1",
      title: "Remote thread",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
      prs: [], // Off-preview PR #901 is absent from PullRequestLinkProvider's sidebar index.
      federation: {
        instanceLabel: "Peer",
        ref: { backend: "codex", threadId: "remote-1", target: { scope: "remote", instanceId: "peer_1" } },
      },
    };
    const unindexedRemotePr = basePr({
      number: 901,
      title: "Remote PR beyond compact preview",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/901",
    });

    // 1. Inside PullRequestLinkProvider with empty sidebar index: falls back to stackThread's remote scope.
    const { container } = render(
      <PullRequestLinkProvider threads={[remoteThread]}>
        <PullRequestPollingHealthProvider snapshot={localOutage}>
          <PrChip pr={unindexedRemotePr} stackThread={remoteThread} showRepoPrefix={false} onOpen={vi.fn()} />
        </PullRequestPollingHealthProvider>
      </PullRequestLinkProvider>,
    );
    const chip = container.querySelector(".pr-chip") as HTMLElement;
    fireEvent.focus(chip);
    const cardId = chip.getAttribute("aria-describedby")!;
    expect(document.getElementById(cardId)?.querySelector(".pr-status-card__notice")).toBeNull();
    fireEvent.blur(chip);
    cleanup();

    // 2. Explicit remote prop (used by FactoryPrChip for peer-owned items) without PullRequestLinkProvider or stackThread.
    const factoryRendered = render(
      <PullRequestPollingHealthProvider snapshot={localOutage}>
        <PrChip pr={unindexedRemotePr} remote showRepoPrefix={false} onOpen={vi.fn()} />
      </PullRequestPollingHealthProvider>,
    );
    const factoryChip = factoryRendered.container.querySelector(".pr-chip") as HTMLElement;
    fireEvent.focus(factoryChip);
    const factoryCardId = factoryChip.getAttribute("aria-describedby")!;
    expect(document.getElementById(factoryCardId)?.querySelector(".pr-status-card__notice")).toBeNull();
  });
});
