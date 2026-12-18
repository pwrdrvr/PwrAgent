import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const shellDir = path.resolve(testDir, "../shell");

const originalPlatform = process.platform;

type TestBrowserWindow = BrowserWindow & {
  emitWebContentsEvent: (event: string) => void;
  emitWindowEvent: (event: string) => void;
};

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform,
  });
}

function createWindow(state: { fullScreen?: boolean; fullScreenable?: boolean } = {}): TestBrowserWindow {
  const windowListeners = new Map<string, Array<() => void>>();
  const webContentsListeners = new Map<string, Array<() => void>>();
  const window = {
    emitWebContentsEvent: (event: string) => {
      for (const listener of webContentsListeners.get(event) ?? []) {
        listener();
      }
    },
    emitWindowEvent: (event: string) => {
      for (const listener of windowListeners.get(event) ?? []) {
        listener();
      }
    },
    id: 41,
    focus: vi.fn(),
    isAlwaysOnTop: vi.fn(() => false),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => state.fullScreen ?? false),
    isFullScreenable: vi.fn(() => state.fullScreenable ?? false),
    isMinimized: vi.fn(() => false),
    moveTop: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      windowListeners.set(event, [
        ...(windowListeners.get(event) ?? []),
        listener,
      ]);
    }),
    once: vi.fn((event: string, listener: () => void) => {
      windowListeners.set(event, [
        ...(windowListeners.get(event) ?? []),
        listener,
      ]);
    }),
    restore: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setFullScreen: vi.fn((value: boolean) => { state.fullScreen = value; }),
    setFullScreenable: vi.fn((value: boolean) => { state.fullScreenable = value; }),
    show: vi.fn(),
    webContents: {
      on: vi.fn(),
      send: vi.fn(),
      once: vi.fn((event: string, listener: () => void) => {
        webContentsListeners.set(event, [
          ...(webContentsListeners.get(event) ?? []),
          listener,
        ]);
      }),
    },
  };

  return window as unknown as TestBrowserWindow;
}

afterEach(() => {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: originalPlatform,
  });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("auxiliary window chrome", () => {
  it("trades native fullscreen for windowed zoom on macOS secondary windows", async () => {
    setPlatform("darwin");
    const { auxiliaryWindowChromeOptions } = await import(
      "../shell/auxiliary-window-chrome"
    );

    const options = auxiliaryWindowChromeOptions();

    // Fullscreen off → the green traffic light reverts to a windowed
    // Zoom. `maximizable` stays true so the button isn't greyed out.
    expect(options.fullscreenable).toBe(false);
    expect(options.maximizable).toBe(true);
    expect(options.titleBarStyle).toBe("hiddenInset");
  });

  it("lets only an unpackaged E2E launch that asks for it size a window past the screen", async () => {
    const { e2eLargerThanScreenOption } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const unpackaged = () => false;
    const packaged = () => true;

    expect(e2eLargerThanScreenOption(unpackaged)).toEqual({ enableLargerThanScreen: false });

    vi.stubEnv("PWRAGENT_E2E", "1");
    expect(e2eLargerThanScreenOption(unpackaged)).toEqual({ enableLargerThanScreen: false });

    vi.stubEnv("PWRAGENT_E2E_LARGER_THAN_SCREEN", "1");
    expect(e2eLargerThanScreenOption(unpackaged)).toEqual({ enableLargerThanScreen: true });
    expect(e2eLargerThanScreenOption(packaged)).toEqual({ enableLargerThanScreen: false });

    vi.stubEnv("PWRAGENT_E2E", undefined);
    expect(e2eLargerThanScreenOption(unpackaged)).toEqual({ enableLargerThanScreen: false });
  });

  it("gives Linux secondary windows a square frameless chrome without constraining fullscreen/maximize", async () => {
    setPlatform("linux");
    const { auxiliaryWindowChromeOptions } = await import(
      "../shell/auxiliary-window-chrome"
    );

    const options = auxiliaryWindowChromeOptions();

    expect(options).toEqual({
      titleBarStyle: "hidden",
      roundedCorners: false,
    });
    expect(options.fullscreenable).toBeUndefined();
    expect(options.maximizable).toBeUndefined();
  });

  it("wires every auxiliary window creator through auxiliaryWindowChromeOptions", () => {
    // Structural contract: every secondary BrowserWindow in shell/ shares one
    // per-platform chrome helper so none can drift back into a native OS frame
    // wrapping a painted `.activity-titlebar`.
    const windowFiles = readdirSync(shellDir)
      .filter((entry) => entry.endsWith("-window.ts"))
      .sort();
    expect(windowFiles.length).toBeGreaterThan(0);

    const missingChrome: string[] = [];
    for (const file of windowFiles) {
      const source = readFileSync(path.join(shellDir, file), "utf8");
      if (!source.includes("new BrowserWindow(")) continue;
      if (!source.includes("...auxiliaryWindowChromeOptions()")) {
        missingChrome.push(file);
      }
    }
    expect(missingChrome).toEqual([]);

    // The frameless quit confirmation dialog draws its own square 1px border
    // and must also keep roundedCorners off on Linux Electron 43+.
    const quitDialogSource = readFileSync(
      path.join(shellDir, "quit-confirmation-dialog.ts"),
      "utf8",
    );
    expect(quitDialogSource).toContain("roundedCorners: false");
  });

  it("retries Linux raises after the window has had time to map", async () => {
    vi.useFakeTimers();
    setPlatform("linux");
    const { showAndFocusAuxiliaryWindow } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAndFocusAuxiliaryWindow(window);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(window.moveTop).not.toHaveBeenCalled();
    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true);

    vi.advanceTimersByTime(100);
    expect(window.show).toHaveBeenCalledTimes(2);
    expect(window.focus).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(250);
    expect(window.show).toHaveBeenCalledTimes(3);
    expect(window.focus).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(450);
    expect(window.show).toHaveBeenCalledTimes(4);
    expect(window.focus).toHaveBeenCalledTimes(4);
  });

  it("uses moveTop without delayed retries when the platform supports it", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAndFocusAuxiliaryWindow } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAndFocusAuxiliaryWindow(window);
    vi.runOnlyPendingTimers();

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
    expect(window.moveTop).toHaveBeenCalledTimes(1);
    expect(window.setAlwaysOnTop).not.toHaveBeenCalled();
  });

  it("shows first-open windows on ready-to-show", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAuxiliaryWindowWhenReady } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAuxiliaryWindowWhenReady(window);

    expect(window.show).not.toHaveBeenCalled();
    window.emitWindowEvent("ready-to-show");

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it("does not refocus when load finishes after ready-to-show already showed the window", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAuxiliaryWindowWhenReady } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAuxiliaryWindowWhenReady(window);
    window.emitWindowEvent("ready-to-show");
    window.emitWebContentsEvent("did-finish-load");
    vi.advanceTimersByTime(100);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it("shows after load and does not refocus from the fallback", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAuxiliaryWindowWhenReady } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAuxiliaryWindowWhenReady(window);
    window.emitWebContentsEvent("did-finish-load");
    vi.advanceTimersByTime(100);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(900);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });

  it("shows first-open windows from a timed fallback", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAuxiliaryWindowWhenReady } = await import(
      "../shell/auxiliary-window-chrome"
    );
    const window = createWindow();

    showAuxiliaryWindowWhenReady(window);
    vi.advanceTimersByTime(999);

    expect(window.show).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(window.show).toHaveBeenCalledTimes(1);
    expect(window.focus).toHaveBeenCalledTimes(1);
  });
});

it("keeps an explicit topmost choice after a pending Linux raise pulse", async () => {
  vi.useFakeTimers();
  setPlatform("linux");
  const { showAndFocusAuxiliaryWindow, setAuxiliaryWindowAlwaysOnTop } = await import("../shell/auxiliary-window-chrome");
  const window = createWindow();
  showAndFocusAuxiliaryWindow(window);
  vi.advanceTimersByTime(100);
  setAuxiliaryWindowAlwaysOnTop(window, true);
  vi.mocked(window.setAlwaysOnTop).mockClear();
  vi.advanceTimersByTime(1_000);
  expect(window.setAlwaysOnTop).not.toHaveBeenCalledWith(false);
  setAuxiliaryWindowAlwaysOnTop(window, false);
  expect(window.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
});

// Measured on the macOS E2E VM: a window that cannot go full screen, shown
// over a full-screen main window, stayed drawn above it after the main window
// took focus again; a full-screenable one opened in its own Space instead.
describe("following a full-screen source window on macOS", () => {
  it("lets the new window go full screen, then makes it a windowed helper again", async () => {
    setPlatform("darwin");
    const { followSourceFullScreen } = await import("../shell/auxiliary-window-chrome");
    const window = createWindow();
    const source = createWindow({ fullScreen: true, fullScreenable: true });

    followSourceFullScreen(window, source);

    expect(window.setFullScreenable).toHaveBeenCalledWith(true);
    window.emitWindowEvent("show");
    expect(window.setFullScreen).toHaveBeenCalledWith(true);
    window.emitWindowEvent("leave-full-screen");
    expect(window.setFullScreenable).toHaveBeenLastCalledWith(false);
  });

  it("leaves the window as it is when the source is not full screen", async () => {
    setPlatform("darwin");
    const { followSourceFullScreen } = await import("../shell/auxiliary-window-chrome");
    const window = createWindow();

    followSourceFullScreen(window, createWindow({ fullScreenable: true }));
    followSourceFullScreen(window, undefined);

    expect(window.setFullScreenable).not.toHaveBeenCalled();
  });

  it("keeps the rules of a window that may already go full screen", async () => {
    setPlatform("darwin");
    const { followSourceFullScreen } = await import("../shell/auxiliary-window-chrome");
    const starMap = createWindow({ fullScreenable: true });

    followSourceFullScreen(starMap, createWindow({ fullScreen: true, fullScreenable: true }));
    starMap.emitWindowEvent("leave-full-screen");

    expect(starMap.setFullScreenable).not.toHaveBeenCalled();
  });

  it("does nothing outside macOS", async () => {
    setPlatform("win32");
    const { followSourceFullScreen } = await import("../shell/auxiliary-window-chrome");
    const window = createWindow();

    followSourceFullScreen(window, createWindow({ fullScreen: true, fullScreenable: true }));

    expect(window.setFullScreenable).not.toHaveBeenCalled();
  });

  it("follows the source passed to showAuxiliaryWindowWhenReady before the window shows", async () => {
    vi.useFakeTimers();
    setPlatform("darwin");
    const { showAuxiliaryWindowWhenReady } = await import("../shell/auxiliary-window-chrome");
    const window = createWindow();

    showAuxiliaryWindowWhenReady(window, createWindow({ fullScreen: true, fullScreenable: true }));

    expect(window.setFullScreenable).toHaveBeenCalledWith(true);
    expect(window.show).not.toHaveBeenCalled();
  });
});
