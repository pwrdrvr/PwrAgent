import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";

vi.mock("electron", () => ({
  nativeTheme: { shouldUseDarkColors: true },
}));

import { WINDOW_FRAME_SYNC_CHANNEL } from "../../shared/ipc";
import type { BootstrapAppearance } from "../settings/appearance-bootstrap";
import { mainWindowChromeOptions } from "../shell/main-window-chrome";
import {
  applyWindowControl,
  type ControllableWindow,
} from "../shell/window-controls-bridge";
import {
  attachWindowFrameSync,
  installWindowFrameSync,
  WINDOW_EDGE_PLATFORMS,
  type WindowCreatingApp,
} from "../shell/window-frame-sync";

const originalPlatform = process.platform;

const appearance = {
  theme: "dark",
  darkTheme: "tangerine-dark",
  lightTheme: "tangerine-light",
  density: "mission-control",
  sidebarTextSize: "medium",
  transcriptTextSize: "medium",
} as unknown as BootstrapAppearance;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });
}

afterEach(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: originalPlatform,
  });
  vi.resetModules();
});

type Listener = (...args: unknown[]) => void;

type SimulatedWindow = {
  id: number;
  destroyed: boolean;
  contentsDestroyed: boolean;
  maximized: boolean;
  minimized: boolean;
  maximizable: boolean;
  minimizable: boolean;
  wmDeclinesMaximize: boolean;
  closed: boolean;
  lastSentMaximized: boolean | undefined;
  sendCount: number;
  sendErrors: number;
  window: BrowserWindow & ControllableWindow;
  emitWindow: (event: string) => void;
  emitContents: (event: string) => void;
};

function createSimulatedWindow(
  id: number,
  options: {
    maximizable: boolean;
    minimizable: boolean;
    initiallyMaximized: boolean;
    wmDeclinesMaximize: boolean;
  },
): SimulatedWindow {
  const windowListeners = new Map<string, Listener[]>();
  const contentsListeners = new Map<string, Listener[]>();

  const emit = (map: Map<string, Listener[]>, event: string) => {
    for (const listener of [...(map.get(event) ?? [])]) {
      listener();
    }
  };

  const sim: SimulatedWindow = {
    id,
    destroyed: false,
    contentsDestroyed: false,
    maximized: options.initiallyMaximized,
    minimized: false,
    maximizable: options.maximizable,
    minimizable: options.minimizable,
    wmDeclinesMaximize: options.wmDeclinesMaximize,
    closed: false,
    lastSentMaximized: undefined,
    sendCount: 0,
    sendErrors: 0,
    window: undefined as unknown as BrowserWindow & ControllableWindow,
    emitWindow: (event: string) => emit(windowListeners, event),
    emitContents: (event: string) => emit(contentsListeners, event),
  };

  const add = (map: Map<string, Listener[]>) => (event: string, listener: Listener) => {
    map.set(event, [...(map.get(event) ?? []), listener]);
  };
  const addOnce = (map: Map<string, Listener[]>) => (event: string, listener: Listener) => {
    const wrapped: Listener = (...args) => {
      map.set(event, (map.get(event) ?? []).filter((fn) => fn !== wrapped));
      listener(...args);
    };
    add(map)(event, wrapped);
  };

  sim.window = {
    id,
    on: add(windowListeners),
    once: addOnce(windowListeners),
    isDestroyed: () => sim.destroyed,
    isMaximized: () => sim.maximized,
    isMaximizable: () => sim.maximizable,
    isMinimizable: () => sim.minimizable,
    isMinimized: () => sim.minimized,
    minimize: () => {
      sim.minimized = true;
    },
    maximize: () => {
      if (sim.wmDeclinesMaximize) return;
      sim.maximized = true;
      sim.emitWindow("maximize");
    },
    unmaximize: () => {
      sim.maximized = false;
      sim.emitWindow("unmaximize");
    },
    close: () => {
      sim.closed = true;
      sim.destroyed = true;
      sim.contentsDestroyed = true;
      sim.emitWindow("closed");
    },
    setTitle: () => {},
    getTitle: () => "",
    setAutoHideMenuBar: () => {},
    setMenuBarVisibility: () => {},
    webContents: {
      on: add(contentsListeners),
      once: addOnce(contentsListeners),
      isDestroyed: () => sim.contentsDestroyed,
      send: (channel: string, payload: { maximized: boolean }) => {
        if (sim.contentsDestroyed) {
          sim.sendErrors += 1;
          throw new Error("Object has been destroyed");
        }
        if (channel === WINDOW_FRAME_SYNC_CHANNEL) {
          sim.sendCount += 1;
          sim.lastSentMaximized = payload.maximized;
        }
      },
    },
  } as unknown as BrowserWindow & ControllableWindow;

  return sim;
}

type FrameCommand =
  | { kind: "control"; slot: number; action: unknown }
  | { kind: "wmMaximize"; slot: number }
  | { kind: "wmUnmaximize"; slot: number }
  | { kind: "spuriousEvent"; slot: number; event: "maximize" | "unmaximize" }
  | { kind: "reload"; slot: number }
  | { kind: "duplicateAttach"; slot: number }
  | { kind: "destroyContentsOnly"; slot: number }
  | { kind: "destroyWindow"; slot: number };

const frameCommandArb: fc.Arbitrary<FrameCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("control" as const),
    slot: fc.integer({ min: 0, max: 3 }),
    action: fc.constantFrom(
      "minimize",
      "toggle-maximize",
      "close",
      "quit",
      undefined,
      null,
      42,
    ),
  }),
  fc.record({ kind: fc.constant("wmMaximize" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("wmUnmaximize" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({
    kind: fc.constant("spuriousEvent" as const),
    slot: fc.integer({ min: 0, max: 3 }),
    event: fc.constantFrom("maximize" as const, "unmaximize" as const),
  }),
  fc.record({ kind: fc.constant("reload" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("duplicateAttach" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("destroyContentsOnly" as const), slot: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("destroyWindow" as const), slot: fc.integer({ min: 0, max: 3 }) }),
);

const windowSpecArb = fc.record({
  maximizable: fc.boolean(),
  minimizable: fc.boolean(),
  initiallyMaximized: fc.boolean(),
  wmDeclinesMaximize: fc.boolean(),
});

function replayFrameScenario(
  platform: NodeJS.Platform,
  specs: Array<{
    maximizable: boolean;
    minimizable: boolean;
    initiallyMaximized: boolean;
    wmDeclinesMaximize: boolean;
  }>,
  commands: FrameCommand[],
): void {
  const createdListeners: Array<(event: unknown, window: BrowserWindow) => void> = [];
  const app: WindowCreatingApp = {
    on: ((event: string, listener: (event: unknown, window: BrowserWindow) => void) => {
      if (event === "browser-window-created") createdListeners.push(listener);
      return app;
    }) as WindowCreatingApp["on"],
  };

  installWindowFrameSync(app, platform);
  const edgeSyncEnabled = WINDOW_EDGE_PLATFORMS.has(platform);

  const windows = specs.map((spec, index) => {
    const sim = createSimulatedWindow(index + 1, spec);
    for (const listener of createdListeners) listener({}, sim.window);
    // Simulate initial page finish load.
    sim.emitContents("did-finish-load");
    return sim;
  });

  // Oracle: after initial load on edge-sync platforms, each window's renderer
  // matches its true maximized state and received at most 1 sync message.
  for (const sim of windows) {
    if (edgeSyncEnabled) {
      expect(sim.lastSentMaximized).toBe(sim.maximized);
      expect(sim.sendCount).toBe(1);
    } else {
      expect(sim.sendCount).toBe(0);
    }
  }

  for (const cmd of commands) {
    const sim = windows[cmd.slot % windows.length]!;
    const before = {
      destroyed: sim.destroyed,
      contentsDestroyed: sim.contentsDestroyed,
      maximized: sim.maximized,
      minimized: sim.minimized,
      sendCount: sim.sendCount,
      otherSendCounts: windows.map((other) => other.sendCount),
    };

    if (cmd.kind === "control") {
      applyWindowControl(sim.window, cmd.action);

      // Invariant 1: destroyed window ignores all controls.
      if (before.destroyed) {
        expect(sim.minimized).toBe(before.minimized);
        expect(sim.maximized).toBe(before.maximized);
      } else if (cmd.action === "minimize") {
        // Invariant 2: non-minimizable window never minimizes via IPC.
        expect(sim.minimized).toBe(sim.minimizable ? true : before.minimized);
      } else if (cmd.action === "toggle-maximize") {
        // Invariant 3: non-maximizable window can unmaximize if externally
        // maximized, but never transitions from restored -> maximized.
        if (before.maximized) {
          expect(sim.maximized).toBe(false);
        } else if (!sim.maximizable || sim.wmDeclinesMaximize) {
          expect(sim.maximized).toBe(false);
        } else {
          expect(sim.maximized).toBe(true);
        }
      } else if (cmd.action === "close") {
        expect(sim.destroyed).toBe(true);
      } else {
        // Unknown action is a complete no-op.
        expect(sim.minimized).toBe(before.minimized);
        expect(sim.maximized).toBe(before.maximized);
        expect(sim.destroyed).toBe(before.destroyed);
      }
    } else if (cmd.kind === "wmMaximize") {
      if (!sim.destroyed) {
        sim.maximized = true;
        sim.emitWindow("maximize");
      }
    } else if (cmd.kind === "wmUnmaximize") {
      if (!sim.destroyed) {
        sim.maximized = false;
        sim.emitWindow("unmaximize");
      }
    } else if (cmd.kind === "spuriousEvent") {
      sim.emitWindow(cmd.event);
    } else if (cmd.kind === "reload") {
      sim.emitContents("did-finish-load");
    } else if (cmd.kind === "duplicateAttach") {
      attachWindowFrameSync(sim.window);
    } else if (cmd.kind === "destroyContentsOnly") {
      sim.contentsDestroyed = true;
    } else if (cmd.kind === "destroyWindow") {
      sim.destroyed = true;
      sim.contentsDestroyed = true;
    }

    // Invariant 4: never throws or sends to a destroyed webContents.
    expect(sim.sendErrors).toBe(0);

    // Invariant 5: single-window isolation — an event on one window never
    // sends an IPC message to any other window.
    for (let i = 0; i < windows.length; i += 1) {
      if (windows[i] === sim) continue;
      expect(windows[i]!.sendCount).toBe(before.otherSendCounts[i]);
    }

    // Invariant 6: duplicate attach never multiplies sends (at most 1 send per
    // single transition/reload step).
    expect(sim.sendCount - before.sendCount).toBeLessThanOrEqual(1);

    // Invariant 7: live renderer state matches true window state whenever a
    // live window with live webContents processed a frame event or reload.
    if (
      edgeSyncEnabled
      && !sim.destroyed
      && !sim.contentsDestroyed
      && (cmd.kind === "wmMaximize"
        || cmd.kind === "wmUnmaximize"
        || cmd.kind === "spuriousEvent"
        || cmd.kind === "reload")
    ) {
      expect(sim.lastSentMaximized).toBe(sim.maximized);
    }
  }
}

describe("window chrome lifecycle model and scaling", () => {
  it("keeps main and auxiliary chrome aligned across platforms", async () => {
    for (const platform of ["darwin", "win32", "linux", "freebsd"] as const) {
      setPlatform(platform);
      vi.resetModules();
      const { auxiliaryWindowChromeOptions } = await import(
        "../shell/auxiliary-window-chrome"
      );
      const main = mainWindowChromeOptions(appearance, platform);
      const aux = auxiliaryWindowChromeOptions();

      if (platform === "darwin") {
        expect(main.titleBarStyle).toBe("hiddenInset");
        expect(aux.titleBarStyle).toBe("hiddenInset");
        expect(aux.trafficLightPosition).toEqual(main.trafficLightPosition);
      } else if (platform === "win32") {
        expect(main.titleBarStyle).toBe("hidden");
        expect(aux.titleBarStyle).toBe("hidden");
        expect(main.titleBarOverlay).toBeDefined();
        expect(aux.titleBarOverlay).toBeDefined();
      } else if (platform === "linux") {
        expect(main).toEqual({ titleBarStyle: "hidden", roundedCorners: false });
        expect(aux).toEqual({ titleBarStyle: "hidden", roundedCorners: false });
      } else {
        expect(main.titleBarStyle).toBeUndefined();
        expect(aux.titleBarStyle).toBeUndefined();
        expect(aux.autoHideMenuBar).toBe(true);
      }
    }
  });

  // Pinned counterexamples caught by the model search:
  it("keeps attachWindowFrameSync idempotent on duplicate attach", () => {
    replayFrameScenario(
      "linux",
      [{ maximizable: false, minimizable: false, initiallyMaximized: false, wmDeclinesMaximize: false }],
      [{ kind: "duplicateAttach", slot: 0 }, { kind: "wmMaximize", slot: 0 }],
    );
  });

  it("skips sends when webContents is destroyed before the BrowserWindow", () => {
    replayFrameScenario(
      "linux",
      [{ maximizable: true, minimizable: true, initiallyMaximized: false, wmDeclinesMaximize: false }],
      [{ kind: "destroyContentsOnly", slot: 0 }, { kind: "wmMaximize", slot: 0 }],
    );
  });

  it("ignores minimize when isMinimizable is false and allows unmaximize on externally maximized fixed windows", () => {
    replayFrameScenario(
      "linux",
      [{ maximizable: false, minimizable: false, initiallyMaximized: true, wmDeclinesMaximize: false }],
      [
        { kind: "control", slot: 0, action: "minimize" },
        { kind: "control", slot: 0, action: "toggle-maximize" },
        { kind: "control", slot: 0, action: "toggle-maximize" },
      ],
    );
  });

  it("preserves control guards, teardown safety, idempotence, and isolation across generated sequences", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<NodeJS.Platform>("linux", "win32", "darwin", "freebsd"),
        fc.array(windowSpecArb, { minLength: 1, maxLength: 4, size: "max" }),
        fc.array(frameCommandArb, { minLength: 1, maxLength: 40, size: "max" }),
        replayFrameScenario,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("scales window frame sync O(1) per transition regardless of open window count", () => {
    for (const n of [10, 40, 80]) {
      const createdListeners: Array<(event: unknown, window: BrowserWindow) => void> = [];
      const app: WindowCreatingApp = {
        on: ((event: string, listener: (event: unknown, window: BrowserWindow) => void) => {
          if (event === "browser-window-created") createdListeners.push(listener);
          return app;
        }) as WindowCreatingApp["on"],
      };
      installWindowFrameSync(app, "linux");

      const sims = Array.from({ length: n }, (_, index) => {
        const sim = createSimulatedWindow(index + 1, {
          maximizable: true,
          minimizable: true,
          initiallyMaximized: false,
          wmDeclinesMaximize: false,
        });
        for (const listener of createdListeners) listener({}, sim.window);
        // Attach twice to ensure idempotence holds at scale too.
        attachWindowFrameSync(sim.window);
        return sim;
      });

      const target = sims[0]!;
      target.maximized = true;
      target.emitWindow("maximize");

      const totalSends = sims.reduce((sum, s) => sum + s.sendCount, 0);
      expect(totalSends).toBe(1);
      expect(target.sendCount).toBe(1);
    }
  });

  it("cleans up auxiliary chrome registries on close so menu reapply stays O(live)", async () => {
    setPlatform("linux");
    const {
      hideAuxiliaryWindowMenuBar,
      reapplyAuxiliaryWindowMenuBars,
      registerAuxiliaryWindowTitle,
      updateAuxiliaryWindowTitle,
    } = await import("../shell/auxiliary-window-chrome");

    for (const n of [10, 40]) {
      let reapplyCalls = 0;
      const sims = Array.from({ length: n }, (_, index) => {
        const sim = createSimulatedWindow(index + 100, {
          maximizable: true,
          minimizable: true,
          initiallyMaximized: false,
          wmDeclinesMaximize: false,
        });
        sim.window.setMenuBarVisibility = () => {
          reapplyCalls += 1;
        };
        registerAuxiliaryWindowTitle(sim.window, `Window ${index}`);
        updateAuxiliaryWindowTitle(sim.window, `Window ${index} updated`);
        hideAuxiliaryWindowMenuBar(sim.window);
        return sim;
      });

      reapplyCalls = 0;
      reapplyAuxiliaryWindowMenuBars();
      expect(reapplyCalls).toBe(n);

      // Close all but 2 windows; reapply must touch only the 2 live windows.
      for (const sim of sims.slice(2)) {
        sim.window.close();
      }
      reapplyCalls = 0;
      reapplyAuxiliaryWindowMenuBars();
      expect(reapplyCalls).toBe(2);

      // Close the last 2 so registries return to 0.
      for (const sim of sims.slice(0, 2)) {
        sim.window.close();
      }
      reapplyCalls = 0;
      reapplyAuxiliaryWindowMenuBars();
      expect(reapplyCalls).toBe(0);
    }
  });
});
