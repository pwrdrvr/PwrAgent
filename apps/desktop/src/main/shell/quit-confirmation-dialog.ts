import { app, BrowserWindow, nativeTheme, screen, type Rectangle } from "electron";
import { parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { DesktopAppearanceTheme, DesktopColorTheme } from "@pwragent/shared/contracts/settings";
import type {
  QuitBlockerItem,
  QuitBlockerQueueSnapshot,
} from "../../shared/quit-blockers";
import { revealIntegratedTerminal } from "./ipc/integrated-terminal";
import { getMainLogger } from "../log";
import { primaryMainWindowWebContents } from "./primary-main-window";
import { readBootstrapAppearance } from "../settings/appearance-bootstrap";
import { QUIET_RESTART_TURN_GRACE_MS } from "./quiet-restart";
import { requestShowQuitBlockers } from "./window-show-quit-blockers";
import { requestShowThread } from "./window-show-thread";

const quitDialogLog = getMainLogger("pwragent:quit-dialog");

export type QuitConfirmationDialogResult =
  | "manual-confirm"
  | "manual-cancel"
  | "countdown-expired"
  | "work-completed"
  /** The operator chose Quiet & Continue After Restart, and it ran. */
  | "quiet-restart"
  /** The operator chose Move Work to Another Machine: no quit; that dialog opens instead. */
  | "move-work";

/** One row in the dialog's "still running" list. */
export type { QuitBlockerItem } from "../../shared/quit-blockers";

export type QuitConfirmationDialogOptions = {
  federationPeerCount?: number;
  onCountdownChanged?: (deadlineAt: number | null) => void;
  countdownSeconds: number;
  inProgressThreadCount: number;
  automationRunCount?: number;
  terminalSessionCount: number;
  actionRunCount?: number;
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
  items?: QuitBlockerItem[];
  refresh?: () => Promise<QuitConfirmationDialogSnapshot>;
  /**
   * Offers Quiet & Continue After Restart while thread work runs. Resolves
   * true once the work is quiet and the quit may proceed, false to stay open.
   */
  quietRestart?: () => Promise<boolean>;
  /**
   * Offers Move Work to Another Machine. Choosing it closes this dialog
   * without quitting and calls this to open that one.
   */
  moveWork?: () => void;
};

export type QuitConfirmationDialogSnapshot = QuitBlockerQueueSnapshot;

/**
 * Quit-dialog theme palette. The dialog is a standalone `data:` HTML window
 * with no access to app.css, so we inject the active theme's token VALUES
 * directly. Keep in sync with the matching tokens in app.css (`:root` and
 * `:root[data-theme="light"]`). Derived tokens (accent-border, …) are computed
 * with `color-mix()` in the dialog CSS, exactly like app.css.
 */
type QuitDialogPalette = {
  bg: string;
  sidebar: string;
  surface: string;
  rowActive: string;
  panelHover: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentBright: string;
  /** app.css's --accent-fill, where a theme sets one; else the accent. */
  accentFill?: string;
  buttonText: string;
  /** app.css's --danger-base. */
  danger: string;
  dangerText: string;
  /** app.css's --danger-soft / --danger-border, where a theme writes them as
   *  literals; the color themes derive both from --danger-base, as here. */
  dangerSoft?: string;
  dangerBorder?: string;
};

export const QUIT_DIALOG_PALETTES: Record<"dark" | "light", QuitDialogPalette> = {
  dark: {
    bg: "#000000",
    sidebar: "#050505",
    surface: "#101010",
    rowActive: "#120800",
    panelHover: "#14110d",
    border: "rgba(247, 243, 235, 0.1)",
    textPrimary: "#f7f3eb",
    textSecondary: "#b8b0a5",
    textMuted: "#8c857a",
    accent: "#ff8a1f",
    accentBright: "#ffb35c",
    buttonText: "#120800",
    danger: "#b94232",
    dangerText: "#ffb0a1",
    dangerSoft: "rgba(185, 66, 50, 0.24)",
    dangerBorder: "rgba(185, 66, 50, 0.45)",
  },
  light: {
    bg: "#ffffff",
    sidebar: "#f7f4ef",
    surface: "#ffffff",
    rowActive: "#fff5e9",
    panelHover: "#f2eee6",
    border: "rgba(0, 0, 0, 0.08)",
    textPrimary: "#1a1612",
    textSecondary: "#524a40",
    // Keep these in lockstep with the `:root[data-theme="light"]` block in
    // src/renderer/src/styles/app.css — this dialog is a separate
    // BrowserWindow, so the renderer's a11y gate (e2e/a11y.spec.ts) cannot
    // reach it and will not catch drift. All three below are used as text
    // colors, and each is at its AA-clearing value: against the darkest
    // background each can land on they measure 4.55:1, 4.57:1, and 4.64:1
    // against the 4.5:1 floor.
    textMuted: "#716a62",
    accent: "#b54a00",
    accentBright: "#984b00",
    buttonText: "#ffffff",
    danger: "#8a1f12",
    dangerText: "#8a1f12",
    dangerSoft: "rgba(138, 31, 18, 0.12)",
    dangerBorder: "rgba(138, 31, 18, 0.28)",
  },
};

/** Every other color theme, from its `:root[data-color-theme="<id>"]` block
 *  in app.css; the border is that block's `--border-subtle` mix resolved to a
 *  literal. A test reads app.css and fails when an entry drifts. Tangerine
 *  is `QUIT_DIALOG_PALETTES` above. */
export const COLOR_THEME_QUIT_DIALOG_PALETTES: Record<
  Exclude<DesktopColorTheme, "tangerine-dark" | "tangerine-light">,
  QuitDialogPalette
> = {
  "catppuccin-mocha": {
    bg: "#1e1e2e",
    sidebar: "#181825",
    surface: "#252536",
    rowActive: "#342d37",
    panelHover: "#28293a",
    border: "rgba(205, 214, 244, 0.1)",
    textPrimary: "#cdd6f4",
    textSecondary: "#bac2de",
    textMuted: "#a7aec9",
    accent: "#fab387",
    accentBright: "#febd96",
    buttonText: "#11111b",
    danger: "#f38ba8",
    dangerText: "#ffc4d2",
  },
  "catppuccin-latte": {
    bg: "#eff1f5",
    sidebar: "#e6e9ef",
    surface: "#f7f8fa",
    rowActive: "#f1e3de",
    panelHover: "#dfe3ea",
    border: "rgba(52, 54, 72, 0.09)",
    textPrimary: "#343648",
    textSecondary: "#454756",
    textMuted: "#515363",
    accent: "#953500",
    accentBright: "#8b3100",
    accentFill: "#fe640b",
    buttonText: "#11111b",
    danger: "#d20f39",
    dangerText: "#82001c",
  },
  "solarized-dark": {
    bg: "#002b36",
    sidebar: "#073642",
    surface: "#073642",
    rowActive: "#163731",
    panelHover: "#04313c",
    border: "rgba(177, 191, 191, 0.1)",
    textPrimary: "#b1bfbf",
    textSecondary: "#a7b9bb",
    textMuted: "#a0b2b4",
    accent: "#dba600",
    accentBright: "#e7af00",
    buttonText: "#002b36",
    danger: "#e43b36",
    dangerText: "#f2a3a1",
  },
  "solarized-light": {
    bg: "#fdf6e3",
    sidebar: "#eee8d5",
    surface: "#fffcf5",
    rowActive: "#f5e7d2",
    panelHover: "#f6efdc",
    border: "rgba(58, 79, 86, 0.09)",
    textPrimary: "#3a4f56",
    textSecondary: "#40555c",
    textMuted: "#465b63",
    accent: "#9a3911",
    accentBright: "#8e3510",
    buttonText: "#fdf6e3",
    danger: "#dc322f",
    dangerText: "#891917",
  },
  "gray-dark": {
    bg: "#2b2b2e",
    sidebar: "#252528",
    surface: "#323236",
    rowActive: "#403832",
    panelHover: "#37373b",
    border: "rgba(236, 236, 238, 0.1)",
    textPrimary: "#ececee",
    textSecondary: "#c8c8cb",
    textMuted: "#bcbcc0",
    accent: "#ffa95a",
    accentBright: "#ffb876",
    buttonText: "#1c1c1e",
    danger: "#ff9b8a",
    dangerText: "#ffdbd4",
  },
  "gray-light": {
    bg: "#ebebed",
    sidebar: "#e2e2e5",
    surface: "#f6f6f7",
    rowActive: "#e6e0dd",
    panelHover: "#dddde1",
    border: "rgba(29, 29, 32, 0.09)",
    textPrimary: "#1d1d20",
    textSecondary: "#45454b",
    textMuted: "#515157",
    accent: "#8a3900",
    accentBright: "#7f3400",
    buttonText: "#ffffff",
    danger: "#8a1f12",
    dangerText: "#70190f",
  },
  "blue-dark": {
    bg: "#0f1724",
    sidebar: "#0b121d",
    surface: "#162133",
    rowActive: "#18283e",
    panelHover: "#1a2740",
    border: "rgba(228, 236, 248, 0.1)",
    textPrimary: "#e4ecf8",
    textSecondary: "#b6c4da",
    textMuted: "#95a7c2",
    accent: "#5baaff",
    accentBright: "#6db4ff",
    buttonText: "#06111f",
    danger: "#ffa99a",
    dangerText: "#ffc1b6",
  },
  "blue-light": {
    bg: "#f3f7fc",
    sidebar: "#e8eff8",
    surface: "#ffffff",
    rowActive: "#e5ecf7",
    panelHover: "#e1e9f4",
    border: "rgba(15, 34, 59, 0.09)",
    textPrimary: "#0f223b",
    textSecondary: "#33486a",
    textMuted: "#475976",
    accent: "#1c56ac",
    accentBright: "#1a4f9f",
    buttonText: "#ffffff",
    danger: "#9a2516",
    dangerText: "#7b1e12",
  },
  "phosphor-dark": {
    bg: "#050a06",
    sidebar: "#030704",
    surface: "#0c160e",
    rowActive: "#06250e",
    panelHover: "#112014",
    border: "rgba(200, 245, 208, 0.1)",
    textPrimary: "#c8f5d0",
    textSecondary: "#8fd49c",
    textMuted: "#7db187",
    accent: "#00ff41",
    accentBright: "#6aff90",
    buttonText: "#021a06",
    danger: "#c4302b",
    dangerText: "#e6908d",
  },
};

function quitDialogPalette(
  colorTheme: DesktopColorTheme,
): QuitDialogPalette {
  if (colorTheme === "tangerine-dark") return QUIT_DIALOG_PALETTES.dark;
  if (colorTheme === "tangerine-light") return QUIT_DIALOG_PALETTES.light;
  return COLOR_THEME_QUIT_DIALOG_PALETTES[colorTheme];
}

/** Resolve the active PwrAgent theme (honoring the in-app setting, not just the
 *  OS). "system" falls back to the OS scheme via nativeTheme. */
function resolveQuitDialogTheme(theme: DesktopAppearanceTheme): "dark" | "light" {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

/**
 * The dialog currently open, if any.
 *
 * The quit manager collapses concurrent quit requests onto one prompt, so a
 * later request while this dialog is open resolves to the same pending promise.
 * That is only acceptable if the later request can still *reach* the dialog:
 * it is a small frameless window that a user can lose behind the main window or
 * on another Space, and once the countdown has been cancelled nothing else will
 * ever settle the quit. Keeping the handle here is what lets a repeat request
 * raise it instead of doing nothing at all.
 *
 * `ready` tracks `ready-to-show`, because the window is created hidden: showing
 * it before its first paint puts a themed empty rectangle on screen. Until then
 * the prompt is still "open" — its own `ready-to-show` handler shows it — so a
 * raise reports success without touching the window.
 */
type ActiveQuitDialog = {
  window: BrowserWindow;
  parent: BrowserWindow | undefined;
  ready: boolean;
};

let activeDialog: ActiveQuitDialog | undefined;

/**
 * Bring the open quit prompt back in front of the user. Returns false when
 * there is no prompt to raise.
 */
export function focusActiveQuitConfirmationDialog(): boolean {
  const active = activeDialog;
  if (!active || active.window.isDestroyed()) {
    return false;
  }
  if (!active.ready) {
    return true;
  }
  raiseQuitDialog(active);
  return true;
}

/**
 * The window the prompt attaches to: the one the user is in, else the main
 * window. Not just the focused window: a quit from the Dock, from Ctrl+C in the
 * terminal running the app, or from anywhere while another app is active finds
 * no focused PwrAgent window, and an unparented prompt opens wherever the OS
 * centres new windows — on a multi-monitor desk, often a screen nobody is
 * looking at.
 */
function resolveQuitDialogParent(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) {
    return focused;
  }
  const mainContents = primaryMainWindowWebContents();
  const main = mainContents ? BrowserWindow.fromWebContents(mainContents) : null;
  return main && !main.isDestroyed() ? main : undefined;
}

/** The parent's bounds, and the work area of the display the prompt opens on. */
function resolveQuitDialogPlacement(parent: BrowserWindow | undefined): {
  anchor: Rectangle | undefined;
  area: Rectangle;
} {
  // A minimized window on Windows reports off-screen sentinel bounds
  // (-32000, -32000); anchor on where it will be once raiseQuitDialog restores it.
  const anchor = parent?.isMinimized()
    ? parent.getNormalBounds()
    : parent?.getBounds();
  const area = anchor
    ? screen.getDisplayMatching(anchor).workArea
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  return { anchor, area };
}

/**
 * Centre the prompt over its parent, kept on the parent's display; with no
 * parent, on the display under the pointer. macOS draws a modal child as a
 * sheet and ignores this, but Windows and Linux centre an unpositioned window
 * on the primary display, parent or not.
 */
function resolveQuitDialogPosition(
  parent: BrowserWindow | undefined,
  width: number,
  height: number,
): { x: number; y: number } {
  const { anchor, area } = resolveQuitDialogPlacement(parent);
  const target = anchor ?? area;
  const clamp = (value: number, min: number, max: number): number =>
    Math.max(min, Math.min(value, max));
  return {
    x: clamp(
      target.x + Math.round((target.width - width) / 2),
      area.x,
      area.x + area.width - width,
    ),
    y: clamp(
      target.y + Math.round((target.height - height) / 2),
      area.y,
      area.y + area.height - height,
    ),
  };
}

/**
 * Bring the prompt, and the window it is attached to, in front of the user.
 * A sheet on a minimized or buried window is as lost as a dialog on the wrong
 * monitor. On macOS the app is activated outright: every path here is a quit
 * the user (or the OS, for a logout) asked for, and it is waiting on an answer.
 * Off macOS `app.focus()` focuses the first window instead, which could pull an
 * unrelated window over this one, so the window calls alone do it there.
 */
function raiseQuitDialog(active: ActiveQuitDialog): void {
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
  const { parent, window } = active;
  if (parent && !parent.isDestroyed()) {
    if (parent.isMinimized()) {
      parent.restore();
    }
    parent.show();
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
}

export async function showQuitConfirmationDialog(
  options: QuitConfirmationDialogOptions,
): Promise<QuitConfirmationDialogResult> {
  const startedAt = performance.now();
  let shownAt: number | undefined;
  const token = `${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;
  const navigationPrefix = `pwragent-quit-confirmation://${token}/`;
  const parent = resolveQuitDialogParent();
  const appearance = readBootstrapAppearance();
  const colorScheme = resolveQuitDialogTheme(appearance.theme);
  const palette = quitDialogPalette(
    colorScheme === "light" ? appearance.lightTheme : appearance.darkTheme,
  );
  const items = options.items ?? [];
  const countdownSeconds = resolveQuitCountdownSeconds(
    options.countdownSeconds,
    items.length,
  );
  const width = QUIT_DIALOG_WIDTH;
  // The list is scrollable, but a dialog that always reserves room for ten
  // rows would look absurd when nothing is running. Grow with the content up
  // to a ceiling, and never past the display, then let the list scroll inside
  // it. The page pins its title strip and buttons, so a short window costs
  // list rows, never the chrome.
  const height = Math.min(
    estimateQuitDialogHeight({
      ...options,
      quietRestartAvailable: Boolean(options.quietRestart),
      moveWorkAvailable: Boolean(options.moveWork),
      automationRunCount: options.automationRunCount ?? 0,
      actionRunCount: options.actionRunCount ?? 0,
      archiveCleanupCount: options.archiveCleanupCount ?? 0,
      evacuationRunning: Boolean(options.evacuationRunning),
      items,
    }),
    quitDialogHeightCap(resolveQuitDialogPlacement(parent).area.height),
  );
  const window = new BrowserWindow({
    width,
    height,
    ...resolveQuitDialogPosition(parent, width, height),
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    modal: Boolean(parent),
    parent,
    title: "Quit PwrAgent?",
    // Frameless: the native title bar (a white system band on Windows) clashed
    // with the themed card, and a fixed-size modal has no use for min/max/close
    // caption buttons (WCO would render them grayed-out). Render the app's own
    // chrome instead — a branded title strip (PwrAgent wordmark + close) over a
    // themed body; the strip is the drag handle, and Esc or the close button
    // dismisses. Removing the frame also drops the native menu
    // bar that otherwise rendered inside the window on Windows (which had stolen
    // ~20px and forced a vertical scrollbar).
    frame: false,
    ...(process.platform === "linux" ? { roundedCorners: false } : {}),
    // Pre-tint to the themed surface so we don't flash a white window before
    // the data: HTML paints.
    backgroundColor: palette.bg,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const active: ActiveQuitDialog = { window, parent, ready: false };
  activeDialog = active;

  /** Drop the shared handle and the window, whichever way this call ends. */
  const releaseDialog = (): void => {
    if (activeDialog === active) {
      activeDialog = undefined;
    }
    if (!window.isDestroyed()) {
      window.close();
    }
  };

  return await new Promise<QuitConfirmationDialogResult>((resolve) => {
    let settled = false;
    let hardCeiling: NodeJS.Timeout | undefined;
    let refreshTimer: NodeJS.Timeout | undefined;
    let completionTimer: NodeJS.Timeout | undefined;
    let refreshInFlight = false;
    let waitForWork = false;
    let quieting = false;
    let lastTotalCount =
      options.inProgressThreadCount
      + (options.automationRunCount ?? 0)
      + options.terminalSessionCount
      + (options.actionRunCount ?? 0)
      + (options.archiveCleanupCount ?? 0)
      + (options.evacuationRunning ? 1 : 0);
    let lastRefreshSignature = JSON.stringify({
      inProgressThreadCount: options.inProgressThreadCount,
      automationRunCount: options.automationRunCount ?? 0,
      terminalSessionCount: options.terminalSessionCount,
      actionRunCount: options.actionRunCount ?? 0,
      archiveCleanupCount: options.archiveCleanupCount ?? 0,
      evacuationRunning: Boolean(options.evacuationRunning),
      items,
    });
    let latestSnapshot: QuitConfirmationDialogSnapshot = {
      inProgressThreadCount: options.inProgressThreadCount,
      automationRunCount: options.automationRunCount ?? 0,
      terminalSessionCount: options.terminalSessionCount,
      actionRunCount: options.actionRunCount ?? 0,
      archiveCleanupCount: options.archiveCleanupCount ?? 0,
      ...(options.evacuationRunning ? { evacuationRunning: true } : {}),
      items,
    };

    const finish = (result: QuitConfirmationDialogResult): void => {
      if (settled) return;
      settled = true;
      try {
        quitDialogLog.info("quit dialog resolved", {
          result,
          ...(shownAt !== undefined ? {
            timeToShowMs: Math.round(shownAt - startedAt),
            visibleMs: Math.round(performance.now() - shownAt),
          } : { shown: false }),
        });
      } catch {
        // A diagnostic failure must not strand a settled quit decision.
      }
      if (hardCeiling) clearTimeout(hardCeiling);
      if (refreshTimer) clearInterval(refreshTimer);
      if (completionTimer) clearTimeout(completionTimer);
      releaseDialog();
      resolve(result);
    };

    const cancelCompletion = (): void => {
      if (!completionTimer) return;
      clearTimeout(completionTimer);
      completionTimer = undefined;
    };

    const scheduleCompletion = (): void => {
      if (!waitForWork || lastTotalCount !== 0 || completionTimer || settled) {
        return;
      }
      completionTimer = setTimeout(() => {
        completionTimer = undefined;
        if (waitForWork && lastTotalCount === 0) {
          finish("work-completed");
        }
      }, COMPLETION_REPORT_MS);
    };

    const refreshDialog = async (): Promise<void> => {
      if (!options.refresh || settled || refreshInFlight) return;
      refreshInFlight = true;
      try {
        const snapshot = await options.refresh();
        latestSnapshot = snapshot;
        const signature = JSON.stringify(snapshot);
        const payload = buildQuitDialogUpdatePayload(
          snapshot,
          navigationPrefix,
          Boolean(options.quietRestart),
        );
        if (options.federationPeerCount && payload.totalCount === 0) {
          payload.countText = "No local work is running.";
          payload.impactText = "Work on other machines may continue after this instance disconnects.";
        }
        lastTotalCount = payload.totalCount;
        if (lastTotalCount === 0) {
          scheduleCompletion();
        } else {
          cancelCompletion();
        }
        if (signature === lastRefreshSignature) return;
        lastRefreshSignature = signature;
        if (!window.isDestroyed()) {
          void window.webContents.executeJavaScript(
            `window.__pwragentUpdateQuitSnapshot?.(${serializeForJavaScript(payload)})`,
            true,
          ).catch(() => undefined);
        }
        if (payload.totalCount === 0) {
          if (hardCeiling) {
            clearTimeout(hardCeiling);
            hardCeiling = undefined;
          }
        }
      } catch (error) {
        quitDialogLog.warn("quit confirmation refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        refreshInFlight = false;
      }
    };

    // This page interpolates model-generated thread titles and user-configured
    // command strings, so it must not be able to reach the network at all: deny
    // every navigation that is not our own fake-scheme signal, and deny window
    // opens outright. Escaping is the first line of defence; this is the second.
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    window.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith(navigationPrefix)) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const action = url.slice(navigationPrefix.length);
      // Once the quiet restart runs, it alone settles the dialog.
      if (quieting) return;

      if (action === "quiet-restart" && options.quietRestart) {
        quieting = true;
        options.onCountdownChanged?.(null);
        if (hardCeiling) {
          clearTimeout(hardCeiling);
          hardCeiling = undefined;
        }
        void options.quietRestart().then(
          (proceed) => finish(proceed ? "quiet-restart" : "manual-cancel"),
          (error: unknown) => {
            quitDialogLog.warn("quiet restart failed; cancelling quit", {
              error: error instanceof Error ? error.message : String(error),
            });
            finish("manual-cancel");
          },
        );
        return;
      }

      // Any interaction with the dialog cancels the auto-quit — including the
      // main-process hard ceiling, which would otherwise quit out from under a
      // user who is mid-scroll.
      if (action === "countdown-cancel") {
        options.onCountdownChanged?.(null);
        if (hardCeiling) {
          clearTimeout(hardCeiling);
          hardCeiling = undefined;
        }
        return;
      }

      if (action === "move-work" && options.moveWork) {
        finish("move-work");
        options.moveWork();
        return;
      }

      if (action === "wait-for-work") {
        options.onCountdownChanged?.(null);
        waitForWork = true;
        if (hardCeiling) {
          clearTimeout(hardCeiling);
          hardCeiling = undefined;
        }
        scheduleCompletion();
        return;
      }

      // Clicking a row means "don't quit, take me there".
      const target = parseQuitItemAction(action);
      if (target) {
        const parsed = parseThreadIdentityKey(target.threadKey);
        if (parsed) {
          // The reveal knows which window hosts the shell. Reuse that: the
          // dialog itself holds focus here, so an unrouted request falls
          // through to whichever window subscribed first — which for a
          // peer's thread is a window that never mounted it.
          const revealed =
            target.kind === "terminal" && target.sessionId
              ? revealIntegratedTerminal(target.sessionId, {
                  ...(target.instanceId
                    ? { instanceId: target.instanceId }
                    : {}),
                })
              : undefined;
          const viewer = requestShowThread(
            {
              ...parsed,
              ...(target.instanceId
                ? {
                    federationTarget: {
                      scope: "remote" as const,
                      instanceId: target.instanceId,
                    },
                  }
                : {}),
            },
            { preferWebContents: revealed?.owner },
          );
          if (viewer) {
            requestShowQuitBlockers(viewer, latestSnapshot);
          }
        }
        finish("manual-cancel");
        return;
      }

      if (
        action === "manual-confirm" ||
        action === "manual-cancel" ||
        action === "countdown-expired"
      ) {
        finish(action);
      }
    });
    window.once("closed", () => {
      if (!quieting) finish("manual-cancel");
    });
    options.onCountdownChanged?.(Date.now() + countdownSeconds * 1000);
    hardCeiling = setTimeout(
      () => finish("countdown-expired"),
      countdownSeconds * 1000 + HARD_CEILING_GRACE_MS,
    );

    const dialogUrl = `data:text/html;charset=utf-8,${encodeURIComponent(
      buildQuitConfirmationHtml({
        countdownSeconds,
        federationPeerCount: options.federationPeerCount,
        inProgressThreadCount: options.inProgressThreadCount,
        automationRunCount: options.automationRunCount ?? 0,
        terminalSessionCount: options.terminalSessionCount,
        actionRunCount: options.actionRunCount ?? 0,
        archiveCleanupCount: options.archiveCleanupCount ?? 0,
        evacuationRunning: Boolean(options.evacuationRunning),
        items,
        quietRestartAvailable: Boolean(options.quietRestart),
        moveWorkAvailable: Boolean(options.moveWork),
        navigationPrefix,
        colorScheme,
        palette,
      }),
    )}`;
    // A rejected load leaves a window that never emits `ready-to-show` and never
    // renders a control, so there is no consent to collect and nothing for the
    // user to answer — showing the empty window would only park an unusable box
    // on screen until the hard ceiling fires. Settle the request the same way
    // that ceiling would, immediately, and record why. A rejection that arrives
    // *after* the page painted is noise (a superseded navigation, say): the
    // prompt is up and the user owns the decision, so only log it.
    void window.loadURL(dialogUrl).catch((error: unknown) => {
      quitDialogLog.warn("quit confirmation dialog failed to load", {
        error: error instanceof Error ? error.message : String(error),
        painted: active.ready,
      });
      if (!active.ready) {
        finish("countdown-expired");
      }
    });
    window.once("ready-to-show", () => {
      active.ready = true;
      raiseQuitDialog(active);
      shownAt = performance.now();
      if (options.refresh) {
        void refreshDialog();
        refreshTimer = setInterval(
          () => void refreshDialog(),
          QUIT_REFRESH_INTERVAL_MS,
        );
        refreshTimer.unref?.();
      }
    });
  }).catch((error: unknown) => {
    // An executor that throws would otherwise strand the shared handle on a
    // window nobody closes, and a later raise would surface an orphan dialog.
    releaseDialog();
    throw error;
  });
}

const QUIT_DIALOG_WIDTH = 460;

/**
 * What Quiet & Continue After Restart does, in the order `runQuietRestart`
 * does it. Shown by the footer's "?" disclosure and read as the Quiet
 * button's description.
 */
const QUIET_RESTART_HELP_HTML = `<p class="help-popover__title">Quiet &amp; Continue After Restart</p>
          <ul>
            <li>Each running thread is told it is about to stop and gets up to ${QUIET_RESTART_TURN_GRACE_MS / 1000} seconds to finish its step.</li>
            <li>Environment actions are stopped. Queued messages are kept.</li>
            <li>When PwrAgent starts again, each stopped thread continues where it left off, a few at a time, before other queued or automatic work.</li>
          </ul>
          <p class="help-popover__limit">Integrated terminals still end when PwrAgent quits. A thread that cannot finish its step in time is stopped and continues after the restart.</p>`;
const DIALOG_MAX_HEIGHT = 620;
const DIALOG_MIN_HEIGHT = 360;
/** Keep the prompt clear of the work area's edges. */
const DIALOG_SCREEN_MARGIN = 24;

/** Per listed item, on top of the base countdown. Ten terminals is not a
 *  ten-second read. */
const COUNTDOWN_SECONDS_PER_ITEM = 3;
const COUNTDOWN_MAX_SECONDS = 60;

/**
 * The countdown exists so an unattended machine can finish shutting down, not
 * to rush a human. Scale it with how much there is to read; any interaction
 * cancels it outright.
 */
export function resolveQuitCountdownSeconds(
  baseSeconds: number,
  itemCount: number,
): number {
  if (itemCount <= 0) return baseSeconds;
  return Math.min(
    COUNTDOWN_MAX_SECONDS,
    baseSeconds + itemCount * COUNTDOWN_SECONDS_PER_ITEM,
  );
}

/** The main-process ceiling must never beat the in-dialog cancel to the punch:
 *  a `countdown-cancel` fired in the final tick has to survive the round trip. */
const HARD_CEILING_GRACE_MS = 1_500;
const QUIT_REFRESH_INTERVAL_MS = 500;
const COMPLETION_REPORT_MS = 1_250;

/**
 * The tallest the window may open on a work area this tall: clear of both
 * edges, but never under the floor unless the work area itself is shorter,
 * in which case it fills the area rather than hang off its top.
 */
export function quitDialogHeightCap(workAreaHeight: number): number {
  return Math.max(
    Math.min(DIALOG_MIN_HEIGHT, workAreaHeight),
    workAreaHeight - DIALOG_SCREEN_MARGIN * 2,
  );
}

/*
 * Fixed measurements of the page below, in CSS pixels. The estimate only has
 * to be close: under, and the list scrolls a little sooner; over, and its
 * framed well shows a little empty space.
 */
const DIALOG_CHROME_HEIGHT =
  2 // body border
  + 40 // title strip
  + 18 // top padding
  + 37 // h1 and its margin
  + 112 // footer: hairline, countdown, buttons, padding
  + 4; // rounding slack: an underestimate would scroll the middle region
/** The quit group's own row, once Quiet & Continue After Restart wraps it. */
const DIALOG_QUIET_RESTART_HEIGHT = 34 + 8;
/** Move Work to Another Machine's own row above the others. */
const DIALOG_MOVE_WORK_HEIGHT = 34 + 8;
const DIALOG_TEXT_LINE_HEIGHT = 20;
const DIALOG_PARAGRAPH_GAP = 12;
/** 14px text across the 412px column. */
const DIALOG_CHARS_PER_LINE = 56;
const DIALOG_LIST_FRAME_HEIGHT = 2 + 4 + 16; // border, padding, bottom margin
const DIALOG_GROUP_HEIGHT = 30;
const DIALOG_ROW_HEIGHT = 30;
const DIALOG_ROW_DETAIL_HEIGHT = 15;

function estimateParagraphHeight(text: string): number {
  const lines = Math.max(1, Math.ceil(text.length / DIALOG_CHARS_PER_LINE));
  return lines * DIALOG_TEXT_LINE_HEIGHT + DIALOG_PARAGRAPH_GAP;
}

export function estimateQuitDialogHeight(
  options: QuitDialogCopyOptions & { items: QuitBlockerItem[] },
): number {
  const copy = quitDialogCopy(options);
  let height = DIALOG_CHROME_HEIGHT
    + (copy.peerText ? estimateParagraphHeight(copy.peerText) : 0)
    + estimateParagraphHeight(copy.countText)
    + estimateParagraphHeight(copy.impactText)
    + (copy.quietRestart ? DIALOG_QUIET_RESTART_HEIGHT : 0)
    + (options.moveWorkAvailable && !copy.peerOnly ? DIALOG_MOVE_WORK_HEIGHT : 0);
  if (options.items.length > 0) {
    const groups = QUIT_ITEM_GROUPS.filter((group) =>
      options.items.some((item) => item.kind === group.kind));
    height += DIALOG_LIST_FRAME_HEIGHT
      + groups.length * DIALOG_GROUP_HEIGHT
      + options.items.reduce(
        (total, item) => total + DIALOG_ROW_HEIGHT
          + (item.detail?.trim() ? DIALOG_ROW_DETAIL_HEIGHT : 0),
        0,
      );
  }
  return Math.min(DIALOG_MAX_HEIGHT, Math.max(DIALOG_MIN_HEIGHT, Math.ceil(height)));
}

const QUIT_ITEM_GROUPS: ReadonlyArray<{
  kind: QuitBlockerItem["kind"];
  heading: string;
}> = [
  { kind: "turn", heading: "Thread work in progress" },
  { kind: "automation", heading: "Automations in progress" },
  { kind: "terminal", heading: "Integrated terminals" },
  { kind: "action", heading: "Environment actions" },
];

/**
 * Encode a row's target as URL segments.
 *
 * The thread key travels whole rather than as `backend/threadId`: an ACP
 * backend kind ("acp:grok") contains a colon, and thread ids are opaque, so
 * splitting on delimiters here corrupts the key that the terminal registry and
 * the renderer both index by.
 *
 * The owning instance rides along for remote rows. A thread key does not
 * identify a thread across instances — the same reason titles are resolved per
 * instance — so without it a peer's row and a same-keyed local row encode to
 * the same action and the click cannot tell them apart.
 */
export function formatQuitItemAction(item: QuitBlockerItem): string {
  // Positional, so the instance slot is written EMPTY rather than omitted
  // when a terminal id follows it — otherwise a local terminal's id lands in
  // the instance slot and the click looks for that shell on a peer.
  const segments = [
    "show-thread",
    encodeURIComponent(item.threadKey),
    encodeURIComponent(item.kind),
    item.target ? encodeURIComponent(item.target.instanceId) : "",
    item.sessionId ? encodeURIComponent(item.sessionId) : "",
  ];
  // Trailing empties carry nothing. Dropping them keeps every row that has no
  // terminal id encoding exactly as it did before terminals grew one.
  while (segments.length > 3 && segments[segments.length - 1] === "") {
    segments.pop();
  }
  return segments.join("/");
}

export function parseQuitItemAction(action: string):
  | {
      threadKey: string;
      kind: string;
      instanceId?: string;
      sessionId?: string;
    }
  | undefined {
  if (!action.startsWith("show-thread/")) {
    return undefined;
  }
  const [, encodedThreadKey, encodedKind, encodedInstanceId, encodedSessionId] =
    action.split("/");
  if (!encodedThreadKey) {
    return undefined;
  }
  try {
    const instanceId = encodedInstanceId
      ? decodeURIComponent(encodedInstanceId)
      : undefined;
    const sessionId = encodedSessionId
      ? decodeURIComponent(encodedSessionId)
      : undefined;
    return {
      threadKey: decodeURIComponent(encodedThreadKey),
      kind: decodeURIComponent(encodedKind ?? ""),
      ...(instanceId ? { instanceId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  } catch {
    return undefined;
  }
}

function buildQuitItemListHtml(options: {
  items: QuitBlockerItem[];
  navigationPrefix: string;
}): string {
  if (options.items.length === 0) {
    return "";
  }
  const sections = QUIT_ITEM_GROUPS.map((group) => {
    const groupItems = options.items.filter((item) => item.kind === group.kind);
    if (groupItems.length === 0) return "";
    const rows = groupItems
      .map((item) => {
        const href = `${options.navigationPrefix}${formatQuitItemAction(item)}`;
        const label = item.title?.trim() || item.threadId;
        const detail = item.detail?.trim();
        return `<a class="row" href="${escapeHtml(href)}">
          <span class="row__heading">
            <span class="row__label">${escapeHtml(label)}</span>
            ${item.isSubAgent ? '<span class="row__chip">Sub-agent</span>' : ""}
          </span>
          ${detail ? `<span class="row__detail">${escapeHtml(detail)}</span>` : ""}
        </a>`;
      })
      .join("");
    return `<p class="group"><span>${escapeHtml(group.heading)}</span><span class="group__count">${groupItems.length}</span></p>${rows}`;
  }).join("");

  return `<div class="list" id="list">${sections}</div>`;
}

type QuitDialogCopyOptions = {
  federationPeerCount?: number;
  inProgressThreadCount: number;
  automationRunCount?: number;
  terminalSessionCount: number;
  actionRunCount: number;
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
  items: QuitBlockerItem[];
  quietRestartAvailable?: boolean;
  /** Move Work to Another Machine is offered: a federation peer can take this machine's threads. */
  moveWorkAvailable?: boolean;
};

/**
 * Whether Quiet & Continue After Restart is offered, and so is the default
 * action. Only thread work has anything to continue after the restart, and
 * the dialog asks again on every refresh, so the offer follows the work.
 */
export function quietRestartApplies(options: {
  quietRestartAvailable?: boolean;
  inProgressThreadCount: number;
}): boolean {
  return Boolean(options.quietRestartAvailable)
    && options.inProgressThreadCount > 0;
}

/** The prose above the list. The height estimate reads the same strings. */
function quitDialogCopy(options: QuitDialogCopyOptions): {
  peerOnly: boolean;
  peerText?: string;
  countText: string;
  impactText: string;
  quietRestart: boolean;
} {
  const peerOnly = Boolean(options.federationPeerCount)
    && options.inProgressThreadCount === 0
    && (options.automationRunCount ?? 0) === 0
    && options.terminalSessionCount === 0
    && options.actionRunCount === 0
    && (options.archiveCleanupCount ?? 0) === 0
    && !options.evacuationRunning;
  const peerCount = options.federationPeerCount ?? 0;
  const peerText = peerCount
    ? `${peerCount} connected peer${peerCount === 1 ? "" : "s"} will lose access through this instance. Peers that support shutdown notices have been notified.`
    : undefined;
  const countText = peerOnly ? "No local work is running." : describeQuitBlockers({
    inProgressThreadCount: options.inProgressThreadCount,
    automationRunCount: options.automationRunCount,
    terminalSessionCount: options.terminalSessionCount,
    actionRunCount: options.actionRunCount,
    archiveCleanupCount: options.archiveCleanupCount ?? 0,
    evacuationRunning: Boolean(options.evacuationRunning),
  });
  const impactText = peerOnly ? "Work on other machines may continue after this instance disconnects." : describeQuitImpact({
    inProgressThreadCount: options.inProgressThreadCount,
    automationRunCount: options.automationRunCount,
    terminalSessionCount: options.terminalSessionCount,
    actionRunCount: options.actionRunCount,
    archiveCleanupCount: options.archiveCleanupCount ?? 0,
    evacuationRunning: Boolean(options.evacuationRunning),
    hasItems: options.items.length > 0,
  });
  const quietRestart = quietRestartApplies(options);
  return { peerOnly, ...(peerText ? { peerText } : {}), countText, impactText, quietRestart };
}

export function buildQuitConfirmationHtml(options: QuitDialogCopyOptions & {
  countdownSeconds: number;
  navigationPrefix: string;
  colorScheme: "dark" | "light";
  palette: QuitDialogPalette;
}): string {
  const {
    peerOnly,
    peerText,
    countText,
    impactText: interruptionText,
    quietRestart,
  } = quitDialogCopy(options);
  // Rendered whenever a handler is wired, hidden while it does not apply, so
  // a refresh can offer or withdraw it without rebuilding the page.
  const quietRestartWired = Boolean(options.quietRestartAvailable);
  const listHtml = buildQuitItemListHtml({
    items: options.items,
    navigationPrefix: options.navigationPrefix,
  });
  const p = options.palette;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <!-- The page carries model-generated thread titles and user command strings.
         It needs nothing from the network, so forbid the network: no origin can
         be reached even if an escaping bug ever lets markup through. -->
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"
    />
    <style>
      :root {
        color-scheme: ${options.colorScheme};
        --bg: ${p.bg};
        --sidebar: ${p.sidebar};
        --surface: ${p.surface};
        --row-active: ${p.rowActive};
        --panel-hover: ${p.panelHover};
        --border: ${p.border};
        --text-primary: ${p.textPrimary};
        --text-secondary: ${p.textSecondary};
        --text-muted: ${p.textMuted};
        --accent: ${p.accent};
        --accent-bright: ${p.accentBright};
        --accent-fill: ${p.accentFill ?? p.accent};
        --button-text: ${p.buttonText};
        /* Derived exactly like app.css's --accent-border. */
        --accent-border: color-mix(in srgb, var(--accent) 42%, transparent);
        --danger: ${p.danger};
        --danger-text: ${p.dangerText};
        /* The color themes derive these from --danger-base, as here. */
        --danger-soft: ${p.dangerSoft ?? "color-mix(in srgb, var(--danger) 24%, transparent)"};
        --danger-border: ${p.dangerBorder ?? "color-mix(in srgb, var(--danger) 45%, transparent)"};
        font-family: "Geist", "IBM Plex Sans", "SF Pro Text", "Inter", system-ui, sans-serif;
      }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      html {
        height: 100%;
        overflow: hidden;
      }
      /* Exactly the window, never taller. Content that grows past it scrolls
         inside the list (or the middle region), so nothing can scroll the page
         itself: an autofocused button below the fold once pushed the title
         strip off the top of the window. */
      body {
        margin: 0;
        height: 100%;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        background: var(--bg);
        color: var(--text-secondary);
        font-size: 14px;
        /* Frameless: a hairline edges the card. */
        border: 1px solid var(--border);
        -webkit-font-smoothing: antialiased;
        -webkit-user-select: none;
        user-select: none;
      }
      /* Branded title strip — the same chrome as the app windows: wordmark on
         the left, close on the right, draggable (interactive children opt out
         with -webkit-app-region: no-drag). Mirrors --bg-sidebar + the brand
         tokens (--text-primary / --accent). */
      .titlebar {
        display: flex;
        align-items: center;
        flex: 0 0 auto;
        height: 40px;
        padding: 0 8px 0 16px;
        background: var(--sidebar);
        border-bottom: 1px solid var(--border);
        -webkit-app-region: drag;
      }
      .brand {
        margin: 0;
        color: var(--text-primary);
        font-size: 14px;
        font-weight: 700;
        line-height: 1;
        letter-spacing: -0.01em;
      }
      .brand-accent {
        color: var(--accent);
      }
      .titlebar__spacer {
        flex: 1 1 auto;
      }
      .content {
        display: flex;
        flex-direction: column;
        /* min-height:0 is what actually lets the middle region shrink instead
           of blowing the flex column past the window. */
        min-height: 0;
        flex: 1 1 auto;
      }
      /* Heading, prose, and list between the pinned title strip and footer.
         The list takes the spare height and scrolls itself; this region
         scrolls only when even the list's minimum cannot fit. */
      .scroll {
        display: flex;
        flex-direction: column;
        min-height: 0;
        flex: 1 1 auto;
        overflow-y: auto;
        padding: 18px 24px 0;
      }
      .scroll > * {
        flex: 0 0 auto;
      }
      /* The list of still-running work, in a framed well that scrolls inside
         the dialog; the row links cancel the quit and navigate. */
      .scroll > .list {
        flex: 1 1 auto;
        /* A heading, two rows, and part of a third, so a short window still
           shows that the list scrolls. */
        min-height: 112px;
        overflow-y: auto;
        margin: 2px 0 16px;
        padding: 0 4px 4px;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--sidebar);
      }
      /* A fade at the bottom edge while rows remain below it. */
      .scroll > .list::after {
        content: "";
        position: sticky;
        bottom: 0;
        z-index: 1;
        display: block;
        height: 28px;
        margin-top: -28px;
        background: linear-gradient(to bottom, transparent, var(--sidebar));
        opacity: 0;
        pointer-events: none;
        transition: opacity 120ms ease;
      }
      .scroll > .list.has-more::after {
        opacity: 1;
      }
      /* Each heading stays in view while its rows scroll beneath it. */
      .group {
        position: sticky;
        top: 0;
        z-index: 1;
        display: flex;
        align-items: baseline;
        gap: 6px;
        margin: 0;
        padding: 10px 4px 6px;
        background: var(--sidebar);
        color: var(--text-muted);
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.06em;
        text-transform: uppercase;
      }
      .group__count {
        color: var(--text-secondary);
        font-variant-numeric: tabular-nums;
        letter-spacing: 0;
      }
      .row {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 6px 8px;
        border: 1px solid transparent;
        border-radius: 6px;
        color: var(--text-primary);
        text-decoration: none;
        cursor: pointer;
        -webkit-app-region: no-drag;
      }
      .row:hover {
        border-color: var(--accent-border);
        background: var(--panel-hover);
      }
      .row--finished {
        opacity: 0.72;
      }
      .row:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 1px;
      }
      .row__label {
        min-width: 0;
        font-size: 13px;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .row__heading {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .row__chip {
        flex: 0 0 auto;
        padding: 1px 5px;
        border: 1px solid var(--accent-border);
        border-radius: 8px;
        background: var(--row-active);
        color: var(--accent-bright);
        font-size: 10px;
        font-weight: 600;
        line-height: 1.35;
      }
      .row__detail {
        color: var(--text-muted);
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      h1 {
        margin: 0 0 14px;
        color: var(--text-primary);
        font-size: 18px;
        font-weight: 650;
        line-height: 1.25;
        letter-spacing: -0.01em;
      }
      p {
        margin: 0 0 12px;
        line-height: 1.45;
      }
      /* Countdown and buttons stay pinned to the bottom of the window. The
         explainer is positioned against it. */
      .footer {
        position: relative;
        flex: 0 0 auto;
        padding: 12px 24px 18px;
        border-top: 1px solid var(--border);
      }
      .countdown {
        margin: 0;
        min-height: 20px;
        color: var(--text-muted);
        font-weight: 600;
      }
      /* Right-aligned: Wait for Work, then the choices that quit. The close
         button and Esc keep PwrAgent open, so there is no Stay Open. While
         Quiet shows, the quit group takes a row of its own, with "?" at its
         left edge, so the default sits flush bottom-right. */
      .actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        align-items: center;
        gap: 8px;
        margin-top: 12px;
      }
      .actions__group {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .actions__group--quit:has(> #quiet-restart:not([hidden])) {
        flex: 1 0 100%;
      }
      .actions__group--move {
        flex: 1 0 100%;
        justify-content: flex-end;
      }
      .actions__group--quit > .help {
        margin-right: auto;
      }
      button:disabled {
        cursor: default;
        opacity: 0.55;
      }
      /* Mirrors the .button / .button--primary / .button--secondary primitives
         in app.css. */
      button {
        min-width: 96px;
        min-height: 34px;
        padding: 0 14px;
        border: 1px solid transparent;
        border-radius: 6px;
        font: inherit;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        -webkit-app-region: no-drag;
        transition:
          background-color 120ms ease,
          border-color 120ms ease,
          color 120ms ease;
      }
      button:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }
      .secondary {
        border-color: var(--border);
        background: var(--surface);
        color: var(--text-primary);
      }
      .secondary:hover {
        border-color: var(--accent-border);
        background: var(--panel-hover);
      }
      /* The default action: filled, so it reads as the recommendation. */
      .primary {
        border-color: var(--accent-fill);
        background: var(--accent-fill);
        color: var(--button-text);
        font-weight: 600;
      }
      /* A halo, not a new fill: --button-text is only promised against
         --accent-fill, so hover must not change the color under it. */
      .primary:hover:not(:disabled) {
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent-fill) 28%, transparent);
      }
      /* Mirrors app.css's .button--danger: quitting now stops running work. */
      .danger {
        border-color: var(--danger-border);
        background: var(--danger-soft);
        color: var(--danger-text);
        font-weight: 600;
      }
      .danger:hover:not(:disabled) {
        border-color: var(--danger-text);
        background: color-mix(in srgb, var(--danger) 36%, transparent);
      }
      /* "?" at the left of Quiet's row: discloses what Quiet does. */
      .help {
        width: 28px;
        height: 28px;
        min-width: 0;
        min-height: 0;
        padding: 0;
        border-color: var(--border);
        border-radius: 50%;
        background: transparent;
        color: var(--text-muted);
        font-weight: 650;
        line-height: 1;
      }
      .help:hover:not(:disabled),
      .help[aria-expanded="true"] {
        border-color: var(--accent-border);
        background: var(--row-active);
        color: var(--accent-bright);
      }
      /* Floats above the footer, over the list, so opening it changes
         neither the window nor the pinned footer. Its max-height is set as it
         opens, from the room between the title strip and the footer. */
      .help-popover {
        position: absolute;
        right: 24px;
        bottom: calc(100% + 8px);
        left: 24px;
        z-index: 3;
        overflow-y: auto;
        padding: 12px 14px 4px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--surface);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
        color: var(--text-secondary);
        font-size: 12.5px;
        line-height: 1.5;
        -webkit-app-region: no-drag;
      }
      .help-popover p,
      .help-popover ul {
        margin: 0 0 8px;
      }
      .help-popover ul {
        padding-left: 16px;
      }
      .help-popover li {
        margin: 0 0 4px;
      }
      .help-popover__title {
        color: var(--text-primary);
        font-size: 13px;
        font-weight: 650;
      }
      .help-popover__limit {
        color: var(--text-muted);
      }
      /* Close (top-right of the strip): keep PwrAgent open, like Esc. */
      .close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        min-width: 0;
        min-height: 0;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--text-muted);
        font-size: 15px;
        line-height: 1;
      }
      .close:hover {
        background: var(--panel-hover);
        color: var(--text-primary);
      }
    </style>
  </head>
  <body>
    <header class="titlebar">
      <p class="brand">Pwr<span class="brand-accent">Agent</span></p>
      <div class="titlebar__spacer"></div>
      <button class="close" id="close" type="button" aria-label="Stay open" title="Stay open (Esc)">&#10005;</button>
    </header>
    <main class="content">
      <div class="scroll" id="scroll">
        <h1>Quit PwrAgent?</h1>
        ${peerText ? `<p>${escapeHtml(peerText)}</p>` : ""}
        <p id="blocker-count">${escapeHtml(countText)}</p>
        <p id="blocker-impact">${escapeHtml(interruptionText)}</p>
        ${listHtml}
      </div>
      <footer class="footer">
        <p class="countdown" id="countdown"></p>
        <div class="actions">
          ${options.moveWorkAvailable && !peerOnly ? '<div class="actions__group actions__group--move"><button id="move-work" class="secondary" type="button">Move Work to Another Machine…</button></div>' : ""}
          ${peerOnly ? "" : '<button id="wait" class="secondary" type="button">Wait for Work</button>'}
          <div class="actions__group actions__group--quit">
            ${quietRestartWired ? `<button id="quiet-help-toggle" class="help" type="button" aria-label="About Quiet &amp; Continue After Restart" aria-expanded="false" aria-controls="quiet-help"${quietRestart ? "" : " hidden"}>?</button>
            <div id="quiet-help" class="help-popover" hidden>
          ${QUIET_RESTART_HELP_HTML}
            </div>` : ""}
            <button id="quit" class="danger" type="button"${quietRestart ? "" : " autofocus"}>Quit Now</button>
            ${quietRestartWired ? `<button id="quiet-restart" class="primary" type="button" aria-describedby="quiet-help"${quietRestart ? " autofocus" : " hidden"}>Quiet &amp; Continue After Restart</button>` : ""}
          </div>
        </div>
      </footer>
    </main>
    <script>
      const navigationPrefix = ${JSON.stringify(options.navigationPrefix)};
      let remaining = ${JSON.stringify(options.countdownSeconds)};
      const countdown = document.getElementById("countdown");
      let timer;
      let waitingForWork = false;
      let quieting = false;
      const quitButton = document.getElementById("quit");
      const quietButton = document.getElementById("quiet-restart");
      const helpToggle = document.getElementById("quiet-help-toggle");
      const help = document.getElementById("quiet-help");
      // Whether Quiet & Continue After Restart is offered right now. While it
      // is, it is the default action; otherwise Quit Now is.
      let quietApplies = Boolean(quietButton && !quietButton.hidden);

      function setHelpOpen(open) {
        if (!help || !helpToggle) return;
        if (open) {
          // Room between the title strip and the footer, so a short window
          // scrolls the explainer instead of pushing it off the top.
          const top = document.querySelector(".titlebar").getBoundingClientRect().bottom;
          const bottom = document.querySelector(".footer").getBoundingClientRect().top;
          help.style.maxHeight = Math.max(96, bottom - top - 16) + "px";
        }
        help.hidden = !open;
        helpToggle.setAttribute("aria-expanded", open ? "true" : "false");
      }
      function setQuietApplies(applies) {
        if (!quietButton || quieting || applies === quietApplies) return;
        quietApplies = applies;
        const focusWasOnQuiet =
          document.activeElement === quietButton || document.activeElement === helpToggle;
        if (!applies) setHelpOpen(false);
        quietButton.hidden = !applies;
        helpToggle.hidden = !applies;
        // Never strand focus on a control that just disappeared. Focus is not
        // moved onto Quiet when it appears: that would take the keyboard out
        // from under someone mid-choice.
        if (focusWasOnQuiet) quitButton.focus();
      }
      /** The default action, as Enter on no particular control runs it. */
      function defaultButton() {
        return quietApplies && quietButton ? quietButton : quitButton;
      }

      function send(result) {
        if (quieting) return;
        window.location.href = navigationPrefix + result;
      }
      function render() {
        countdown.textContent = "Auto-quitting in " + remaining + " second" + (remaining === 1 ? "" : "s") + "...";
      }
      // Quitting out from under someone who is reading the list is the worst
      // possible outcome here, so ANY sign of a human — moving the mouse over
      // the dialog, scrolling, a keystroke, focusing anything — stops the clock
      // for good. The main-process hard ceiling is cleared too, via
      // "countdown-cancel". The countdown still exists so an unattended machine
      // (OS shutdown, update install) can finish quitting.
      function cancelCountdown() {
        if (!timer) return;
        clearInterval(timer);
        timer = undefined;
        countdown.textContent = "Auto-quit cancelled. Choose an option below.";
        send("countdown-cancel");
      }
      window.__pwragentUpdateQuitSnapshot = (snapshot) => {
        setQuietApplies(Boolean(snapshot.quietRestart));
        document.getElementById("blocker-count").textContent = snapshot.countText;
        document.getElementById("blocker-impact").textContent = snapshot.impactText;
        const currentList = document.getElementById("list");
        if (snapshot.totalCount === 0) {
          if (waitingForWork && timer) {
            clearInterval(timer);
            timer = undefined;
          }
          const finishedAt = new Date().toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
            second: "2-digit",
          });
          for (const row of document.querySelectorAll(".row")) {
            row.classList.add("row--finished");
            let detail = row.querySelector(".row__detail");
            if (!detail) {
              detail = document.createElement("span");
              detail.className = "row__detail";
              row.append(detail);
            }
            detail.textContent = "Finished " + finishedAt;
          }
          if (waitingForWork) {
            countdown.textContent = "All running work finished. Quitting now...";
          } else if (!timer) {
            countdown.textContent = "All running work finished. Choose an option below.";
          }
          return;
        }
        if (snapshot.listHtml) {
          if (currentList) {
            // Keep the reader's place: the replacement is a fresh element.
            const scrollTop = currentList.scrollTop;
            currentList.outerHTML = snapshot.listHtml;
            const nextList = document.getElementById("list");
            if (nextList) nextList.scrollTop = scrollTop;
          } else {
            document.getElementById("scroll").insertAdjacentHTML("beforeend", snapshot.listHtml);
          }
        } else {
          currentList?.remove();
        }
        updateListFade();
      };
      function updateListFade() {
        const list = document.getElementById("list");
        if (!list) return;
        // A short list keeps its own height rather than the scroll minimum,
        // so it never pushes the middle region into scrolling.
        list.style.minHeight = Math.min(112, list.scrollHeight + 2) + "px";
        list.classList.toggle(
          "has-more",
          list.scrollTop + list.clientHeight < list.scrollHeight - 1,
        );
      }
      // Capture, because scroll does not bubble and the list is replaced on
      // refresh.
      document.addEventListener("scroll", updateListFade, { capture: true, passive: true });
      window.addEventListener("resize", updateListFade);
      updateListFade();
      render();
      timer = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearInterval(timer);
          timer = undefined;
          countdown.textContent = "Auto-quitting now...";
          send("countdown-expired");
          return;
        }
        render();
      }, 1000);

      // Deliberate interaction only. Two things that look like engagement are
      // not: "focusin" fires immediately because the default button is autofocused,
      // and "pointermove" fires when the window simply appears underneath a
      // stationary cursor. Either would cancel the countdown before anyone had
      // read a word, leaving an unattended shutdown (OS restart, update install)
      // waiting forever for a human who isn't there. A click, a scroll, or a
      // keystroke is a person; a cursor sitting still is not.
      for (const eventName of ["pointerdown", "wheel", "keydown"]) {
        document.addEventListener(eventName, cancelCountdown, { passive: true });
      }

      document.getElementById("close").addEventListener("click", () => send("manual-cancel"));
      document.getElementById("wait")?.addEventListener("click", () => {
        cancelCountdown();
        waitingForWork = true;
        countdown.textContent = "Waiting for running work to finish...";
        send("wait-for-work");
      });
      quitButton.addEventListener("click", () => send("manual-confirm"));
      document.getElementById("move-work")?.addEventListener("click", () => {
        cancelCountdown();
        send("move-work");
      });
      quietButton?.addEventListener("click", () => {
        if (!quietApplies) return;
        cancelCountdown();
        setHelpOpen(false);
        send("quiet-restart");
        quieting = true;
        for (const button of document.querySelectorAll("button")) button.disabled = true;
        countdown.textContent = "Stopping turns for restart...";
      });
      helpToggle?.addEventListener("click", () => setHelpOpen(help.hidden));
      // A press anywhere outside the explainer and its toggle closes it.
      document.addEventListener("pointerdown", (event) => {
        if (!help || help.hidden) return;
        if (help.contains(event.target) || helpToggle.contains(event.target)) return;
        setHelpOpen(false);
      });
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          // The explainer is the innermost layer: Esc closes it, not the dialog.
          if (help && !help.hidden) {
            event.preventDefault();
            setHelpOpen(false);
            helpToggle.focus();
            return;
          }
          send("manual-cancel");
          return;
        }
        if (event.key !== "Enter") return;
        // A focused button or row link answers Enter itself, so Enter on Stay
        // Open stays open and Enter on a row follows it.
        const active = document.activeElement;
        if (active && active.matches("button, a")) return;
        event.preventDefault();
        defaultButton().click();
      });
    </script>
  </body>
</html>`;
}

/** What each refresh hands the open page. */
export function buildQuitDialogUpdatePayload(
  snapshot: QuitConfirmationDialogSnapshot,
  navigationPrefix: string,
  quietRestartAvailable = false,
): {
  countText: string;
  impactText: string;
  listHtml: string;
  totalCount: number;
  /** Whether Quiet & Continue After Restart is offered now. */
  quietRestart: boolean;
} {
  const counts = {
    inProgressThreadCount: snapshot.inProgressThreadCount,
    automationRunCount: snapshot.automationRunCount,
    terminalSessionCount: snapshot.terminalSessionCount,
    actionRunCount: snapshot.actionRunCount,
    archiveCleanupCount: snapshot.archiveCleanupCount ?? 0,
    evacuationRunning: Boolean(snapshot.evacuationRunning),
  };
  const totalCount =
    counts.inProgressThreadCount
    + counts.automationRunCount
    + counts.terminalSessionCount
    + counts.actionRunCount
    + counts.archiveCleanupCount
    + (counts.evacuationRunning ? 1 : 0);
  return {
    countText:
      totalCount === 0
        ? "All running work finished."
        : describeQuitBlockers(counts),
    impactText:
      totalCount === 0
        ? "PwrAgent can now quit without interrupting it."
        : describeQuitImpact({
            ...counts,
            hasItems: snapshot.items.length > 0,
          }),
    listHtml: buildQuitItemListHtml({
      items: snapshot.items,
      navigationPrefix,
    }),
    totalCount,
    quietRestart: quietRestartApplies({
      quietRestartAvailable,
      inProgressThreadCount: counts.inProgressThreadCount,
    }),
  };
}

function serializeForJavaScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function describeQuitBlockers(options: {
  inProgressThreadCount: number;
  automationRunCount?: number;
  terminalSessionCount: number;
  actionRunCount: number;
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
}): string {
  const parts: string[] = [];
  if (options.inProgressThreadCount === 1) {
    parts.push("1 thread has work in progress");
  } else if (options.inProgressThreadCount > 1) {
    parts.push(`${options.inProgressThreadCount} threads have work in progress`);
  }
  if (options.automationRunCount === 1) {
    parts.push("1 automation is running");
  } else if ((options.automationRunCount ?? 0) > 1) {
    parts.push(`${options.automationRunCount} automations are running`);
  }
  if (options.terminalSessionCount === 1) {
    parts.push("1 integrated terminal is running");
  } else if (options.terminalSessionCount > 1) {
    parts.push(`${options.terminalSessionCount} integrated terminals are running`);
  }
  if (options.actionRunCount === 1) {
    parts.push("1 environment action is running");
  } else if (options.actionRunCount > 1) {
    parts.push(`${options.actionRunCount} environment actions are running`);
  }
  if ((options.archiveCleanupCount ?? 0) > 0) {
    const count = options.archiveCleanupCount!;
    parts.push(`${count} worktree ${count === 1 ? "cleanup is" : "cleanups are"} pending`);
  }
  if (options.evacuationRunning) {
    parts.push("1 move to another machine is in progress");
  }
  if (parts.length === 0) {
    return "PwrAgent is ready to quit.";
  }
  if (parts.length === 1) {
    return `${parts[0]}.`;
  }
  const last = parts[parts.length - 1];
  return `${parts.slice(0, -1).join(", ")}, and ${last}.`;
}

function describeQuitImpact(options: {
  inProgressThreadCount: number;
  automationRunCount?: number;
  terminalSessionCount: number;
  actionRunCount: number;
  archiveCleanupCount?: number;
  evacuationRunning?: boolean;
  hasItems: boolean;
}): string {
  const consequences: string[] = [];
  if (options.inProgressThreadCount > 0) {
    consequences.push("running thread work will be stopped");
  }
  if ((options.automationRunCount ?? 0) > 0) {
    consequences.push("automation runs will be interrupted");
  }
  if (options.terminalSessionCount > 0) {
    consequences.push("terminal processes will be killed");
  }
  if (options.actionRunCount > 0) {
    consequences.push("environment action processes will be stopped");
  }
  if ((options.archiveCleanupCount ?? 0) > 0) {
    consequences.push("unfinished worktree cleanups will be saved and resumed at the next start");
  }
  if (options.evacuationRunning) {
    consequences.push("threads still moving to another machine will be interrupted");
  }
  if (consequences.length === 0) {
    return "Nothing is running.";
  }
  const joined =
    consequences.length === 1
      ? consequences[0]
      : `${consequences.slice(0, -1).join(", ")} and ${
          consequences[consequences.length - 1]
        }`;
  const followUp = options.hasItems
    ? " Select an item below to go to it instead."
    : "";
  return `If you quit now, ${joined}.${followUp}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
