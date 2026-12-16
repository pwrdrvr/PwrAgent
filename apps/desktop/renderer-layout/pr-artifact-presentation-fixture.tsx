import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type {
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListPullRequestArtifactsRequest,
  ListPullRequestArtifactsResponse,
  PullRequestArtifactListItem,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { PullRequestLinkProvider } from "../src/renderer/src/lib/pull-request-links";
import { TranscriptMessage } from "../src/renderer/src/features/thread-detail/TranscriptMessage";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";

const PR_5517: PrSummary = {
  provider: "github.com",
  org: "acme",
  repo: "widget-engine",
  number: 5517,
  state: "passing",
  lifecycleState: "open",
  title: "feat(core): consolidate scoped workspace memory (ENG-842)",
  headRefName: "alex/eng-842-scoped-memory",
  headSha: "4ee0a6b35011baf56d7a996b36d0a59072748066",
  additions: 2397,
  deletions: 82,
  changedFiles: 39,
  commitCount: 9,
  createdAt: Date.now() - 8 * 60 * 60 * 1000,
  url: "https://github.com/acme/widget-engine/pull/5517",
};

const ARTIFACTS_5517: PullRequestArtifactListItem[] = [
  {
    number: 1,
    name: "Workspace memory walkthrough",
    type: "generic",
    commitOid: "4ee0a6b35011baf56d7a996b36d0a59072748066",
    creator: "alex",
    createdAt: new Date(Date.now() - 14 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 14 * 60 * 1000).toISOString(),
    url: "https://github.com/acme/widget-engine/pull/5517/artifacts/1",
  },
  {
    number: 2,
    name: "Consolidation scaling report",
    type: "embedded_html",
    commitOid: "4ee0a6b35011baf56d7a996b36d0a59072748066",
    creator: "alex",
    createdAt: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
    url: "https://github.com/acme/widget-engine/pull/5517/artifacts/2",
  },
  {
    number: 3,
    name: "Previous push benchmark",
    type: "generic",
    commitOid: "3c4d5e6789012345678901234567890123456789",
    creator: "alex",
    createdAt: new Date(Date.now() - 95 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 95 * 60 * 1000).toISOString(),
    url: "https://github.com/acme/widget-engine/pull/5517/artifacts/3",
  },
  {
    number: 4,
    name: "Visual diff checklist for narrow and wide desktop viewports",
    type: "generic",
    commitOid: "",
    creator: "alex",
    createdAt: new Date(Date.now() - 25 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 25 * 60 * 1000).toISOString(),
    url: "https://github.com/acme/widget-engine/pull/5517/artifacts/4",
  },
];

type FixtureScenario = "evidence" | "four-cards" | "single-card" | "tab-only" | "signed-out";

declare global {
  interface Window {
    prArtifactFixture: {
      setAppearance: (theme: "dark" | "light", colorTheme?: string) => void;
      setScenario: (scenario: FixtureScenario) => void;
      openedUrls: string[];
    };
  }
}

const openedUrls: string[] = [];

function createMockApi(scenario: FixtureScenario): DesktopApi {
  return {
    openExternalUrl: async (url: string) => {
      openedUrls.push(url);
    },
    copyText: async () => {},
    listPullRequestArtifacts: async (
      _req: ListPullRequestArtifactsRequest,
    ): Promise<ListPullRequestArtifactsResponse> => {
      if (scenario === "signed-out") {
        return {
          ok: false,
          code: "unauthenticated",
          message: "Not signed in to GitHub.",
        };
      }
      return {
        ok: true,
        artifacts: ARTIFACTS_5517,
        hasMore: false,
        artifactsTabUrl: "https://github.com/acme/widget-engine/pull/5517/artifacts",
      };
    },
  } as unknown as DesktopApi;
}

function messageTextFor(scenario: FixtureScenario): string {
  switch (scenario) {
    case "single-card":
      return "Published [Workspace memory walkthrough](https://github.com/acme/widget-engine/pull/5517/artifacts/1) on [PR #5517](https://github.com/acme/widget-engine/pull/5517).";
    case "tab-only":
      return "All reports are collected on the [Artifacts tab](https://github.com/acme/widget-engine/pull/5517/artifacts).";
    case "four-cards":
      return [
        "Published four artifacts on [PR #5517](https://github.com/acme/widget-engine/pull/5517):",
        "- [Workspace memory walkthrough](https://github.com/acme/widget-engine/pull/5517/artifacts/1)",
        "- [Consolidation scaling report](https://github.com/acme/widget-engine/pull/5517/artifacts/2)",
        "- [Previous push benchmark](https://github.com/acme/widget-engine/pull/5517/artifacts/3)",
        "- https://github.com/acme/widget-engine/pull/5517/artifacts/4",
      ].join("\n\n");
    case "signed-out":
      return "Check [Consolidation scaling report](https://github.com/acme/widget-engine/pull/5517/artifacts/2) on GitHub.";
    case "evidence":
    default:
      return [
        "Both artifacts are live on [PR #5517](https://github.com/acme/widget-engine/pull/5517). GitHub created [artifact #1](https://github.com/acme/widget-engine/pull/5517/artifacts/1) and [artifact #2](https://github.com/acme/widget-engine/pull/5517/artifacts/2), and the [Artifacts tab](https://github.com/acme/widget-engine/pull/5517/artifacts) lists all four.",
        "- [**Workspace memory walkthrough**](https://github.com/acme/Widget-Engine/pull/5517/artifacts/1) — Markdown with eight light and dark screenshots.",
        "- [**Consolidation scaling report**](https://github.com/acme/widget-engine/pull/5517/artifacts/2) — Interactive HTML with before-and-after measurements.",
        "- [Previous push benchmark](https://github.com/acme/widget-engine/pull/5517/artifacts/3) — built from an earlier commit.",
      ].join("\n\n");
  }
}

const FIXTURE_THREAD = {
  id: "fixture-thread",
  source: "codex",
  title: "Fixture thread",
  prs: [PR_5517],
} as unknown as NavigationThreadSummary;

const root = createRoot(document.getElementById("root")!);
let renderKey = 0;

function renderScenario(scenario: FixtureScenario): void {
  renderKey += 1;
  const api = createMockApi(scenario);
  (window as typeof window & { pwragent?: DesktopApi }).pwragent = api;

  const entry: AppServerThreadMessageEntry = {
    type: "message",
    id: `artifact-fixture-${scenario}-${renderKey}`,
    role: "assistant",
    phase: "final",
    text: messageTextFor(scenario),
  };

  flushSync(() => {
    root.render(
      <div
        className="transcript-panel"
        style={{
          padding: "24px 20px 120px",
          background: "var(--bg-app)",
          minHeight: "100vh",
          boxSizing: "border-box",
        }}
      >
        <div
          className="transcript-list__items"
          style={{
            width: "100%",
            maxWidth: "760px",
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
          }}
        >
          <PullRequestLinkProvider key={renderKey} threads={[FIXTURE_THREAD]} activeThread={FIXTURE_THREAD}>
            <TranscriptMessage
              desktopApi={api}
              message={entry}
              parentThreadId="fixture-thread"
              skills={[]}
            />
          </PullRequestLinkProvider>
        </div>
      </div>,
    );
  });
}

window.prArtifactFixture = {
  setAppearance(theme, colorTheme) {
    const html = document.documentElement;
    html.setAttribute("data-theme", theme);
    if (colorTheme) html.dataset.colorTheme = colorTheme;
    else delete html.dataset.colorTheme;
  },
  setScenario(scenario) {
    renderScenario(scenario);
  },
  openedUrls,
};

renderScenario("evidence");
