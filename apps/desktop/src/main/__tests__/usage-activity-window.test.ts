import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    options: Record<string, unknown>; webContents: { id: number; send: ReturnType<typeof vi.fn> }; on: ReturnType<typeof vi.fn>;
    loadFile: ReturnType<typeof vi.fn>; loadURL: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>; isAlwaysOnTop: () => boolean; isDestroyed: () => boolean;
  }>,
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    webContents = { id: state.windows.length + 1, send: vi.fn() };
    on = vi.fn();
    loadFile = vi.fn();
    loadURL = vi.fn();
    private topmost = false;
    setAlwaysOnTop = vi.fn((enabled: boolean) => { this.topmost = enabled; });
    isAlwaysOnTop = () => this.topmost;
    isDestroyed = () => false;
    constructor(public options: Record<string, unknown>) { state.windows.push(this); }
  },
}));
vi.mock("../shell/window", () => ({
  applyWindowSecurityHardening: vi.fn(), rendererPreloadWebPreferences: () => ({ preload: "/fixture/preload.js", nodeIntegrationInSubFrames: true }),
  getRendererEntry: () => ({ kind: "file", value: "/fixture/index.html" }),
}));
vi.mock("../shell/window-channels", () => ({ WINDOW_KIND_USAGE_ACTIVITY: "usage-activity", registerWindowChannels: vi.fn() }));
vi.mock("../settings/appearance-bootstrap", () => ({ readBootstrapAppearance: () => ({}), themedWindowAdditionalArguments: () => [] }));
vi.mock("../shell/native-appearance", () => ({ themedWindowBackgroundColor: () => "theme-background" }));
vi.mock("../shell/auxiliary-window-chrome", () => ({
  auxiliaryWindowChromeOptions: () => ({ titleBarStyle: "hiddenInset" }),
  hideAuxiliaryWindowMenuBar: vi.fn(), registerAuxiliaryWindowTitle: vi.fn(),
  setAuxiliaryWindowAlwaysOnTop: (window: { setAlwaysOnTop: (enabled: boolean) => void }, enabled: boolean) => window.setAlwaysOnTop(enabled),
  showAndFocusAuxiliaryWindow: vi.fn(), showAuxiliaryWindowWhenReady: vi.fn(),
}));
vi.mock("../shell/window-placement", () => ({ placementForSourceDisplay: () => ({}), positionWindowForSourceDisplay: vi.fn(), sourceWindowForPlacement: () => undefined }));

beforeEach(() => { state.windows.length = 0; vi.resetModules(); });

describe("Usage Activity native window", () => {
  it("creates one independent secure themed window and focuses it on repeated open", async () => {
    const { showUsageActivityWindow } = await import("../shell/usage-activity-window");
    const { showAndFocusAuxiliaryWindow } = await import("../shell/auxiliary-window-chrome");
    const { registerWindowChannels } = await import("../shell/window-channels");
    showUsageActivityWindow();
    showUsageActivityWindow();
    expect(state.windows).toHaveLength(1);
    expect(state.windows[0].options).toMatchObject({
      title: "Usage Activity", width: 1180, height: 820, show: false,
      backgroundColor: "theme-background", titleBarStyle: "hiddenInset",
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    expect(state.windows[0].options).not.toHaveProperty("parent");
    expect(state.windows[0].loadFile).toHaveBeenCalledWith("/fixture/index.html", { hash: "usage-activity" });
    expect(showAndFocusAuxiliaryWindow).toHaveBeenCalledWith(state.windows[0]);
    expect(registerWindowChannels).toHaveBeenCalledWith(state.windows[0], "usage-activity", ["appearance:changed"]);
    const closed = state.windows[0].on.mock.calls.find(([name]) => name === "closed")![1];
    closed();
    showUsageActivityWindow();
    expect(state.windows).toHaveLength(2);
  });

  it("opens on a provider's limits, and tells an open window to focus another", async () => {
    const { showUsageActivityWindow } = await import("../shell/usage-activity-window");
    showUsageActivityWindow({}, { provider: "anthropic" });
    expect(state.windows[0].loadFile).toHaveBeenCalledWith("/fixture/index.html", { hash: "usage-activity?provider=anthropic" });
    expect(state.windows[0].webContents.send).not.toHaveBeenCalled();
    showUsageActivityWindow({}, { provider: "openai" });
    showUsageActivityWindow();
    expect(state.windows).toHaveLength(1);
    expect(state.windows[0].webContents.send.mock.calls).toEqual([["usage-activity:focusProvider", "openai"]]);
  });
});
