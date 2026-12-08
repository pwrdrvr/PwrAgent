// @vitest-environment jsdom
import { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopAppearanceDensity } from "@pwragent/shared/contracts/settings";
import {
  ArchiveSettledMenu,
  SidebarArchiveSettledOverlays,
  useSidebarArchiveSettled,
} from "../../features/navigation/ArchiveSettledDialog";
import { ReactionPicker } from "../../features/navigation/ReactionPicker";
import { SidebarSearchPopup } from "../../features/navigation/SidebarSearchPopup";
import { SidebarViewMenu } from "../../features/navigation/SidebarViewMenu";
import { ThreadRowDensityContext } from "../../features/navigation/thread-row-density";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { FixtureSidebar } from "../navigation-presentation-fixture";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
  checkPopoverDismissalContract,
} from "../ui-interaction-invariants";

const NOW = 1_795_700_000_000;
const PROJECT_PATH = "/projects/example/pwragent";
const DOCS_PATH = "/projects/example/docs-site";

const BACKENDS: BackendSummary[] = [
  {
    kind: "codex",
    label: "OpenAI",
    available: true,
    methods: [],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: false,
      transcriptPagination: true,
      toolUse: false,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
    executionModes: [
      { mode: "default", label: "Default Access", available: true, isDefault: true },
    ],
  },
];

function makeSidebarFixture(): {
  directories: NavigationDirectorySummary[];
  threads: NavigationThreadSummary[];
  selectedKey: string;
} {
  const makeThread = (
    id: string,
    overrides: Partial<NavigationThreadSummary>,
  ): NavigationThreadSummary => ({
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    threadStatus: "idle",
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "dir-main", label: "PwrAgent", path: PROJECT_PATH, kind: "local" }],
    gitBranch: "main",
    primaryGitRepository: "github.com/example/pwragent",
    ...overrides,
  });

  const activePinned = makeThread("t-pin-1", {
    title: "Harden sidebar popover placement",
    threadStatus: "active",
    pinnedRank: "1",
    inbox: { inInbox: true },
    reactions: ["🚀", "👀"],
    prs: [{
      provider: "github.com",
      number: 5223,
      title: "Harden Factory viewbar layout",
      state: "passing",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      url: "https://github.com/example/pwragent/pull/5223",
      org: "example",
      repo: "pwragent",
    }],
  });
  const unpinned = makeThread("t-unpin-1", {
    title: "Audit sidebar keyboard contracts",
    inbox: { inInbox: true },
  });
  const snoozed = makeThread("t-snooze-1", {
    title: "Snoozed follow-up",
    snoozedUntil: NOW + 7_200_000,
  });
  const settled = makeThread("t-settled-1", {
    title: "Settled fix",
    settledAt: NOW - 86_400_000,
  });
  const docsThread = makeThread("t-docs-1", {
    title: "Update docs index",
    linkedDirectories: [{ id: "dir-docs", label: "Docs site", path: DOCS_PATH, kind: "local" }],
    primaryGitRepository: "github.com/example/docs-site",
  });

  const mainThreads = [activePinned, unpinned, snoozed, settled];
  const directories: NavigationDirectorySummary[] = [
    {
      key: `directory:${PROJECT_PATH}`,
      kind: "directory",
      label: "PwrAgent",
      path: PROJECT_PATH,
      threadKeys: mainThreads.map(threadSummaryIdentityKey),
      needsAttentionCount: 2,
      latestUpdatedAt: NOW,
      directoryThreadsCollapsed: false,
      snoozedCollapsed: true,
      settledCollapsed: true,
    },
    {
      key: `directory:${DOCS_PATH}`,
      kind: "directory",
      label: "Docs site",
      path: DOCS_PATH,
      threadKeys: [threadSummaryIdentityKey(docsThread)],
      needsAttentionCount: 0,
      latestUpdatedAt: NOW - 120_000,
      directoryThreadsCollapsed: false,
      settledCollapsed: true,
    },
  ];
  return {
    directories,
    threads: [...mainThreads, docsThread],
    selectedKey: threadSummaryIdentityKey(activePinned),
  };
}

const PROFILES = [
  { name: "default", displayName: "Default", active: true, default: true },
  { name: "work", displayName: "Workstation", active: false, default: false },
  { name: "staging", displayName: "Staging QA", active: false, default: false },
  { name: "release", displayName: "Release Ops", active: false, default: false },
  { name: "sandbox", displayName: "Sandbox Lab", active: false, default: false },
  { name: "review", displayName: "PR Review", active: false, default: false },
].map((profile) => ({
  ...profile,
  profileDir: `/home/example/.pwragent/profiles/${profile.name}`,
  canDelete: !profile.active,
  showInMenu: true,
  codexProfile: {
    name: profile.name,
    displayName: profile.displayName,
    codexHome: `/home/example/.codex/profiles/${profile.name}`,
    source: "directory" as const,
    exists: true,
    selected: profile.active,
    hasAuthFile: true,
    hasConfigFile: true,
  },
}));

const LENSES = ["attention", "drafts", "inbox", "recents", "directories"] as const;
const DENSITIES: readonly DesktopAppearanceDensity[] = ["minimal", "compact", "mission-control"];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Sidebar & navigation UI interaction invariants", () => {
  it("Sidebar holds WCAG 2.5.3 label-content-name-mismatch and non-nested interactive laws across all 5 lenses and 3 densities", () => {
    const fixture = makeSidebarFixture();
    for (const lens of LENSES) {
      for (const density of DENSITIES) {
        const { container, unmount } = render(
          <ThreadRowDensityContext.Provider value={density}>
            <FixtureSidebar
              backends={BACKENDS}
              browseMode={lens}
              density={density}
              directories={fixture.directories}
              threads={fixture.threads}
              loading={false}
              selectedItemKey={fixture.selectedKey}
              draftThreadKeys={{ [fixture.selectedKey]: true }}
              snoozeClockNow={NOW}
              activeProfile="default"
              profiles={PROFILES}
              projectIndexHidden={false}
              onProjectIndexHiddenChange={() => undefined}
              projectIndexWidth={null}
              onProjectIndexWidthChange={() => undefined}
              onDensityChange={() => undefined}
              onOpenAppearanceSettings={() => undefined}
              onOpenFactory={async () => undefined}
              onOpenProfile={async () => undefined}
              onBrowseModeChange={() => undefined}
              onCreateThread={async () => undefined}
              onOpenLaunchpad={async () => undefined}
              onSelectThread={() => undefined}
              onSetDirectoryThreadsCollapsed={async () => undefined}
              onSetDirectorySettledCollapsed={async () => undefined}
              onSetThreadSettled={async () => undefined}
              onSetThreadSnooze={async () => undefined}
              onArchiveThread={async () => undefined}
            />
          </ThreadRowDensityContext.Provider>,
        );

        expect(
          checkLabelContentNameMatch(container),
          `WCAG 2.5.3 violations for lens=${lens}, density=${density}`,
        ).toEqual([]);
        expect(
          checkNoNestedInteractive(container),
          `Nested interactive violations for lens=${lens}, density=${density}`,
        ).toEqual([]);
        unmount();
      }
    }
  });

  it("SidebarViewMenu portals onto document.body, clamps to viewport bounds, and satisfies popover dismissal & a11y contracts", () => {
    function Host() {
      const [density, setDensity] = useState<DesktopAppearanceDensity>("compact");
      const [hidden, setHidden] = useState(false);
      return (
        <div className="sidebar-shell" data-testid="sidebar-shell">
          <button type="button" data-testid="outside-stop" onClick={(e) => e.stopPropagation()}>
            Outside
          </button>
          <SidebarViewMenu
            density={density}
            onDensityChange={setDensity}
            projectIndex={{
              hidden,
              onToggle: () => setHidden((prev) => !prev),
            }}
            onOpenAppearanceSettings={() => undefined}
          />
        </div>
      );
    }

    const { container } = render(<Host />);
    const trigger = screen.getByRole("button", { name: "Sidebar view" });

    // 1. Standard dismissal contract (Escape focus restoration + outside pointerdown).
    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.body.querySelector<HTMLElement>(".sidebar__menu--view"),
      outsideTarget: screen.getByTestId("outside-stop"),
      expectFocusRestoreOnEscape: true,
    });
    expect(dismissalViolations).toEqual([]);

    // 2. Portals to document.body (outside `.sidebar-shell`) and clamps into short/narrow viewport.
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(400);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(160, 90, 34, 30));
    const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(248);
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(320);

    fireEvent.click(trigger);
    const menu = document.body.querySelector<HTMLElement>(".sidebar__menu--view");
    expect(menu).not.toBeNull();
    // Portaled outside the local sidebar wrapper so `.sidebar { overflow: hidden }` cannot clip it.
    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);

    // 90 + 30 + 6 + 320 = 446 > 400 -> must not stay below viewport; placed beside trigger within [8, innerHeight - 8].
    const topPx = Number.parseFloat(menu!.style.top);
    const leftPx = Number.parseFloat(menu!.style.left);
    expect(Number.isFinite(topPx) && Number.isFinite(leftPx)).toBe(true);
    expect(leftPx).toBeGreaterThanOrEqual(8);
    expect(topPx).toBeGreaterThanOrEqual(8);
    expect(topPx + 320).toBeLessThanOrEqual(400 - 8);

    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);

    offsetWidthSpy.mockRestore();
    offsetHeightSpy.mockRestore();
  });

  it("Profile menu portals onto document.body, clamps into short viewports, and dismisses on outside pointerdown even when click stops propagation", () => {
    const fixture = makeSidebarFixture();
    const { container } = render(
      <div>
        <button type="button" data-testid="outside-stop" onClick={(e) => e.stopPropagation()}>
          Outside control
        </button>
        <FixtureSidebar
          backends={BACKENDS}
          browseMode="directories"
          density="compact"
          directories={fixture.directories}
          threads={fixture.threads}
          loading={false}
          selectedItemKey={fixture.selectedKey}
          snoozeClockNow={NOW}
          activeProfile="default"
          profiles={PROFILES}
          onOpenProfile={async () => undefined}
          onBrowseModeChange={() => undefined}
          onCreateThread={async () => undefined}
          onOpenLaunchpad={async () => undefined}
          onSelectThread={() => undefined}
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: /^Open PwrAgent profile menu: / });
    const outside = screen.getByTestId("outside-stop");

    // 1. Dismissal contract including outside pointerdown on a click-stopping control + Escape focus restoration.
    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.body.querySelector<HTMLElement>(".sidebar__menu--profile"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: true,
    });
    expect(dismissalViolations).toEqual([]);

    // 2. Portals to document.body and clamps vertically on a short 360px viewport.
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1200);
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(360);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 36, 180, 22));
    const offsetWidthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(220);
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(320);

    fireEvent.click(trigger);
    const menu = document.body.querySelector<HTMLElement>(".sidebar__menu--profile");
    expect(menu).not.toBeNull();
    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);

    const topPx = Number.parseFloat(menu!.style.top);
    const leftPx = Number.parseFloat(menu!.style.left);
    expect(Number.isFinite(topPx) && Number.isFinite(leftPx)).toBe(true);
    expect(leftPx).toBeGreaterThanOrEqual(8);
    expect(topPx).toBeGreaterThanOrEqual(8);
    expect(topPx + 320).toBeLessThanOrEqual(360 - 8);

    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);

    offsetWidthSpy.mockRestore();
    offsetHeightSpy.mockRestore();
  });

  it("ArchiveSettledMenu dismisses on outside pointerdown even when outside controls stop click propagation, restores focus on Escape, and satisfies a11y laws", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button type="button" data-testid="outside-stop" onClick={(e) => e.stopPropagation()}>
            Outside
          </button>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => setOpen((prev) => !prev)}
          >
            Archive settled
          </button>
          {open ? (
            <ArchiveSettledMenu
              directory={{ key: `directory:${PROJECT_PATH}`, label: "PwrAgent" }}
              requestedPosition={{ x: 40, y: 80, anchorTop: 56, anchorLeft: 40, anchorRight: 160 }}
              triggerRef={triggerRef}
              onSelect={() => setOpen(false)}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </div>
      );
    }

    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Archive settled" });
    const outside = screen.getByTestId("outside-stop");

    const violations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.body.querySelector<HTMLElement>(".archive-settled-menu"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: true,
    });
    expect(violations).toEqual([]);

    fireEvent.click(trigger);
    const menu = document.body.querySelector<HTMLElement>(".archive-settled-menu");
    expect(menu).not.toBeNull();
    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);
  });

  it("useSidebarArchiveSettled excludes document.body from openerRef so right-click opens still dismiss on outside pointerdown", () => {
    let opener: HTMLElement | null | undefined = undefined;
    function Host() {
      const controller = useSidebarArchiveSettled(() => undefined);
      opener = controller.openerRef.current;
      return (
        <div>
          <button type="button" data-testid="outside-stop" onClick={(e) => e.stopPropagation()}>
            Outside
          </button>
          <div
            data-testid="settled-divider"
            onContextMenu={(event) => {
              event.preventDefault();
              controller.openMenu(
                { key: `directory:${PROJECT_PATH}`, label: "PwrAgent" },
                { x: 40, y: 80, anchorTop: 56, anchorLeft: 40, anchorRight: 160 },
              );
            }}
          >
            Settled
          </div>
          <SidebarArchiveSettledOverlays
            controller={controller}
            loadedThreads={[]}
            canArchive={() => true}
            archive={async () => 0}
          />
        </div>
      );
    }

    render(<Host />);
    // Ensure nothing specific holds focus (document.activeElement === document.body).
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);

    fireEvent.contextMenu(screen.getByTestId("settled-divider"));
    expect(document.body.querySelector(".archive-settled-menu")).not.toBeNull();
    expect(opener).toBeNull();

    // Pressing pointerdown on an outside control that stops click propagation must still dismiss.
    const outside = screen.getByTestId("outside-stop");
    fireEvent.pointerDown(outside);
    fireEvent.mouseDown(outside);
    expect(document.body.querySelector(".archive-settled-menu")).toBeNull();
  });

  it("SidebarSearchPopup (Cmd+K) portals to document.body, dismisses on scrim pointerdown and Escape, and satisfies a11y laws", () => {
    const fixture = makeSidebarFixture();
    const onClose = vi.fn();
    const { container } = render(
      <SidebarSearchPopup
        threads={fixture.threads}
        projects={fixture.directories.map((dir) => ({
          ...dir,
          totalThreadCount: dir.threadKeys?.length ?? 0,
        }))}
        onJumpToProject={() => undefined}
        onJumpToThread={() => undefined}
        onSearchAllThreads={() => undefined}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Jump to thread or project" });
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
    expect(checkLabelContentNameMatch(dialog)).toEqual([]);
    // No exemptions: a focusable PR chip inside a `role="option"` (whose children are
    // presentational) is a nested interactive control, WCAG 4.1.2.
    expect(checkNoNestedInteractive(dialog)).toEqual([]);
    // The results are a grid, not a listbox, so the focusable PR chips need not live in an
    // `option`. Each row is a `row` whose title `gridcell` is the field's aria-activedescendant;
    // the chips sit in a sibling `gridcell`, which may hold widgets.
    const grid = screen.getByRole("grid", { name: "Threads and projects" });
    expect(dialog.querySelectorAll('[role="option"], [role="listbox"]')).toHaveLength(0);
    expect(grid.querySelectorAll('[role="row"] button')).toHaveLength(0);
    const chips = grid.querySelectorAll<HTMLElement>('[role="row"] [data-pr-chip]');
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip.closest('[role="gridcell"]')).not.toBeNull();
      expect(chip.tabIndex).toBe(0);
    }
    const input = screen.getByRole("combobox", { name: "Jump to thread or project" });
    const activeCell = document.getElementById(input.getAttribute("aria-activedescendant")!);
    expect(activeCell?.getAttribute("role")).toBe("gridcell");
    expect(activeCell?.closest('[role="row"]')?.getAttribute("aria-selected")).toBe("true");

    // Inside pointerdown keeps dialog open.
    fireEvent.pointerDown(dialog);
    expect(onClose).not.toHaveBeenCalled();

    // Scrim pointerdown dismisses.
    fireEvent.pointerDown(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape dismisses.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("ReactionPicker portals to document.body, satisfies dismissal/focus contracts, and satisfies a11y laws", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      const anchorRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button type="button" data-testid="outside-stop" onClick={(e) => e.stopPropagation()}>
            Outside
          </button>
          <button
            ref={anchorRef}
            type="button"
            onClick={() => setOpen((prev) => !prev)}
          >
            Add reaction
          </button>
          <ReactionPicker
            open={open}
            current={["🚀"]}
            anchorRef={anchorRef}
            onSelect={() => undefined}
            onDismiss={() => setOpen(false)}
          />
        </div>
      );
    }

    const { container } = render(<Host />);
    const trigger = screen.getByRole("button", { name: "Add reaction" });
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 120, 24, 24));

    const violations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.body.querySelector<HTMLElement>(".reaction-picker"),
      outsideTarget: screen.getByTestId("outside-stop"),
      expectFocusRestoreOnEscape: true,
    });
    expect(violations).toEqual([]);

    fireEvent.click(trigger);
    const picker = document.body.querySelector<HTMLElement>(".reaction-picker");
    expect(picker).not.toBeNull();
    expect(container.contains(picker)).toBe(false);
    expect(checkLabelContentNameMatch(picker!)).toEqual([]);
    expect(checkNoNestedInteractive(picker!)).toEqual([]);
  });
});
