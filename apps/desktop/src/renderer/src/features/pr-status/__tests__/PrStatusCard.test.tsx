import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { DEFAULT_PROJECT_FORGE_AUTOMATION } from "@pwragent/shared/project-forge-automation";
import {
  ThreadForgeAutomationProvider,
  usePublishForgeAutomationOpener,
} from "../../forge-automation/thread-hands-off";
import type { PrAutoFixBlock } from "../../pr-watches/useThreadPrWatchIndicators";
import type { PrBranchDrift } from "../pr-branch-drift";
import { PrStatusCard } from "../PrStatusCard";
import { PullRequestPollingHealthProvider } from "../pull-request-polling-health";

afterEach(cleanup);

const NOW = Date.parse("2026-08-08T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function basePr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 1372,
    org: "pwrdrvr",
    repo: "PwrAgent",
    title: "refactor(agent-core): remove legacy Grok backend",
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    reviewState: "draft",
    mergeState: "mergeable",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/1372",
    ...overrides,
  };
}

function renderCard(pr: PrSummary, opts: { withStatusPills?: boolean } = {}) {
  // Wrapped in the class the portal supplies, because the card's dot-color
  // rules are descendant selectors of `.pr-status-card` — rendering the
  // fragment bare would test a DOM the app never produces.
  const { container } = render(
    <div className="pr-status-card">
      <PrStatusCard pr={pr} now={NOW} withStatusPills={opts.withStatusPills} />
    </div>,
  );
  return container;
}

function text(container: HTMLElement, selector: string): string | undefined {
  return container.querySelector(selector)?.textContent ?? undefined;
}

describe("PrStatusCard", () => {
  it("uses the base PR's own readiness when only compact stack details are available", () => {
    const card = (baseRefName: string) => (
      <PrStatusCard pr={basePr({ baseRefName, lifecycleState: "merged", checkState: "passing" })} now={NOW}
        stack={{
          key: "ledger", name: "ledger-base", inferred: true, position: 2, count: 2,
          trunk: "main", health: "in_sync", basePr: { number: 25, branch: "ledger-base" },
        }} />
    );
    const { container, rerender } = render(card("ledger-base"));
    const base = container.querySelector(".pr-status-card__stack-base");
    expect(base?.textContent).toBe("#25");
    expect(base?.querySelector(".stack-display__node")?.getAttribute("data-tone")).toBe("unknown");
    for (const otherBase of ["main", "release", "ledger-fix"]) {
      rerender(card(otherBase));
      expect(container.querySelector(".pr-status-card__stack-base")).toBeNull();
    }
  });

  it("lists what wakes the thread: the CI attempt, merge or close, and Auto-fix", () => {
    const { container } = render(
      <div className="pr-status-card">
        <PrStatusCard
          pr={basePr()}
          now={NOW}
          watch={{
            ci: { runAttempt: 2, createdAt: NOW, notifyOn: ["success", "failure"] },
            terminal: { createdAt: NOW },
            autoFix: true,
          }}
          watchStopHint
        />
      </div>,
    );
    const section = [...container.querySelectorAll(".pr-status-card__section")]
      .find((element) => element.textContent?.startsWith("Wakes this thread")) as HTMLElement;
    const rows = [...section.querySelectorAll(".pr-status-card__row")].map((row) => [
      row.querySelector(".pr-status-card__row-label")?.textContent,
      row.querySelector(".pr-status-card__row-value")?.textContent,
    ]);
    expect(rows).toEqual([
      ["Waiting for CI", "attempt 2"],
      ["Merge or close", "watching"],
      ["Auto-fix", "on"],
    ]);
    expect(section.querySelector(".pr-status-card__row-value--muted")?.textContent).toBe("on");
    expect(section.textContent).toContain("Right-click the chip to stop a watch.");
  });

  it("puts the thread that handles Auto-fix on its own line, not in the row's value", () => {
    // The value never wraps, so a thread title there ran out of the card.
    const longTitle = "git: reflink checkout using existing unchanged-file checks";
    const renderBlocked = (autoFixBlocked: PrAutoFixBlock) => {
      cleanup();
      const { container } = render(
        <div className="pr-status-card">
          <PrStatusCard pr={basePr()} now={NOW} watch={{ autoFixBlocked }} />
        </div>,
      );
      return container;
    };

    let container = renderBlocked({ reason: "handled_by_other_thread", threadTitle: longTitle });
    expect(text(container, ".pr-status-card__row-value")).toBe("handled elsewhere");
    const detail = container.querySelector(".pr-status-card__row-detail");
    expect(detail?.textContent).toBe(`By ${longTitle}`);

    container = renderBlocked({ reason: "handled_by_other_thread" });
    expect(text(container, ".pr-status-card__row-value")).toBe("handled elsewhere");
    expect(container.querySelector(".pr-status-card__row-detail")).toBeNull();

    container = renderBlocked({ reason: "held", detail: "PR Late recovery held in observe mode." });
    expect(text(container, ".pr-status-card__row-value")).toBe("held");
    expect(container.querySelector(".pr-status-card__row-detail")?.textContent).toBe("PR Late recovery held in observe mode.");

    container = renderBlocked({ reason: "paused" });
    expect(text(container, ".pr-status-card__row-value")).toBe("paused");
    expect(container.querySelector(".pr-status-card__row-detail")).toBeNull();
  });

  it("names the outcomes a CI watch waits for when no attempt is known", () => {
    const { container } = render(
      <div className="pr-status-card">
        <PrStatusCard
          pr={basePr()}
          now={NOW}
          watch={{ ci: { createdAt: NOW, notifyOn: ["success", "failure"] }, autoFix: true }}
        />
      </div>,
    );
    expect(container.textContent).toContain("Waiting for CIpass or fail");
    // Without a menu that can stop it, the card does not promise one.
    expect(container.textContent).not.toContain("Right-click");
  });

  it("draws no watch section without a watch", () => {
    const container = renderCard(basePr());
    expect(container.textContent).not.toContain("Wakes this thread");
  });

  it("renders the full card when every field is present", () => {
    const container = renderCard(basePr({
      additions: 412,
      deletions: 198,
      changedFiles: 18,
      commitCount: 7,
      createdAt: NOW - (8 * DAY) - (4 * 60 * 60 * 1000),
    }));

    expect(text(container, ".pr-status-card__phase")).toBe("draft");
    expect(text(container, ".pr-status-card__identity")).toBe("pwrdrvr/PwrAgent#1372");
    expect(text(container, ".pr-status-card__status")).toContain("draft · checks pending");
    // Rendered by the shared DiffStat primitive, not a card-local copy.
    expect(text(container, ".diff-stat__added")).toBe("+412");
    expect(text(container, ".diff-stat__removed")).toBe("-198");
    expect(text(container, ".pr-status-card__files")).toBe("18 files");
    expect(text(container, ".pr-status-card__caption")).toBe("7 commits");
    expect(text(container, ".pr-status-card__row-label")).toBe("Opened");
    expect(text(container, ".pr-status-card__row-value")).toBe("8d 4h ago");
  });

  it("splits the diff meter proportionally", () => {
    const container = renderCard(basePr({ additions: 300, deletions: 100 }));
    const additions = container.querySelector<HTMLElement>(
      ".pr-status-card__diff-fill--additions",
    );
    const deletions = container.querySelector<HTMLElement>(
      ".pr-status-card__diff-fill--deletions",
    );

    expect(additions?.style.width).toBe("75%");
    expect(deletions?.style.width).toBe("25%");
  });

  it("keeps a lopsided diff's smaller side visible", () => {
    // +2 / −900 is 0.2% additions; the segment floors so the bar never reads as
    // a pure single color when both sides genuinely changed.
    const container = renderCard(basePr({ additions: 2, deletions: 900 }));
    expect(
      container.querySelector<HTMLElement>(".pr-status-card__diff-fill--additions")
        ?.style.width,
    ).toBe("2%");
  });

  it("drops the meter when a PR only deletes nothing and adds nothing", () => {
    const container = renderCard(basePr({ additions: 0, deletions: 0, changedFiles: 0 }));
    expect(container.querySelector(".pr-status-card__diff-meter")).toBeNull();
    // Reported zeros are still facts, unlike absent fields, so they render.
    expect(text(container, ".diff-stat__added")).toBe("+0");
  });

  it("drops the diff line when only one half of the pair arrived", () => {
    // Additions and deletions come from one fetch; one without the other is a
    // malformed answer, not half an answer worth rendering.
    const container = renderCard(basePr({ additions: 412, changedFiles: 18 }));
    expect(container.querySelector(".diff-stat")).toBeNull();
    expect(container.querySelector(".pr-status-card__diff-meter")).toBeNull();
    // The counts that DID arrive still show.
    expect(text(container, ".pr-status-card__files")).toBe("18 files");
  });

  it("adds the terminal event in the same grammar as the opened row", () => {
    // Both rows read "<event> <duration> ago" so "Opened" means the same thing
    // before and after the PR lands. Lifespan is the difference between them.
    const container = renderCard(basePr({
      lifecycleState: "merged",
      state: "merged",
      createdAt: NOW - (5 * DAY),
      mergedAt: NOW - (2 * 60 * 60 * 1000),
    }));

    const labels = [...container.querySelectorAll(".pr-status-card__row-label")]
      .map((node) => node.textContent);
    const values = [...container.querySelectorAll(".pr-status-card__row-value")]
      .map((node) => node.textContent);

    expect(labels).toEqual(["Opened", "Merged"]);
    expect(values).toEqual(["5d ago", "2h ago"]);
  });

  it("still reports when a closed PR was opened, and vice versa", () => {
    const openedOnly = renderCard(basePr({
      lifecycleState: "closed",
      state: "closed",
      createdAt: NOW - (2 * DAY),
    }));
    expect(
      [...openedOnly.querySelectorAll(".pr-status-card__row-label")]
        .map((node) => node.textContent),
    ).toEqual(["Opened"]);

    cleanup();

    const closedOnly = renderCard(basePr({
      lifecycleState: "closed",
      state: "closed",
      closedAt: NOW - (6 * 60 * 60 * 1000),
    }));
    expect(
      [...closedOnly.querySelectorAll(".pr-status-card__row-label")]
        .map((node) => node.textContent),
    ).toEqual(["Closed"]);
  });

  it("omits sections a peer did not send rather than showing zeros", () => {
    // A federated peer on an older build, or a PR that merged before the fields
    // existed — `collectPrPollTargets` drops terminal PRs, so that row never
    // refreshes and the card must look finished without them.
    const container = renderCard(basePr({ reviewState: "ready_for_review" }));

    expect(container.querySelector(".pr-status-card__section")).toBeNull();
    expect(container.textContent).not.toContain("+0");
    expect(container.textContent).not.toContain("unknown");
    expect(text(container, ".pr-status-card__status")).toContain(
      "ready for review · checks pending",
    );
  });

  it("ignores hostile counts and timestamps from a peer", () => {
    const container = renderCard(basePr({
      additions: -5,
      deletions: Number.NaN,
      changedFiles: Number.POSITIVE_INFINITY,
      commitCount: -1,
      createdAt: 0,
    }));

    expect(container.querySelector(".pr-status-card__section")).toBeNull();
    expect(container.textContent).not.toContain("NaN");
    expect(container.textContent).not.toContain("Infinity");
  });

  it("never reports a negative age when a peer's clock runs ahead", () => {
    const container = renderCard(basePr({ createdAt: NOW + (60 * 60 * 1000) }));
    expect(text(container, ".pr-status-card__row-value")).toBe("0s ago");
  });

  it("colors the dot for merge conflict, and defers to sibling pills", () => {
    const conflicting = renderCard(basePr({ mergeState: "conflicting" }));
    expect(
      conflicting.querySelector(".pr-status-card__dot--conflicting"),
    ).not.toBeNull();

    cleanup();

    // Next to explicit status pills the chip keeps the check-state color, so
    // the card must too — a card disagreeing with its own chip looks broken.
    const withPills = renderCard(
      basePr({ mergeState: "conflicting" }),
      { withStatusPills: true },
    );
    expect(withPills.querySelector(".pr-status-card__dot--pending")).not.toBeNull();
    expect(withPills.querySelector(".pr-status-card__dot--conflicting")).toBeNull();
  });

  it("renders a never-polled PR as identity, status unknown, and unloaded notice", () => {
    const container = renderCard({
      provider: "github.com",
      number: 1401,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "unknown",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1401",
    });

    expect(text(container, ".pr-status-card__status")).toContain("status unknown");
    expect(container.querySelector(".pr-status-card__phase")).toBeNull();
    expect(container.querySelector(".pr-status-card__title")).toBeNull();
    expect(container.querySelector(".pr-status-card__section")).toBeNull();
    expect(text(container, ".pr-status-card__notice")).toBe(
      "This PR's details haven't loaded yet.",
    );
    expect(container.querySelector(".pr-status-card__notice--outage")).toBeNull();
    expect(container.querySelector(".pr-status-card__notice-icon")).toBeNull();
  });
});

describe("PrStatusCard outage and unloaded notices", () => {
  const MINUTE = 60_000;

  function attachStub(overrides: Partial<PrSummary> = {}): PrSummary {
    return {
      provider: "github.com",
      number: 6052,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/6052",
      ...overrides,
    };
  }

  it.each([
    ["unreachable", "Can't reach GitHub."],
    ["rate_limited", "GitHub is limiting requests."],
    ["server_error", "GitHub is returning errors."],
  ] as const)(
    "shows a %s outage notice with Last checked age for a previously read open PR",
    (reason, expectedLead) => {
      const { container } = render(
        <div className="pr-status-card">
          <PrStatusCard
            pr={basePr({ headRefName: "feat/x", additions: 10, deletions: 4 })}
            now={NOW}
            outage={{ host: "github.com", reason, startedAt: NOW - (2 * MINUTE) }}
            checkedAt={NOW - (12 * MINUTE)}
          />
        </div>,
      );

      const notice = container.querySelector(".pr-status-card__notice--outage");
      expect(notice).not.toBeNull();
      // Static hover-card copy, not a live region.
      expect(notice).not.toHaveAttribute("role", "alert");
      expect(notice).not.toHaveAttribute("role", "status");
      expect(notice?.querySelector(".pr-status-card__notice-icon")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(text(container, ".pr-status-card__notice-lead")).toBe(expectedLead);
      expect(text(container, ".pr-status-card__notice-detail")).toBe(
        "Last checked 12 minutes ago.",
      );
      // Literal space between lead and detail for accessible reading order.
      expect(notice?.textContent).toBe(`${expectedLead} Last checked 12 minutes ago.`);
    },
  );

  it("falls back to plain staleness copy when no in-memory check happened this session", () => {
    const { container } = render(
      <div className="pr-status-card">
        <PrStatusCard
          pr={basePr()}
          now={NOW}
          outage={{ host: "github.com", reason: "unreachable", startedAt: NOW - MINUTE }}
        />
      </div>,
    );
    expect(text(container, ".pr-status-card__notice-lead")).toBe("Can't reach GitHub.");
    expect(text(container, ".pr-status-card__notice-detail")).toBe(
      "This status may be out of date.",
    );
  });

  it("shows status unknown, hides phase badge, and explains unloaded details for attach stubs", () => {
    const withOutage = render(
      <div className="pr-status-card">
        <PrStatusCard
          pr={attachStub({ title: "Caller title before read" })}
          now={NOW}
          outage={{ host: "github.com", reason: "unreachable", startedAt: NOW - MINUTE }}
        />
      </div>,
    );
    expect(withOutage.container.querySelector(".pr-status-card__dot--unknown")).not.toBeNull();
    expect(withOutage.container.querySelector(".pr-status-card__phase")).toBeNull();
    expect(text(withOutage.container, ".pr-status-card__status")).toContain("status unknown");
    expect(text(withOutage.container, ".pr-status-card__notice--outage")).toBe(
      "Can't reach GitHub. This PR's details haven't loaded yet.",
    );
    cleanup();

    const withoutOutage = render(
      <div className="pr-status-card">
        <PrStatusCard pr={attachStub()} now={NOW} />
      </div>,
    );
    expect(withoutOutage.container.querySelector(".pr-status-card__dot--unknown")).not.toBeNull();
    expect(withoutOutage.container.querySelector(".pr-status-card__phase")).toBeNull();
    expect(text(withoutOutage.container, ".pr-status-card__status")).toContain("status unknown");
    expect(withoutOutage.container.querySelector(".pr-status-card__notice-icon")).toBeNull();
    expect(text(withoutOutage.container, ".pr-status-card__notice")).toBe(
      "This PR's details haven't loaded yet.",
    );
    expect(withoutOutage.container.querySelector(".pr-status-card__notice--outage")).toBeNull();
  });

  it("suppresses outage notices on cached merged and closed PRs", () => {
    for (const lifecycleState of ["merged", "closed"] as const) {
      const { container } = render(
        <div className="pr-status-card">
          <PrStatusCard
            pr={basePr({ lifecycleState, state: lifecycleState })}
            now={NOW}
            outage={{ host: "github.com", reason: "unreachable", startedAt: NOW - MINUTE }}
            checkedAt={NOW - (12 * MINUTE)}
          />
        </div>,
      );
      expect(container.querySelector(".pr-status-card__notice")).toBeNull();
      cleanup();
    }
  });

  it("names the canonical hostname for GitHub Enterprise outages", () => {
    const { container } = render(
      <div className="pr-status-card">
        <PrStatusCard
          pr={basePr({
            provider: "github.corp.example",
            url: "https://github.corp.example/acme/widgets/pull/1372",
          })}
          now={NOW}
          outage={{ host: "github.corp.example", reason: "unreachable", startedAt: NOW - MINUTE }}
          checkedAt={NOW - (3 * MINUTE)}
        />
      </div>,
    );
    expect(text(container, ".pr-status-card__notice--outage")).toBe(
      "Can't reach github.corp.example. Last checked 3 minutes ago.",
    );
  });

  it("never applies a local host outage to a peer-owned remote PR", () => {
    const activeLocalOutage = {
      outagesByHost: {
        "github.com": { host: "github.com", reason: "unreachable" as const, startedAt: NOW - MINUTE },
      },
      checkedAtByPrKey: {
        "github.com/pwrdrvr/pwragent#1372": NOW - (12 * MINUTE),
      },
    };
    // Sanity check: the same local outage DOES appear when the PR is local.
    const localCard = render(
      <PullRequestPollingHealthProvider snapshot={activeLocalOutage}>
        <div className="pr-status-card">
          <PrStatusCard pr={basePr()} now={NOW} />
        </div>
      </PullRequestPollingHealthProvider>,
    );
    expect(text(localCard.container, ".pr-status-card__notice--outage")).toBe(
      "Can't reach GitHub. Last checked 12 minutes ago.",
    );
    cleanup();

    // Loaded open remote PR suppresses the local outage completely.
    const remoteLoaded = render(
      <PullRequestPollingHealthProvider snapshot={activeLocalOutage}>
        <div className="pr-status-card">
          <PrStatusCard pr={basePr()} now={NOW} remote />
        </div>
      </PullRequestPollingHealthProvider>,
    );
    expect(remoteLoaded.container.querySelector(".pr-status-card__notice")).toBeNull();
    cleanup();

    // Old-peer titled attach stub also suppresses local outage and keeps loaded presentation.
    const remoteStub = render(
      <PullRequestPollingHealthProvider snapshot={activeLocalOutage}>
        <div className="pr-status-card">
          <PrStatusCard
            pr={attachStub({ title: "Peer PR on older build" })}
            now={NOW}
            remote
          />
        </div>
      </PullRequestPollingHealthProvider>,
    );
    expect(remoteStub.container.querySelector(".pr-status-card__notice")).toBeNull();
    expect(text(remoteStub.container, ".pr-status-card__status")).toContain("ready for review");
  });
});

describe("PrStatusCard branch", () => {
  it("exposes the branch to assistive tech as one unbroken string", () => {
    // Flex items are blockified, so the two visual halves surface as SEPARATE
    // accessibility nodes and get announced as two branch names. Asserting
    // `textContent` on the row would not catch that — it concatenates whatever
    // spans exist regardless of box structure. What has to hold is that the
    // split is hidden and exactly one node carries the whole name.
    const container = renderCard(basePr({
      headRefName: "claude/agent/backport-pr-status-hover-1.0",
    }));

    expect(container.querySelector(".pr-status-card__branch-name"))
      .toHaveAttribute("aria-hidden", "true");
    expect(text(container, ".pr-status-card__branch-full"))
      .toBe("claude/agent/backport-pr-status-hover-1.0");
  });

  it("splits so the ellipsis falls in the middle, not at either end", () => {
    // Branches on one thread share a prefix and often a suffix convention, so
    // the discriminating characters live at both ends. The head span is the
    // only one CSS lets shrink, which is what puts the ellipsis between them.
    const container = renderCard(basePr({
      headRefName: "claude/agent/backport-pr-status-hover-1.0",
    }));

    expect(text(container, ".pr-status-card__branch-head"))
      .toBe("claude/agent/backport-pr-stat");
    expect(text(container, ".pr-status-card__branch-tail")).toBe("us-hover-1.0");
  });

  it("never hands the non-truncating tail more than half a short name", () => {
    // The tail is `flex: 0 0 auto` — it cannot shrink, so a fixed 12 characters
    // on a short branch would leave nothing for the head to give up.
    const container = renderCard(basePr({ headRefName: "main" }));

    expect(text(container, ".pr-status-card__branch-head")).toBe("ma");
    expect(text(container, ".pr-status-card__branch-tail")).toBe("in");
  });

  it("splits on grapheme clusters, not code points", () => {
    // macOS normalizes filenames to NFD and a loose git ref IS a file, so this
    // name really does arrive with `a` + a separate U+0300. A code-point split
    // lands between them: the head loses the accent (`déja`) and the tail opens
    // with a bare combining mark that renders on the ellipsis.
    const container = renderCard(basePr({
      headRefName: "chore/déjà-vu-dedupe".normalize("NFD"),
    }));

    expect(text(container, ".pr-status-card__branch-head"))
      .toBe("chore/déjà".normalize("NFD"));
    expect(text(container, ".pr-status-card__branch-tail")).toBe("-vu-dedupe");

    cleanup();

    // Same tear, ZWJ flavor: a code-point split leaves the tail leading with a
    // zero-width joiner and the head holding a lone body part.
    const zwj = renderCard(basePr({ headRefName: "fix/family-👨‍👩‍👧-avatar" }));

    expect(text(zwj, ".pr-status-card__branch-head")).toBe("fix/family");
    expect(text(zwj, ".pr-status-card__branch-tail")).toBe("-👨‍👩‍👧-avatar");
  });

  it("omits the row when no provider reported a head branch", () => {
    // Same rule as every other section: absent is "not known", and the card has
    // to look finished without it.
    const container = renderCard(basePr({ headRefName: "   " }));
    expect(container.querySelector(".pr-status-card__branch")).toBeNull();

    cleanup();

    expect(
      renderCard(basePr()).querySelector(".pr-status-card__branch"),
    ).toBeNull();
  });
});

describe("PrStatusCard counts", () => {
  it("groups digits and matches the noun to the count", () => {
    const plural = renderCard(basePr({ changedFiles: 1204, commitCount: 2 }));
    expect(text(plural, ".pr-status-card__files")).toBe("1,204 files");
    expect(text(plural, ".pr-status-card__caption")).toBe("2 commits");

    cleanup();

    const singular = renderCard(basePr({ changedFiles: 1, commitCount: 1 }));
    expect(text(singular, ".pr-status-card__files")).toBe("1 file");
    expect(text(singular, ".pr-status-card__caption")).toBe("1 commit");
  });
});

describe("PrStatusCard local branch", () => {
  it("shows the attached PR's own comparison after the thread switches branches", () => {
    const pr = basePr({
      number: 5605, headRefName: "feat/managed-local-embeddings", baseRefName: "main",
      baseSha: "a".repeat(40), headSha: "b".repeat(40),
    });
    const thread: NavigationThreadSummary = {
      id: "thread-1", source: "codex", title: "Embedding providers",
      titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
      gitBranch: "feat/embedding-providers", prs: [pr],
      gitWorkingState: {
        dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
        baseBranch: "main", baseBehindCommitCount: 3, baseAheadCommitCount: 6,
        prBaseDrifts: [{ baseSha: "a".repeat(40), headSha: "b".repeat(40), behind: 22, ahead: 8 }],
      },
    };
    const { container } = render(<PrStatusCard pr={pr} stackThread={thread} />);
    expect(sectionRows(container)).toEqual([
      ["Behind main", "22 commits"],
      ["Ahead of main", "8 commits"],
    ]);
  });

  function renderWithDrift(drift: PrBranchDrift | undefined) {
    const { container } = render(
      <div className="pr-status-card">
        <PrStatusCard pr={basePr({ createdAt: NOW - DAY })} now={NOW} branchDrift={drift} />
      </div>,
    );
    return container;
  }

  function sectionRows(container: HTMLElement): string[][] {
    const section = [...container.querySelectorAll(".pr-status-card__section")]
      .find((element) => element.textContent?.startsWith("Local branch"));
    if (!section) {
      return [];
    }
    return [...section.querySelectorAll(".pr-status-card__row")].map((row) => [
      row.querySelector(".pr-status-card__row-label")!.textContent!,
      row.querySelector(".pr-status-card__row-value")!.textContent!,
    ]);
  }

  const prKey = "github.com/pwrdrvr/pwragent#1372";

  it("names the base and counts commits behind and ahead, before the timeline", () => {
    const container = renderWithDrift({ prKey, baseBranch: "main", behind: 4, ahead: 1 });
    expect(sectionRows(container)).toEqual([
      ["Behind main", "4 commits"],
      ["Ahead of main", "1 commit"],
    ]);
    const titles = [...container.querySelectorAll(".pr-status-card__section-title")]
      .map((element) => element.textContent);
    expect(titles.indexOf("Local branch")).toBe(titles.indexOf("Timeline") - 1);
  });

  it("shows a zero, because up to date is a known count", () => {
    const container = renderWithDrift({ prKey, baseBranch: "main", behind: 0, ahead: 2 });
    expect(sectionRows(container)[0]).toEqual(["Behind main", "0 commits"]);
  });

  it("draws no section without drift, a base, or a usable count", () => {
    expect(sectionRows(renderWithDrift(undefined))).toEqual([]);
    cleanup();
    expect(sectionRows(renderWithDrift({ prKey, baseBranch: " ", behind: 4 }))).toEqual([]);
    cleanup();
    expect(sectionRows(renderWithDrift({ prKey, baseBranch: "main", behind: -1, ahead: Number.NaN })))
      .toEqual([]);
  });
});

describe("PrStatusCard Forge Automation", () => {
  const project: NavigationDirectorySummary = {
    key: "directory:/Users/fixture-user/code/PwrAgent",
    kind: "directory",
    label: "PwrAgent",
    path: "/Users/fixture-user/code/PwrAgent",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 1,
    forgeAutomation: {
      ...DEFAULT_PROJECT_FORGE_AUTOMATION,
      handsOff: [{ repository: "pwrdrvr/PwrAgent", label: "takeover:*" }],
    },
  };
  const thread: NavigationThreadSummary = {
    id: "thread-1",
    title: "Widgets",
    titleSource: "explicit",
    source: "codex",
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "dir-1", label: "PwrAgent", path: project.path!, kind: "local" }],
  };
  const open = vi.fn();
  const canOpen = () => true;

  function Sidebar(props: { canOpen?: () => boolean }) {
    usePublishForgeAutomationOpener([project], props.canOpen, open);
    return null;
  }

  function renderInProject(card: ReactNode, opts: { canOpen?: () => boolean } = { canOpen }) {
    open.mockReset();
    return render(
      <ThreadForgeAutomationProvider directories={[project]}>
        <Sidebar canOpen={opts.canOpen} />
        <div className="pr-status-card">{card}</div>
      </ThreadForgeAutomationProvider>,
    );
  }

  it("lists the PR's labels and names the one a hands-off rule matched", () => {
    renderInProject(
      <PrStatusCard
        pr={basePr({ labels: ["bug", "takeover:in-progress"] })}
        now={NOW}
        stackThread={thread}
        watch={{ autoFix: true }}
      />,
    );
    const labels = within(screen.getByRole("list", { name: "Labels" })).getAllByRole("listitem");
    expect(labels.map((item) => item.textContent)).toEqual(["bug", "takeover:in-progress (hands-off)"]);
    expect(labels[0]).not.toHaveClass("pr-status-card__label--hands-off");
    expect(labels[1]).toHaveClass("pr-status-card__label--hands-off");
  });

  it("shows no labels when the poll did not read them, or the PR has none", () => {
    renderInProject(<PrStatusCard pr={basePr()} now={NOW} stackThread={thread} />);
    expect(screen.queryByRole("list", { name: "Labels" })).not.toBeInTheDocument();
    cleanup();
    renderInProject(<PrStatusCard pr={basePr({ labels: [] })} now={NOW} stackThread={thread} />);
    expect(screen.queryByRole("list", { name: "Labels" })).not.toBeInTheDocument();
  });

  it("links the sidebar card's Auto-fix row to the project's Forge Automation", () => {
    const onOpen = vi.fn();
    const returnFocus = createRef<HTMLElement>();
    renderInProject(
      <PrStatusCard
        pr={basePr({ labels: ["takeover:yes"] })}
        now={NOW}
        stackThread={thread}
        watch={{ autoFix: true }}
        forgeAutomationLink={{ onOpen, returnFocus }}
      />,
    );
    expect(screen.getByText("hands-off")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Forge Automation for PwrAgent…" }));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(project, returnFocus);
  });

  it("offers no link off the sidebar card, without an Auto-fix row, or where the project cannot be edited", () => {
    const link = { onOpen: () => undefined, returnFocus: createRef<HTMLElement>() };
    const cases: Array<[ReactNode, { canOpen?: () => boolean }?]> = [
      [<PrStatusCard pr={basePr()} now={NOW} stackThread={thread} watch={{ autoFix: true }} />],
      [<PrStatusCard pr={basePr()} now={NOW} stackThread={thread} watch={{ terminal: { createdAt: 1 } }} forgeAutomationLink={link} />],
      [<PrStatusCard pr={basePr()} now={NOW} stackThread={thread} watch={{ autoFix: true }} forgeAutomationLink={link} />, { canOpen: () => false }],
      [<PrStatusCard pr={basePr()} now={NOW} stackThread={thread} watch={{ autoFix: true }} forgeAutomationLink={link} />, {}],
    ];
    for (const [card, opts] of cases) {
      renderInProject(card, opts);
      expect(screen.queryByRole("button", { name: /Forge Automation/ })).not.toBeInTheDocument();
      cleanup();
    }
  });
});
