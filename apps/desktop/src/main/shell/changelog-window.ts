import { BrowserWindow } from "electron";
import { getMainLogger } from "../log";
import {
  applyWindowSecurityHardening,
  rendererPreloadWebPreferences,
  getRendererEntry,
} from "./window";
import {
  WINDOW_KIND_CHANGELOG,
  registerWindowChannels,
} from "./window-channels";
import { APPEARANCE_CHANGED_EVENT_CHANNEL } from "../../shared/ipc";
import {
  readBootstrapAppearance,
  themedWindowAdditionalArguments,
} from "../settings/appearance-bootstrap";
import { themedWindowBackgroundColor } from "./native-appearance";
import {
  auxiliaryWindowChromeOptions,
  hideAuxiliaryWindowMenuBar,
  registerAuxiliaryWindowTitle,
  showAndFocusAuxiliaryWindow,
  showAuxiliaryWindowWhenReady,
} from "./auxiliary-window-chrome";
import {
  placementForSourceDisplay,
  positionWindowForSourceDisplay,
  sourceWindowForPlacement,
  type WindowPlacementSource,
} from "./window-placement";

const log = getMainLogger("pwragent:changelog-window");
const CHANGELOG_HASH = "changelog";
const CHANGELOG_WINDOW_TITLE = "Changelog";
const CHANGELOG_WINDOW_WIDTH = 920;
const CHANGELOG_WINDOW_HEIGHT = 760;

let changelogWindow: BrowserWindow | undefined;

export function showChangelogWindow(source: WindowPlacementSource = {}): void {
  if (changelogWindow && !changelogWindow.isDestroyed()) {
    positionWindowForSourceDisplay(changelogWindow, source);
    showAndFocusAuxiliaryWindow(changelogWindow);
    return;
  }

  const appearance = readBootstrapAppearance();
  const window = new BrowserWindow({
    ...placementForSourceDisplay(
      CHANGELOG_WINDOW_WIDTH,
      CHANGELOG_WINDOW_HEIGHT,
      source,
    ),
    width: CHANGELOG_WINDOW_WIDTH,
    height: CHANGELOG_WINDOW_HEIGHT,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: CHANGELOG_WINDOW_TITLE,
    ...auxiliaryWindowChromeOptions(),
    backgroundColor: themedWindowBackgroundColor(appearance),
    webPreferences: {
      ...rendererPreloadWebPreferences(),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: themedWindowAdditionalArguments(appearance),
    },
  });
  registerAuxiliaryWindowTitle(window, CHANGELOG_WINDOW_TITLE);
  hideAuxiliaryWindowMenuBar(window);

  applyWindowSecurityHardening(window);
  registerWindowChannels(window, WINDOW_KIND_CHANGELOG, [
    APPEARANCE_CHANGED_EVENT_CHANNEL,
  ]);

  const rendererEntry = getRendererEntry();
  if (rendererEntry.kind === "url") {
    void window.loadURL(`${rendererEntry.value}#${CHANGELOG_HASH}`);
  } else {
    void window.loadFile(rendererEntry.value, { hash: CHANGELOG_HASH });
  }

  showAuxiliaryWindowWhenReady(window, sourceWindowForPlacement(source));

  window.on("closed", () => {
    changelogWindow = undefined;
    log.debug("changelog window closed");
  });

  changelogWindow = window;
  log.debug("changelog window created");
}
