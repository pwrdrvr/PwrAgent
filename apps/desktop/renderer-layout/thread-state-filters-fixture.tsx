import type { CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { NavigationAttentionScope, NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { AllMachinesSelector } from "../src/renderer/src/features/federation/AllMachinesControls";
import { FixtureSidebar } from "../src/renderer/src/test/navigation-presentation-fixture";

// The sidebar with Held, Waiting and Failed threads in three projects, on
// any lens, optionally with a Directories filter: `?lens=directories&state=held`.
// Also supports `?allMachines=1&width=390&platform=darwin` for All Machines masthead checks.
const params = new URLSearchParams(location.search);
const html = document.documentElement;
html.dataset.theme = params.get("theme") ?? "dark";
html.dataset.platform = params.get("platform") ?? "linux";
if (params.get("fullscreen") === "1") {
  html.dataset.fullscreen = "true";
}
html.dataset.density = "comfortable";

const now = 1_795_700_000_000;
const noop = () => undefined;
const noopAsync = async () => undefined;

function thread(id: string, project: string, title: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id, source: "codex", title, titleSource: "explicit", createdAt: now - 60_000, updatedAt: now - 60_000,
    threadStatus: "idle", inbox: { inInbox: false, lastSeenAt: now - 120_000 }, gitBranch: "main",
    linkedDirectories: [{ id: project, kind: "local", label: project, path: `/projects/${project}` }], ...extra,
  };
}

const threads = [
  thread("prd", "dormer", "Dormer: Linear PRD, Architecture & Build Coordination",
    { queueHeld: true, dependencyWaiting: true, inbox: { inInbox: true, lastSeenAt: now - 120_000 } }),
  thread("deploy", "dormer", "Deploy Pushed Dormer Build", { dependencyWaiting: true, dependencyReview: true }),
  thread("release", "pwragnt", "Release 1.9 checklist", { queueHeld: true, pinnedRank: "1" }),
  thread("wave", "pwragnt", "Wave 4C (Opus 5.5 1M)", { lastTurnFailedAt: now - 30_000, inbox: { inInbox: true, lastSeenAt: now - 120_000 } }),
  thread("scroll", "pwragnt", "Composer scroll fix", { queueHeld: true }),
  thread("running", "riser", "Riser bring-up", { threadStatus: "active" }),
  thread("quiet", "riser", "Quiet thread"),
];

const directories: NavigationDirectorySummary[] = ["dormer", "pwragnt", "riser"].map((name) => ({
  key: `directory:/projects/${name}`, kind: "directory", label: name, path: `/projects/${name}`,
  threadKeys: threads.filter((row) => row.linkedDirectories[0]?.label === name).map((row) => `codex:${row.id}`),
  needsAttentionCount: 0, latestUpdatedAt: now,
}));

const lens = (params.get("lens") ?? "directories") as "attention" | "directories";
const state = params.get("state") as NavigationAttentionScope | null;
const allMachines = params.get("allMachines") === "1";
const sidebarWidth = params.get("width") ?? "340";
const shellStyle = { "--sidebar-width": `${sidebarWidth}px`, height: "100vh" } as CSSProperties;

const allMachinesHeader = allMachines ? (
  <AllMachinesSelector
    machines={[
      { instanceId: "local", label: "M5 Max", isLocal: true, status: "online", celestialIcon: "moon" },
      { instanceId: "peer-1", label: "M2 Max", isLocal: false, status: "online", celestialIcon: "ringed-planet" },
      { instanceId: "peer-2", label: "M4 Mini", isLocal: false, status: "offline", celestialIcon: "sun" },
    ]}
    onChange={noop}
  />
) : undefined;

flushSync(() => createRoot(document.getElementById("root")!).render(
  <div className="app-shell" style={shellStyle}>
    <FixtureSidebar
      allMachines={allMachines}
      allMachinesHeader={allMachinesHeader}
      backends={[]}
      browseMode={lens}
      directories={directories}
      threads={threads}
      loading={false}
      selectedItemKey={undefined}
      snoozeClockNow={now}
      directoryFilter={state ? { state } : undefined}
      mastheadVoiceControl={<button type="button" aria-label="Voice" className="sidebar__icon-button">V</button>}
      onOpenAutomations={noop}
      onOpenSettings={noop}
      onBrowseModeChange={noop}
      onAttentionScopeChange={noop}
      onReactionFilterChange={noop}
      onDirectoryFilterChange={noop}
      onCreateThread={noopAsync}
      onOpenLaunchpad={noopAsync}
      onSelectThread={noop}
    />
    <main className="app-main" />
  </div>,
));
