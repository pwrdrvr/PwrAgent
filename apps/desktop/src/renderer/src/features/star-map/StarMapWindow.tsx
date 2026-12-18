import { useCallback, useEffect } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_BACKGROUND_PR_POLLING,
  DEFAULT_PR_AUTO_DISPATCH_ALLOWED,
} from "@pwragent/shared/contracts/settings";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { getDesktopApi, useDesktopApi } from "../../lib/desktop-api";
import { paintsAppTitleBar } from "../../lib/window-chrome";
import { useThreadSessionState } from "../../lib/useThreadSessionState";
import { useRecoverableComposerDraftStore } from "../../lib/RendererRecoveryState";
import { useDesktopSettings } from "../settings/useDesktopSettings";
import { StarMapScreen } from "./StarMapScreen";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import { TerminalPreferencesProvider } from "../../lib/terminal-preferences";

/**
 * Root component for the dedicated Federation Star Map BrowserWindow.
 *
 * Mounted by `main.tsx` when `window.location.hash === "#star-map"`. The
 * spawn entry point is `showStarMapWindow()` in the main process.
 * Window-close goes through the OS traffic-light buttons; the map carries
 * no in-chrome Close button.
 *
 * The map used to live as a full-window layer inside the main shell and
 * received its data as props from `App`. As a standalone window it sources
 * event-derived session keys and this window's composer drafts. The screen
 * requests bounded local and remote rows through the main-process query pool. Cross-window navigation ("Open in full view", the local
 * instance card) goes back through main-process IPC that focuses the main
 * window.
 */
export function StarMapWindow() {
  const desktopApi = useDesktopApi();
  const settings = useDesktopSettings(desktopApi);
  // No selected thread in this window — the hook only contributes its
  // event-derived approval/input/thinking key maps to the map's cards.
  const session = useThreadSessionState({ desktopApi });
  const composerDraftStore = useRecoverableComposerDraftStore(desktopApi);
  const reportUserRepliedToThread = useCallback(
    async (thread: NavigationThreadSummary): Promise<void> => {
      await desktopApi?.markThreadSeen?.({
        backend: thread.source,
        threadId: thread.id,
        federationTarget: thread.federation?.ref.target,
        seenUpdatedAt: thread.updatedAt,
      });
    },
    [desktopApi],
  );

  // The renderer-side document title is what macOS shows in the Window
  // menu (the BrowserWindow's `title` option gets overridden by `<title>`
  // in `index.html`, which is shared with the main window).
  useEffect(() => {
    document.title = "Federation Star Map";
  }, []);

  // Windows and Linux are frameless, so both paint `.activity-titlebar` the
  // way every other aux window does (Windows draws its caption buttons in a
  // Window Controls Overlay; Linux paints `WindowControls` at the right edge).
  // macOS keeps the map full-bleed: the map's own top chrome already reserves
  // the stoplight gutter, and a transparent glass strip over the top of the
  // sky is the window's drag handle.
  const platform = getDesktopApi()?.platform;
  const showsActivityTitleBar = paintsAppTitleBar(platform);
  const isMac = platform === "darwin";

  return (
    <div className="star-map-window">
      {isMac ? (
        // Purely a window-drag handle: `-webkit-app-region: drag` means
        // macOS takes the mouse-down before the DOM sees it, so nothing
        // here can (or should) start a canvas pan. The slots of the map's
        // own top band carve `no-drag` holes so their controls stay
        // clickable inside the strip; the band between them does not, or
        // this window would have no drag handle left. Decorative to
        // assistive tech.
        <div aria-hidden="true" className="star-map-window__titlebar" />
      ) : null}
      {showsActivityTitleBar ? (
        <header className="activity-titlebar">
          <BrandLockup variant="activity-titlebar" />
          <div className="activity-titlebar__breadcrumb">
            <span className="activity-titlebar__eyebrow">Federation</span>
            <span aria-hidden="true" className="activity-titlebar__separator">
              ›
            </span>
            <span className="activity-titlebar__current">Star Map</span>
          </div>
          <div className="activity-titlebar__spacer" />
          <WindowControls />
        </header>
      ) : null}
      <TerminalPreferencesProvider
        minimumContrast={
          settings.snapshot?.general.appearance.terminalMinimumContrast?.value
          ?? false
        }
      >
        <StarMapScreen
          composerDraftStore={composerDraftStore}
          desktopApi={desktopApi}
          sessionKeys={{
            approvalRequestThreadKeys: session.approvalRequestThreadKeys,
            inputRequestThreadKeys: session.inputRequestThreadKeys,
            thinkingThreadKeys: session.thinkingThreadKeys,
          }}
          localInstanceLabel={settings.snapshot?.federation.instanceLabel.value}
          pastedImageMaxPatches={
            settings.snapshot?.imageUploads.pastedImageMaxPatches.value
          }
          reviewAutoFixDefault={settings.snapshot?.general.autoFixReviews?.value}
          // As the main window reads it: unknown until the settings load, or
          // in a federation window.
          prAutoFixAvailable={settings.snapshot && !readRendererFederationTarget()
            ? (settings.snapshot.git?.backgroundPrPolling?.value ?? DEFAULT_BACKGROUND_PR_POLLING)
              && (settings.snapshot.git?.prAutoDispatchAllowed?.value ?? DEFAULT_PR_AUTO_DISPATCH_ALLOWED)
            : undefined}
          pricingDisplayOptions={{
            codexCredits:
              settings.snapshot?.experimental.threadPricingDisplayCodexCredits
                ?.value ?? false,
            usd:
              settings.snapshot?.experimental.threadPricingDisplayUsd?.value
              ?? true,
          }}
          threadPricingSummaryEnabled={
            settings.snapshot?.experimental.threadPricingSummary?.value ?? true
          }
          onOpenLocalThread={(thread) => {
            void desktopApi?.openStarMapThreadInMainWindow?.({
              backend: thread.source,
              threadId: thread.id,
            });
          }}
          onUserRepliedToThread={reportUserRepliedToThread}
          onFocusLocalInstance={() => {
            void desktopApi?.focusMainWindowFromStarMap?.();
          }}
        />
      </TerminalPreferencesProvider>
    </div>
  );
}
