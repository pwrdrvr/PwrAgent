import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { automationsWindowReady, showAutomationsWindow } from "../shell/automations-window";

const home = mkdtempSync(join(tmpdir(), "automations-window-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const windows: FakeWindow[] = [];
class FakeWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { send: vi.fn() });
  loadURL = vi.fn();
  isDestroyed = () => false;
  isMinimized = () => false;
  getNormalBounds = () => ({ width: 620, height: 510, x: 5000, y: 5000 });
  constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
    super();
    windows.push(this);
  }
}

vi.mock("electron", () => ({
  app: {},
  get BrowserWindow() { return FakeWindow; },
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }) },
}));
vi.mock("../profile", () => ({ resolveActiveProfilePath: () => join(home, "bounds.json") }));
vi.mock("../settings/appearance-bootstrap", () => ({
  readBootstrapAppearance: vi.fn(), themedWindowAdditionalArguments: vi.fn(),
}));
vi.mock("../shell/native-appearance", () => ({ themedWindowBackgroundColor: vi.fn() }));
vi.mock("../shell/window", () => ({
  applyWindowSecurityHardening: vi.fn(), rendererPreloadWebPreferences: vi.fn(),
  getRendererEntry: () => ({ kind: "url", value: "http://localhost/" }),
}));
vi.mock("../shell/window-placement", () => ({ placementForSourceDisplay: vi.fn(), sourceWindowForPlacement: vi.fn() }));
vi.mock("../shell/window-channels", () => ({ registerWindowChannels: vi.fn(), WINDOW_KIND_AUTOMATIONS: "automations" }));
vi.mock("../shell/auxiliary-window-chrome", () => ({
  auxiliaryWindowChromeOptions: vi.fn(), e2eLargerThanScreenOption: vi.fn(), hideAuxiliaryWindowMenuBar: vi.fn(),
  registerAuxiliaryWindowTitle: vi.fn(), showAndFocusAuxiliaryWindow: vi.fn(), showAuxiliaryWindowWhenReady: vi.fn(),
}));

function ready(window: FakeWindow) {
  automationsWindowReady(window.webContents as unknown as Electron.WebContents);
}

it.each([4, 8, 16])("coalesces %i cold destinations, preserves hot state and isolates retired senders", count => {
  const start = windows.length;
  const target = (index: number) => ({ section: "workflows" as const, project: String(index) });
  for (let i = 0; i < count; ++i) showAutomationsWindow({}, target(i));
  const current = windows[start];
  expect(windows.length - start).toBe(1);
  expect(current.loadURL).toHaveBeenCalledExactlyOnceWith("http://localhost/#automations?section=workflows");
  expect(current.webContents.send).not.toHaveBeenCalled();
  ready(current);
  ready(current);
  for (let i = 0; i < count; ++i) showAutomationsWindow({});
  expect(current.webContents.send).toHaveBeenCalledExactlyOnceWith("automations:open", target(count - 1));
  showAutomationsWindow({}, target(count));
  expect(current.webContents.send).toHaveBeenLastCalledWith("automations:open", target(count));
  current.emit("close");
  current.emit("closed");
  showAutomationsWindow({}, { section: "agents" });
  const next = windows[start + 1];
  expect(next.options).toMatchObject({ width: 620, height: 510, x: 580, y: 290 });
  ready(current);
  expect(next.webContents.send).not.toHaveBeenCalled();
  ready(next);
  expect(next.webContents.send).toHaveBeenCalledExactlyOnceWith("automations:open", { section: "agents" });
  next.emit("closed");
});

it("restores the last resize when renderer teardown skips the native close event", () => {
  showAutomationsWindow({});
  const current = windows.at(-1)!;
  current.getNormalBounds = () => ({ x: 40, y: 50, width: 420, height: 480 });
  current.emit("resize");
  current.emit("closed");
  showAutomationsWindow({});
  expect(windows.at(-1)?.options).toMatchObject({ x: 40, y: 50, width: 420, height: 480 });
  windows.at(-1)!.emit("closed");
});
