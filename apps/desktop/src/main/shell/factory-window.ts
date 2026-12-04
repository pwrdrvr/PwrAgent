import { app, BrowserWindow, type WebContents } from "electron";
import { readBootstrapAppearance, themedWindowAdditionalArguments } from "../settings/appearance-bootstrap";
import {
  auxiliaryWindowChromeOptions,
  e2eLargerThanScreenOption,
  hideAuxiliaryWindowMenuBar,
  registerAuxiliaryWindowTitle,
  showAndFocusAuxiliaryWindow,
  showAuxiliaryWindowWhenReady,
} from "./auxiliary-window-chrome";
import { FACTORY_WINDOW_EVENT_CHANNELS } from "./main-window-channels";
import { themedWindowBackgroundColor } from "./native-appearance";
import { applyWindowSecurityHardening, getRendererEntry, rendererPreloadWebPreferences } from "./window";
import { registerWindowChannels, WINDOW_KIND_FACTORY } from "./window-channels";
import { placementForSourceDisplay, positionWindowForSourceDisplay, sourceWindowForPlacement, type WindowPlacementSource } from "./window-placement";

let factoryWindow: BrowserWindow | undefined;

export function factoryWindowWebContents(): WebContents | undefined {
  return factoryWindow && !factoryWindow.isDestroyed() ? factoryWindow.webContents : undefined;
}

export function showFactoryWindow(source: WindowPlacementSource): void {
  if (factoryWindow && !factoryWindow.isDestroyed()) {
    positionWindowForSourceDisplay(factoryWindow, source);
    showAndFocusAuxiliaryWindow(factoryWindow);
    return;
  }

  const width = 1_100;
  const height = 760;
  const appearance = readBootstrapAppearance();
  const window = new BrowserWindow({
    ...placementForSourceDisplay(width, height, source),
    width,
    height,
    minWidth: 420,
    minHeight: 480,
    title: "Factory",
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

  factoryWindow = window;
  window.once("closed", () => { factoryWindow = undefined; });
  registerAuxiliaryWindowTitle(window, "Factory");
  hideAuxiliaryWindowMenuBar(window);
  applyWindowSecurityHardening(window);
  registerWindowChannels(window, WINDOW_KIND_FACTORY, FACTORY_WINDOW_EVENT_CHANNELS);

  const entry = getRendererEntry();
  if (entry.kind === "url") void window.loadURL(`${entry.value}#factory`);
  else void window.loadFile(entry.value, { hash: "factory" });
  showAuxiliaryWindowWhenReady(window, sourceWindowForPlacement(source));
}
