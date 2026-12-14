import { createRoot } from "react-dom/client";
import { threadSummaryIdentityKey } from "../src/renderer/src/lib/federated-thread-events";
import "../src/renderer/src/styles/app.css";
import { buildLargeDirectoryFixture } from "../src/renderer/src/features/navigation/__tests__/fixtures/directory-performance";
import { FixtureDirectoriesList } from "../src/renderer/src/test/navigation-presentation-fixture";
import { SEAM_CASES, type SeamCase } from "./sidebar-section-seams-cases";

// Projects start collapsed; the spec opens each one by its header.

const NOW = Date.now();
// Ranks below -2^39 are kept at top (`KEEP_AT_TOP_RANK_BOUNDARY`).
const KEPT_RANK_BASE = -(2 ** 40);
const noopAsync = async () => undefined;

function SeamCaseLane({ name }: { name: SeamCase }) {
  const spec = SEAM_CASES[name];
  const { directories, threads } = buildLargeDirectoryFixture({
    pinnedThreadsPerDirectory: spec.pins,
    unpinnedThreadsPerDirectory: spec.unpinned + spec.settled + spec.snoozed,
    directoryThreadsCollapsed: spec.folded,
  });
  threads.slice(0, spec.kept).forEach((thread, index) => { thread.pinnedRank = String(KEPT_RANK_BASE + index); });
  const tail = threads.slice(threads.length - spec.settled - spec.snoozed);
  tail.slice(0, spec.settled).forEach((thread) => { thread.settledAt = 1_000; });
  tail.slice(spec.settled).forEach((thread) => { thread.snoozedUntil = NOW + 3_600_000; });
  const selected = spec.selected === "unpinned" ? threads[spec.pins] : undefined;
  return (
    <div className="sidebar" data-seam-case={name} style={{ width: 340 }}>
      <div className="sidebar__scroll-region">
        <FixtureDirectoriesList
          directories={directories.map((directory) => ({ ...directory, settledCollapsed: !spec.settledOpen }))}
          threads={threads}
          selectedItemKey={selected ? threadSummaryIdentityKey(selected) : undefined}
          onOpenLaunchpad={noopAsync}
          onOpenThreadContextMenu={() => undefined}
          onReorderThreadPins={noopAsync}
          onSelectThread={() => undefined}
          onSetDirectoryThreadsCollapsed={noopAsync}
          onSetDirectorySettledCollapsed={noopAsync}
          onSetDirectorySnoozedCollapsed={noopAsync}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
    {(Object.keys(SEAM_CASES) as SeamCase[]).map((name) => <SeamCaseLane key={name} name={name} />)}
  </div>,
);
