import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, useState } from "react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_FORGE_AUTOMATION } from "@pwragent/shared/project-forge-automation";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../../lib/navigation-loaded-rows";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { ProjectIndex, type ProjectIndexEntry } from "../ProjectIndex";
import {
  clampProjectIndexWidth,
  jumpScrollPlan,
  jumpTailIsOffscreen,
  projectTypeaheadIndex,
  spyProjects,
} from "../project-index";
import { resolveDirectoryDrop } from "../directory-pin-drop";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";

/**
 * The sidebar's project index (PwrAgent Claude Design: "Sidebar Project
 * Index UX Review"), a port of PwrGit's repo index.
 */

describe("project index rules", () => {
  it("names the project at the top of the list current, not the one with the most rows on screen", () => {
    // meridian's section is mostly scrolled away; northwind fills the list.
    const blocks = [
      { key: "atlas", top: -400, bottom: -20 },
      { key: "meridian", top: -300, bottom: 40 },
      { key: "northwind", top: 40, bottom: 600 },
      { key: "orchard", top: 600, bottom: 700 },
    ];
    const spy = spyProjects(blocks.length, (index) => blocks[index]!, 560);
    expect(spy).toEqual({ current: "meridian", inView: ["meridian", "northwind"] });
  });

  it("has no current project when nothing is listed", () => {
    expect(spyProjects(0, () => { throw new Error("No blocks to read"); }, 560))
      .toEqual({ current: null, inView: [] });
  });

  it("cycles typeahead through names sharing a first letter, and extends a typed prefix", () => {
    const names = ["atlas-api", "atlas-web", "harbor", "meridian"];
    expect(projectTypeaheadIndex(names, 0, "a")).toBe(1);
    expect(projectTypeaheadIndex(names, 1, "a")).toBe(0);
    expect(projectTypeaheadIndex(names, 0, "atlas-w")).toBe(1);
    expect(projectTypeaheadIndex(names, 0, "z")).toBe(-1);
  });

  it("keeps a dragged width inside the column's bounds, in whole pixels", () => {
    expect(clampProjectIndexWidth(40, 76, 160)).toBe(76);
    expect(clampProjectIndexWidth(240, 76, 160)).toBe(160);
    expect(clampProjectIndexWidth(101.4, 76, 160)).toBe(101);
    // A sidebar too narrow for the column still answers its floor.
    expect(clampProjectIndexWidth(90, 76, 20)).toBe(76);
  });

  it("scrolls a jump's project to the top, growing the tail by what the list is short", () => {
    // Room to spare: no tail.
    expect(jumpScrollPlan({
      scrollTop: 100, blockTop: 300, scrollHeight: 2000, clientHeight: 500, tailHeight: 0,
    })).toEqual({ scrollTop: 400, tailHeight: 0 });
    // The last project: the list can scroll to 1500, the project starts at 1700.
    expect(jumpScrollPlan({
      scrollTop: 1200, blockTop: 500, scrollHeight: 2000, clientHeight: 500, tailHeight: 0,
    })).toEqual({ scrollTop: 1700, tailHeight: 200 });
    // A tail already drawn grows by the remainder only.
    expect(jumpScrollPlan({
      scrollTop: 1500, blockTop: 300, scrollHeight: 2100, clientHeight: 500, tailHeight: 100,
    })).toEqual({ scrollTop: 1800, tailHeight: 300 });
    // A list shorter than its viewport: the DOM reports the viewport's
    // height, so the tail must also make up the 160px free below the content.
    expect(jumpScrollPlan({
      scrollTop: 0, blockTop: 26, scrollHeight: 560, clientHeight: 560, tailHeight: 0, contentHeight: 400,
    })).toEqual({ scrollTop: 26, tailHeight: 186 });
    // Already at the top of a short list: nothing to grow.
    expect(jumpScrollPlan({
      scrollTop: 0, blockTop: 0, scrollHeight: 560, clientHeight: 560, tailHeight: 0, contentHeight: 400,
    })).toEqual({ scrollTop: 0, tailHeight: 0 });
  });

  it("drops the tail only once none of it is on screen", () => {
    expect(jumpTailIsOffscreen(600, 560)).toBe(true);
    expect(jumpTailIsOffscreen(560, 560)).toBe(true);
    expect(jumpTailIsOffscreen(400, 560)).toBe(false);
  });
});

const entries: ProjectIndexEntry[] = [
  { key: "dir:atlas-api", label: "atlas-api", containsSelection: false, active: false, review: false },
  { key: "dir:atlas-web", label: "atlas-web", containsSelection: true, active: true, review: false },
  { key: "dir:harbor", label: "harbor", containsSelection: false, active: false, review: true },
];

function renderIndex(overrides: Partial<Parameters<typeof ProjectIndex>[0]> = {}) {
  const onJump = vi.fn();
  const onWidthChange = vi.fn();
  render(
    <ProjectIndex
      projects={entries}
      scrollRegionRef={createRef()}
      scrollRegionId="lanes"
      spy={false}
      width={null}
      onJump={onJump}
      onWidthChange={onWidthChange}
      {...overrides}
    />,
  );
  return { onJump, onWidthChange };
}

describe("ProjectIndex", () => {
  it("lists every project as a button that jumps to it", () => {
    const { onJump } = renderIndex();
    const nav = screen.getByRole("navigation", { name: "Project index" });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual(["atlas-api", "atlas-web", "harbor"]);
    for (const button of buttons) {
      expect(button).toHaveAttribute("aria-controls", "lanes");
    }
    fireEvent.click(buttons[2]!);
    expect(onJump).toHaveBeenCalledWith("dir:harbor");
  });

  it("tints only the selection's project, and marks running and unread projects", () => {
    renderIndex();
    expect(screen.getByRole("button", { name: "Jump to atlas-web, turn running" })).toHaveClass("is-selected");
    expect(screen.getByRole("button", { name: "Jump to harbor, unread" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Jump to atlas-api" })).not.toHaveClass("is-selected");
  });

  it("stacks the local scanner above the grey peer scanner, and draws only the one that applies", () => {
    renderIndex({
      projects: [
        { key: "dir:both", label: "both", containsSelection: false, active: true, activeRemote: true, review: false },
        { key: "dir:peer", label: "peer", containsSelection: false, active: false, activeRemote: true, review: true },
        { key: "dir:here", label: "here", containsSelection: false, active: true, review: false },
      ],
    });
    const marks = (name: string) => {
      const mark = screen.getByRole("button", { name }).querySelector(".project-index__mark")!;
      return Array.from(mark.querySelectorAll(".thinking-scanner")).map((scanner) =>
        scanner.closest(".project-index__mark-remote") ? "remote" : "local");
    };
    expect(marks("Jump to both, turns running here and on another instance")).toEqual(["local", "remote"]);
    // A peer's turn outranks the unread cookie, as a local turn does.
    expect(marks("Jump to peer, turn running on another instance")).toEqual(["remote"]);
    expect(marks("Jump to here, turn running")).toEqual(["local"]);
  });

  it("is one Tab stop, walked with the arrows, Home/End, and typeahead", () => {
    renderIndex();
    const [api, web, harbor] = within(
      screen.getByRole("navigation", { name: "Project index" }),
    ).getAllByRole("button");
    // With no scroll position to follow, the stop is the selection's project.
    expect(web).toHaveAttribute("tabindex", "0");
    expect(api).toHaveAttribute("tabindex", "-1");
    act(() => web!.focus());
    fireEvent.keyDown(web!, { key: "ArrowDown" });
    expect(harbor).toHaveFocus();
    fireEvent.keyDown(harbor!, { key: "Home" });
    expect(api).toHaveFocus();
    fireEvent.keyDown(api!, { key: "End" });
    expect(harbor).toHaveFocus();
    fireEvent.keyDown(harbor!, { key: "a" });
    expect(api).toHaveFocus();
    expect(api).toHaveAttribute("tabindex", "0");
  });

  it("draws a dragged width and returns to the natural width on double-click", () => {
    const { onWidthChange } = renderIndex({ width: 120 });
    expect(screen.getByRole("navigation", { name: "Project index" })).toHaveStyle({ width: "120px" });
    const grip = screen.getByRole("separator", { name: "Resize project index" });
    fireEvent.doubleClick(grip);
    expect(onWidthChange).toHaveBeenCalledWith(null);
  });

  it("saves nothing for a double-click at the natural width", () => {
    const { onWidthChange } = renderIndex();
    fireEvent.doubleClick(screen.getByRole("separator", { name: "Resize project index" }));
    expect(onWidthChange).not.toHaveBeenCalled();
  });

  it("saves a drag once, on release, and never for a press that did not move", () => {
    const { onWidthChange } = renderIndex();
    const grip = screen.getByRole("separator", { name: "Resize project index" });
    fireEvent.pointerDown(grip, { button: 0, clientX: 100 });
    fireEvent.pointerUp(window);
    expect(onWidthChange).not.toHaveBeenCalled();

    fireEvent.pointerDown(grip, { button: 0, clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 130 });
    fireEvent.pointerMove(window, { clientX: 150 });
    expect(onWidthChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(window);
    expect(onWidthChange).toHaveBeenCalledTimes(1);
  });

  it("steps the width with the arrow keys and saves once, on release", () => {
    const { onWidthChange } = renderIndex({ width: 120 });
    const grip = screen.getByRole("separator", { name: "Resize project index" });
    // A held key repeats; each repeat moves the column, none saves.
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    fireEvent.keyDown(grip, { key: "ArrowRight", repeat: true });
    fireEvent.keyDown(grip, { key: "ArrowRight", repeat: true });
    expect(onWidthChange).not.toHaveBeenCalled();
    fireEvent.keyUp(grip, { key: "ArrowRight" });
    expect(onWidthChange).toHaveBeenCalledTimes(1);
    // Focus leaving mid-run saves too.
    fireEvent.keyDown(grip, { key: "ArrowLeft" });
    fireEvent.blur(grip);
    expect(onWidthChange).toHaveBeenCalledTimes(2);
  });
});

const backends: BackendSummary[] = [
  {
    kind: "codex",
    label: "Codex app server",
    available: true,
    methods: ["thread/start"],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      archiveThread: true,
      restoreThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
    },
  } as BackendSummary,
];

function thread(id: string, label: string): NavigationThreadSummary {
  return {
    id,
    title: `Thread in ${label}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    updatedAt: 1_700_000_000_000,
    inbox: { inInbox: true, reason: "new-thread" },
    linkedDirectories: [
      { id: `dir-${label}`, label, path: `/fixture/${label}`, kind: "local" },
    ],
  } as NavigationThreadSummary;
}

function directory(label: string, threadId: string): NavigationDirectorySummary {
  return {
    key: `directory:/fixture/${label}`,
    kind: "directory",
    label,
    path: `/fixture/${label}`,
    threadKeys: [`codex:${threadId}`],
  } as NavigationDirectorySummary;
}

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const threads = [thread("t-quill", "quill"), thread("t-relay", "relay")];
  const onBrowseModeChange = vi.fn();
  const onProjectIndexHiddenChange = vi.fn();
  const element = (more: Partial<Parameters<typeof Sidebar>[0]> = {}) => (
    <Sidebar
      backends={backends}
      browseMode="inbox"
      directories={[directory("quill", "t-quill"), directory("relay", "t-relay")]}
      inboxThreads={threads}
      loading={false}
      creatingThread={undefined}
      threads={threads}
      onBrowseModeChange={onBrowseModeChange}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined}
      projectIndexHidden={false}
      onProjectIndexHiddenChange={onProjectIndexHiddenChange}
      projectIndexWidth={null}
      onProjectIndexWidthChange={() => undefined}
      {...overrides}
      {...more}
    />
  );
  const view = render(element());
  const rerenderWith = (more: Partial<Parameters<typeof Sidebar>[0]>): void => {
    view.rerender(element(more));
  };
  return { ...view, rerenderWith, onBrowseModeChange, onProjectIndexHiddenChange };
}

describe("Sidebar project index", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stays out of a sidebar whose owner offers no preference", () => {
    renderSidebar({
      onProjectIndexHiddenChange: undefined,
      onProjectIndexWidthChange: undefined,
    });
    expect(screen.queryByRole("navigation", { name: "Project index" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sidebar view" })).not.toBeInTheDocument();
  });

  it("marks a project whose only running turn is on a peer with the grey scanner", () => {
    const peerTurn: NavigationThreadSummary = {
      ...thread("t-quill", "quill"),
      threadStatus: "active",
      federation: {
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "peer-instance" },
          threadId: "t-quill",
        },
        instanceLabel: "Peer",
      },
    } as NavigationThreadSummary;
    const localTurn = { ...thread("t-relay", "relay"), threadStatus: "active" } as NavigationThreadSummary;
    const threads = [peerTurn, localTurn];
    renderSidebar({
      threads,
      inboxThreads: threads,
      directories: [
        {
          ...directory("quill", "t-quill"),
          threadKeys: [threadSummaryIdentityKey(peerTurn)],
        } as NavigationDirectorySummary,
        directory("relay", "t-relay"),
      ],
    });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    const quill = within(nav).getByRole("button", { name: "Jump to quill, turn running on another instance" });
    expect(quill.querySelectorAll(".thinking-scanner")).toHaveLength(1);
    expect(quill.querySelector(".project-index__mark-remote .thinking-scanner")).not.toBeNull();
    const relay = within(nav).getByRole("button", { name: "Jump to relay, turn running" });
    expect(relay.querySelector(".project-index__mark-remote")).toBeNull();
  });

  it("opens Directories from a flat lens without changing the selection", () => {
    const onSelectThread = vi.fn();
    const { onBrowseModeChange } = renderSidebar({ onSelectThread });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    fireEvent.click(within(nav).getByRole("button", { name: /^Jump to relay/ }));
    expect(onBrowseModeChange).toHaveBeenCalledWith("directories");
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it("lands a jump to the last project at the top, growing a tail that scrolls away", async () => {
    renderSidebar({ browseMode: "directories" });
    const list = document.querySelector<HTMLElement>(".directory-list")!;
    const tail = list.querySelector<HTMLElement>(".directory-list__jump-tail")!;
    const relay = list.querySelector<HTMLElement>('section.directory-row[data-directory-key="directory:/fixture/relay"]')!;
    // jsdom has no layout: a 500px list that can scroll to 1500, with relay
    // starting 1700px down, where the list cannot reach.
    let scrollTop = 0;
    Object.defineProperty(list, "scrollTop", { get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
    Object.defineProperty(list, "scrollHeight", { get: () => 2000 + (parseFloat(tail.style.height) || 0) });
    Object.defineProperty(list, "clientHeight", { get: () => 500 });
    Object.defineProperty(tail, "offsetHeight", { get: () => parseFloat(tail.style.height) || 0 });
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => rect(0, 500));
    vi.spyOn(relay, "getBoundingClientRect").mockImplementation(() => rect(1700 - scrollTop, 300));
    vi.spyOn(tail, "getBoundingClientRect").mockImplementation(() => rect(2000 - scrollTop, parseFloat(tail.style.height) || 0));

    const index = screen.getByRole("navigation", { name: "Project index" });
    const relayButton = within(index).getByRole("button", { name: /^Jump to relay/ });
    fireEvent.click(relayButton);
    await act(async () => {
      for (let frame = 0; frame < 3; frame += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    });
    expect(scrollTop).toBe(1700);
    expect(tail.style.height).toBe("200px");

    // Scrolling back up until the tail is off screen drops it.
    scrollTop = 1600;
    fireEvent.scroll(list);
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expect(tail.style.height).toBe("200px");
    await waitFor(() => expect(relayButton).toHaveAttribute("aria-current", "location"));
    scrollTop = 1400;
    fireEvent.scroll(list);
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expect(tail.style.height).toBe("");
    expect(scrollTop).toBe(1400);
  });

  // The selected thread's dock at the top moves every stuck header down by
  // its reserve. A jump that landed the project at the list's own edge left
  // its header sliding down over the project's first card.
  it("lands a jump under the selected thread's dock, and follows the dock until the operator scrolls", async () => {
    const { rerenderWith } = renderSidebar({ browseMode: "directories" });
    const region = document.querySelector<HTMLElement>(".sidebar__scroll-region")!;
    const list = document.querySelector<HTMLElement>(".directory-list")!;
    const tail = list.querySelector<HTMLElement>(".directory-list__jump-tail")!;
    const relay = list.querySelector<HTMLElement>('section.directory-row[data-directory-key="directory:/fixture/relay"]')!;
    // A 500px list that can scroll to 1500, with relay starting 1200px down.
    let scrollTop = 0;
    Object.defineProperty(list, "scrollTop", { get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
    Object.defineProperty(list, "scrollHeight", { get: () => 2000 + (parseFloat(tail.style.height) || 0) });
    Object.defineProperty(list, "clientHeight", { get: () => 500 });
    Object.defineProperty(tail, "offsetHeight", { get: () => parseFloat(tail.style.height) || 0 });
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) });
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => rect(0, 500));
    vi.spyOn(relay, "getBoundingClientRect").mockImplementation(() => rect(1200 - scrollTop, 300));
    const dockTop = (reserve: number | undefined): void => {
      // As SelectedThreadDock publishes it.
      if (reserve === undefined) {
        region.classList.remove("has-selected-thread-dock-top");
      } else {
        region.style.setProperty("--selected-thread-dock-reserve", `${reserve}px`);
        region.classList.add("has-selected-thread-dock-top");
      }
      region.dispatchEvent(new Event("selected-thread-dock-reserve-change"));
    };
    const jumpToRelay = async (): Promise<void> => {
      const index = screen.getByRole("navigation", { name: "Project index" });
      fireEvent.click(within(index).getByRole("button", { name: /^Jump to relay/ }));
      await act(async () => {
        for (let frame = 0; frame < 3; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      });
    };

    // The dock is up before the jump: the project lands under it.
    dockTop(58);
    await jumpToRelay();
    expect(scrollTop).toBe(1200 - 58);

    // Its card settles taller: the project follows it down.
    dockTop(64);
    expect(scrollTop).toBe(1200 - 64);
    // The open row came back into view and the dock left: flush once.
    dockTop(undefined);
    expect(scrollTop).toBe(1200);
    // The dock came back: under it again.
    dockTop(64);
    expect(scrollTop).toBe(1200 - 64);
    // It left again. Landing flush brought it back last time, so the
    // project stays where its header rests in its own place.
    dockTop(undefined);
    expect(scrollTop).toBe(1200 - 64);
    // Back, its card shorter: a dock that stays never spends that one move.
    dockTop(64);
    dockTop(58);
    expect(scrollTop).toBe(1200 - 58);

    // The operator scrolls: the list is theirs, whatever the dock does.
    fireEvent.wheel(list);
    dockTop(64);
    expect(scrollTop).toBe(1200 - 58);

    // A new jump with no dock lands flush; the dock arriving then (the jump
    // scrolled the open row away) moves the project down under it.
    dockTop(undefined);
    scrollTop = 0;
    await jumpToRelay();
    expect(scrollTop).toBe(1200);
    dockTop(58);
    expect(scrollTop).toBe(1200 - 58);
    // Something else scrolled the list: a reveal, a scrollbar drag.
    scrollTop = 900;
    dockTop(64);
    expect(scrollTop).toBe(900);

    // A thread opened after the jump, from outside the list: the dock
    // leaving for it does not move the list under the row just opened.
    dockTop(undefined);
    scrollTop = 0;
    await jumpToRelay();
    dockTop(58);
    expect(scrollTop).toBe(1200 - 58);
    rerenderWith({ selectedItemKey: "codex:t-relay" });
    dockTop(undefined);
    expect(scrollTop).toBe(1200 - 58);
  });

  it("hides and shows from the view menu beside the lens switch", () => {
    const { onProjectIndexHiddenChange, rerender } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    const item = screen.getByRole("menuitemcheckbox", { name: /Project index/ });
    expect(item).toHaveAttribute("aria-checked", "true");
    fireEvent.click(item);
    expect(onProjectIndexHiddenChange).toHaveBeenCalledWith(true);

    const threads = [thread("t-quill", "quill"), thread("t-relay", "relay")];
    rerender(
      <Sidebar
        backends={backends}
        browseMode="inbox"
        directories={[directory("quill", "t-quill"), directory("relay", "t-relay")]}
        inboxThreads={threads}
        loading={false}
        creatingThread={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={async () => undefined}
        onSelectThread={() => undefined}
        projectIndexHidden
        onProjectIndexHiddenChange={onProjectIndexHiddenChange}
        projectIndexWidth={null}
        onProjectIndexWidthChange={() => undefined}
      />,
    );
    expect(screen.queryByRole("navigation", { name: "Project index" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: /Project index/ })).toHaveAttribute("aria-checked", "false");
  });

  it("says why the index is missing when the sidebar is too narrow for it", () => {
    renderSidebar();
    // The container query hides the column below a 356px sidebar; jsdom has
    // no container queries, so hide it the way that rule does.
    const pane = screen.getByRole("navigation", { name: "Project index" }).parentElement!;
    pane.style.display = "none";
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    expect(screen.getByRole("menuitemcheckbox", { name: /Project index/ })).toHaveTextContent("Widen the sidebar to show it");
  });

  it("steps aside for a single project, keeping the menu item", () => {
    const threads = [thread("t-quill", "quill")];
    renderSidebar({
      directories: [directory("quill", "t-quill")],
      inboxThreads: threads,
      threads,
    });
    expect(screen.queryByRole("navigation", { name: "Project index" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    expect(screen.getByRole("menuitemcheckbox", { name: /Project index/ })).toHaveTextContent("Shown with two or more projects");
  });

  it("says why at once when turning the index on leaves it undrawn", async () => {
    const threads = [thread("t-quill", "quill")];
    function Host() {
      const [hidden, setHidden] = useState(true);
      return (
        <Sidebar
          backends={backends}
          browseMode="inbox"
          directories={[directory("quill", "t-quill")]}
          inboxThreads={threads}
          loading={false}
          creatingThread={undefined}
          threads={threads}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
          projectIndexHidden={hidden}
          onProjectIndexHiddenChange={setHidden}
          projectIndexWidth={null}
          onProjectIndexWidthChange={() => undefined}
        />
      );
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    const item = screen.getByRole("menuitemcheckbox", { name: /Project index/ });
    expect(item).toHaveAttribute("aria-checked", "false");
    fireEvent.click(item);
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expect(item).toHaveAttribute("aria-checked", "true");
    expect(item).toHaveTextContent("Shown with two or more projects");
  });
});

describe("Sidebar view menu", () => {
  it("offers the three row styles and applies one without closing", () => {
    const onDensityChange = vi.fn();
    renderSidebar({ density: "mission-control", onDensityChange });
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((radio) => radio.querySelector(".sidebar-view-menu__title")?.textContent))
      .toEqual(["Mission control", "Compact", "Minimal"]);
    expect(radios.map((radio) => radio.getAttribute("aria-checked")))
      .toEqual(["true", "false", "false"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Minimal/ }));
    expect(onDensityChange).toHaveBeenCalledWith("minimal");
    expect(screen.getByRole("menu", { name: "Sidebar view" })).toBeInTheDocument();
  });

  it("is still offered without a project index", () => {
    renderSidebar({
      density: "compact",
      onDensityChange: () => undefined,
      onProjectIndexHiddenChange: undefined,
      onProjectIndexWidthChange: undefined,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sidebar view" }));
    expect(screen.getByRole("menuitemradio", { name: /Compact/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("menuitemcheckbox", { name: /Project index/ })).not.toBeInTheDocument();
  });
});

describe("Project index Forge Automation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks a project whose forge activity is paused, in its name too", () => {
    renderIndex({
      projects: entries.map((entry) => entry.key === "dir:harbor"
        ? { ...entry, forgeActivityPaused: true } : entry),
    });
    const harbor = screen.getByRole("button", { name: "Jump to harbor, unread, forge activity paused" });
    const glyph = harbor.querySelector(".project-index__paused");
    expect(glyph).toHaveAttribute("aria-hidden", "true");
    expect(glyph).toHaveAttribute("data-tooltip", "Forge activity paused");
    expect(screen.getByRole("button", { name: "Jump to atlas-api" }).querySelector(".project-index__paused")).toBeNull();
  });

  it("asks for the project's menu on a right-click, at the pointer", () => {
    const onOpenContextMenu = vi.fn();
    renderIndex({ onOpenContextMenu });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Jump to harbor, unread" }), {
      clientX: 40,
      clientY: 120,
    });
    expect(onOpenContextMenu).toHaveBeenCalledWith("dir:harbor", expect.objectContaining({ x: 40, y: 120 }));
  });

  it("opens the project header's menu, Forge Automation included, from the index", async () => {
    const onSetProjectForgeAutomation = vi.fn(async () => undefined);
    renderSidebar({ onSetProjectForgeAutomation });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    fireEvent.contextMenu(within(nav).getByRole("button", { name: /^Jump to relay/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemcheckbox", { name: "Pause Forge Activity" }))
      .toHaveAttribute("aria-checked", "false");
    expect(within(menu).getByRole("menuitem", { name: "Forge Automation…" })).toBeInTheDocument();
  });

  it("draws the pause glyph for a paused project", () => {
    const paused = {
      ...directory("relay", "t-relay"),
      forgeAutomation: { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000 },
    };
    renderSidebar({ directories: [directory("quill", "t-quill"), paused] });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    expect(within(nav).getByRole("button", { name: /^Jump to relay.*, forge activity paused$/ })).toBeInTheDocument();
  });
});

describe("project index reorder rules", () => {
  // Three pins, the 9px hairline, then the rest in name order.
  const items = [
    { key: "meridian", top: 0, bottom: 20, pinned: true },
    { key: "quill", top: 20, bottom: 40, pinned: true },
    { key: "lighthouse", top: 40, bottom: 60, pinned: true },
    { key: "harbor", top: 69, bottom: 89, pinned: false },
    { key: "tern", top: 89, bottom: 109, pinned: false },
  ];
  const seam = { top: 60, bottom: 69 };
  const pin = { key: "lighthouse", pinned: true };
  const loose = { key: "harbor", pinned: false };

  it("puts the line on the nearer edge of the pin under the pointer", () => {
    expect(resolveDirectoryDrop({ y: 24, source: pin, items, seam })).toEqual({
      kind: "line",
      anchorKey: "quill",
      position: "before",
      drop: { kind: "move", anchorKey: "quill", placement: "before" },
    });
  });

  it("offers no move on a held pin's own edges", () => {
    expect(resolveDirectoryDrop({ y: 35, source: pin, items, seam })).toBeUndefined();
    expect(resolveDirectoryDrop({ y: 58, source: pin, items, seam })).toBeUndefined();
  });

  it("unpins a held pin anywhere at or below the hairline", () => {
    for (const y of [62, 100]) {
      expect(resolveDirectoryDrop({ y, source: pin, items, seam })).toEqual({
        kind: "seam", drop: { kind: "unpin" }, label: "Unpin",
      });
    }
  });

  it("pins an unpinned name dropped among the pins, or over the hairline at the end", () => {
    expect(resolveDirectoryDrop({ y: 5, source: loose, items, seam })).toEqual({
      kind: "line",
      anchorKey: "meridian",
      position: "before",
      drop: { kind: "move", anchorKey: "meridian", placement: "before" },
      label: "Pin",
    });
    expect(resolveDirectoryDrop({ y: 64, source: loose, items, seam })).toEqual({
      kind: "line",
      anchorKey: "lighthouse",
      position: "after",
      drop: { kind: "move", anchorKey: "lighthouse", placement: "after" },
      label: "Pin",
    });
  });

  it("has nothing for an unpinned name held among the unpinned, which keep name order", () => {
    expect(resolveDirectoryDrop({ y: 95, source: { key: "tern", pinned: false }, items, seam })).toBeUndefined();
  });

  it("pins only inside the ghost slot's own box while nothing is pinned", () => {
    const unpinned = items.map((item) => ({ ...item, pinned: false }));
    const pinSlot = { top: 0, bottom: 26 };
    expect(resolveDirectoryDrop({ y: 12, source: loose, items: unpinned, pinSlot })).toEqual({
      kind: "slot", drop: { kind: "pin" }, label: "Pin",
    });
    expect(resolveDirectoryDrop({ y: 40, source: loose, items: unpinned, pinSlot })).toBeUndefined();
    expect(resolveDirectoryDrop({ y: 40, source: loose, items: unpinned })).toBeUndefined();
  });
});

describe("ProjectIndex drag", () => {
  const POINTER = 7;
  const reorderEntries: ProjectIndexEntry[] = [
    { key: "dir:meridian", label: "meridian", containsSelection: false, active: false, review: false, pinned: true, movable: true },
    { key: "dir:quill", label: "quill", containsSelection: false, active: false, review: false, pinned: true, movable: true },
    { key: "dir:harbor", label: "harbor", containsSelection: false, active: false, review: false, movable: true },
    { key: "dir:tern", label: "tern", containsSelection: false, active: false, review: false, movable: true },
  ];

  function rect(element: Element, top: number, height: number): void {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
      top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}),
    });
  }

  /** jsdom has no layout: 20px names, the 9px hairline after the pins. */
  function layout(): void {
    rect(screen.getByRole("navigation", { name: "Project index" }), 0, 400);
    let top = 0;
    for (const row of document.querySelectorAll(".project-index__list > li")) {
      const height = row.classList.contains("project-index__seam") ? 9 : 20;
      rect(row, top, height);
      top += height;
    }
  }

  function renderDraggable(projects: ProjectIndexEntry[] = reorderEntries) {
    const onDropProject = vi.fn();
    const onMoveProject = vi.fn();
    const onJump = vi.fn();
    const ui = (list: ProjectIndexEntry[]): ReactElement => (
      <ProjectIndex
        projects={list}
        scrollRegionRef={createRef()}
        scrollRegionId="lanes"
        spy={false}
        width={null}
        onJump={onJump}
        onWidthChange={() => undefined}
        onDropProject={onDropProject}
        onMoveProject={onMoveProject}
      />
    );
    const view = render(ui(projects));
    layout();
    const rerender = (list: ProjectIndexEntry[]): void => {
      view.rerender(ui(list));
      layout();
    };
    return { onDropProject, onMoveProject, onJump, rerender };
  }

  function name(label: string): HTMLElement {
    return screen.getByRole("button", { name: `Jump to ${label}` });
  }
  const press = (element: Element, y: number) =>
    fireEvent.pointerDown(element, { button: 0, clientX: 20, clientY: y, pointerId: POINTER });
  const move = (y: number) =>
    fireEvent.pointerMove(window, { buttons: 1, clientX: 20, clientY: y, pointerId: POINTER });
  const release = (y: number) =>
    fireEvent.pointerUp(window, { button: 0, clientX: 20, clientY: y, pointerId: POINTER });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("draws a hairline after the last pin", () => {
    renderDraggable();
    const seam = document.querySelector(".project-index__seam");
    expect(seam).toHaveAttribute("aria-hidden", "true");
    expect(seam?.previousElementSibling).toContainElement(name("quill"));
    expect(seam?.nextElementSibling).toContainElement(name("harbor"));
  });

  it("draws the hairline after the last name when every project is pinned, so a pin can still leave", async () => {
    const { onDropProject } = renderDraggable(reorderEntries.map((entry) => ({ ...entry, pinned: true })));
    const seam = document.querySelector(".project-index__seam")!;
    expect(seam.previousElementSibling).toContainElement(name("tern"));
    expect(seam.nextElementSibling).toBeNull();
    press(name("quill"), 30);
    move(85);
    await waitFor(() => expect(seam).toHaveClass("is-drop-target"));
    await act(async () => {
      release(85);
    });
    expect(onDropProject).toHaveBeenCalledWith("dir:quill", { kind: "unpin" });
  });

  it("draws no hairline when nothing is pinned", () => {
    renderDraggable(reorderEntries.map((entry) => ({ ...entry, pinned: false })));
    expect(document.querySelector(".project-index__seam")).toBeNull();
  });

  it("moves a held pin to the line, then outlines it once", async () => {
    const { onDropProject, onJump } = renderDraggable();
    press(name("quill"), 30);
    move(20);
    expect(document.querySelector(".project-index__drag-image")).toHaveTextContent("quill");
    expect(name("quill").closest("li")).toHaveClass("is-pointer-dragging");
    move(5);
    await waitFor(() => expect(name("meridian").closest("li")).toHaveClass("is-drop-target-before"));
    await act(async () => {
      release(5);
    });
    expect(onDropProject).toHaveBeenCalledWith("dir:quill", {
      kind: "move", anchorKey: "dir:meridian", placement: "before",
    });
    expect(document.querySelector(".project-index__drag-image")).toBeNull();
    expect(name("quill")).toHaveClass("is-revealed");
    // The release's click is swallowed, so a drop never jumps the list.
    fireEvent.click(name("quill"));
    expect(onJump).not.toHaveBeenCalled();
  });

  it("unpins a held pin over the hairline, and says so on the card", async () => {
    const { onDropProject } = renderDraggable();
    const seam = document.querySelector(".project-index__seam")!;
    press(name("quill"), 30);
    move(45);
    await waitFor(() => expect(seam).toHaveClass("is-drop-target"));
    expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Unpin");
    await act(async () => {
      release(45);
    });
    expect(onDropProject).toHaveBeenCalledWith("dir:quill", { kind: "unpin" });
  });

  it("opens a ghost Pin slot while nothing is pinned, and pins only inside it", async () => {
    const { onDropProject } = renderDraggable(reorderEntries.map((entry) => ({ ...entry, pinned: false })));
    expect(document.querySelector(".project-index__pin-slot")).toBeNull();
    press(name("tern"), 70);
    move(60);
    const slot = document.querySelector(".project-index__pin-slot")!;
    expect(slot).toHaveTextContent("Pin");
    rect(slot, 0, 26);
    move(50);
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(slot).not.toHaveClass("is-drop-target");
    move(10);
    await waitFor(() => expect(slot).toHaveClass("is-drop-target"));
    expect(document.querySelector(".thread-row__drop-label")).toHaveTextContent("Pin");
    await act(async () => {
      release(10);
    });
    expect(onDropProject).toHaveBeenCalledWith("dir:tern", { kind: "pin" });
    expect(document.querySelector(".project-index__pin-slot")).toBeNull();
  });

  it("puts the card back on Escape, with no drop", () => {
    const { onDropProject } = renderDraggable();
    press(name("quill"), 30);
    move(5);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".project-index__drag-image")).toBeNull();
    release(5);
    expect(onDropProject).not.toHaveBeenCalled();
  });

  it("still jumps on a press that does not move", () => {
    const { onJump, onDropProject } = renderDraggable();
    press(name("harbor"), 50);
    release(50);
    fireEvent.click(name("harbor"));
    expect(onJump).toHaveBeenCalledWith("dir:harbor");
    expect(onDropProject).not.toHaveBeenCalled();
  });

  it("moves a focused pin with ⌘⇧↑/↓ and leaves the rest to the arrows", () => {
    const { onMoveProject } = renderDraggable();
    fireEvent.keyDown(name("quill"), { key: "ArrowUp", metaKey: true, shiftKey: true });
    expect(onMoveProject).toHaveBeenCalledWith("dir:quill", "up");
    fireEvent.keyDown(name("harbor"), { key: "ArrowUp", metaKey: true, shiftKey: true });
    expect(onMoveProject).toHaveBeenCalledTimes(1);
  });

  it("keeps focus on a name ⌘⇧↓ moved, once its new place renders", () => {
    const { onMoveProject, rerender } = renderDraggable();
    act(() => name("meridian").focus());
    fireEvent.keyDown(name("meridian"), { key: "ArrowDown", metaKey: true, shiftKey: true });
    expect(onMoveProject).toHaveBeenCalledWith("dir:meridian", "down");
    // Chromium drops focus from the <li> React moves; jsdom does not.
    act(() => name("meridian").blur());
    rerender([reorderEntries[1]!, reorderEntries[0]!, ...reorderEntries.slice(2)]);
    expect(name("meridian")).toHaveFocus();
  });

  it("leaves focus alone once the operator has moved on", () => {
    const { rerender } = renderDraggable();
    act(() => name("meridian").focus());
    fireEvent.keyDown(name("meridian"), { key: "ArrowDown", metaKey: true, shiftKey: true });
    act(() => name("harbor").focus());
    rerender([reorderEntries[1]!, reorderEntries[0]!, ...reorderEntries.slice(2)]);
    expect(name("harbor")).toHaveFocus();
  });

  it("offers no drag without an owner that can reorder", () => {
    render(
      <ProjectIndex
        projects={reorderEntries}
        scrollRegionRef={createRef()}
        scrollRegionId="lanes"
        spy={false}
        width={null}
        onJump={() => undefined}
        onWidthChange={() => undefined}
      />,
    );
    press(name("quill"), 30);
    move(5);
    expect(document.querySelector(".project-index__drag-image")).toBeNull();
    release(5);
  });
});

describe("Sidebar project index reorder", () => {
  it("applies an index drop to the pinned-directory order, as a folder drop does", async () => {
    const onReorderDirectoryPins = vi.fn(async () => undefined);
    const onSetDirectoryPin = vi.fn(async () => undefined);
    renderSidebar({
      directories: [
        { ...directory("quill", "t-quill"), pinnedRank: "1024" },
        { ...directory("relay", "t-relay"), pinnedRank: "2048" },
      ],
      onReorderDirectoryPins,
      onSetDirectoryPin,
    });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    const relay = within(nav).getByRole("button", { name: /^Jump to relay/ });
    const quill = within(nav).getByRole("button", { name: /^Jump to quill/ });
    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 400, height: 400, left: 0, right: 100, width: 100, x: 0, y: 0, toJSON: () => ({}),
    });
    for (const [button, top] of [[quill, 0], [relay, 20]] as const) {
      vi.spyOn(button.closest("li")!, "getBoundingClientRect").mockReturnValue({
        top, bottom: top + 20, height: 20, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}),
      });
    }
    // Both are pinned, so the hairline follows relay.
    vi.spyOn(nav.querySelector(".project-index__seam")!, "getBoundingClientRect").mockReturnValue({
      top: 40, bottom: 49, height: 9, left: 0, right: 100, width: 100, x: 0, y: 40, toJSON: () => ({}),
    });
    fireEvent.pointerDown(relay, { button: 0, clientX: 20, clientY: 30, pointerId: 3 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 20, clientY: 20, pointerId: 3 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 20, clientY: 4, pointerId: 3 });
    await waitFor(() => expect(quill.closest("li")).toHaveClass("is-drop-target-before"));
    await act(async () => {
      fireEvent.pointerUp(window, { button: 0, clientX: 20, clientY: 4, pointerId: 3 });
    });
    expect(onReorderDirectoryPins).toHaveBeenCalledWith(
      ["directory:/fixture/relay", "directory:/fixture/quill"],
      { key: "directory:/fixture/relay", anchorKey: "directory:/fixture/quill", placement: "before" },
    );
    expect(onSetDirectoryPin).not.toHaveBeenCalled();
  });
});

describe("ProjectIndex new thread", () => {
  const launchEntries: ProjectIndexEntry[] = [
    { key: "dir:atlas-api", label: "atlas-api", containsSelection: false, active: false, review: false, launch: "local" },
    { key: "dir:atlas-web", label: "atlas-web", containsSelection: true, active: false, review: false, launch: "local", launchpadDraft: true },
    { key: "dir:harbor", label: "harbor", containsSelection: false, active: false, review: false, launch: "remote" },
    { key: "dir:notes", label: "notes", containsSelection: false, active: false, review: false },
  ];

  it("gives a name the header's + and machine chevron, which start a thread instead of jumping", () => {
    const onNewThread = vi.fn();
    const onOpenMachineMenu = vi.fn();
    const { onJump } = renderIndex({ projects: launchEntries, onNewThread, onOpenMachineMenu });
    fireEvent.click(screen.getByRole("button", { name: "Start a thread in atlas-api" }));
    expect(onNewThread).toHaveBeenCalledWith("dir:atlas-api");
    const chevron = screen.getByRole("button", { name: "Pick a machine for a thread in atlas-api" });
    expect(chevron).toHaveAttribute("aria-haspopup", "menu");
    expect(chevron.parentElement).toHaveClass("project-index__launch--split");
    fireEvent.click(chevron);
    expect(onOpenMachineMenu).toHaveBeenCalledWith("dir:atlas-api", chevron);
    expect(onJump).not.toHaveBeenCalled();
    // An unsent launchpad draft tints the +, as on the header.
    expect(screen.getByRole("button", { name: "Start a thread in atlas-web" })).toHaveClass("has-draft");
  });

  it("makes a peer-only project's one + the machine menu, and gives no + where the header has none", () => {
    const onOpenMachineMenu = vi.fn();
    renderIndex({ projects: launchEntries, onNewThread: vi.fn(), onOpenMachineMenu, machineMenuKey: "dir:harbor" });
    const harbor = screen.getByRole("button", { name: "Pick a machine for a thread in harbor" });
    expect(harbor).toHaveClass("project-index__launch-button");
    expect(harbor.parentElement).not.toHaveClass("project-index__launch--split");
    expect(harbor).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: "Start a thread in harbor" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /thread in notes$/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pick a machine for a thread in atlas-api" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("drops the chevron, and a peer-only project's +, with no machine to offer", () => {
    renderIndex({ projects: launchEntries, onNewThread: vi.fn() });
    const plus = screen.getByRole("button", { name: "Start a thread in atlas-api" });
    expect(plus.parentElement).not.toHaveClass("project-index__launch--split");
    expect(screen.queryByRole("button", { name: /^Pick a machine/ })).not.toBeInTheDocument();
  });

  it("keeps the names one Tab stop, and reaches a name's + and chevron with the arrows", () => {
    renderIndex({ projects: launchEntries, onNewThread: vi.fn(), onOpenMachineMenu: vi.fn() });
    const api = screen.getByRole("button", { name: "Jump to atlas-api" });
    const plus = screen.getByRole("button", { name: "Start a thread in atlas-api" });
    const chevron = screen.getByRole("button", { name: "Pick a machine for a thread in atlas-api" });
    expect(plus).toHaveAttribute("tabindex", "-1");
    expect(chevron).toHaveAttribute("tabindex", "-1");
    act(() => api.focus());
    fireEvent.keyDown(api, { key: "ArrowRight" });
    expect(plus).toHaveFocus();
    fireEvent.keyDown(plus, { key: "ArrowRight" });
    expect(chevron).toHaveFocus();
    // The end of the pair is the end.
    fireEvent.keyDown(chevron, { key: "ArrowRight" });
    expect(chevron).toHaveFocus();
    fireEvent.keyDown(chevron, { key: "ArrowLeft" });
    expect(plus).toHaveFocus();
    fireEvent.keyDown(plus, { key: "ArrowLeft" });
    expect(api).toHaveFocus();
    // ↓ from a + walks the names, as from its name.
    fireEvent.keyDown(api, { key: "ArrowRight" });
    fireEvent.keyDown(plus, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Jump to atlas-web" })).toHaveFocus();
    // A name without a + stays put on →.
    const notes = screen.getByRole("button", { name: "Jump to notes" });
    act(() => notes.focus());
    fireEvent.keyDown(notes, { key: "ArrowRight" });
    expect(notes).toHaveFocus();
  });
});

describe("Sidebar project index new thread", () => {
  const peers = [
    { availability: "available" as const, instanceId: "studio-work", label: "Studio Mac / work" },
  ];

  it("opens the project's launchpad from its +, as the header's + does", async () => {
    const onOpenLaunchpad = vi.fn<(directory: NavigationDirectorySummary) => Promise<void>>(
      async () => undefined,
    );
    renderSidebar({ onOpenLaunchpad });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    fireEvent.click(within(nav).getByRole("button", { name: "Start a thread in relay" }));
    await waitFor(() => expect(onOpenLaunchpad).toHaveBeenCalledTimes(1));
    expect(onOpenLaunchpad.mock.calls[0]![0]).toMatchObject({ key: "directory:/fixture/relay" });
    // No peers: the + stands alone.
    expect(within(nav).queryByRole("button", { name: /^Pick a machine/ })).not.toBeInTheDocument();
  });

  it("opens the machine menu from its chevron, shown open there and not on the header", async () => {
    const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
    renderSidebar({
      browseMode: "directories",
      newThreadFederationTargets: peers,
      onCreateThreadOnFederationTarget,
    });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    const chevron = within(nav).getByRole("button", { name: "Pick a machine for a thread in relay" });
    fireEvent.click(chevron);
    const menu = await screen.findByRole("menu", { name: "Start a new thread in relay on another machine" });
    expect(chevron).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Start a new thread in relay on another machine" }))
      .toHaveAttribute("aria-expanded", "false");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Studio Mac / work" }));
    expect(onCreateThreadOnFederationTarget).toHaveBeenCalledWith(
      "studio-work",
      expect.objectContaining({ kind: "directory", label: "relay", path: "/fixture/relay" }),
    );
    expect(chevron).toHaveAttribute("aria-expanded", "false");

    // The header's chevron opens the same menu, shown open only there.
    const header = screen.getByRole("button", { name: "Start a new thread in relay on another machine" });
    fireEvent.click(header);
    await screen.findByRole("menu", { name: "Start a new thread in relay on another machine" });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(chevron).toHaveAttribute("aria-expanded", "false");
  });

  it("closes the machine menu on a second click of the chevron that opened it", async () => {
    renderSidebar({
      browseMode: "directories",
      newThreadFederationTargets: peers,
      onCreateThreadOnFederationTarget: async () => undefined,
    });
    const menuName = "Start a new thread in relay on another machine";
    const nav = screen.getByRole("navigation", { name: "Project index" });
    const chevron = within(nav).getByRole("button", { name: "Pick a machine for a thread in relay" });
    fireEvent.click(chevron);
    await screen.findByRole("menu", { name: menuName });
    fireEvent.click(chevron);
    await waitFor(() => expect(screen.queryByRole("menu", { name: menuName })).not.toBeInTheDocument());
    expect(chevron).toHaveAttribute("aria-expanded", "false");

    // The header's chevron toggles its own menu the same way.
    const header = screen.getByRole("button", { name: menuName });
    fireEvent.click(header);
    await screen.findByRole("menu", { name: menuName });
    fireEvent.click(header);
    await waitFor(() => expect(screen.queryByRole("menu", { name: menuName })).not.toBeInTheDocument());

    // Each opener's click opens rather than closes the other's menu.
    fireEvent.click(chevron);
    await screen.findByRole("menu", { name: menuName });
    fireEvent.click(header);
    await waitFor(() => expect(header).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("menu", { name: menuName })).toBeInTheDocument();
    expect(chevron).toHaveAttribute("aria-expanded", "false");
  });

  it("hangs a rail-opened card's Other machines… menu from the name's chevron", async () => {
    renderSidebar({
      browseMode: "directories",
      newThreadFederationTargets: [
        ...peers,
        { availability: "available" as const, instanceId: "laptop", label: "Air / default", shortLabel: "Air" },
        { availability: "available" as const, instanceId: "build", label: "build-box / ci", shortLabel: "build-box" },
      ],
      onCreateThreadOnFederationTarget: async () => undefined,
    });
    const nav = screen.getByRole("navigation", { name: "Project index" });
    fireEvent.mouseEnter(within(nav).getByRole("button", { name: /^Jump to relay/ }));
    const title = await screen.findByText("New thread on");
    const card = title.closest(".project-card") as HTMLElement;
    fireEvent.click(within(card).getByText("Other machines…"));
    await screen.findByRole("menu", { name: "Start a new thread in relay on another machine" });
    expect(within(nav).getByRole("button", { name: "Pick a machine for a thread in relay" }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Start a new thread in relay on another machine" }))
      .toHaveAttribute("aria-expanded", "false");
  });
});
