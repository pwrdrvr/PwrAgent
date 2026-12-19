import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useBoundedNavigationWindow } from "../../../lib/useBoundedNavigationWindow";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { IMMEDIATE_LIST_CHOREOGRAPHY_TIMING, LIST_CHOREOGRAPHY_TIMING, setListChoreographyTimingOverride } from "../list-choreography";
import { Sidebar } from "../Sidebar";

afterEach(() => {
  setListChoreographyTimingOverride(IMMEDIATE_LIST_CHOREOGRAPHY_TIMING);
  vi.restoreAllMocks();
});

it.each([
  ["local", "inbox"],
  ["remote", "inbox"],
  ["local", "directories"],
] as const)("shows the first %s project pins without waiting for %s to reorder", async (scope, browseMode) => {
  // Exercise the production pace window. The owner can deliver the lens and
  // the directory index in separate renders, in either kind of window.
  setListChoreographyTimingOverride(undefined);
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const target = scope === "remote" ? { scope, instanceId: "studio" } : undefined;
  const lens = Promise.withResolvers<void>();
  const index = Promise.withResolvers<void>();
  const projects = ["other", "second", "first"].map((label, i) => ({
    key: `directory:/${label}`, kind: "directory" as const, label, path: `/${label}`,
    pinnedRank: i === 0 ? undefined : String(3 - i),
  }));
  const threads = [{
    id: "one", source: "codex" as const, title: "One", titleSource: "explicit" as const,
    linkedDirectories: [], inbox: { inInbox: true },
  }];
  const desktopApi: DesktopApi = {
    getNavigationQueryPage: async (request) => {
      if (request.query.kind === "lens") await lens.promise;
      if (request.query.kind === "directory-index" && !request.query.keys) await index.promise;
      return navigationQueryFixture(request, { directories: projects, threads });
    },
  };
  let navigation!: ReturnType<typeof useBoundedNavigationWindow>;
  function Window() {
    navigation = useBoundedNavigationWindow({
      desktopApi, target, browseMode, enabled: true, visible: true,
      selectedDirectoryKeys: target ? [projects[0]!.key] : undefined,
      attentionView: { id: "window", promoteOnTurnEnd: true },
      expandedByKey: {}, unpinnedExpandedByKey: {},
    });
    return <Sidebar
      backends={[]}
      browseMode={browseMode}
      directories={navigation.directories}
      loading={false}
      pagedNavigation={navigation}
      threads={navigation.resources.get("lens")?.state.page?.entries.map(({ row }) => row) ?? []}
      onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined}
      onSetSubthreadsCollapsed={async () => undefined}
      onSetDirectoryThreadsCollapsed={async () => undefined}
      onProjectIndexHiddenChange={() => undefined}
      onProjectIndexWidthChange={() => undefined}
    />;
  }
  const view = render(<Window />);
  const pinned = () => Array.from(view.container.querySelectorAll<HTMLElement>('[data-project-pinned="true"]'),
    (row) => row.dataset.projectRow);
  try {
    const { paceMs } = LIST_CHOREOGRAPHY_TIMING;
    if (browseMode === "inbox") {
      // The empty query slots and then the thread rows can each consume
      // a pace window before the index arrives.
      now += paceMs + 1;
      await act(async () => lens.resolve());
      expect(navigation.resources.get("lens")?.state.page).toBeDefined();
      if (target) expect(navigation.directories).toHaveLength(1);
    }
    now += 10;
    await act(async () => index.resolve());
    expect(navigation.directories).toHaveLength(3);
    const firstOrder = pinned();
    const rows = browseMode === "directories" ? "directory" : "thread";
    const row = view.container.querySelector(`[data-hover-stable-row="${rows}"]`)!;
    fireEvent.pointerOver(row);
    now += 2 * paceMs;
    projects[1]!.pinnedRank = "1";
    projects[2]!.pinnedRank = "2";
    await act(async () => navigation.refresh());
    const held = pinned();
    fireEvent.pointerLeave(row);
    const initial = ["directory:/first", "directory:/second"];
    expect({ firstOrder, held, released: pinned() }).toEqual({
      firstOrder: initial, held: initial, released: [...initial].reverse(),
    });
  } finally {
    view.unmount();
  }
});
