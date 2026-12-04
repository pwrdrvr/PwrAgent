import { BrowserWindow } from "electron";
import type {
  MarkdownFileViewerSnapshot,
  OpenMarkdownFileViewerRequest,
  ReadMarkdownFileViewerSnapshotResponse,
} from "@pwragent/shared/contracts/settings";
import { getMainLogger } from "../log";
import {
  applyWindowSecurityHardening,
  rendererPreloadWebPreferences,
  getRendererEntry,
} from "./window";
import {
  WINDOW_KIND_MARKDOWN_FILES,
  registerWindowChannels,
} from "./window-channels";
import {
  APPEARANCE_CHANGED_EVENT_CHANNEL,
  MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL,
} from "../../shared/ipc";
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
  updateAuxiliaryWindowTitle,
} from "./auxiliary-window-chrome";
import { upsertMarkdownFileViewerSnapshot } from "./markdown-file-viewer-snapshot";
import {
  placementForSourceDisplay,
  positionWindowForSourceDisplay,
  sourceWindowForPlacement,
  type WindowPlacementSource,
} from "./window-placement";

const log = getMainLogger("pwragent:markdown-files-window");
const FILES_HASH = "files";
const FILES_WINDOW_WIDTH = 1040;
const FILES_WINDOW_HEIGHT = 780;

type WindowState = {
  snapshot: MarkdownFileViewerSnapshot;
  window?: BrowserWindow;
};

const fileViewerWindows = new Map<string, WindowState>();

export function readMarkdownFileViewerSnapshot(
  contextKey: string,
): ReadMarkdownFileViewerSnapshotResponse {
  return { snapshot: fileViewerWindows.get(contextKey)?.snapshot };
}

export function showMarkdownFileViewerWindow(
  request: OpenMarkdownFileViewerRequest,
  source: WindowPlacementSource = {},
): void {
  const contextKey = request.context.key.trim();
  if (!contextKey) {
    throw new Error("Markdown file viewer requires a context key.");
  }

  const current = fileViewerWindows.get(contextKey);
  const snapshot = upsertMarkdownFileViewerSnapshot(current?.snapshot, request);
  fileViewerWindows.set(contextKey, {
    snapshot,
    window: current?.window,
  });

  if (current?.window && !current.window.isDestroyed()) {
    current.window.webContents.send(
      MARKDOWN_FILE_VIEWER_SNAPSHOT_CHANGED_CHANNEL,
      { snapshot },
    );
    updateAuxiliaryWindowTitle(current.window, snapshot.context.title || "Files");
    positionWindowForSourceDisplay(current.window, source);
    showAndFocusAuxiliaryWindow(current.window);
    return;
  }

  const windowTitle = snapshot.context.title || "Files";
  const appearance = readBootstrapAppearance();
  const window = new BrowserWindow({
    ...placementForSourceDisplay(
      FILES_WINDOW_WIDTH,
      FILES_WINDOW_HEIGHT,
      source,
    ),
    width: FILES_WINDOW_WIDTH,
    height: FILES_WINDOW_HEIGHT,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: windowTitle,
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
  registerAuxiliaryWindowTitle(window, windowTitle);
  hideAuxiliaryWindowMenuBar(window);

  applyWindowSecurityHardening(window);
  registerWindowChannels(window, WINDOW_KIND_MARKDOWN_FILES, [
    APPEARANCE_CHANGED_EVENT_CHANNEL,
  ]);

  const rendererEntry = getRendererEntry();
  const hash = `${FILES_HASH}/${encodeURIComponent(contextKey)}`;
  if (rendererEntry.kind === "url") {
    void window.loadURL(`${rendererEntry.value}#${hash}`);
  } else {
    void window.loadFile(rendererEntry.value, { hash });
  }

  showAuxiliaryWindowWhenReady(window, sourceWindowForPlacement(source));

  window.on("closed", () => {
    const latest = fileViewerWindows.get(contextKey);
    if (latest?.window === window) {
      fileViewerWindows.delete(contextKey);
    }
    log.debug("markdown files window closed", { contextKey });
  });

  fileViewerWindows.set(contextKey, { snapshot, window });
  log.debug("markdown files window created", { contextKey });
}
