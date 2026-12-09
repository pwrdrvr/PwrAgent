import { createRoot } from "react-dom/client";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { SidebarSearchPopup } from "../src/renderer/src/features/navigation/SidebarSearchPopup";
import { ThreadSearchPicker, type ThreadSearchCandidate } from "../src/renderer/src/features/thread-search/ThreadSearchPicker";
import type { ThreadJumpSearchApi } from "../src/renderer/src/features/navigation/useThreadJumpSearch";
import type { JumpPaletteSettingsSource } from "../src/renderer/src/features/navigation/useJumpPaletteSettings";
import { createSettingsSnapshot } from "../src/renderer/src/test/settings-snapshot";
import "../src/renderer/src/styles/app.css";

// The jump palette (⌘K) and the inline thread search (the to-do card's and
// Continue After's picker), each with rows that carry focusable PR chips.
// `?surface=palette|picker` picks one; `?theme=light` switches the theme;
// `?settings=1` gives the palette Settings results and a thread a query can
// find beside them; `&connections=none` makes some of them wait on one.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");

const now = Date.now();
const projectPath = "/projects/example/greenhouse";

function pr(number: number, title: string): PrSummary {
  return {
    provider: "github.com",
    org: "example",
    repo: "greenhouse",
    number,
    url: `https://github.com/example/greenhouse/pull/${number}`,
    title,
    state: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
  };
}

function thread(id: string, title: string, minutesAgo: number, prs: PrSummary[]): NavigationThreadSummary {
  return {
    id,
    title,
    titleSource: "explicit",
    source: "codex",
    threadStatus: "idle",
    createdAt: now - (minutesAgo + 60) * 60_000,
    updatedAt: now - minutesAgo * 60_000,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "dir-greenhouse", label: "Greenhouse", path: projectPath, kind: "local" }],
    gitBranch: `agent/${id}`,
    primaryGitRepository: "github.com/example/greenhouse",
    ...(prs.length ? { prs } : {}),
  };
}

const withSettings = params.get("settings") === "1";
const threads = [
  thread("relay", "Relay sensor readings", 4, [pr(4371, "Relay sensor readings")]),
  thread("calibrate", "Calibrate the north bed probes", 25, [
    pr(4372, "Prototype probe calibration"),
    pr(4375, "Serve calibration sessions"),
  ]),
  thread("docs", "Document the watering schedule", 90, []),
  ...(withSettings ? [thread("theme", "Match the dashboard to the dark theme", 140, [])] : []),
];
// `?settings=1&connections=none` gives the palette an MCP connection list with
// nothing in it, so the settings that wait on a connection say so.
if (withSettings && params.get("connections") === "none") {
  (window as Window & { pwragent?: unknown }).pwragent = {
    listMcpConnections: async () => ({ connections: [] }),
  };
}
const settings: JumpPaletteSettingsSource | undefined = withSettings
  ? { snapshot: createSettingsSnapshot(), onOpen: () => undefined, onSearch: () => undefined }
  : undefined;

const noApi: ThreadJumpSearchApi = {};
const toCandidates = (rows: readonly NavigationThreadSummary[]): ThreadSearchCandidate<string>[] =>
  rows.map((row) => ({ thread: row, target: row.id }));

function Fixture() {
  if (params.get("surface") === "picker") {
    return (
      <div style={{ width: 340, padding: 16 }}>
        <ThreadSearchPicker
          toCandidates={toCandidates}
          disabled={false}
          api={noApi}
          threads={threads}
          focusOnOpen
          fieldLabel="Search threads"
          listLabel="Threads"
          onPick={() => undefined}
        />
      </div>
    );
  }
  return (
    <SidebarSearchPopup
      threads={threads}
      projects={[{
        key: `directory:${projectPath}`,
        kind: "directory",
        label: "Greenhouse",
        path: projectPath,
        latestUpdatedAt: now,
        directoryThreadsCollapsed: false,
        settledCollapsed: true,
      }]}
      onJumpToProject={() => undefined}
      onJumpToThread={() => undefined}
      onSearchAllThreads={() => undefined}
      settings={settings}
      onClose={() => undefined}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
