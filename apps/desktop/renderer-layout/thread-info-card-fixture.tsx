import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import "../src/renderer/src/styles/app.css";
import { DataTooltipLayer } from "../src/renderer/src/lib/DataTooltipLayer";
import {
  SidebarThreadCardHost,
  type SidebarThreadCardHandle,
} from "../src/renderer/src/features/navigation/SidebarThreadCard";
import { ThreadInfoCard, type ThreadInfo } from "../src/renderer/src/features/thread-detail/ThreadInfoCard";
import type {
  MessagingThreadBindingSummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  formatBindingCardFact,
  formatBindingDetails,
} from "../src/renderer/src/lib/messaging-binding-display";
import type { ThreadInfoFact, ThreadInfoRowFacts } from "../src/renderer/src/features/thread-detail/thread-info";
import type { ResolvedThreadLink } from "../src/renderer/src/lib/thread-links";

/**
 * A sidebar row's thread card at its shipped width (`.sidebar-thread-card`),
 * with Git states from a plain branch to a long base and a fork parent.
 * Select one with `?scenario=` and the theme with `?theme=`.
 */
const common: ThreadInfoRowFacts = {
  backendLabel: "Antigravity",
  folders: [
    { label: "PwrAgnt", path: "/worktrees/mxesqele/PwrAgnt", kind: "worktree" },
    { label: "gastown", path: "/src/gastown", kind: "local" },
  ],
  machine: { label: "M5 Max", local: true },
  branch: { name: "feat/federated-factory", kind: "worktree" },
  model: "gemini-4-neon · high",
  context: { totalTokens: 399_000, modelContextWindow: 512_000 },
};

/** A binding as `threadInfoRowFacts` lists it on the card. */
function messagingFact(binding: MessagingThreadBindingSummary): NonNullable<ThreadInfoRowFacts["messaging"]>[number] {
  return {
    bindingId: binding.bindingId,
    platform: binding.platform,
    details: formatBindingDetails(binding),
    ...formatBindingCardFact(binding),
  };
}

const branchAhead = { name: "main", ahead: 2, behind: 1, diff: { additions: 1_204, deletions: 37 } };

export const threadInfoCardScenarios = {
  committed: { ...common, base: branchAhead },
  uncommitted: { ...common, base: branchAhead, dirty: { additions: 5, deletions: 1, files: 2, untracked: 1 } },
  unpushed: {
    ...common,
    base: { name: "main", ahead: 1, behind: 0, diff: { additions: 42, deletions: 9 }, unpushed: { count: 1, detached: false } },
  },
  todos: {
    ...common,
    base: branchAhead,
    todos: {
      count: 1,
      noun: "to-do",
      lead: "Build PWR-286: Bubble child and sub-agent approvals into the parent transcript",
      unread: 1,
    },
  },
  fork: {
    ...common,
    base: { ...branchAhead, behind: 0, upstream: { name: "upstream/main", behind: 4 } },
  },
  longest: {
    ...common,
    base: {
      name: "releases/4.3",
      ahead: 128,
      behind: 1_042,
      diff: { additions: 123_456, deletions: 98_765 },
      upstream: { name: "upstream/releases/4.3", behind: 37 },
      unpushed: { count: 128, detached: false },
    },
    dirty: { additions: 12_345, deletions: 6_789, files: 1_204, untracked: 318 },
    pr: {
      pr: {
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 5222,
        title: "Show a branch's committed line counts in the thread card",
        state: "passing",
        lifecycleState: "open",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/5222",
      } as PrSummary,
      more: 2,
    },
    todos: {
      count: 12,
      noun: "item",
      lead: "Build PWR-286: Bubble child and sub-agent approvals into the parent transcript, then confirm every peer shows them",
      unread: 3,
    },
  },
  // Each binding kind the card names, with a container (muted) before the
  // conversation, beside the other pointable rows.
  messaging: {
    ...common,
    base: branchAhead,
    todos: { count: 2, noun: "to-do", lead: "Verify the nightly build on arm64", unread: 1 },
    messaging: [
      messagingFact({
        bindingId: "tg",
        platform: "telegram",
        conversationKind: "topic",
        conversationTitle: "Git worktree sharing — research",
        parentTitle: "PwrAgent M5 Group",
      }),
      messagingFact({ bindingId: "sl", platform: "slack", conversationKind: "channel", conversationTitle: "release-train" }),
      messagingFact({
        bindingId: "dc",
        platform: "discord",
        conversationKind: "channel",
        conversationTitle: "Nightly build regressions after the Zig 0.15 bump",
        parentTitle: "builds",
        ancestorTitle: "PwrDrvr",
      }),
    ],
  },
  // A branch and worktree too long for the row: hovering each shows the
  // whole value as an identifier tooltip. The second folder is long enough
  // to be elided in the middle.
  identifiers: {
    ...common,
    folders: [
      {
        label: "harbor-build",
        path: "/Users/avery/.pwragent/worktrees/q7k2m9xp/harbor-build/packages/cross-toolchain/zig-linker-flags",
        kind: "worktree",
      },
      {
        label: "route-optimizer",
        path: "/Volumes/Archive/clients/northwind-logistics/monorepo-snapshots/2026-11-30/services/route-optimizer/vendor/third_party/zig-cross-toolchain-patches/darwin-arm64/linker-scripts",
        kind: "local",
      },
    ],
    branch: { name: "fix/nightly-zig-0-15-linker-flags-for-cross-compiled-macos-arm64-targets", kind: "worktree" },
    base: branchAhead,
  },
} satisfies Record<string, ThreadInfoRowFacts>;

export type ThreadInfoCardScenario = keyof typeof threadInfoCardScenarios;

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
document.documentElement.dataset.platform = "darwin";
// Pricing is optional, and the hosted scenario exercises layout without it.
(window as unknown as { pwragent: unknown }).pwragent = new Proxy({}, {
  get: (_target, key) => {
    if (key === "readThreadFamilyPricing") return undefined;
    return typeof key === "string" && /^on[A-Z]/.test(key)
      ? () => () => undefined
      : async () => ({});
  },
});

const now = Date.UTC(2026, 11, 8, 12, 0, 0);
const link = {
  threadId: "7f3c91d2-4b8e-7a10-9c5d-2e6f0a1b3c48",
  backend: "antigravity",
} as unknown as ResolvedThreadLink;
const info: ThreadInfo = {
  facts: {
    title: "Managing Multi-Threaded Factory Workflows",
    running: true,
    subAgentWorking: true,
    updatedAt: now,
    model: "gemini-4-neon",
  },
  factsState: "ready",
  cost: { state: "ready", ownMicros: 11_140_000, familyMicros: 11_140_000, partial: false, children: 0 },
} as unknown as ThreadInfo;
const scenario = (params.get("scenario") ?? "committed") as ThreadInfoCardScenario;
// `?pointed=base`: the row a pointed-at sidebar chip answers for.
const pointed = (params.get("pointed") ?? undefined) as ThreadInfoFact | undefined;
// `?pointedEach=folder,branch`: one card per listed row, each with that row
// marked, so a spec audits every marked state in one page load.
const pointedEach = (params.get("pointedEach")?.split(",") ?? []) as ThreadInfoFact[];
// `?hosted=1`: mount the real `SidebarThreadCardHost` beside a sidebar with a
// macOS stoplight gutter and full settle/snooze actions to exercise viewport
// placement, clamping, scrolling, and the hover bridge.
const hosted = params.get("hosted") === "1";

const hostedThread: NavigationThreadSummary = {
  id: "7f3c91d2-4b8e-7a10-9c5d-2e6f0a1b3c48",
  title: "Managing Multi-Threaded Factory Workflows",
  titleSource: "explicit",
  source: "codex",
  executionMode: "default",
  createdAt: now - 3_600_000,
  updatedAt: now,
  threadStatus: "idle",
  model: "gemini-4-neon",
  reasoningEffort: "high",
  linkedDirectories: [],
  inbox: { unread: false },
} as unknown as NavigationThreadSummary;

function HostedSidebarThreadCardFixture() {
  const hostRef = useRef<SidebarThreadCardHandle>(null);
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    hostRef.current?.focus(row, "hosted-thread");
  }, []);

  return (
    <div className="app-shell" style={{ display: "flex", height: "100vh", width: "100vw" }}>
      <aside className="sidebar" style={{ width: 320, flexShrink: 0, display: "flex", flexDirection: "column" }}>
        <div
          className="sidebar__masthead"
          data-testid="masthead"
          style={{ height: 44, flexShrink: 0 }}
        />
        <div
          ref={rowRef}
          className="thread-row"
          data-testid="hosted-row"
          style={{ marginTop: 120, padding: "8px 12px" }}
        >
          <button
            className="thread-row__open"
            type="button"
            onFocus={() => {
              if (rowRef.current) hostRef.current?.focus(rowRef.current, "hosted-thread");
            }}
          >
            {hostedThread.title}
          </button>
        </div>
      </aside>
      <SidebarThreadCardHost
        ref={hostRef}
        options={{
          snoozeClockNow: now,
          readThread: (key) => (key === "hosted-thread" ? hostedThread : undefined),
          rowFacts: () => threadInfoCardScenarios[scenario],
          actionsFor: () => ({
            open: {
              targets: [
                { id: "file-manager", kind: "file-manager", label: "Show in Finder" },
                { id: "integrated-terminal", kind: "integrated-terminal", label: "Open terminal here" },
              ],
              run: () => undefined,
            },
            copyBranch: () => undefined,
            copyFolder: () => undefined,
            showPullRequest: () => undefined,
            pin: { pinned: false, toggle: () => undefined },
            archive: () => undefined,
            settle: {
              state: {
                kind: "now",
                primaryLabel: "Settle",
                primaryAction: "settle",
                primaryTooltip: "Mark settled",
                primaryDisabled: false,
                snoozeEnabled: true,
                snoozeTooltip: "Snooze thread",
              },
              runPrimary: () => undefined,
              snooze: () => undefined,
              snoozeCustom: () => undefined,
            },
            openMenu: () => () => undefined,
          }),
        }}
      />
    </div>
  );
}

function FixtureCard(props: { testId: string; pointedFact?: ThreadInfoFact }) {
  return (
    <div
      className="pr-status-card thread-info-card sidebar-thread-card"
      data-testid={props.testId}
      style={{ position: "static", pointerEvents: "auto" }}
    >
      <ThreadInfoCard
        link={link}
        label="Managing Multi-Threaded Factory Workflows"
        info={info}
        now={now}
        row={threadInfoCardScenarios[scenario]}
        onCopyBranch={() => undefined}
        onCopyFolder={() => undefined}
        onOpenPullRequest={() => undefined}
        onShowTodos={() => undefined}
        pointedFact={props.pointedFact}
        pointedPulse="odd"
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  hosted ? (
    <HostedSidebarThreadCardFixture />
  ) : pointedEach.length > 0 ? (
    <div data-testid="cards" style={{ display: "flex", flexWrap: "wrap", gap: 16, padding: 24 }}>
      {pointedEach.map((fact) => <FixtureCard key={fact} testId={`card-${fact}`} pointedFact={fact} />)}
    </div>
  ) : (
    <div style={{ padding: 24 }}>
      <FixtureCard testId="card" pointedFact={pointed} />
      <DataTooltipLayer />
    </div>
  ),
);
