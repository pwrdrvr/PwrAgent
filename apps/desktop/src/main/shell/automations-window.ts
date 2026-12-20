import { app, BrowserWindow, screen, type Rectangle } from "electron";
import { readBootstrapAppearance, themedWindowAdditionalArguments } from "../settings/appearance-bootstrap";
import {
  auxiliaryWindowChromeOptions,
  e2eLargerThanScreenOption,
  hideAuxiliaryWindowMenuBar,
  registerAuxiliaryWindowTitle,
  showAndFocusAuxiliaryWindow,
  showAuxiliaryWindowWhenReady,
} from "./auxiliary-window-chrome";
import { AGENT_EVENT_CHANNEL, APPEARANCE_CHANGED_EVENT_CHANNEL, SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  AUTOMATIONS_OPEN_CHANNEL } from "../../shared/ipc";
import type { AutomationsDestination } from "../../shared/automations-window";
import { readFileSync, writeFileSync } from "node:fs";
import { resolveActiveProfilePath } from "../profile";
import { themedWindowBackgroundColor } from "./native-appearance";
import { applyWindowSecurityHardening, getRendererEntry, rendererPreloadWebPreferences } from "./window";
import { registerWindowChannels, WINDOW_KIND_AUTOMATIONS } from "./window-channels";
import { placementForSourceDisplay, sourceWindowForPlacement, type WindowPlacementSource } from "./window-placement";

let automationsWindow: BrowserWindow | undefined;

let ready = false;
let pending: AutomationsDestination | undefined;

function boundsPath() {
  return resolveActiveProfilePath("state/automations-window.json");
}

function restoredBounds(): Rectangle | undefined {
  try {
    const bounds: Rectangle = JSON.parse(readFileSync(boundsPath(), "utf8"));
    const { x, y, width, height } = bounds;
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 420 || height < 480) return;
    const area = screen.getDisplayMatching(bounds).workArea;
    return {
      x: Math.max(area.x, Math.min(x, area.x + Math.max(0, area.width - width))),
      y: Math.max(area.y, Math.min(y, area.y + Math.max(0, area.height - height))),
      width: Math.min(width, area.width),
      height: Math.min(height, area.height),
    };
  } catch {
    return undefined;
  }
}

export function automationsWindowReady(sender: Electron.WebContents): void {
  if (automationsWindow?.webContents !== sender) return;
  ready = true;
  if (pending) sender.send(AUTOMATIONS_OPEN_CHANNEL, pending);
  pending = undefined;
}

export function showAutomationsWindow(source: WindowPlacementSource, destination?: AutomationsDestination): void {
  if (automationsWindow && !automationsWindow.isDestroyed()) {
    if (destination) {
      if (ready) automationsWindow.webContents.send(AUTOMATIONS_OPEN_CHANNEL, destination);
      else pending = destination;
    }
    if (automationsWindow.isMinimized()) automationsWindow.restore();
    showAndFocusAuxiliaryWindow(automationsWindow);
    return;
  }

  pending = destination;
  ready = false;
  const width = 1_180;
  const height = 780;
  const appearance = readBootstrapAppearance();
  const window = new BrowserWindow({
    ...placementForSourceDisplay(width, height, source),
    width,
    height,
    ...restoredBounds(),
    minWidth: 420,
    minHeight: 480,
    title: "Automations",
    show: false,
    ...auxiliaryWindowChromeOptions(),
    ...e2eLargerThanScreenOption(() => app.isPackaged),
    backgroundColor: themedWindowBackgroundColor(appearance),
    webPreferences: {
      ...rendererPreloadWebPreferences(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: themedWindowAdditionalArguments(appearance),
    },
  });

  automationsWindow = window;
  window.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace && automationsWindow === window) ready = false;
  });
  // A destroyed WebContents can close its native window without "close".
  // Capture geometry while the window is alive and write it once on teardown.
  let lastBounds: Rectangle | undefined;
  const rememberBounds = () => {
    if (!window.isDestroyed()) lastBounds = window.getNormalBounds();
  };
  window.on("resize", rememberBounds);
  window.on("move", rememberBounds);
  window.on("close", rememberBounds);
  window.once("closed", () => {
    if (automationsWindow !== window) return;
    try {
      if (lastBounds) writeFileSync(boundsPath(), JSON.stringify(lastBounds));
    } catch (error) {
      console.warn("Could not save Automations window bounds", error);
    }
    automationsWindow = undefined;
    pending = undefined;
    ready = false;
  });
  registerAuxiliaryWindowTitle(window, "Automations");
  hideAuxiliaryWindowMenuBar(window);
  applyWindowSecurityHardening(window);
  registerWindowChannels(window, WINDOW_KIND_AUTOMATIONS, [
    AGENT_EVENT_CHANNEL, APPEARANCE_CHANGED_EVENT_CHANNEL, SETTINGS_RUNTIME_CHANGED_EVENT_CHANNEL,
  ]);

  const entry = getRendererEntry();
  const hash = `automations?section=${encodeURIComponent(destination?.section ?? "automations")}`;
  if (entry.kind === "url") void window.loadURL(`${entry.value}#${hash}`);
  else void window.loadFile(entry.value, { hash });
  showAuxiliaryWindowWhenReady(window, sourceWindowForPlacement(source));
}
