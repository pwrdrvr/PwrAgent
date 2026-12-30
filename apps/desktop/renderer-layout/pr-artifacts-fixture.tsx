import { createRoot, type Root } from "react-dom/client";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { PullRequestsPanel } from "../src/renderer/src/features/thread-detail/context-panels/PullRequestsPanel";
import { TranscriptReview } from "../src/renderer/src/features/thread-detail/TranscriptReview";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { FederationDisplayLabelsProvider } from "../src/renderer/src/lib/federation-display-label";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type PrArtifactsFixtureConfig = {
  theme: "dark" | "light";
  listOutcome?: "ok" | "error";
  publishOutcome?: "ok" | "error";
  /** This machine's Federation short name; publishing asks about it when set. */
  machineName?: string;
};

declare global {
  interface Window {
    prArtifactsFixture?: {
      mount: (config: PrArtifactsFixtureConfig) => Promise<void>;
      openedUrls: string[];
      checkInvariants: (selector?: string) => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
      };
    };
  }
}

let root: Root | undefined;

async function waitTwoFrames(): Promise<void> {
  await document.fonts.ready;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

const FIXTURE_THREAD: NavigationThreadSummary = {
  id: "thread-fixture-pr-artifacts",
  title: "Add GitHub PR Artifacts inspector",
  titleSource: "explicit",
  source: "codex",
  linkedDirectories: [],
  inbox: { inInbox: false },
  prs: [
    {
      provider: "github.com",
      org: "acme",
      repo: "widget-workbench",
      number: 412,
      title: "feat(ui): surface Pull Request Artifacts links and review publisher",
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "mergeable",
      headRefName: "feat/pr-artifacts-phase-3",
      baseRefName: "main",
      url: "https://github.com/acme/widget-workbench/pull/412",
    },
    {
      provider: "gitlab.com",
      org: "acme",
      repo: "mirror-service",
      number: 18,
      title: "chore(ci): keep GitLab MR cards free of GitHub-only artifacts section",
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      url: "https://gitlab.com/acme/mirror-service/-/merge_requests/18",
    },
  ],
};

const FIXTURE_REVIEW_ENTRY: AppServerThreadReviewEntry = {
  type: "review",
  id: "review-fixture-412",
  review: "Checked URL sanitization, on-demand ETag reads, and a11y contrast.",
  displayText: "Review of PR #412",
  reviewer: {
    backend: "codex",
    model: "gpt-5.6-sol",
    reasoningEffort: "high",
  },
  context: {
    workspacePath: "/Users/fixture/workspace/widget-workbench",
    projectLabel: "widget-workbench",
    gitBranch: "feat/pr-artifacts-phase-3",
    baseBranch: "main",
    headCommit: "a".repeat(40),
    pullRequest: {
      provider: "github.com",
      org: "acme",
      repo: "widget-workbench",
      number: 412,
      url: "https://github.com/acme/widget-workbench/pull/412",
    },
  },
  output: {
    overall_correctness: "patch is correct",
    overall_explanation: "No blocking defects found. External links are validated and raw HTML is never rendered in Electron.",
    overall_confidence_score: 0.96,
    findings: [],
  },
};

const openedUrls: string[] = [];
window.open = ((url?: string | URL) => {
  if (url) openedUrls.push(String(url));
  return null;
}) as typeof window.open;

window.prArtifactsFixture = {
  openedUrls,
  async mount(config: PrArtifactsFixtureConfig) {
    openedUrls.length = 0;
    if (config.theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.documentElement.setAttribute("data-platform", "darwin");

    const desktopApi = {
      listPullRequestArtifacts: async () => {
        if (config.listOutcome === "error") {
          return {
            ok: false as const,
            code: "not_found" as const,
            message: "Enable Feature preview → Pull Request Artifacts on GitHub.",
            artifactsTabUrl: "https://github.com/acme/widget-workbench/pull/412/artifacts",
          };
        }
        return {
          ok: true as const,
          hasMore: false,
          artifactsTabUrl: "https://github.com/acme/widget-workbench/pull/412/artifacts",
          artifacts: [
            {
              number: 1,
              name: "Visual Diff Report (650px–1440px Responsive Matrix)",
              type: "embedded_html",
              creator: "slee",
              url: "https://github.com/acme/widget-workbench/pull/412/artifacts/1",
            },
            {
              number: 2,
              name: "PwrAgent Code Review",
              type: "generic",
              creator: "slee",
              url: "https://github.com/acme/widget-workbench/pull/412/artifacts/2",
            },
          ],
        };
      },
      publishPullRequestReviewArtifact: async () => {
        if (config.publishOutcome === "error") {
          return {
            ok: false as const,
            code: "not_found" as const,
            message: "Enable Feature preview → Pull Request Artifacts on GitHub.",
          };
        }
        return {
          ok: true as const,
          created: true,
          artifactsTabUrl: "https://github.com/acme/widget-workbench/pull/412/artifacts",
          artifact: {
            number: 3,
            name: "PwrAgent Code Review",
            type: "generic",
            creator: "slee",
            url: "https://github.com/acme/widget-workbench/pull/412/artifacts/3",
          },
        };
      },
      copyText: async () => undefined,
      copyRichText: async () => undefined,
    } as unknown as DesktopApi;

    const container = document.getElementById("root")!;
    if (root) root.unmount();
    root = createRoot(container);
    root.render(
      <div
        className="pr-artifacts-workbench"
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) 310px",
          gap: "20px",
          minHeight: "100vh",
          padding: "20px",
          background: "var(--bg-app)",
          boxSizing: "border-box",
        }}
      >
        <main className="pr-artifacts-workbench__review" style={{ minWidth: 0 }}>
          <FederationDisplayLabelsProvider
            health={config.machineName
              ? {
                  enabled: true,
                  role: "gateway",
                  status: "listening",
                  instanceId: "fixture-instance",
                  localLabel: "Fixture-Workstation",
                  localShortLabel: config.machineName,
                  peers: [],
                }
              : undefined}
          >
            <TranscriptReview
              desktopApi={desktopApi}
              directoryPaths={[FIXTURE_REVIEW_ENTRY.context!.workspacePath]}
              entry={FIXTURE_REVIEW_ENTRY}
              fileViewerContext={{ key: FIXTURE_THREAD.id, title: FIXTURE_THREAD.title }}
            />
          </FederationDisplayLabelsProvider>
        </main>
        <aside
          aria-label="Pull requests rail"
          className="context-panel pr-artifacts-workbench__rail"
          style={{
            position: "static",
            width: "100%",
            minWidth: 0,
            padding: "14px",
            boxSizing: "border-box",
            border: "1px solid var(--border-subtle)",
            borderRadius: "8px",
            background: "var(--bg-sidebar)",
          }}
        >
          <PullRequestsPanel desktopApi={desktopApi} thread={FIXTURE_THREAD} />
        </aside>
      </div>,
    );
    await waitTwoFrames();
  },

  checkInvariants(selector?: string) {
    const surface = selector
      ? document.querySelector<HTMLElement>(selector)
      : document.querySelector<HTMLElement>(".pr-artifacts-workbench");
    if (!surface) {
      throw new Error(`Surface not found for selector: ${selector ?? ".pr-artifacts-workbench"}`);
    }
    const overflow = checkNoHorizontalOverflow(surface, {
      surface: "pr-artifacts",
    });
    const hitTests = checkInteractiveHitTests(surface, {
      surface: "pr-artifacts",
      clipElement: surface,
      probeCorners: true,
    });
    return {
      violations: [...overflow.violations, ...hitTests.violations],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
    };
  },
};

document.body.dataset.fixtureReady = "true";
