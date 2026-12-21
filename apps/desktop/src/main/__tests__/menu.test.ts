import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import type { DesktopPwrAgentProfileSummary } from "@pwragent/shared/contracts/settings";
import {
  ALL_MACHINES_MENU_ITEM_ID,
  buildApplicationMenuTemplate,
  type ApplicationMenuActions,
} from "../shell/menu";

function buildTemplate(
  developerMode: boolean,
  options?: {
    isMac?: boolean;
    actions?: Partial<ApplicationMenuActions>;
    federationPeers?: Array<{ instanceId: string; label: string; shortLabel?: string }>;
    focusedRemoteWindow?: boolean;
    focusedAllMachinesWindow?: boolean;
    keybindings?: Record<string, string[]>;
    openFederationWindow?: (peer: {
      instanceId: string;
      label: string;
    }) => void;
    openAllMachinesWindow?: () => void;
    profiles?: DesktopPwrAgentProfileSummary[];
    windows?: Array<{
      focused: boolean;
      id: number;
      title: string;
    }>;
  },
): MenuItemConstructorOptions[] {
  return buildApplicationMenuTemplate({
    appName: "PwrAgent",
    developerMode,
    isMac: options?.isMac ?? true,
    federationPeers: options?.federationPeers ?? [],
    focusedRemoteWindow: options?.focusedRemoteWindow,
    focusedAllMachinesWindow: options?.focusedAllMachinesWindow,
    keybindings: options?.keybindings,
    profiles: options?.profiles ?? [
      profile("default", { active: true, default: true }),
      profile("personal"),
      profile("work"),
    ],
    windows: options?.windows ?? [
      { focused: true, id: 1, title: "PwrAgent" },
      { focused: false, id: 2, title: "Logs" },
    ],
    actions: {
      checkForUpdates: vi.fn(),
      copyLocalDiagnosticsInfo: vi.fn(),
      focusWindow: vi.fn(),
      openAutomations: vi.fn(),
      openDocumentation: vi.fn(),
      openFederationWindow: options?.openFederationWindow ?? vi.fn(),
      openAllMachinesWindow: options?.openAllMachinesWindow,
      openIssueReporter: vi.fn(),
      openNewProfile: vi.fn(),
      openNewThread: vi.fn(),
      openProfile: vi.fn(),
      openProfilesSettings: vi.fn(),
      openSecurityReporter: vi.fn(),
      openSettings: vi.fn(),
      openSource: vi.fn(),
      openThreadMaintenance: vi.fn(),
      openMoveWork: vi.fn(),
      openThreadSearch: vi.fn(),
      openWebsite: vi.fn(),
      pasteWithoutFormatting: vi.fn(),
      quit: vi.fn(),
      replayOnboarding: vi.fn(),
      showAbout: vi.fn(),
      showChangelogWindow: vi.fn(),
      showLicenseWindow: vi.fn(),
      showLogsWindow: vi.fn(),
      showThirdPartyNoticesWindow: vi.fn(),
      showUsageActivityWindow: vi.fn(),
      showFactoryWindow: vi.fn(),
      ...options?.actions,
    },
  });
}

function profile(
  name: string,
  options: Partial<DesktopPwrAgentProfileSummary> = {},
): DesktopPwrAgentProfileSummary {
  return {
    active: false,
    canDelete: name !== "default",
    codexProfile: {
      codexHome: `/codex/${name}`,
      displayName: name || "default",
      exists: true,
      hasAuthFile: true,
      hasConfigFile: true,
      name: "",
      selected: false,
      source: "default",
    },
    default: false,
    lastUsed: new Date().toISOString(),
    name,
    profileDir: `/profiles/${name}`,
    showInMenu: true,
    ...options,
  };
}

/** A menu item as the standard names it: its label, else its role. */
function nameOf(item: MenuItemConstructorOptions): string {
  return item.label ?? `role:${item.role ?? "?"}`;
}

/** Labels, roles and separators in order — the shape the standard pins. */
function flatten(items: MenuItemConstructorOptions[]): string[] {
  return items.map((item) => (item.type === "separator" ? "---" : nameOf(item)));
}

function submenuItems(
  template: MenuItemConstructorOptions[],
  name: string,
): MenuItemConstructorOptions[] {
  const menu = template.find((item) => nameOf(item) === name);
  return Array.isArray(menu?.submenu) ? menu.submenu : [];
}

function allItems(
  items: MenuItemConstructorOptions[],
): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? allItems(item.submenu) : []),
  ]);
}

function click(
  items: MenuItemConstructorOptions[],
  label: string,
): void {
  const item = items.find((candidate) => candidate.label === label);
  if (!item) {
    throw new Error(`Menu item not found: ${label}`);
  }
  (item.click as (() => void) | undefined)?.();
}

const HELP_SHARED = [
  "PwrAgent Documentation",
  "Changelog",
  "Replay Onboarding…",
  "---",
  "Report an Issue…",
  "Report a Security Vulnerability…",
  "Copy Diagnostics Info",
  "Logs",
  "---",
  "PwrAgent Website",
  "View Source",
  "---",
  "View License",
  "Third-Party Notices",
];

describe("buildApplicationMenuTemplate", () => {
  it.each([true, false])("lists Resources under View only while checkouts are served (macOS: %s)", (isMac) => {
    expect(allItems(buildTemplate(false, { isMac })).some((item) => item.label === "Resources")).toBe(false);
    const showResourcesWindow = vi.fn();
    const template = buildTemplate(false, { isMac, actions: { showResourcesWindow } });
    expect(flatten(submenuItems(template, "View")).slice(0, 5)).toEqual(["Search Threads", "Automations", "Resources", "Factory", "---"]);
    click(allItems(template), "Resources");
    expect(showResourcesWindow).toHaveBeenCalledOnce();
  });

  it.each([true, false])("opens Factory from View (macOS: %s)", (isMac) => {
    const showFactoryWindow = vi.fn();
    const template = buildTemplate(false, { isMac, actions: { showFactoryWindow } });
    click(submenuItems(template, "View"), "Factory");
    expect(showFactoryWindow).toHaveBeenCalledOnce();
  });

  it.each([true, false])("offers one literal paste command on CmdOrCtrl+Shift+V (macOS: %s)", (isMac) => {
    const pasteWithoutFormatting = vi.fn();
    const items = allItems(buildTemplate(false, { isMac, actions: { pasteWithoutFormatting } }));
    const paste = items.find((item) => item.label === "Paste Without Formatting");
    expect(paste?.accelerator).toBe("CmdOrCtrl+Shift+V");
    expect(items.filter((item) => item.role === "paste")).toHaveLength(1);
    expect(items.some((item) => item.role === "pasteAndMatchStyle")).toBe(false);
    click(items, "Paste Without Formatting");
    expect(pasteWithoutFormatting).toHaveBeenCalledOnce();
  });

  it("offers thread action Undo alongside native editing Undo", () => {
    const undoThreadAction = vi.fn();
    const edit = submenuItems(buildTemplate(false, { actions: { undoThreadAction } }), "role:editMenu");
    expect(edit.some(({ role }) => role === "undo")).toBe(true);
    expect(edit.find(({ label }) => label === "Undo Thread Action")?.accelerator).toBe("CmdOrCtrl+Alt+Z");
    click(edit, "Undo Thread Action");
    expect(undoThreadAction).toHaveBeenCalledOnce();
  });

  // The PwrSuite menu standard (v1). PwrGit and PwrSnap pin the same order
  // in their own menu tests; a change here is a change to the suite standard.
  describe("PwrSuite menu standard on macOS", () => {
    const template = buildTemplate(false, { isMac: true });

    it("orders the menu bar", () => {
      expect(template.map(nameOf)).toEqual([
        "PwrAgent",
        "File",
        "role:editMenu",
        "View",
        "Profiles",
        "role:windowMenu",
        "role:help",
      ]);
    });

    it("pins the app menu", () => {
      expect(flatten(submenuItems(template, "PwrAgent"))).toEqual([
        "About PwrAgent",
        "Check for Updates…",
        "---",
        "Settings…",
        "Usage Activity",
        "---",
        "role:services",
        "---",
        "role:hide",
        "role:hideOthers",
        "role:unhide",
        "---",
        "Quit PwrAgent",
      ]);
    });

    it("pins File", () => {
      expect(flatten(submenuItems(template, "File"))).toEqual([
        "New Thread",
        "---",
        "Thread Maintenance…",
        "---",
        "Close Window",
      ]);
    });

    it("pins View, keeping the one full-screen item", () => {
      // Decision E: drop the stock item on macOS only if macOS adds its own.
      // It does not, so this is the only full-screen entry the menu bar has.
      expect(flatten(submenuItems(template, "View"))).toEqual([
        "Search Threads",
        "Automations",
        "Factory",
        "---",
        "Reload Window",
        "---",
        "role:resetZoom",
        "role:zoomIn",
        "role:zoomOut",
        "---",
        "role:togglefullscreen",
      ]);
    });

    it("pins Help", () => {
      expect(flatten(submenuItems(template, "role:help"))).toEqual(HELP_SHARED);
    });
  });

  describe("PwrSuite menu standard on Linux and Windows", () => {
    const template = buildTemplate(false, { isMac: false });

    it("orders the menu bar", () => {
      expect(template.map(nameOf)).toEqual([
        "File",
        "role:editMenu",
        "View",
        "Profiles",
        "Window",
        "role:help",
      ]);
    });

    it("pins File", () => {
      expect(flatten(submenuItems(template, "File"))).toEqual([
        "New Thread",
        "---",
        "Thread Maintenance…",
        "---",
        "Settings…",
        "Usage Activity",
        "---",
        "Close Window",
        "Quit",
      ]);
    });

    it("pins View", () => {
      expect(flatten(submenuItems(template, "View"))).toEqual([
        "Search Threads",
        "Automations",
        "Factory",
        "---",
        "Reload Window",
        "---",
        "role:resetZoom",
        "role:zoomIn",
        "role:zoomOut",
        "---",
        "role:togglefullscreen",
      ]);
    });

    it("pins Window with the open windows", () => {
      expect(flatten(submenuItems(template, "Window"))).toEqual([
        "role:minimize",
        "---",
        "PwrAgent",
        "Logs",
      ]);
    });

    it("pins Help, ending with updates and then About", () => {
      expect(flatten(submenuItems(template, "role:help"))).toEqual([
        ...HELP_SHARED,
        "---",
        "Check for Updates…",
        "About PwrAgent",
      ]);
    });
  });

  it.each([true, false])("pins the shared Profiles menu (isMac: %s)", (isMac) => {
    expect(
      flatten(submenuItems(buildTemplate(false, { isMac }), "Profiles")),
    ).toEqual([
      "default",
      "personal",
      "work",
      "---",
      "New Profile…",
      "Manage Profiles…",
    ]);
  });

  it.each([true, false])(
    "adds Force Reload and Toggle Developer Tools only in Developer Mode (isMac: %s)",
    (isMac) => {
      const view = flatten(submenuItems(buildTemplate(true, { isMac }), "View"));

      expect(view.slice(4, 8)).toEqual([
        "Reload Window",
        "role:forceReload",
        "role:toggleDevTools",
        "---",
      ]);
      expect(
        flatten(submenuItems(buildTemplate(false, { isMac }), "View")),
      ).not.toContain("role:forceReload");
    },
  );

  it.each([true, false])("keeps the standard's accelerators (isMac: %s)", (isMac) => {
    const items = allItems(buildTemplate(false, { isMac }));
    const accelerator = (label: string) =>
      items.find((item) => item.label === label)?.accelerator;

    expect(accelerator("Settings…")).toBe("CmdOrCtrl+,");
    expect(accelerator("New Thread")).toBe("CmdOrCtrl+N");
    // The renderer's own Search All chord, shown on the row.
    expect(accelerator("Search Threads")).toBe("CmdOrCtrl+Shift+F");
    expect(accelerator("Automations")).toBeUndefined();
    expect(accelerator(isMac ? "Quit PwrAgent" : "Quit")).toBe(
      isMac ? "Command+Q" : "CmdOrCtrl+Q",
    );
    // PwrSnap owns ⇧⌘L across the suite.
    expect(accelerator("Logs")).toBeUndefined();
    expect(
      items.filter((item) => item.accelerator === "CmdOrCtrl+Shift+L"),
    ).toEqual([]);
  });

  it("shows the operator's own chords from keybindings.toml", () => {
    const items = allItems(buildTemplate(false, {
      keybindings: {
        "threads.new": ["CmdOrCtrl+Alt+N"],
        "navigation.search_threads": [],
      },
    }));
    const accelerator = (label: string) =>
      items.find((item) => item.label === label)?.accelerator;

    expect(accelerator("New Thread")).toBe("CmdOrCtrl+Alt+N");
    // An empty list unbinds the action, so the row shows no chord.
    expect(accelerator("Search Threads")).toBeUndefined();
  });

  it("keeps Reload Window and Close Window on their roles", () => {
    const items = allItems(buildTemplate(false, { isMac: false }));

    expect(items.find((item) => item.label === "Reload Window")?.role).toBe(
      "reload",
    );
    expect(items.find((item) => item.label === "Close Window")?.role).toBe(
      "close",
    );
    // Ctrl+W is bound once: File → Close Window, not again in Window.
    expect(
      items.filter((item) => item.role === "close").map((item) => item.label),
    ).toEqual(["Close Window"]);
  });

  it.each([true, false])("routes the standard's items to their actions (isMac: %s)", (isMac) => {
    const actions = {
      checkForUpdates: vi.fn(),
      copyLocalDiagnosticsInfo: vi.fn(),
      openAutomations: vi.fn(),
      openDocumentation: vi.fn(),
      openIssueReporter: vi.fn(),
      openSecurityReporter: vi.fn(),
      openSettings: vi.fn(),
      openSource: vi.fn(),
      openThreadMaintenance: vi.fn(),
      openThreadSearch: vi.fn(),
      openWebsite: vi.fn(),
      quit: vi.fn(),
      replayOnboarding: vi.fn(),
      showAbout: vi.fn(),
      showLogsWindow: vi.fn(),
      showUsageActivityWindow: vi.fn(),
      showFactoryWindow: vi.fn(),
    };
    // No window titled "Logs", or the Window menu's row for it answers first.
    const items = allItems(
      buildTemplate(false, {
        isMac,
        actions,
        windows: [{ focused: true, id: 1, title: "PwrAgent" }],
      }),
    );

    click(items, "About PwrAgent");
    click(items, "Check for Updates…");
    click(items, "Settings…");
    click(items, "Usage Activity");
    click(items, "Search Threads");
    click(items, "Thread Maintenance…");
    click(items, "Automations");
    click(items, "Factory");
    click(items, "PwrAgent Documentation");
    click(items, "Replay Onboarding…");
    click(items, "Report an Issue…");
    click(items, "Report a Security Vulnerability…");
    click(items, "Copy Diagnostics Info");
    click(items, "Logs");
    click(items, "PwrAgent Website");
    click(items, "View Source");
    click(items, isMac ? "Quit PwrAgent" : "Quit");

    for (const action of Object.values(actions)) {
      expect(action).toHaveBeenCalledOnce();
    }
  });

  describe("Profiles", () => {
    it("lists profiles in the operator's order, not default-first or alphabetical", () => {
      const items = submenuItems(
        buildTemplate(false, {
          profiles: [
            profile("work"),
            profile("default", { active: true, default: true }),
            profile("alpha"),
          ],
        }),
        "Profiles",
      );

      expect(flatten(items).slice(0, 3)).toEqual(["work", "default", "alpha"]);
      expect(items.slice(0, 3).map((item) => item.type)).toEqual([
        "checkbox",
        "checkbox",
        "checkbox",
      ]);
      // The check marks the profile this process — so every window of this
      // menu bar — runs.
      expect(items.slice(0, 3).map((item) => item.checked)).toEqual([
        false,
        true,
        false,
      ]);
    });

    it("checks no local profile while a remote instance's window is focused", () => {
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: [{ instanceId: "pwr_a", label: "Studio-Mac / default" }],
          focusedRemoteWindow: true,
        }),
        "Profiles",
      );

      expect(items.filter((item) => item.checked)).toEqual([]);
    });

    it("gives the first nine shown profiles ⌘1–⌘9 and the rest no shortcut", () => {
      const profiles = Array.from({ length: 11 }, (_unused, index) =>
        profile(`p${index + 1}`),
      );
      const items = submenuItems(buildTemplate(false, { profiles }), "Profiles");

      expect(items.slice(0, 11).map((item) => item.accelerator)).toEqual([
        "CmdOrCtrl+1",
        "CmdOrCtrl+2",
        "CmdOrCtrl+3",
        "CmdOrCtrl+4",
        "CmdOrCtrl+5",
        "CmdOrCtrl+6",
        "CmdOrCtrl+7",
        "CmdOrCtrl+8",
        "CmdOrCtrl+9",
        undefined,
        undefined,
      ]);
    });

    it("gives a hidden profile no row and passes its number to the next shown one", () => {
      const items = submenuItems(
        buildTemplate(false, {
          profiles: [
            profile("default", { active: true }),
            profile("scratch", { showInMenu: false }),
            profile("work"),
          ],
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual([
        "default",
        "work",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);
      expect(items.slice(0, 2).map((item) => item.accelerator)).toEqual([
        "CmdOrCtrl+1",
        "CmdOrCtrl+2",
      ]);
    });

    it("drops the separator when every profile is hidden", () => {
      const items = submenuItems(
        buildTemplate(false, {
          profiles: [profile("default", { active: true, showInMenu: false })],
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual(["New Profile…", "Manage Profiles…"]);
    });

    it("routes profile rows through the shared profile opener", () => {
      const openProfile = vi.fn();
      const items = submenuItems(
        buildTemplate(false, { actions: { openProfile } }),
        "Profiles",
      );

      click(items, "work");

      expect(openProfile).toHaveBeenCalledWith("work");
    });

    it("opens the create form from New Profile… and the list from Manage Profiles…", () => {
      const openNewProfile = vi.fn();
      const openProfilesSettings = vi.fn();
      const items = submenuItems(
        buildTemplate(false, {
          actions: { openNewProfile, openProfilesSettings },
        }),
        "Profiles",
      );

      click(items, "New Profile…");
      expect(openNewProfile).toHaveBeenCalledOnce();
      expect(openProfilesSettings).not.toHaveBeenCalled();

      click(items, "Manage Profiles…");
      expect(openProfilesSettings).toHaveBeenCalledOnce();
      expect(openNewProfile).toHaveBeenCalledOnce();
    });
  });

  describe("Window menu", () => {
    it("keeps the native Window menu role on macOS", () => {
      const template = buildTemplate(false, { isMac: true });

      expect(template.find((item) => item.role === "windowMenu")).toBeDefined();
      expect(template.find((item) => item.label === "Window")).toBeUndefined();
    });

    it("focuses an open window from its row on non-Mac platforms", () => {
      const focusWindow = vi.fn();
      const items = submenuItems(
        buildTemplate(false, { isMac: false, actions: { focusWindow } }),
        "Window",
      );

      click(items, "Logs");

      expect(focusWindow).toHaveBeenCalledWith(2);
    });

    it("shows an empty state when no windows are open on non-Mac platforms", () => {
      const items = submenuItems(
        buildTemplate(false, { isMac: false, windows: [] }),
        "Window",
      );

      expect(flatten(items)).toEqual([
        "role:minimize",
        "---",
        "No Open Windows",
      ]);
      expect(items.at(-1)?.enabled).toBe(false);
    });
  });

  describe("federation remote instances", () => {
    function peer(index: number): { instanceId: string; label: string } {
      return {
        instanceId: `pwr_peer_${index}`,
        label: `Studio-Mac-${index} / default`,
      };
    }

    function peers(count: number): Array<{ instanceId: string; label: string }> {
      return Array.from({ length: count }, (_unused, index) => peer(index + 1));
    }

    it("shows no Remote Instances section when no peers are connected", () => {
      const items = submenuItems(buildTemplate(false), "Profiles");

      expect(items.some((item) => item.label === "Remote Instances")).toBe(false);
    });

    it("offers Move Work to Another Machine with the connected peers", () => {
      const openMoveWork = vi.fn();
      const items = submenuItems(
        buildTemplate(false, { federationPeers: peers(1), actions: { openMoveWork } }),
        "Profiles",
      );
      (items.find((item) => item.label === "Move Work to Another Machine…")?.click as (() => void) | undefined)?.();
      expect(openMoveWork).toHaveBeenCalledOnce();
    });

    it("keeps the File menu free of federation entries", () => {
      const items = submenuItems(
        buildTemplate(false, { federationPeers: peers(1) }),
        "File",
      );
      // Federation peers belong to Profiles; File stays the standard's.

      expect(flatten(items)).toEqual([
        "New Thread",
        "---",
        "Thread Maintenance…",
        "---",
        "Close Window",
      ]);
    });

    it("lists peers under the local profiles and routes clicks to openFederationWindow", () => {
      const openFederationWindow = vi.fn();
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: peers(2),
          openFederationWindow,
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual([
        "default",
        "personal",
        "work",
        "---",
        "Remote Instances",
        "Studio-Mac-1 / default",
        "Studio-Mac-2 / default",
        "Move Work to Another Machine…",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);
      // The heading is a label, not a target: it must not be clickable and
      // must not carry the peers as a submenu at this count.
      const heading = items.find((item) => item.label === "Remote Instances");
      expect(heading?.enabled).toBe(false);
      expect(heading?.submenu).toBeUndefined();

      (items.find((item) => item.label === "Studio-Mac-2 / default")?.click as
        | (() => void)
        | undefined)?.();

      expect(openFederationWindow).toHaveBeenCalledWith(peer(2));
    });

    it("lists All Machines first under Remote Instances with shortcut and focus checkmark", () => {
      const openAllMachinesWindow = vi.fn();
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: peers(2),
          openFederationWindow: vi.fn(),
          openAllMachinesWindow,
          focusedAllMachinesWindow: true,
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual([
        "default",
        "personal",
        "work",
        "---",
        "Remote Instances",
        "All Machines",
        "Studio-Mac-1 / default",
        "Studio-Mac-2 / default",
        "Move Work to Another Machine…",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);

      const allMachines = items.find((item) => item.label === "All Machines");
      expect(allMachines?.type).toBe("checkbox");
      // macOS keeps the built menu across focus changes and re-checks the row by id.
      expect(allMachines?.id).toBe(ALL_MACHINES_MENU_ITEM_ID);
      expect(allMachines?.checked).toBe(true);
      expect(items.find((item) => item.label === "default")?.checked).toBe(false);
      expect(allMachines?.accelerator).toBe("CmdOrCtrl+Shift+M");
      (allMachines?.click as (() => void) | undefined)?.();
      expect(openAllMachinesWindow).toHaveBeenCalledTimes(1);
    });

    it("sorts peers by label so a rebuild cannot swap rows under the pointer", () => {
      // connectedPeerTargets() walks the gateway directory, then stored
      // peers, then connection-only peers — an order that changes across a
      // directory re-announcement or a federation restart, both of which
      // rebuild this menu.
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: [
            { instanceId: "pwr_c", label: "Studio-Mac-3 / dev" },
            { instanceId: "pwr_a", label: "Studio-Mac-1 / default" },
            { instanceId: "pwr_b2", label: "Studio-Mac-2 / default" },
            { instanceId: "pwr_b1", label: "Studio-Mac-2 / default" },
          ],
          openFederationWindow: vi.fn(),
        }),
        "Profiles",
      );
      const headingIndex = items.findIndex(
        (item) => item.label === "Remote Instances",
      );

      expect(
        items.slice(headingIndex + 1, headingIndex + 5).map((item) => item.label),
      ).toEqual([
        "Studio-Mac-1 / default",
        "Studio-Mac-2 / default",
        "Studio-Mac-2 / default",
        "Studio-Mac-3 / dev",
      ]);
    });

    it("shows each peer's short name with the full name as hover text", () => {
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: [
            { instanceId: "pwr_win", label: "DESKTOP-17ISFOI / dev", shortLabel: "Win-Tower / dev" },
            { instanceId: "pwr_mbp", label: "Harold-MBP-2018" },
          ],
          openFederationWindow: vi.fn(),
        }),
        "Profiles",
      );
      const headingIndex = items.findIndex(
        (item) => item.label === "Remote Instances",
      );
      const rows = items.slice(headingIndex + 1, headingIndex + 3);

      // Sorted by what the row shows, so "Harold…" precedes "Win-Tower".
      expect(rows.map((item) => [item.label, item.toolTip])).toEqual([
        ["Harold-MBP-2018", undefined],
        ["Win-Tower / dev", "DESKTOP-17ISFOI / dev"],
      ]);
    });

    it("breaks label ties by instance id so duplicate labels hold still", () => {
      const openFederationWindow = vi.fn();
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: [
            { instanceId: "pwr_b2", label: "Studio-Mac / default" },
            { instanceId: "pwr_b1", label: "Studio-Mac / default" },
          ],
          openFederationWindow,
        }),
        "Profiles",
      );
      const headingIndex = items.findIndex(
        (item) => item.label === "Remote Instances",
      );

      (items[headingIndex + 1]?.click as (() => void) | undefined)?.();

      expect(openFederationWindow).toHaveBeenCalledWith({
        instanceId: "pwr_b1",
        label: "Studio-Mac / default",
      });
    });

    it("keeps five peers inline", () => {
      const items = submenuItems(
        buildTemplate(false, { federationPeers: peers(5) }),
        "Profiles",
      );
      const headingIndex = items.findIndex(
        (item) => item.label === "Remote Instances",
      );

      expect(items[headingIndex]?.enabled).toBe(false);
      expect(
        items.slice(headingIndex + 1, headingIndex + 6).map((item) => item.label),
      ).toEqual(peers(5).map((entry) => entry.label));
    });

    it("leads with Remote Instances when every local profile is hidden", () => {
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: peers(1),
          profiles: [profile("default", { active: true, showInMenu: false })],
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual([
        "Remote Instances",
        "Studio-Mac-1 / default",
        "Move Work to Another Machine…",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);
    });

    it("keeps six or more connected peers inline instead of collapsing into a Remote Instances submenu", () => {
      const openFederationWindow = vi.fn();
      const items = submenuItems(
        buildTemplate(false, {
          federationPeers: peers(10),
          openFederationWindow,
        }),
        "Profiles",
      );

      expect(flatten(items)).toEqual([
        "default",
        "personal",
        "work",
        "---",
        "Remote Instances",
        ...peers(10)
          .map((entry) => entry.label)
          .sort((left, right) => left.localeCompare(right)),
        "Move Work to Another Machine…",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);
      const remoteInstances = items.find(
        (item) => item.label === "Remote Instances",
      );
      expect(remoteInstances?.enabled).toBe(false);
      expect(remoteInstances?.submenu).toBeUndefined();

      click(items, peer(10).label);

      expect(openFederationWindow).toHaveBeenCalledWith(peer(10));
    });

    it("moves profiles not opened within 14 days into Other Profiles without taking shortcuts", () => {
      const now = Date.UTC(2026, 11, 15, 12, 0, 0);
      const dayMs = 24 * 60 * 60 * 1000;
      const openProfile = vi.fn();
      const template = buildApplicationMenuTemplate({
        appName: "PwrAgent",
        developerMode: false,
        isMac: true,
        federationPeers: [],
        now,
        profiles: [
          profile("default", {
            active: true,
            default: true,
            lastUsed: new Date(now - 30 * dayMs).toISOString(),
          }),
          profile("stale", {
            lastUsed: new Date(now - 15 * dayMs).toISOString(),
          }),
          profile("running_old", {
            running: true,
            lastUsed: new Date(now - 45 * dayMs).toISOString(),
          }),
          profile("recent", {
            lastUsed: new Date(now - 2 * dayMs).toISOString(),
          }),
          profile("never", { lastUsed: undefined }),
          profile("hidden", {
            showInMenu: false,
            lastUsed: new Date(now - 30 * dayMs).toISOString(),
          }),
        ],
        windows: [],
        actions: {
          checkForUpdates: vi.fn(),
          copyLocalDiagnosticsInfo: vi.fn(),
          focusWindow: vi.fn(),
          openAutomations: vi.fn(),
          openDocumentation: vi.fn(),
          openFederationWindow: vi.fn(),
          openIssueReporter: vi.fn(),
          openNewProfile: vi.fn(),
          openNewThread: vi.fn(),
          openProfile,
          openProfilesSettings: vi.fn(),
          openSecurityReporter: vi.fn(),
          openSettings: vi.fn(),
          openSource: vi.fn(),
          openThreadMaintenance: vi.fn(),
          openMoveWork: vi.fn(),
          openThreadSearch: vi.fn(),
          openWebsite: vi.fn(),
          pasteWithoutFormatting: vi.fn(),
          quit: vi.fn(),
          replayOnboarding: vi.fn(),
          showAbout: vi.fn(),
          showChangelogWindow: vi.fn(),
          showLicenseWindow: vi.fn(),
          showLogsWindow: vi.fn(),
          showThirdPartyNoticesWindow: vi.fn(),
          showUsageActivityWindow: vi.fn(),
          showFactoryWindow: vi.fn(),
        },
      });
      const items = submenuItems(template, "Profiles");

      expect(flatten(items)).toEqual([
        "default",
        "running_old",
        "recent",
        "Other Profiles",
        "---",
        "New Profile…",
        "Manage Profiles…",
      ]);
      expect(items.slice(0, 3).map((item) => item.accelerator)).toEqual([
        "CmdOrCtrl+1",
        "CmdOrCtrl+2",
        "CmdOrCtrl+3",
      ]);
      const other = items.find((item) => item.label === "Other Profiles");
      const otherSubmenu = Array.isArray(other?.submenu) ? other.submenu : [];
      expect(otherSubmenu.map((item) => item.label)).toEqual(["stale", "never"]);
      expect(otherSubmenu.every((item) => item.accelerator === undefined)).toBe(true);
      click(otherSubmenu, "stale");
      expect(openProfile).toHaveBeenCalledWith("stale");
    });
  });
});
