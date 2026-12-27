import type {
  AppServerReviewOutput,
  AppServerThreadReviewEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FederationDisplayLabelsProvider } from "../../../lib/federation-display-label";
import { PullRequestLinkProvider } from "../../../lib/pull-request-links";
import { checkLabelContentNameMatch } from "../../../test/ui-interaction-invariants";
import { TranscriptReview } from "../TranscriptReview";
import { partialReviewText } from "../../../../../shared/__tests__/fixtures/partial-review";
import { pullRequestReviewPrompt, pullRequestReviewUrl } from "../../../../../shared/__tests__/fixtures/pull-request-review";

afterEach(() => {
  cleanup();
});

describe("TranscriptReview", () => {
  it("reports a failed review when the native exit contains invalid JSON", () => {
    const { container } = render(<TranscriptReview entry={{
      type: "review", id: "exit", review: '{"findings":[{"start":482 + 12000}]}',
      turn: { id: "turn", status: "completed" },
    }} />);
    expect(screen.getByText("Review failed")).toBeInTheDocument();
    expect(container).toHaveTextContent(/could not parse/i);
    expect(container).not.toHaveTextContent(/0 findings|No findings|Mark handled/i);
  });

  it("shows verified siblings and damaged evidence without a guessed location or verdict", () => {
    const { container } = render(<TranscriptReview entry={{
      type: "review", id: "exit", review: partialReviewText(["First", "Lost update", "Last"], 1),
    }} />);
    expect(screen.getByText("Partial review · 2 validated findings, 1 damaged finding")).toBeInTheDocument();
    for (const text of ["First", "Lost update", "Last", "Evidence for finding 2.", "Invalid line location"]) {
      expect(container).toHaveTextContent(text);
    }
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(container).not.toHaveTextContent(/Patch correct|No findings|Line 482/);
  });

  it("keeps a structured example in start instructions out of the verdict", () => {
    const { container } = render(<TranscriptReview entry={{
      type: "review", id: "native-start", displayText: "Review current changes",
      review: 'Return {"findings":[],"overall_correctness":"patch is correct","overall_explanation":"example"}',
    }} />);
    expect(screen.getByText("Review current changes")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/Patch correct|0 findings|Review failed/);
  });

  it("renders an older PR review hint as a compact title without repeating its instructions", () => {
    const { container } = render(
      <TranscriptReview
        entry={{
          type: "review",
          id: "pr-review",
          displayText: pullRequestReviewPrompt.replace(/\s+/g, " "),
          review: pullRequestReviewPrompt,
        }}
      />,
    );
    expect(screen.getByText(`Review ${pullRequestReviewUrl}`)).toBeInTheDocument();
    expect(container).not.toHaveTextContent("immutable commits");
    expect(container.querySelector(".transcript-review__body")).toBeNull();
  });

  it("renders review summary metadata and prioritized findings", () => {
    render(
      <TranscriptReview
        directoryPaths={["/repo/apps/desktop/src/renderer"]}
        entry={{
          type: "review",
          id: "review-1",
          review: "The patch has one review issue.",
          displayText: "Review changes against main",
          reviewer: {
            backend: "codex",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
          },
          output: {
            findings: [
              {
                title: "Hydrate review transcript items",
                body: "The live transcript should show review cards instead of assistant text.",
                confidence_score: 0.91,
                priority: 1,
                code_location: {
                  absolute_file_path:
                    "/repo/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts",
                  line_range: {
                    start: 845,
                    end: 848,
                  },
                },
              },
            ],
            overall_correctness: "patch is incorrect",
            overall_explanation: "The live review result is currently rendered as plain text.",
            overall_confidence_score: 0.87,
          },
        }}
      />
    );

    expect(screen.getByText("Review")).toBeInTheDocument();
    expect(screen.getByText("Review changes against main")).toBeInTheDocument();
    expect(screen.getByText("Patch needs work · 87%")).toBeInTheDocument();
    expect(screen.getByText("1 finding")).toBeInTheDocument();
    const runtime = screen.getByLabelText("Review runtime");
    expect(runtime).toHaveTextContent("OpenAI");
    expect(runtime).toHaveTextContent("gpt-5.6-sol");
    expect(runtime).toHaveTextContent("high");
    expect(screen.getByText("P1")).toBeInTheDocument();
    expect(screen.getByText("P1")).toHaveClass("transcript-review__priority--p1");
    expect(screen.getByText("Hydrate review transcript items")).toBeInTheDocument();
    const fileLink = screen.getByRole("link", {
      name: "src/lib/useThreadSessionState.ts",
    });
    expect(fileLink).toHaveAttribute(
      "href",
      "file:///repo/apps/desktop/src/renderer/src/lib/useThreadSessionState.ts:845"
    );
    expect(screen.getByText("Lines 845-848")).toBeInTheDocument();
  });

  it("draws a priority once when the reviewer also typed it into the title", async () => {
    const location = {
      absolute_file_path: "/repo/src/registry.ts",
      line_range: { start: 4, end: 6 },
    };
    const copyRichText = vi.fn(
      async (_payload: { html: string; text: string }) => undefined,
    );
    render(
      <TranscriptReview
        desktopApi={{ copyRichText, copyText: vi.fn(async () => undefined) }}
        entry={{
          type: "review",
          id: "review-tagged",
          review: "",
          displayText: "Review changes against origin/main",
          output: {
            findings: [
              { title: "[P2] Persist provenance before returning", body: "Tagged twice.", confidence_score: 0.9, priority: 2, code_location: location },
              { title: "[P1] Tag and field disagree", body: "Kept as written.", confidence_score: 0.9, priority: 3, code_location: location },
              { title: "[P0] No priority field", body: "Tag becomes the badge.", confidence_score: 0.9, code_location: location },
            ],
            overall_correctness: "patch is incorrect",
            overall_explanation: "Three findings.",
          },
        }}
      />,
    );

    const titles = Array.from(
      document.querySelectorAll(".transcript-review__finding-head"),
      (head) => head.textContent,
    );
    expect(titles).toEqual([
      "P2Persist provenance before returning",
      "P3[P1] Tag and field disagree",
      "P0No priority field",
    ]);
    expect(screen.getByRole("button", {
      name: "Copy finding: Persist provenance before returning",
    })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy review with what was reviewed" }));
    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledTimes(1);
    });
    const text = copyRichText.mock.calls[0]?.[0].text ?? "";
    expect(text).toContain("### 1. [P2] Persist provenance before returning");
    expect(text).not.toContain("[P2] [P2]");
  });

  it("badges an unranked finding with its category, and draws no placeholder", async () => {
    const location = {
      absolute_file_path: "/repo/src/registry.ts",
      line_range: { start: 4, end: 6 },
    };
    const copyRichText = vi.fn(
      async (_payload: { html: string; text: string }) => undefined,
    );
    render(
      <TranscriptReview
        desktopApi={{ copyRichText, copyText: vi.fn(async () => undefined) }}
        entry={{
          type: "review",
          id: "review-claude",
          review: "",
          reviewer: { backend: "claude" },
          output: {
            findings: [
              { title: "Duplicate CSS rule", body: "Defined twice.", confidence_score: 0, category: "simplification", code_location: location },
              { title: "Unlabelled finding", body: "No rank, no kind.", confidence_score: 0, code_location: location },
            ],
            overall_correctness: "patch is incorrect",
            overall_explanation: "",
          },
        }}
      />,
    );

    expect(screen.getByText("Simplification")).toHaveClass("transcript-review__priority--category");
    expect(screen.queryByText("P?")).not.toBeInTheDocument();
    const heads = document.querySelectorAll(".transcript-review__finding-head");
    expect(heads[0]).not.toHaveClass("transcript-review__finding-head--untagged");
    expect(heads[1]).toHaveClass("transcript-review__finding-head--untagged");
    expect(heads[1]?.textContent).toBe("Unlabelled finding");

    fireEvent.click(screen.getByRole("button", { name: "Copy review with what was reviewed" }));
    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledTimes(1);
    });
    const text = copyRichText.mock.calls[0]?.[0].text ?? "";
    expect(text).toContain("### 1. [Simplification] Duplicate CSS rule");
    expect(text).toContain("### 2. Unlabelled finding");
  });

  it("hides raw entered-review protocol text when it matches the display label", () => {
    render(
      <TranscriptReview
        entry={{
          type: "review",
          id: "review-entered-1",
          review: "changes against 'main'",
          displayText: "Review changes against main",
        }}
      />
    );

    expect(screen.getByText("Review changes against main")).toBeInTheDocument();
    expect(screen.queryByText("changes against 'main'")).not.toBeInTheDocument();
  });

  it("renders plain Codex review comments as review findings", () => {
    render(
      <TranscriptReview
        directoryPaths={["/repo/apps/desktop/src/renderer/src"]}
        entry={{
          type: "review",
          id: "review-exited-1",
          review:
            "The change fixes the covered scenario, but one edge case remains.\n\nReview comment:\n\n- [P2] Preserve async pasted images for launchpad scopes — /repo/apps/desktop/src/renderer/src/features/composer/Composer.tsx:971-979\n  When an image paste starts from a new-thread launchpad and the user switches away before normalization finishes, the completed attachment is dropped.",
        }}
      />
    );

    expect(screen.getByText("Code review")).toBeInTheDocument();
    expect(
      screen.getByText("The change fixes the covered scenario, but one edge case remains.")
    ).toBeInTheDocument();
    expect(screen.getByText("P2")).toBeInTheDocument();
    expect(screen.getByText("P2")).toHaveClass("transcript-review__priority--p2");
    expect(
      screen.getByText("Preserve async pasted images for launchpad scopes")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "features/composer/Composer.tsx" })
    ).toHaveAttribute(
      "href",
      "file:///repo/apps/desktop/src/renderer/src/features/composer/Composer.tsx:971"
    );
    expect(screen.getByText("Lines 971-979")).toBeInTheDocument();
  });

  it("renders full review comments as separate finding cards", () => {
    render(
      <TranscriptReview
        directoryPaths={["/repo/apps/desktop/src/renderer/src"]}
        entry={{
          type: "review",
          id: "review-exited-2",
          review:
            "The patch can lose pending steer drafts in realistic active-turn races.\n\nFull review comments:\n\n- [P2] Only clear steer after it has actually been sent — /repo/apps/desktop/src/renderer/src/features/composer/Composer.tsx:618-622\n  Gate confirmation on the steering status so pre-injection events cannot acknowledge the steer.\n\n- [P2] Preserve pending steer when a queued turn already exists — /repo/apps/desktop/src/renderer/src/features/composer/Composer.tsx:660-667\n  Keep the pending steer visible instead of dropping it when a queued turn already exists.",
        }}
      />
    );

    expect(
      screen.getByText("The patch can lose pending steer drafts in realistic active-turn races.")
    ).toBeInTheDocument();
    expect(screen.getByText("Only clear steer after it has actually been sent")).toBeInTheDocument();
    expect(
      screen.getByText("Preserve pending steer when a queued turn already exists")
    ).toBeInTheDocument();
    expect(screen.getAllByText("P2")).toHaveLength(2);
    expect(screen.getByText("Lines 618-622")).toBeInTheDocument();
    expect(screen.getByText("Lines 660-667")).toBeInTheDocument();
    expect(screen.queryByText("Full review comments:")).not.toBeInTheDocument();
  });

  it("colors every supported review severity and preserves absolute outside paths", () => {
    render(
      <TranscriptReview
        directoryPaths={["/repo"]}
        entry={{
          type: "review",
          id: "review-severity-paths",
          displayText: "Code review",
          review: "Review severities.\n\nFull review comments:\n\n- [P0] Critical issue — /outside/repository/VeryLongOutsideFileName.ts:1\n  Critical body.\n\n- [P1] High issue — /repo/packages/app/high.ts:2\n  High body.\n\n- [P2] Medium issue — /repo/packages/app/medium.ts:3\n  Medium body.\n\n- [P3] Low issue — /repo/packages/app/low.ts:4\n  Low body.",
        }}
      />
    );

    for (const priority of [0, 1, 2, 3]) {
      expect(screen.getByText(`P${priority}`)).toHaveClass(
        `transcript-review__priority--p${priority}`
      );
    }

    expect(
      screen.getByRole("link", { name: "/outside/repository/VeryLongOutsideFileName.ts" })
    ).toHaveAttribute("href", "file:///outside/repository/VeryLongOutsideFileName.ts:1");
    expect(screen.getByRole("link", { name: "packages/app/high.ts" })).toBeInTheDocument();
  });
});

describe("TranscriptReview provenance", () => {
  const pullRequest: PrSummary = {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number: 1918,
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    headRefName: "fix/macos-dock-icon-safe-area",
    baseRefName: "main",
    title: "Keep the dock icon inside its safe area",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/1918",
  };
  const thread: NavigationThreadSummary = {
    id: "thread-review-provenance",
    title: "Review provenance",
    titleSource: "explicit",
    summary: "Review provenance",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    prs: [pullRequest],
    updatedAt: 1,
  };
  const context = {
    workspacePath: "/Users/dev/.codex/worktrees/mti5p133/PwrAgent",
    projectLabel: "PwrAgent",
    repositoryPath: "/Users/dev/pwrdrvr/PwrAgent",
    gitBranch: "fix/macos-dock-icon-safe-area",
    baseBranch: "origin/main",
    pullRequest: {
      provider: "github.com",
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 1918,
      headRefName: "fix/macos-dock-icon-safe-area",
      title: "Keep the dock icon inside its safe area",
      // GitHub reports the bare branch name. Writing `origin/main` here was
      // what let the raw string comparison in `formatBranchLabel` pass.
      baseRefName: "main",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1918",
    },
  } as const;

  function renderReview(
    entry: Partial<AppServerThreadReviewEntry> = {},
  ): void {
    render(
      <PullRequestLinkProvider activeThread={thread} threads={[thread]}>
        <TranscriptReview
          entry={{
            type: "review",
            id: "review-provenance",
            review: "",
            displayText: "Review changes against origin/main",
            ...entry,
          }}
        />
      </PullRequestLinkProvider>
    );
  }

  it("names the project, branch, and pull request the review ran against", () => {
    renderReview({ context });

    const row = screen.getByLabelText("What was reviewed");
    expect(row).toHaveTextContent("PwrAgent");
    expect(row).toHaveTextContent("fix/macos-dock-icon-safe-area");
    expect(row).toHaveTextContent("pwrdrvr/PwrAgent#1918");
    expect(
      screen.getByRole("button", {
        name: /Open pwrdrvr\/PwrAgent#1918 .* in browser/,
      })
    ).toBeInTheDocument();
  });

  it("offers the full workspace path to copy", () => {
    renderReview({ context });

    expect(
      screen.getByLabelText("Copy workspace path for PwrAgent")
    ).toBeInTheDocument();
  });

  it("uses the shared copyable branch and pull-request status chips", () => {
    renderReview({ context });

    expect(
      screen.getByRole("button", {
        name: "Copy branch fix/macos-dock-icon-safe-area",
      })
    ).toHaveClass("path-copy-target");

    const pullRequest = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#1918 .* in browser/,
    });
    expect(pullRequest).toHaveAttribute("data-pr-chip");
    fireEvent.focus(pullRequest);

    expect(screen.getByText("Pull request")).toBeInTheDocument();
    expect(
      screen.getByText("Keep the dock icon inside its safe area")
    ).toBeInTheDocument();
    expect(screen.getByText("ready for review · checks passing")).toBeInTheDocument();
  });

  it("treats a remote-qualified target as the pull request's own base", () => {
    // The ordinary review: target `origin/main`, GitHub base `main`. The
    // summary line already says it, so the chip does not repeat it.
    renderReview({ context });

    expect(screen.getByLabelText("What was reviewed")).not.toHaveTextContent(
      "→"
    );
  });

  it("shows the base when the review skipped past the pull request's own", () => {
    renderReview({
      context: {
        ...context,
        gitBranch: "feat/star-map-float",
        pullRequest: {
          ...context.pullRequest,
          baseRefName: "feat/star-map-layer",
        },
      },
    });

    expect(screen.getByLabelText("What was reviewed")).toHaveTextContent(
      "feat/star-map-float → origin/main"
    );
  });

  it("names every pull request a review of several covered", () => {
    const second = {
      ...context.pullRequest,
      number: 1920,
      headRefName: "feat/rollup-chip",
      title: "Lead the rollup chip",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1920",
    };
    const { gitBranch: _gitBranch, ...withoutBranch } = context;
    renderReview({
      context: {
        ...withoutBranch,
        pullRequest: context.pullRequest,
        pullRequests: [context.pullRequest, second],
      },
    });

    expect(
      screen.getByRole("button", { name: /Open pwrdrvr\/PwrAgent#1918 .* in browser/ })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Open pwrdrvr\/PwrAgent#1920 .* in browser/ })
    ).toBeInTheDocument();
  });

  it("says the branch carried no pull request rather than listing others", () => {
    renderReview({
      context: { ...context, pullRequest: null, gitBranch: "main" },
    });

    expect(screen.getByText("no PR at review time")).toBeInTheDocument();
  });

  it("shows no pull-request chip at all when none could be checked", () => {
    const { pullRequest: _pullRequest, ...unchecked } = context;
    renderReview({ context: unchecked });

    expect(screen.queryByText("no PR at review time")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Open .* in browser/ })
    ).not.toBeInTheDocument();
  });

  it("renders no row for a review that predates the capture", () => {
    renderReview();

    expect(screen.queryByLabelText("What was reviewed")).not.toBeInTheDocument();
  });

  it("names the commit that was reviewed, and the diff base behind it", () => {
    renderReview({
      context: {
        ...context,
        headCommit: "489d16ff09abcdef0123456789abcdef01234567",
        baseCommit: "0f12ab34cd56ef7890abcdef1234567890abcdef",
      },
    });

    // A branch name alone does not identify a diff, so the chip abbreviates
    // the tip and copies the whole hash.
    const chip = screen.getByRole("button", {
      name: "Copy reviewed commit 489d16ff09 (489d16ff09abcdef0123456789abcdef01234567)",
    });
    expect(chip).toHaveTextContent("489d16ff09");
    act(() => {
      chip.focus();
    });
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Diff base 0f12ab34cd56ef7890abcdef1234567890abcdef",
    );
  });

  it("shows no commit chip for a review that could not read one", () => {
    renderReview({ context });

    expect(
      screen.queryByRole("button", { name: /Copy reviewed commit/ }),
    ).not.toBeInTheDocument();
  });

  it("keeps every provenance chip's visible text inside its accessible name (WCAG 2.5.3)", () => {
    const cases = [
      {
        label: "full 40-char commit SHA",
        context: {
          ...context,
          headCommit: "489d16ff09abcdef0123456789abcdef01234567",
          baseCommit: "0f12ab34cd56ef7890abcdef1234567890abcdef",
        },
      },
      {
        label: "short commit SHA",
        context: {
          ...context,
          headCommit: "489d16ff09",
        },
      },
      {
        label: "stacked branch compared past PR base",
        context: {
          ...context,
          gitBranch: "feat/star-map-float",
          baseBranch: "origin/main",
          headCommit: "489d16ff09abcdef0123456789abcdef01234567",
          pullRequest: {
            ...context.pullRequest,
            baseRefName: "feat/star-map-layer",
          },
        },
      },
    ];

    for (const testCase of cases) {
      cleanup();
      renderReview({ context: testCase.context });
      const row = screen.getByLabelText("What was reviewed");
      expect(
        checkLabelContentNameMatch(row),
        `WCAG 2.5.3 label-content-name-mismatch in ${testCase.label}`,
      ).toEqual([]);
    }
  });
});

describe("TranscriptReview copy affordances", () => {
  const context = {
    workspacePath: "/Users/dev/pwrdrvr/PwrAgent",
    projectLabel: "PwrAgent",
    gitBranch: "fix/macos-dock-icon-safe-area",
    baseBranch: "origin/main",
    headCommit: "489d16ff09abcdef0123456789abcdef01234567",
    baseCommit: "0f12ab34cd56ef7890abcdef1234567890abcdef",
    pullRequest: null,
  } as const;

  function renderCopyable(): {
    copyRichText: ReturnType<typeof vi.fn>;
    copyText: ReturnType<typeof vi.fn>;
  } {
    const copyRichText = vi.fn(async () => undefined);
    const copyText = vi.fn(async () => undefined);
    render(
      <TranscriptReview
        desktopApi={{ copyRichText, copyText }}
        entry={{
          type: "review",
          id: "review-copy",
          review: "",
          displayText: "Review changes against origin/main",
          createdAt: Date.parse("2026-09-11T20:39:00.000Z"),
          context,
          reviewer: { backend: "codex", model: "gpt-5.6-sol" },
          output: {
            findings: [
              {
                title: "Pad the icon to Apple's template",
                body: "The mark sits 824-in-1024 rather than full bleed.",
                confidence_score: 0.9,
                priority: 1,
                code_location: {
                  absolute_file_path:
                    "/Users/dev/pwrdrvr/PwrAgent/apps/desktop/build/icon.png",
                  line_range: { start: 12, end: 18 },
                },
              },
              {
                title: "Keep the legacy icns out of the bundle",
                body: "macOS 26 normalizes it onto a light plate.",
                confidence_score: 0.8,
                priority: 2,
                code_location: {
                  absolute_file_path:
                    "/Users/dev/pwrdrvr/PwrAgent/apps/desktop/electron-builder.yml",
                  line_range: { start: 41, end: 41 },
                },
              },
            ],
            overall_correctness: "patch is incorrect",
            overall_explanation: "The dock icon is padded to the wrong template.",
            overall_confidence_score: 0.87,
          },
        }}
      />,
    );
    return { copyRichText, copyText };
  }

  it("copies the whole review with the commits and pull-request state it was taken against", async () => {
    const { copyRichText } = renderCopyable();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy review with what was reviewed",
      }),
    );

    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledTimes(1);
    });
    const { html, text } = copyRichText.mock.calls[0]![0] as {
      html: string;
      text: string;
    };
    expect(text).toContain("# Review changes against origin/main");
    expect(text).toContain(
      "**Verdict:** Patch needs work (87% reviewer confidence) · 2 findings",
    );
    expect(text).toContain(
      "- **Tip commit:** 489d16ff09abcdef0123456789abcdef01234567",
    );
    expect(text).toContain(
      "- **Base commit:** 0f12ab34cd56ef7890abcdef1234567890abcdef",
    );
    expect(text).toContain("- **Branch:** fix/macos-dock-icon-safe-area");
    expect(text).toContain("- **Pull request:** none at review time");
    expect(text).toContain("- **Reviewer:** OpenAI · gpt-5.6-sol");
    expect(text).toContain("### 1. [P1] Pad the icon to Apple's template");
    expect(text).toContain("### 2. [P2] Keep the legacy icns out of the bundle");
    // A rich-text target pastes the rendered structure rather than the source.
    expect(html).toContain("<h1>Review changes against origin/main</h1>");
  });

  it("copies one finding stamped with the commit it was found on", async () => {
    const { copyRichText } = renderCopyable();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy finding: Keep the legacy icns out of the bundle",
      }),
    );

    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledTimes(1);
    });
    const { text } = copyRichText.mock.calls[0]![0] as { text: string };
    expect(text).toContain("### [P2] Keep the legacy icns out of the bundle");
    expect(text).toContain("`apps/desktop/electron-builder.yml:41`");
    expect(text).toContain(
      "_Review changes against origin/main · PwrAgent ·"
        + " fix/macos-dock-icon-safe-area @ 489d16ff09_",
    );
    // One finding, not the card it came from.
    expect(text).not.toContain("Pad the icon to Apple's template");
    expect(text).not.toContain("## What was reviewed");
  });

  it("gives every finding its own control", () => {
    renderCopyable();

    expect(
      screen.getAllByRole("button", { name: /^Copy finding: / }),
    ).toHaveLength(2);
  });
});

describe("TranscriptReview verdict", () => {
  function renderVerdict(
    output: Partial<AppServerReviewOutput> = {},
  ): void {
    render(
      <TranscriptReview
        entry={{
          type: "review",
          id: "review-verdict",
          review: "",
          reviewer: { backend: "codex", model: "gpt-5.6-sol" },
          output: {
            findings: [],
            overall_correctness: "patch is correct",
            overall_explanation: "Nothing regressed.",
            ...output,
          },
        }}
      />
    );
  }

  it("fuses the confidence into the verdict it modifies", () => {
    renderVerdict({ overall_confidence_score: 0.98 });

    expect(screen.getByText("Patch correct · 98%")).toBeInTheDocument();
  });

  it("describes what the number is a confidence in, on focus", async () => {
    renderVerdict({ overall_confidence_score: 0.98 });

    const badge = screen.getByText("Patch correct · 98%");
    // Standing alone the number names no subject, so the explanation has to be
    // reachable — and as a description, not by renaming the badge.
    expect(badge).not.toHaveAccessibleDescription();
    act(() => {
      badge.focus();
    });
    expect(badge).toHaveAccessibleDescription(
      /its own verdict — the patch is correct/
    );
    expect(badge).toHaveAccessibleDescription(/not a score for the code/);
  });

  it("shows the verdict alone when the reviewer reported no confidence", () => {
    renderVerdict();

    expect(screen.getByText("Patch correct")).toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });
});

it("links recovered Windows drive and share locations from any viewer", () => {
  const paths = ["C:\\my repo\\a#b.ts", "\\\\server\\my share\\a#b.ts"];
  const findings = paths.map((path) => ({ title: path, body: "Evidence.", confidence_score: 1,
    code_location: { absolute_file_path: path, line_range: { start: 2, end: 3 } } }));
  render(<TranscriptReview entry={{ type: "review", id: "exit", review: JSON.stringify({ findings }) }} />);
  expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
    "file:///C:/my%20repo/a%23b.ts:2", "file://server/my%20share/a%23b.ts:2",
  ]);
});

describe("TranscriptReview PR Artifact publishing", () => {
  const githubReviewEntry: AppServerThreadReviewEntry = {
    type: "review",
    id: "review-gh-1",
    review: "Clean implementation.",
    displayText: "Review of PR #5489",
    reviewer: { backend: "codex", model: "gpt-5.6-sol", reasoningEffort: "high" },
    context: {
      workspacePath: "/repo/PwrAgent",
      repositoryPath: "/private/checkouts/PwrAgent",
      baseCommit: "b".repeat(40),
      headCommit: "a".repeat(40),
      pullRequest: {
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 5489,
        url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
      },
    },
    output: {
      findings: [],
      overall_correctness: "patch is correct",
      overall_explanation: "No blocking defects found.",
      overall_confidence_score: 0.94,
    },
  };

  it("publishes a completed single-PR GitHub review to the Artifacts tab and opens the sanitized URL externally", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const publishPullRequestReviewArtifact = vi.fn(async (_request: { markdownBody: string }) => ({
      ok: true as const,
      created: true,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
      artifact: {
        number: 14,
        name: "PwrAgent Code Review",
        type: "generic",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/14",
      },
    }));

    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={githubReviewEntry}
      />,
    );

    const publishButton = screen.getByRole("button", { name: "Publish to #5489 Artifacts" });
    await act(async () => {
      fireEvent.click(publishButton);
    });

    expect(publishPullRequestReviewArtifact).toHaveBeenCalledTimes(1);
    expect(publishPullRequestReviewArtifact).toHaveBeenCalledWith(expect.objectContaining({
      pr: expect.objectContaining({ number: 5489, org: "pwrdrvr", repo: "PwrAgent" }),
      artifactName: "PwrAgent Code Review",
      commitOid: "a".repeat(40),
      markdownBody: expect.stringContaining("No blocking defects found."),
    }));
    const [{ markdownBody }] = publishPullRequestReviewArtifact.mock.calls[0]!;
    expect(markdownBody).not.toContain("/repo/PwrAgent");
    expect(markdownBody).not.toContain("/private/checkouts");
    expect(markdownBody).toContain(`https://github.com/pwrdrvr/PwrAgent/compare/${"b".repeat(40)}...${"a".repeat(40)}`);
    expect(markdownBody).toContain("Codex built-in");
    expect(markdownBody).toContain("gpt-5.6-sol");
    expect(markdownBody).toContain("high");
    expect(await screen.findByRole("status")).toHaveTextContent("Published to #5489 Artifacts");

    fireEvent.click(screen.getByRole("button", { name: "Open artifact" }));
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/14",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("reports publish errors via role=alert and hides publish action for GitLab, failed, or multi-PR reviews", async () => {
    const publishPullRequestReviewArtifact = vi.fn(async () => ({
      ok: false as const,
      code: "not_found" as const,
      message: "Enable Feature preview → Pull Request Artifacts.",
    }));

    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={githubReviewEntry}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Publish to #5489 Artifacts" }));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Feature preview → Pull Request Artifacts");

    cleanup();

    // GitLab MR review must not show Publish to Artifacts.
    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={{
          ...githubReviewEntry,
          id: "review-gl-1",
          context: {
            workspacePath: "/repo/PwrAgent",
            pullRequest: {
              provider: "gitlab.com",
              org: "pwrdrvr",
              repo: "PwrAgent",
              number: 18,
              url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/18",
            },
          },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Publish to .* Artifacts/ })).toBeNull();

    cleanup();

    // Failed review turn must not show Publish to Artifacts.
    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={{
          ...githubReviewEntry,
          id: "review-gh-failed",
          turn: { id: "turn-failed", status: "failed" },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Publish to .* Artifacts/ })).toBeNull();

    cleanup();

    // couldNotRun review must not show Publish to Artifacts.
    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={{
          ...githubReviewEntry,
          id: "review-gh-could-not-run",
          output: undefined,
          couldNotRun: { reason: "no_verdict", explanation: "Workspace moved past the PR head." },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Publish to .* Artifacts/ })).toBeNull();

    cleanup();

    // Multi-PR review must not guess a single target PR.
    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={{
          ...githubReviewEntry,
          id: "review-gh-multi",
          context: {
            ...githubReviewEntry.context!,
            pullRequests: [
              githubReviewEntry.context!.pullRequest!,
              {
                provider: "github.com",
                org: "pwrdrvr",
                repo: "PwrAgent",
                number: 5490,
                url: "https://github.com/pwrdrvr/PwrAgent/pull/5490",
              },
            ],
          },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Publish to .* Artifacts/ })).toBeNull();

    cleanup();

    // Remote/federated review target must not expose local publish IPC.
    render(
      <TranscriptReview
        desktopApi={{ publishPullRequestReviewArtifact }}
        entry={githubReviewEntry}
        fileViewerContext={{
          key: "remote-thread",
          title: "Remote thread",
          federationTarget: { scope: "remote", instanceId: "inst-remote" },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Publish to .* Artifacts/ })).toBeNull();
  });

  describe("machine name option", () => {
    const localContext = { key: "local-thread", title: "Local thread" };
    const published = {
      ok: true as const,
      created: true,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
      artifact: {
        number: 14,
        name: "PwrAgent Code Review",
        type: "generic",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/14",
      },
    };
    const health = (localShortLabel?: string): FederationHealthStatus => ({
      enabled: true,
      role: "gateway",
      status: "listening",
      instanceId: "pwr_local-id",
      localLabel: "Full-Host-Name.local",
      localProfileName: "dev",
      ...(localShortLabel ? { localShortLabel } : {}),
      peers: [{
        id: "peer-1", label: "Viewer-Full-Name", shortLabel: "Viewer",
        role: "client", status: "connected", capabilities: [],
      }],
    });
    const publish = vi.fn(async (_request: { markdownBody: string }) => published);
    const card = (
      shortName: string | undefined,
      overrides: Partial<ComponentProps<typeof TranscriptReview>> = {},
    ) => (
      <FederationDisplayLabelsProvider health={health(shortName)}>
        <TranscriptReview
          desktopApi={{ publishPullRequestReviewArtifact: publish }}
          directoryPaths={["/repo/PwrAgent"]}
          entry={githubReviewEntry}
          fileViewerContext={localContext}
          {...overrides}
        />
      </FederationDisplayLabelsProvider>
    );
    const option = () => screen.queryByRole("checkbox", { name: /Include machine name/ });
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const publishedBody = async (button: string): Promise<string> => {
      await act(async () => press(button));
      return publish.mock.lastCall![0].markdownBody;
    };

    beforeEach(() => publish.mockClear());

    it("publishes partial counts even when the lost finding has no usable title", async () => {
      render(card(undefined, { entry: {
        ...githubReviewEntry,
        displayText: undefined,
        output: undefined,
        review: partialReviewText(["Valid", "", "Last"], 1),
      } }));
      const body = await publishedBody("Publish to #5489 Artifacts");
      expect(body).toContain("# Partial review · 2 validated findings, 1 damaged finding");
      expect(body).toContain("Overall verdict inconclusive.");
    });

    it("keeps consent and a delayed publish response with their original thread even if item IDs repeat", async () => {
      const response = Promise.withResolvers<typeof published>();
      publish.mockImplementationOnce(() => response.promise);
      const { rerender } = render(card("Studio", { parentThreadId: "first" }));
      press("Publish to #5489 Artifacts");
      fireEvent.click(option()!);
      press("Publish now");
      expect(publish.mock.lastCall![0].markdownBody).toContain("Studio");
      rerender(card("Studio", { parentThreadId: "second" }));
      await act(async () => response.resolve(published));
      expect(screen.queryByRole("status")).toBeNull();
      press("Publish to #5489 Artifacts");
      expect(option()).not.toBeChecked();
      expect(await publishedBody("Publish now")).not.toContain("Studio");
    });

    it("checks linked workspaces once across cards sharing a transcript directory list", () => {
      const reviews = 4;
      const directories = 4;
      let reads = 0;
      const paths = Array.from({ length: directories }, (_, index) => `/other/${index}`);
      paths[directories - 1] = "/repo/PwrAgent";
      const directoryPaths = new Proxy(paths, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      const view = render(<>{Array.from({ length: reviews }, (_, index) => (
        <div key={index}>{card("Studio", { directoryPaths })}</div>
      ))}</>);
      const openers = screen.getAllByRole("button", { name: "Publish to #5489 Artifacts" });
      openers.forEach((button) => fireEvent.click(button));
      expect(view.container.querySelectorAll("input[type=checkbox]")).toHaveLength(reviews);
      view.unmount();
      // Each Markdown body also reads the first directory for relative images.
      expect(reads).toBeLessThanOrEqual(directories + reviews);
    });

    it("asks about the name only once publish is pressed, and includes it only when chosen", async () => {
      render(card("Studio"));
      expect(option()).toBeNull();
      expect(screen.queryByText(/Studio/)).toBeNull();

      press("Publish to #5489 Artifacts");
      expect(publish).not.toHaveBeenCalled();
      expect(option()).not.toBeChecked();
      expect(option()).toHaveAccessibleName("Include machine name: Studio");
      expect(screen.getByRole("button", { name: "Publish now" })).toHaveFocus();
      expect(await publishedBody("Publish now")).not.toContain("Studio");
      expect(option()).toBeNull();

      press("Republish");
      expect(publish).toHaveBeenCalledTimes(1);
      fireEvent.click(option()!);
      const body = await publishedBody("Publish now");
      expect(body).toContain("Studio");
      expect(body).not.toMatch(/Full-Host-Name|pwr_local-id|Viewer|\/ dev/);
      expect(option()).toBeNull();

      press("Republish");
      expect(option()).toBeChecked();
      fireEvent.click(option()!);
      expect(await publishedBody("Publish now")).not.toContain("Studio");
    });

    it("does not take the rest of the opening gesture as an answer", async () => {
      render(card("Studio"));
      const opener = screen.getByRole("button", { name: "Publish to #5489 Artifacts" });
      fireEvent.click(opener, { detail: 1 });
      fireEvent.click(option()!.closest("label")!, { detail: 2 });
      expect(option()).not.toBeChecked();
      const confirm = screen.getByRole("button", { name: "Publish now" });
      fireEvent.click(confirm, { detail: 2 });
      expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
      expect(publish).not.toHaveBeenCalled();

      fireEvent.click(option()!.closest("label")!, { detail: 1 });
      expect(option()).toBeChecked();
      expect(await publishedBody("Publish now")).toContain("Studio");
    });

    it("returns focus to the card when publishing settles, unless it has moved on", async () => {
      render(<>{card("Studio")}<input aria-label="Elsewhere" /></>);
      press("Publish to #5489 Artifacts");
      await publishedBody("Publish now");
      expect(screen.getByRole("button", { name: "Republish" })).toHaveFocus();

      const response = Promise.withResolvers<typeof published>();
      publish.mockImplementationOnce(() => response.promise);
      press("Republish");
      press("Publish now");
      screen.getByLabelText("Elsewhere").focus();
      await act(async () => response.resolve(published));
      expect(screen.getByLabelText("Elsewhere")).toHaveFocus();
    });

    it.each(["Cancel", "Escape"])("backs out with %s, publishing nothing and forgetting the choice", (exit) => {
      const onWindowKeyDown = vi.fn();
      window.addEventListener("keydown", onWindowKeyDown);
      try {
        render(card("Studio"));
        press("Publish to #5489 Artifacts");
        fireEvent.click(option()!);
        if (exit === "Cancel") press("Cancel");
        else fireEvent.keyDown(option()!, { key: "Escape" });
        expect(onWindowKeyDown).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener("keydown", onWindowKeyDown);
      }
      expect(publish).not.toHaveBeenCalled();
      expect(option()).toBeNull();
      expect(screen.getByRole("button", { name: "Publish to #5489 Artifacts" })).toHaveFocus();
      press("Publish to #5489 Artifacts");
      expect(option()).not.toBeChecked();
    });

    it("closes the question for another review and for a renamed machine", async () => {
      const { rerender } = render(card("Studio"));
      press("Publish to #5489 Artifacts");
      fireEvent.click(option()!);

      rerender(card("Studio", { entry: { ...githubReviewEntry, id: "review-gh-2" } }));
      expect(option()).toBeNull();
      rerender(card("Studio"));
      expect(option()).toBeNull();

      press("Publish to #5489 Artifacts");
      fireEvent.click(option()!);
      rerender(card("Laptop"));
      expect(option()).toBeNull();
      press("Publish to #5489 Artifacts");
      expect(option()).toHaveAccessibleName("Include machine name: Laptop");
      expect(option()).not.toBeChecked();
      expect(await publishedBody("Publish now")).not.toMatch(/Studio|Laptop/);
    });

    it.each([
      ["no short name", undefined, {}],
      ["no known thread owner", "Studio", { fileViewerContext: undefined }],
      ["a workspace this thread does not link", "Studio", { directoryPaths: ["/elsewhere/PwrAgent"] }],
      ["no linked workspaces", "Studio", { directoryPaths: undefined }],
    ] as const)("offers no name with %s, and publishes in one click", async (_case, shortName, overrides) => {
      render(card(shortName, overrides as Partial<ComponentProps<typeof TranscriptReview>>));
      expect(option()).toBeNull();
      expect(await publishedBody("Publish to #5489 Artifacts")).not.toMatch(/Studio|Full-Host-Name/);
    });

    it("offers no name for a peer's thread", () => {
      render(card("Studio", {
        fileViewerContext: {
          ...localContext,
          federationTarget: { scope: "remote", instanceId: "peer-1" },
        },
      }));
      expect(screen.queryByRole("button", { name: /Publish to/ })).toBeNull();
    });
  });
});
