import { readAppMetrics } from "./diagnostics/app-metrics";
import { getResourceCheckoutService } from "../resource-checkouts/checkout-runtime";
import { readRendererListingDiagnostics, setRendererListingDiagnosticsEnabled } from "../diagnostics/renderer-listing-diagnostics";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import {
  app,
  BrowserWindow,
  clipboard,
  Menu,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebPreferences,
} from "electron";
import { openExternal } from "./open-external";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { transcriptImagePreviewOriginalUrl } from "@pwragent/shared/transcript-image-sources";
import {
  DESKTOP_HOT_CPU_PROFILE_START_DELAY_DEFAULT_MS,
} from "@pwragent/shared/contracts/settings";
import type { WindowShowThreadRequest } from "../../shared/window-show-thread";
import {
  HTML_PREVIEW_FRAME_NAME,
  HTML_PREVIEW_NAVIGATION_CHANNEL,
  type HtmlPreviewNavigationEvent,
} from "../../shared/html-preview";
import { resolveHeapMonitorConfig } from "../diagnostics/heap-monitor-config";
import { createHeapSession } from "../diagnostics/heap-session";
import { resolveHotCpuProfileConfig } from "../diagnostics/hot-cpu-profile-config";
import { createHotCpuProfileSession } from "../diagnostics/hot-cpu-profile-session";
import { MainProcessHeapMonitor } from "../diagnostics/main-process-heap-monitor";
import { RendererHeapMonitor } from "../diagnostics/renderer-heap-monitor";
import { createMainProcessHotCpuTarget } from "../diagnostics/main-process-hot-cpu-target";
import { SharedHotCpuProfiler } from "../diagnostics/shared-hot-cpu-profiler";
import { ChromiumTrace } from "../diagnostics/chromium-trace";
import { chromiumTraceProcessor } from "../diagnostics/chromium-trace-processor";
import { startChromiumTraceFilterProcess } from "./diagnostics/chromium-trace-filter-process";
import { createChromiumTraceSession } from "./diagnostics/chromium-trace-session";
import { writeRendererHeapSnapshot } from "./diagnostics/heap-snapshot-file";
import { HotCpuProfiler } from "./diagnostics/hot-cpu-profiler";
import type { HotCpuRearmableCapture } from "../../shared/hot-cpu-profile";
import { resolveAppBuildMetadata } from "./app-build-metadata";
import { isSafeExternalOpenUrl } from "../external-url-policy";
import { isAppRendererUrl, type RendererEntry } from "./renderer-entry-url";
import { getMainLogger } from "../log";
import { copyTranscriptImagePreviewOriginal, supersedePendingCopy } from "./ipc/clipboard";
import { mainWindowChromeOptions } from "./main-window-chrome";
import { lockMainWindowTitle, mainWindowTitle } from "./main-window-title";
import { attachRendererProcessRecovery } from "./renderer-process-recovery";
import { recordStartupProfileEvent } from "../diagnostics/startup-profile-events";
import { resolveActiveProfilePath } from "../profile";
import {
  getDesktopConfigStore,
  getDesktopSettingsService,
} from "../settings/desktop-settings-singleton";
import { attachWindowFocusSync } from "./window-focus-sync";
import { attachWindowFullscreenSync } from "./window-fullscreen-sync";
import {
  WINDOW_KIND_MAIN,
  registerWindowChannels,
  subscribersForChannel,
} from "./window-channels";
import {
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  WINDOW_OPEN_NEW_THREAD_CHANNEL,
  WINDOW_OPEN_SETTINGS_CHANNEL,
  WINDOW_SHOW_THREAD_CHANNEL,
} from "../../shared/ipc";
import { mainWindowEventChannels } from "./main-window-channels";
import { watchMainWindowStartup } from "./main-window-startup-watchdog";
import {
  readBootstrapAppearance,
  themedWindowAdditionalArguments,
} from "../settings/appearance-bootstrap";
import {
  installWindowsTitleBarAppearanceSync,
  themedWindowBackgroundColor,
} from "./native-appearance";
import {
  navigationPreferencesAdditionalArguments,
  readBootstrapNavigationPreferences,
} from "../navigation-browse-mode-bootstrap";
import {
  layoutPreferencesAdditionalArguments,
  readBootstrapLayoutPreferences,
} from "../layout-prefs-bootstrap";
import { boundsForCursorDisplay } from "./window-placement";
import {
  allMachinesWindowAdditionalArguments,
  federationWindowTargetAdditionalArguments,
} from "../../shared/federation-window";
import {
  federationWindowTargetForWebContents,
  isFederationWindowWebContents,
  registerFederationWindowWebContents,
} from "./federation-window-registry";

export { isSafeExternalOpenUrl } from "../external-url-policy";
export {
  federationWindowTargetForWebContents,
  isFederationWindowWebContents,
};

const isDevelopment = process.env.NODE_ENV !== "production";
const isMac = process.platform === "darwin";
const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const MAIN_WINDOW_WIDTH = 1440;
const MAIN_WINDOW_HEIGHT = 960;
const MAIN_WINDOW_MIN_WIDTH = 960;
const MAIN_WINDOW_MIN_HEIGHT = 640;
const mainLog = getMainLogger("pwragent:main");
const heapLog = getMainLogger("pwragent:heap");
const sharedMainHotCpuProfiler = new SharedHotCpuProfiler<HotCpuProfiler>();
const hotCpuProfilersBySession = new Map<string, HotCpuProfiler>();

export function rearmHotCpuProfile(sessionDirectoryName: string, profileFilename: string): boolean {
  return hotCpuProfilersBySession.get(sessionDirectoryName)?.rearm(profileFilename) ?? false;
}

export async function listRearmableHotCpuProfiles(): Promise<HotCpuRearmableCapture[]> {
  if (hotCpuProfilersBySession.size === 0) return [];
  const appBuildMetadata = await resolveAppBuildMetadata();
  const sourceHostname = hostname();
  return Array.from(hotCpuProfilersBySession.values()).flatMap((profiler) => {
    const capture = profiler.rearmableCapture;
    if (!capture) return [];
    return ["profilePath" in capture ? { ...capture, sourceHostname, appBuildMetadata } : capture];
  });
}

type EnabledHotCpuConfig = Extract<ReturnType<typeof resolveHotCpuProfileConfig>, { enabled: true }>;
type HotCpuProfilerLifecycle = Pick<HotCpuProfiler, "start" | "stop" | "rearmListingDiagnostics"> & {
  updateRules: (config: EnabledHotCpuConfig) => Promise<void>;
};

const hotCpuLog = getMainLogger("pwragent:hot-cpu");
const chromiumTrace = new ChromiumTrace(
  createChromiumTraceSession,
  chromiumTraceProcessor(() => startChromiumTraceFilterProcess(join(moduleDirectory, "chromium-trace-utility.js"))),
  (message) => hotCpuLog.warn(message),
);
const rendererConsoleLog = getMainLogger("pwragent:renderer:console");
const windowDiagnosticsStopHandlers = new Map<number, (reason: string) => Promise<void>>();

export async function stopWindowDiagnostics(reason: string): Promise<void> {
  const results = await Promise.allSettled(
    [...windowDiagnosticsStopHandlers.values()].map((stop) =>
      Promise.resolve().then(() => stop(reason)),
    ),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

const hotCpuProfilerSyncHandlers = new Map<number, (reason: string) => void>();
const windowConfigStoreRebindHandlers = new Map<number, () => void>();

export function rebindWindowConfigStoreSubscriptions(): void {
  for (const rebind of windowConfigStoreRebindHandlers.values()) {
    rebind();
  }
}

function serializeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function getPreloadPath(): string {
  return join(moduleDirectory, "../preload/index.cjs");
}

/**
 * The preload half of a renderer window's `webPreferences`. The preload runs
 * in the window's subframes too, still sandboxed and without Node, and removes
 * WebRTC there before the frame's first script (`preload/subframe-hardening.ts`).
 * HTML file previews depend on it: without the flag, a page with scripts on
 * can reach the network over WebRTC. The path is not exported on its own.
 */
export function rendererPreloadWebPreferences(): Pick<
  WebPreferences,
  "preload" | "nodeIntegrationInSubFrames"
> {
  return {
    preload: getPreloadPath(),
    nodeIntegrationInSubFrames: true,
  };
}

export function getRendererEntry(): RendererEntry {
  if (process.env.ELECTRON_RENDERER_URL) {
    return { kind: "url", value: process.env.ELECTRON_RENDERER_URL };
  }

  return {
    kind: "file",
    value: join(moduleDirectory, "../renderer/index.html")
  };
}

/**
 * Defense-in-depth window guards applied to every BrowserWindow we
 * create. Both the main window and the Messaging Activity window
 * route through this helper so the second window can never silently
 * inherit weaker defaults than the first.
 *
 * - `setWindowOpenHandler` denies renderer-driven new-window creation.
 *   Safelisted external URLs (https / mailto / file / loopback http)
 *   open in the user's default browser via `openExternal`.
 * - `will-navigate` prevents the existing window from being navigated
 *   away — only the bundled index.html and the dev server origin are
 *   allowed (the app's own entry / hot-reload), everything else is blocked.
 * - Subframes cannot navigate away from their initial document. Interactive
 *   SVGs and HTML previews run in an opaque-origin iframe and must not use
 *   navigation to send local data to an external site. A blocked link in an
 *   HTML preview goes back to its window, which asks before opening it.
 */
export function applyWindowSecurityHardening(window: BrowserWindow): void {
  const log = getMainLogger("pwragent:window-guards");
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalOpenUrl(url)) {
      // A new-window request has no caller to report a failed open to.
      void openExternal(url).catch((error: unknown) => {
        log.warn("renderer external URL open failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } else {
      log.warn("blocked renderer external URL open");
    }

    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (isSafeRendererNavigation(targetUrl)) {
      return;
    }
    event.preventDefault();
    log.warn("blocked renderer navigation", { targetUrl });
  });

  window.webContents.on("will-frame-navigate", (event) => {
    // A fragment link inside a srcdoc frame scrolls its own document.
    if (
      event.isMainFrame
      || event.url === "about:srcdoc"
      || event.url.startsWith("about:srcdoc#")
    ) {
      return;
    }
    event.preventDefault();
    const name = frameName(event);
    if (name?.startsWith(HTML_PREVIEW_FRAME_NAME + ":") && name.length <= 80) {
      const payload: HtmlPreviewNavigationEvent = { frameName: name, url: event.url };
      window.webContents.send(HTML_PREVIEW_NAVIGATION_CHANNEL, payload);
      return;
    }
    log.warn("blocked renderer subframe navigation");
  });

  window.webContents.on("context-menu", (_event, params) => {
    const template = buildNativeContextMenuTemplate(window, params);
    if (template.length === 0) {
      return;
    }

    const menu = Menu.buildFromTemplate(template);

    menu.popup({
      window,
      x: params.x,
      y: params.y,
    });
  });
}

function buildNativeContextMenuTemplate(
  window: BrowserWindow,
  params: ContextMenuParams,
): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = [];
  const dictionarySuggestions = params.dictionarySuggestions ?? [];

  for (const suggestion of dictionarySuggestions) {
    template.push({
      label: suggestion,
      click: () => {
        window.webContents.replaceMisspelling(suggestion);
      },
    });
  }

  if (params.misspelledWord) {
    if (dictionarySuggestions.length > 0) {
      template.push({ type: "separator" });
    }
    template.push({
      label: `Add "${params.misspelledWord}" to Dictionary`,
      click: () => {
        window.webContents.session.addWordToSpellCheckerDictionary(
          params.misspelledWord,
        );
      },
    });
  }

  if (params.mediaType === "image" && params.hasImageContents) {
    appendSeparator(template);
    template.push({
      label: "Copy Image",
      click: () => {
        const copyShownPixels = () => {
          supersedePendingCopy();
          window.webContents.copyImageAt(params.x, params.y);
        };
        if (!transcriptImagePreviewOriginalUrl(params.srcURL ?? "")) {
          copyShownPixels();
          return;
        }
        void copyTranscriptImagePreviewOriginal(params.srcURL).then((copied) => {
          if (!copied && !window.isDestroyed()) copyShownPixels();
        }).catch((error: unknown) => {
          mainLog.warn("copy image failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    });
  }

  if (params.linkURL) {
    appendSeparator(template);
    template.push({
      label: "Copy Link",
      click: () => {
        supersedePendingCopy();
        clipboard.writeText(params.linkURL).catch((error: unknown) => {
          mainLog.warn("copy link failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    });
  }

  if (params.isEditable) {
    appendSeparator(template);
    appendEditableMenuItems(template, params);
  } else if (params.selectionText) {
    appendSeparator(template);
    template.push({ role: "copy" });
  }

  return template;
}

function appendEditableMenuItems(
  template: MenuItemConstructorOptions[],
  params: ContextMenuParams,
): void {
  template.push(
    editableRole("undo", params, "canUndo"),
    editableRole("redo", params, "canRedo"),
    { type: "separator" },
    editableRole("cut", params, "canCut"),
    editableRole("copy", params, "canCopy"),
    editableRole("paste", params, "canPaste"),
    editableRole("delete", params, "canDelete"),
    { type: "separator" },
    editableRole("selectAll", params, "canSelectAll"),
  );
}

function editableRole(
  role: NonNullable<MenuItemConstructorOptions["role"]>,
  params: ContextMenuParams,
  flag: keyof ContextMenuParams["editFlags"],
): MenuItemConstructorOptions {
  return {
    role,
    enabled: params.editFlags?.[flag] ?? true,
  };
}

function appendSeparator(template: MenuItemConstructorOptions[]): void {
  if (template.length === 0) {
    return;
  }

  const last = template[template.length - 1];
  if (last?.type !== "separator") {
    template.push({ type: "separator" });
  }
}

/**
 * Renderer navigations are only allowed back to the loaded entry: the exact
 * bundled index.html in production, the dev server origin in development.
 * Any other `file:` document would load with the preload API exposed.
 * Hash-only navigation (e.g. `#messaging-activity` set by the spawn
 * code) is allowed because the path matches.
 */
function frameName(event: { frame?: { name?: string } | null }): string | undefined {
  try {
    return event.frame?.name;
  } catch {
    // A frame that has gone away throws on access.
    return undefined;
  }
}

function isSafeRendererNavigation(targetUrl: string): boolean {
  return isAppRendererUrl(targetUrl, getRendererEntry());
}


function resolveRepoRoot(): string {
  return resolve(app.getAppPath(), "../..");
}

function resolveHotCpuProfileOutputRoot(): string {
  return resolveActiveProfilePath(join("state", "diagnostics"));
}

export function syncHotCpuProfilersFromSettings(
  reason = "settings-changed",
): void {
  for (const sync of hotCpuProfilerSyncHandlers.values()) {
    sync(reason);
  }
}

export function createMainWindow(options?: {
  onShown?: () => void;
  /** The peer's full display label; the renderer and diagnostics read it. */
  federationLabel?: string;
  /** The peer's short display label for the window title, when it has one. */
  federationTitleLabel?: string;
  federationTarget?: FederationRemoteTarget;
  /** True for the consolidated All Machines viewer window. */
  allMachines?: boolean;
  initialLaunchpad?: boolean;
  initialThread?: WindowShowThreadRequest;
  /** Settings section (and sub-screen) to open once the renderer is ready. */
  initialSettings?: { section?: string; subsection?: string };
  startupCpuProfiler?: {
    attachWindow: (window: BrowserWindow) => void;
  };
}): BrowserWindow {
  installWindowsTitleBarAppearanceSync();
  const preloadPreferences = rendererPreloadWebPreferences();
  const windowTitle = options?.allMachines
    ? "All Machines — PwrAgent"
    : mainWindowTitle(
      options?.federationTitleLabel ?? options?.federationLabel,
    );
  const appearance = readBootstrapAppearance();
  const navigationPreferences = readBootstrapNavigationPreferences();
  // Replay E2E lays out against the full default size and resizes to exact
  // layouts such as 1280x900. A GitHub-hosted macOS runner's 1024x768 display
  // would otherwise shrink the window to 1024x677, where notices cover
  // dialogs, and macOS caps a later resize at the screen's visible height.
  // Linux and Windows already allow a larger-than-screen window. The E2E
  // fixture sets this for unpackaged launches; a spec that checks the
  // work-area fit unsets it.
  const e2eLargerThanScreen =
    process.env.PWRAGENT_E2E === "1"
    && process.env.PWRAGENT_E2E_LARGER_THAN_SCREEN === "1"
    && !app.isPackaged;
  const initialBounds = boundsForCursorDisplay(
    MAIN_WINDOW_WIDTH,
    MAIN_WINDOW_HEIGHT,
    { fitWorkArea: !e2eLargerThanScreen },
  );
  const windowChrome = mainWindowChromeOptions(appearance);
  const window = new BrowserWindow({
    ...initialBounds,
    minWidth: Math.min(MAIN_WINDOW_MIN_WIDTH, initialBounds.width),
    minHeight: Math.min(MAIN_WINDOW_MIN_HEIGHT, initialBounds.height),
    show: false,
    title: windowTitle,
    ...windowChrome,
    enableLargerThanScreen: e2eLargerThanScreen,
    // Pre-tinted so the OS window fill matches the renderer's first
    // paint and we don't flash dark before a light renderer mounts.
    //
    // Note on stoplight contrast: an earlier iteration set
    // `vibrancy: "titlebar"` here hoping macOS would push the title-bar
    // backdrop toward something darker than pure white when unfocused.
    // That doesn't work for us — vibrancy requires the renderer to be
    // transparent at the zone, and `visualEffectState` defaults to
    // "followWindow" which DISABLES vibrancy on unfocus (the exact
    // case we care about). The stoplight-contrast fix lives in
    // app.css instead: light theme darkens `.activity-titlebar` and
    // `.sidebar__masthead` to a warm tan so gray stoplights stand out.
    backgroundColor: themedWindowBackgroundColor(appearance),
    webPreferences: {
      ...preloadPreferences,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Surfaces theme + density to the preload script via process.argv
      // so the inline bootstrap in index.html can apply data-*
      // attributes before any React code runs (avoids flash-of-wrong-
      // theme). The renderer's writeSettingsConfig IPC keeps the TOML
      // in sync; the next launch reads the updated value back via this
      // same path.
      additionalArguments: [
        ...themedWindowAdditionalArguments(appearance),
        ...(!options?.federationTarget && getResourceCheckoutService() ? ["--pwragent-resource-checkouts"] : []),
        ...navigationPreferencesAdditionalArguments(navigationPreferences),
        // The rail/sidebar must be right at first paint, like the lens above:
        // correcting them from the settings snapshot reflows the transcript by
        // the rail's 428px reserve after the app is already on screen.
        ...layoutPreferencesAdditionalArguments(readBootstrapLayoutPreferences()),
        // Surface the OS home directory so the renderer can collapse long
        // absolute paths to `~` (the sandboxed preload can't read it itself).
        `--pwragent-home-dir=${JSON.stringify(homedir())}`,
        ...federationWindowTargetAdditionalArguments(
          options?.federationTarget,
          options?.federationLabel,
        ),
        ...allMachinesWindowAdditionalArguments(options?.allMachines),
      ],
    }
  });

  // The renderer's <title> (index.html) otherwise replaces the
  // BrowserWindow title on load, which both collapses every window to
  // the same entry in the macOS Window menu and lets a stale literal in
  // the HTML outrank the product name. The main process owns the title
  // for every shell window: "PwrAgent" locally, "PwrAgent - <machine>"
  // for a remote peer.
  lockMainWindowTitle(window, windowTitle);

  if (options?.federationTarget) {
    const unregisterFederationWindow = registerFederationWindowWebContents(
      window.webContents.id,
      options.federationTarget,
    );
    window.once("closed", unregisterFederationWindow);
  }

  // Register before renderer navigation can reach ready-to-show and call
  // window.show(). The initial boot watchdog depends on this signal, and
  // attaching its listener after createMainWindow returns can miss Electron's
  // synchronous "show" event.
  if (options?.onShown) {
    window.once("show", options.onShown);
  }

  if (isDevelopment) {
    mainLog.info("creating window", {
      preloadPath: preloadPreferences.preload,
      rendererUrl: process.env.ELECTRON_RENDERER_URL ?? null
    });
  }

  options?.startupCpuProfiler?.attachWindow(window);

  const rendererEntry = getRendererEntry();
  if (rendererEntry.kind === "url") {
    void window.loadURL(rendererEntry.value);
  } else {
    void window.loadFile(rendererEntry.value);
  }

  let windowShown = false;
  const windowCreatedAt = Date.now();
  const showWindow = (reason: "ready-to-show" | "fallback" | "watchdog"): void => {
    if (windowShown || window.isDestroyed?.()) {
      return;
    }
    windowShown = true;
    // Once per window, in every build: a slow or stalled first paint is
    // otherwise invisible in an operator's log.
    mainLog.info("showing main window", {
      reason,
      elapsedMs: Date.now() - windowCreatedAt,
    });
    recordStartupProfileEvent({
      type: "window-show",
      detail: {
        reason,
      },
    });
    window.show();
  };
  let initialRequestSent = false;
  const sendInitialRequest = (): void => {
    if (initialRequestSent || window.isDestroyed?.()) {
      return;
    }
    initialRequestSent = true;
    if (options?.initialThread) {
      window.webContents.send(
        WINDOW_SHOW_THREAD_CHANNEL,
        options.initialThread,
      );
    } else if (options?.initialLaunchpad) {
      window.webContents.send(WINDOW_OPEN_NEW_THREAD_CHANNEL);
    } else if (options?.initialSettings) {
      window.webContents.send(
        WINDOW_OPEN_SETTINGS_CHANNEL,
        options.initialSettings.section,
        options.initialSettings.subsection,
      );
    }
  };
  window.once("ready-to-show", () => {
    recordStartupProfileEvent({ type: "window-ready-to-show" });
    showWindow("ready-to-show");
    sendInitialRequest();
  });
  if (typeof window.webContents.on === "function") {
    watchMainWindowStartup(window, {
      // A window the watchdog shows, or one already on screen, gets no
      // ready-to-show, so the initial thread rides along here instead.
      show: () => {
        showWindow("watchdog");
        sendInitialRequest();
      },
    });
  }
  if (!isMac) {
    window.webContents.once("did-finish-load", () => {
      recordStartupProfileEvent({ type: "window-did-finish-load-fallback-arm" });
      setTimeout(() => showWindow("fallback"), 500);
    });
  }

  const { webContents } = window;
  attachWindowFocusSync(window);
  attachWindowFullscreenSync(window);
  let rendererLoaded = false;
  let diagnosticsStopping = false;
  let hotCpuProfilerConfigKey: string | null = null;
  let hotCpuProfilerPromise: Promise<HotCpuProfilerLifecycle> | null = null;
  let hotCpuProfilerGeneration = 0;
  let hotCpuProfilerSyncQueue: Promise<void> = Promise.resolve();

  const takeRendererHeapSnapshot = async (filePath: string): Promise<void> => {
    await writeRendererHeapSnapshot(webContents, filePath);
  };

  const createTargetHotCpuProfiler = async (
    hotCpuConfig: EnabledHotCpuConfig,
    target: "main" | "renderer",
    getListingsAtStop?: () => ReturnType<typeof listingDiagnostics.snapshot> | undefined,
    trace?: ChromiumTrace,
  ): Promise<HotCpuProfiler | null> => {
    const appBuildMetadata = await resolveAppBuildMetadata();
    const created = await createHotCpuProfileSession({
      config: hotCpuConfig,
      target,
      versions: {
        appVersion: appBuildMetadata.applicationVersion,
        electronVersion: process.versions.electron ?? "unknown",
        chromeVersion: process.versions.chrome ?? "unknown",
        nodeVersion: process.versions.node,
      },
    });

    if (!created.ok) {
      hotCpuLog.error("failed to initialize hot CPU diagnostics", {
        message: created.message,
      });
      return null;
    }

    hotCpuLog.info("session directory", {
      target,
      sessionDirectory: created.session.directoryPath,
    });

    const session = created.session;
    const profiler = new HotCpuProfiler({
      chromiumTrace: trace,
      config: hotCpuConfig,
      getAppMetrics: readAppMetrics,
      onFinalCaptureFailed: (event) => {
        for (const subscriber of subscribersForChannel(HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL)) {
          subscriber.send(HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL, event);
        }
      },
      onHeapSnapshotLimitReached: async () => {
        await getDesktopSettingsService().writeConfigPatchTargeted({
          general: { hotCpuProfilingCaptureHeapSnapshot: false },
        });
      },
      onPostCapHotCpu: (event) => {
        for (const subscriber of subscribersForChannel(HOT_CPU_POST_CAP_EVENT_CHANNEL)) {
          subscriber.send(HOT_CPU_POST_CAP_EVENT_CHANNEL, event);
        }
      },
      onProfileWritten: (event) => {
        for (const subscriber of subscribersForChannel(
          HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
        )) {
          subscriber.send(HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL, {
            ...event,
            sourceHostname: hostname(),
            appBuildMetadata,
          });
        }
      },
      onStopped: () => { hotCpuProfilersBySession.delete(session.directoryName); },
      session,
      target: target === "main" ? createMainProcessHotCpuTarget() : {
        debugger: webContents.debugger,
        getOSProcessId: () => webContents.getOSProcessId(),
        isDestroyed: () => webContents.isDestroyed(),
        isDevToolsOpened: () => webContents.isDevToolsOpened(),
        takeHeapSnapshot: takeRendererHeapSnapshot,
        readDiagnostics: () => readRendererListingDiagnostics(webContents, getListingsAtStop?.()),
        setListingDiagnosticsEnabled: (enabled) => setRendererListingDiagnosticsEnabled(webContents, enabled),
      },
    });
    hotCpuProfilersBySession.set(session.directoryName, profiler);
    return profiler;
  };

  const createHotCpuProfiler = async (
    config: EnabledHotCpuConfig,
    captureChromiumTrace: boolean,
  ): Promise<HotCpuProfilerLifecycle> => {
    let listingsAtStop: ReturnType<typeof listingDiagnostics.snapshot> | undefined;
    const renderer = await createTargetHotCpuProfiler(
      config, "renderer", () => listingsAtStop, captureChromiumTrace ? chromiumTrace : undefined,
    );
    const owner = Symbol("main-hot-cpu-window");
    let stopped = false;
    const acquireMainProfiler = (next: EnabledHotCpuConfig) => {
      const mainConfig = { ...next, captureHeapSnapshot: false };
      return sharedMainHotCpuProfiler.acquire(owner, {
        key: hotCpuConfigKey(next),
        create: () => createTargetHotCpuProfiler(mainConfig, "main"),
        update: (profiler) => profiler.updateRules(mainConfig),
      });
    };
    return {
      start: async () => {
        if (stopped) return;
        await renderer?.start();
        if (stopped) return;
        await acquireMainProfiler(config);
      },
      updateRules: async (next) => {
        if (stopped) return;
        renderer?.updateRules(next);
        await acquireMainProfiler(next);
      },
      rearmListingDiagnostics: async () => {
        if (!stopped) await renderer?.rearmListingDiagnostics();
      },
      stop: async (reason = "stopped") => {
        // The last main owner can clear its ring before a renderer writes its sidecar.
        if (!stopped && renderer?.hasActiveProfile) listingsAtStop = listingDiagnostics.snapshot();
        stopped = true;
        const results = await Promise.allSettled([
          renderer?.stop(reason),
          sharedMainHotCpuProfiler.release(owner, reason),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      },
    };
  };

  const stopHotCpuProfiler = async (reason: string): Promise<void> => {
    hotCpuProfilerGeneration += 1;
    const profilerPromise = hotCpuProfilerPromise;
    hotCpuProfilerConfigKey = null;
    hotCpuProfilerPromise = null;
    if (!profilerPromise) {
      return;
    }

    try {
      const profiler = await profilerPromise;
      await profiler.stop(reason);
    } catch (error: unknown) {
      hotCpuLog.warn("failed to stop hot CPU diagnostics", {
        reason,
        error: serializeError(error),
      });
    }
  };

  const hotCpuConfigKey = (
    hotCpuConfig: EnabledHotCpuConfig,
    captureChromiumTrace = false,
  ): string => {
    return JSON.stringify({
      startDelayMs: hotCpuConfig.startDelayMs,
      profileDurationMs: hotCpuConfig.profileDurationMs,
      cooldownMs: hotCpuConfig.cooldownMs,
      maxProfiles: hotCpuConfig.maxProfiles,
      captureChromiumTrace,
      captureHeapSnapshot: hotCpuConfig.captureHeapSnapshot,
      heapSnapshotLimit: hotCpuConfig.heapSnapshotLimit,
    });
  };

  const runHotCpuProfilerSync = async (reason: string, reloaded: boolean): Promise<void> => {
    try {
      if (diagnosticsStopping || !rendererLoaded || window.isDestroyed?.() || webContents.isDestroyed?.()) {
        return;
      }

      const settings = getDesktopConfigStore().read("general").settings;
      const captureHeapSnapshot =
        settings.hotCpuProfilingCaptureHeapSnapshot ?? false;
      const hotCpuConfig = resolveHotCpuProfileConfig({
        captureHeapSnapshot,
        enabled:
          (settings.hotCpuProfilingEnabled ?? false) ||
          captureHeapSnapshot,
        heapSnapshotLimit: Math.min(
          3,
          Math.max(
            2,
            Math.round(settings.hotCpuProfilingHeapSnapshotLimit ?? 2),
          ),
        ),
        outputRoot: resolveHotCpuProfileOutputRoot(),
        repoRoot: resolveRepoRoot(),
        captureRules: settings.hotCpuProfilingCaptureRules,
        slowburnThresholdPercent: settings.hotCpuProfilingSlowburnThresholdPercent,
        startDelayMs:
          settings.hotCpuProfilingStartDelayMs
          ?? DESKTOP_HOT_CPU_PROFILE_START_DELAY_DEFAULT_MS,
        triggerMode: settings.hotCpuProfilingTriggerMode,
      });

      if (!hotCpuConfig.enabled) {
        await stopHotCpuProfiler(reason);
        return;
      }

      const captureChromiumTrace = settings.hotCpuProfilingCaptureChromiumTrace ?? false;
      const nextConfigKey = hotCpuConfigKey(hotCpuConfig, captureChromiumTrace);
      if (hotCpuProfilerPromise) {
        if (hotCpuProfilerConfigKey === nextConfigKey) {
          const profiler = await hotCpuProfilerPromise;
          await profiler.updateRules(hotCpuConfig);
          if (reloaded) await profiler.rearmListingDiagnostics();
          return;
        }
        await stopHotCpuProfiler(reason);
      }

      const generation = hotCpuProfilerGeneration;
      hotCpuProfilerConfigKey = nextConfigKey;
      hotCpuProfilerPromise = createHotCpuProfiler(hotCpuConfig, captureChromiumTrace);
      const profiler = await hotCpuProfilerPromise;
      if (generation !== hotCpuProfilerGeneration) {
        await profiler.stop("settings-changed");
        return;
      }

      await profiler.start();
    } catch (error: unknown) {
      hotCpuLog.warn("failed to sync hot CPU diagnostics", {
        reason,
        error: serializeError(error),
      });
    }
  };

  const syncHotCpuProfiler = (reason: string, reloaded = false) => {
    hotCpuProfilerSyncQueue = hotCpuProfilerSyncQueue.then(
      () => runHotCpuProfilerSync(reason, reloaded),
      () => runHotCpuProfilerSync(reason, reloaded),
    );
    void hotCpuProfilerSyncQueue;
  };
  hotCpuProfilerSyncHandlers.set(window.id, syncHotCpuProfiler);
  let unsubscribeHotCpuSettings = getDesktopConfigStore().subscribe(
    ["general"],
    () => syncHotCpuProfiler("settings-changed"),
  );
  windowConfigStoreRebindHandlers.set(window.id, () => {
    unsubscribeHotCpuSettings();
    unsubscribeHotCpuSettings = getDesktopConfigStore().subscribe(
      ["general"],
      () => syncHotCpuProfiler("settings-changed"),
    );
    syncHotCpuProfiler("profile-graduated");
  });

  const heapMonitorPromise = (async () => {
    const heapConfig = resolveHeapMonitorConfig({
      repoRoot: resolveRepoRoot(),
    });

    if (!heapConfig.enabled) {
      return null;
    }

    const created = await createHeapSession({
      config: heapConfig,
      versions: {
        appVersion: app.getVersion(),
        electronVersion: process.versions.electron ?? "unknown",
        chromeVersion: process.versions.chrome ?? "unknown",
        nodeVersion: process.versions.node,
      },
    });

    if (!created.ok) {
      heapLog.error("failed to initialize heap diagnostics", {
        message: created.message,
      });
      return null;
    }

    heapLog.info("session directory", {
      sessionDirectory: created.session.directoryPath,
    });

    const mainMonitor = new MainProcessHeapMonitor({
      session: created.session,
      config: heapConfig,
    });
    await mainMonitor.start();

    const rendererMonitor = new RendererHeapMonitor({
      target: {
        // The window can close while the main monitor starts. Defer native
        // access so shutdown can still collect and stop both monitors.
        get debugger() { return webContents.debugger; },
        isDestroyed: () => webContents.isDestroyed(),
        takeHeapSnapshot: takeRendererHeapSnapshot,
      },
      session: created.session,
      config: heapConfig,
    });

    return {
      mainMonitor,
      rendererMonitor,
    };
  })();

  const stopHeapMonitor = (reason: string): Promise<void> => {
    return heapMonitorPromise
      .then(async (monitors) => {
        if (!monitors) {
          return;
        }

        const results = await Promise.allSettled([
          monitors.rendererMonitor.stop(reason),
          monitors.mainMonitor.stop(reason),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      })
      .catch((error: unknown) => {
        heapLog.warn("failed to stop heap diagnostics", {
          reason,
          error: serializeError(error),
        });
      });
  };

  let diagnosticsStopPromise: Promise<void> | undefined;
  const stopDiagnostics = (reason: string): Promise<void> => {
    diagnosticsStopping = true;
    diagnosticsStopPromise ??= (async () => {
      // A settings sync may still be creating or replacing a profiler. Drain
      // that queue before stopping its final instance; queued syncs are disabled.
      await Promise.allSettled([
        hotCpuProfilerSyncQueue.then(() => stopHotCpuProfiler(reason)),
        stopHeapMonitor(reason),
      ]);
    })().finally(() => windowDiagnosticsStopHandlers.delete(window.id));
    return diagnosticsStopPromise;
  };
  // Keep closed windows registered until their pending writes finish too.
  windowDiagnosticsStopHandlers.set(window.id, stopDiagnostics);

  if (typeof webContents.on === "function") {
    webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl) => {
      mainLog.error("renderer load failed", {
        errorCode,
        errorDescription,
        validatedUrl
      });
    });

    webContents.on("render-process-gone", (_event, details) => {
      void stopDiagnostics("render-process-gone");
      mainLog.error("renderer process gone", details);
    });

    webContents.on("did-finish-load", () => {
      const reloaded = rendererLoaded;
      rendererLoaded = true;
      if (!reloaded) {
        void heapMonitorPromise.then((monitors) => {
          if (!diagnosticsStopping) return monitors?.rendererMonitor.start();
        });
      }
      syncHotCpuProfiler("did-finish-load", reloaded);
    });
  }

  if (isDevelopment && typeof webContents.on === "function") {
    webContents.on("console-message", (_event, level, message, line, sourceId) => {
      rendererConsoleLog.info("message", {
        level,
        message,
        line,
        sourceId
      });
    });

    webContents.on("did-finish-load", () => {
      void webContents
        .executeJavaScript(
          `({
            hasPwragent: typeof window.pwragent !== "undefined",
            pwragentKeys: typeof window.pwragent !== "undefined" ? Object.keys(window.pwragent) : [],
            locationHref: window.location.href
          })`,
          true
        )
        .then((result) => {
          mainLog.info("renderer globals", result);
        })
        .catch((error: unknown) => {
          mainLog.error("failed to inspect renderer globals", error);
        });
    });
  }

  applyWindowSecurityHardening(window);
  attachRendererProcessRecovery(window);
  // Secondary windows register a narrower set (or none) so broadcasters
  // only deliver to what they actually consume.
  registerWindowChannels(
    window,
    WINDOW_KIND_MAIN,
    mainWindowEventChannels(options?.federationTarget),
    options?.federationTarget,
  );

  window.on("closed", () => {
    hotCpuProfilerSyncHandlers.delete(window.id);
    windowConfigStoreRebindHandlers.delete(window.id);
    unsubscribeHotCpuSettings();
    void stopDiagnostics("window-closed");
  });

  return window;
}
