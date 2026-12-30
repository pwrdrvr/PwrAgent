// The update surface outside Settings. Three jobs, all driven from main and
// all deliberately non-modal:
//
//  - A check the operator asked for (Help -> Check for Updates) gets a LIVE
//    card for as long as it is working: an indeterminate sweep while the
//    release read is out, then a real meter with a Cancel button once bytes
//    are moving. It carries no dismiss countdown, because the work it reports
//    has no fixed duration.
//  - When that check settles on something with nothing to act on - up to
//    date, unavailable, canceled, failed - it hands off to the ordinary
//    auto-dismissing notice stack, which is where a notice that has finished
//    talking belongs.
//  - A downloaded update is actionable. One the operator asked for keeps a
//    sticky card with Restart on it, in the place they are watching. One a
//    background check found is a row in the sidebar's Updates tray, where it
//    cannot sit on top of an approval. Exactly one of the two owns the offer
//    (`cardOwnsOffer`).
//
// Background (startup/periodic) checks raise no card at all. They never emit
// `onAppUpdateCheckResult`, and the live card is gated on having seen one.
// That gate is the whole reason this component listens to two channels
// instead of one - the status channel alone cannot tell a check the operator
// asked for from one the hour hand asked for. See AGENTS.md in this folder.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { releaseNotesUrl } from "@pwragent/shared/release-notes";
import type {
  AppUpdateCheckResult,
  AppUpdateInstallProgress,
  AppUpdateStatus,
} from "../../../../shared/app-metadata";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { ProgressStrip } from "../../components/ProgressStrip";
import { buildPwrAgentUpdateItem } from "./pwragent-update-item";
import { openReleaseNotes, ReleaseNotesLink } from "./ReleaseNotesLink";
import {
  UPDATE_PROGRESS_STATUS_LINES,
  isUpdateCheckInProgress,
  updateCheckOutcomeCopy,
  updateInstallProgressCopy,
  updateProgressCopy,
} from "./update-progress";
import type { UpdatesStore } from "./updates-store";
import { usePublishedUpdate } from "./usePublishedUpdate";

/** One menu check, one notice: the slot replaces its own previous answer
 *  rather than stacking a second one beside it. */
export const UPDATE_CHECK_NOTICE_SLOT = "app-update-check";

export function updateCheckOutcomeNotice(
  result: Parameters<typeof updateCheckOutcomeCopy>[0],
): AppNoticeToastNotice {
  const copy = updateCheckOutcomeCopy(result);
  const notesUrl = copy.notesUrl;
  return {
    // Status-keyed so a genuinely new outcome remounts the notice and
    // restarts its countdown, while a repeat of the same one is idempotent.
    id: `${UPDATE_CHECK_NOTICE_SLOT}:${result.status}`,
    transientSlot: UPDATE_CHECK_NOTICE_SLOT,
    title: copy.eyebrow,
    message: copy.message,
    tone: copy.tone,
    ...("manualUpdate" in result && result.manualUpdate ? {
      detail: result.manualUpdate.description,
      facts: [{ label: "Command", value: result.manualUpdate.command }],
      copyText: result.manualUpdate.command,
      autoDismiss: false,
    } : {}),
    // This is the one update surface that does NOT render `ReleaseNotesLink`:
    // a notice owns its own action buttons, so the link rides as an action
    // and shares `openReleaseNotes` instead of the markup. Omitted entirely
    // for `skipped` and `error`, which name no version.
    actions:
      notesUrl === undefined
        ? undefined
        : [
            {
              label: "Release notes",
              onClick: () => {
                openReleaseNotes(notesUrl);
              },
            },
          ],
  };
}

export function AppUpdateBanner(props: {
  desktopApi?: DesktopApi;
  /** Where a settled menu check hands its outcome off to. Absent in surfaces
   *  that mount the banner without a notice stack; the live card and the
   *  sticky offer still work. */
  showNotice?: (notice: AppNoticeToastNotice) => void;
  dismissNotice?: (id: string) => void;
  /** Where an offer nobody asked for goes. */
  updates: UpdatesStore;
}) {
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus>({
    status: "idle",
  });
  const [dismissedVersion, setDismissedVersion] = useState<string | undefined>();
  const [restartError, setRestartError] = useState<string | undefined>();
  const [restartNote, setRestartNote] = useState<string | undefined>();
  const [manualCommand, setManualCommand] = useState<string | undefined>();
  const [restarting, setRestarting] = useState(false);
  // The operator asked from the menu, so the offer answers in the card they
  // are watching. Otherwise it is the tray's.
  const [cardOwnsOffer, setCardOwnsOffer] = useState(false);
  // A check the operator asked for is running. Only then does the live card
  // show: hourly background checks move the same statuses and must stay
  // silent.
  const [watching, setWatching] = useState(false);
  const [canceling, setCanceling] = useState(false);
  // A Linux package install after Restart: waiting on the system package
  // manager, the password prompt, then the install itself.
  const [installProgress, setInstallProgress] = useState<AppUpdateInstallProgress | null>(null);
  const [cancelingInstall, setCancelingInstall] = useState(false);
  const desktopApi = props.desktopApi;
  // App updates act on this local Electron instance only — never the peer a
  // federation viewer window fronts.
  const isViewerWindow = isFederationViewerWindow();

  // Read inside the subscriptions without making them depend on the values -
  // resubscribing on every progress tick would drop events between the
  // unsubscribe and the re-subscribe. Written during render rather than in an
  // effect so they are never a commit behind; they are only ever read from an
  // event callback, never during render, so there is nothing to tear.
  const watchingRef = useRef(false);
  const statusRef = useRef(updateStatus);
  statusRef.current = updateStatus;
  const showNoticeRef = useRef(props.showNotice);
  showNoticeRef.current = props.showNotice;
  const dismissNoticeRef = useRef(props.dismissNotice);
  dismissNoticeRef.current = props.dismissNotice;
  /** The outcome notice this component last raised, so a fresh check takes
   *  down the previous answer instead of leaving it beside the new card. */
  const outcomeNoticeIdRef = useRef<string | undefined>(undefined);

  const settle = useCallback((status: AppUpdateStatus): void => {
    watchingRef.current = false;
    setWatching(false);
    setCanceling(false);
    if (status.status !== "downloaded") setCardOwnsOffer(false);
    if (status.status === "downloaded") {
      // Actionable, so the sticky card below carries it and a transient
      // notice repeating the answer would say it twice. Adopted as the status
      // because this can be the only place it arrives: a check that joins an
      // already-held download is answered from `heldDownloadedUpdate`, and
      // main broadcasts no status event for it.
      setUpdateStatus(status);
      return;
    }
    if (status.status === "idle" || isUpdateCheckInProgress(status)) {
      // Not an answer at all.
      return;
    }
    const notice = updateCheckOutcomeNotice(status);
    outcomeNoticeIdRef.current = notice.id;
    showNoticeRef.current?.(notice);
  }, []);

  useEffect(() => {
    if (isViewerWindow) {
      return;
    }
    let cancelled = false;
    let receivedEvent = false;
    const unsubscribe = desktopApi?.onAppUpdateStatus?.((status) => {
      receivedEvent = true;
      // A newer release is replacing the offer while nobody watches. What it
      // becomes is a background find, so it belongs to the tray.
      if (
        !watchingRef.current
        && statusRef.current.status === "downloaded"
        && status.status !== "downloaded"
      ) {
        setCardOwnsOffer(false);
      }
      statusRef.current = status;
      setUpdateStatus(status);
      // The check returns at `available` and lets the updater's own events
      // carry the download, so the status channel - not the result channel -
      // is where a watched download finishes, fails, or stops.
      if (watchingRef.current && !isUpdateCheckInProgress(status)) {
        settle(status);
      }
    });
    void desktopApi?.readAppUpdateStatus?.().then((status) => {
      if (!cancelled && !receivedEvent) {
        setUpdateStatus(status);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [desktopApi, isViewerWindow, settle]);

  useEffect(() => {
    if (isViewerWindow) {
      return;
    }
    let cancelled = false;
    let receivedEvent = false;
    const unsubscribe = desktopApi?.onAppUpdateInstallProgress?.((progress) => {
      receivedEvent = true;
      setInstallProgress(progress);
      // Whichever surface started the install, its end releases Cancel.
      if (!progress?.cancelable) setCancelingInstall(false);
    });
    // A window that opens mid-install, or reloads, missed the events so far.
    void desktopApi?.readAppUpdateInstallProgress?.().then((progress) => {
      if (!cancelled && !receivedEvent) setInstallProgress(progress);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [desktopApi, isViewerWindow]);

  useEffect(() => {
    if (isViewerWindow) {
      return;
    }
    const unsubscribe = desktopApi?.onAppUpdateCheckResult?.(
      (result: AppUpdateCheckResult) => {
        if (result.status === "checking") {
          // The only mid-flight tick on this channel; everything after it is
          // an outcome. The live card takes over from here, driven by the
          // status channel.
          //
          // Asking again is asking to see the answer again: an update the
          // operator dismissed earlier comes back rather than the check
          // looking dead, and it comes back without the failed restart that
          // preceded it.
          watchingRef.current = true;
          setWatching(true);
          setCardOwnsOffer(true);
          setCanceling(false);
          setDismissedVersion(undefined);
          setRestartError(undefined);
          setManualCommand(undefined);
          setRestarting(false);
          if (outcomeNoticeIdRef.current !== undefined) {
            dismissNoticeRef.current?.(outcomeNoticeIdRef.current);
            outcomeNoticeIdRef.current = undefined;
          }
          // This tick outruns the status event it mirrors, and a card rendered
          // from a stale `idle` would flash the wrong copy - but a check that
          // JOINED one already downloading is further along than `checking`
          // and must not be walked backwards.
          //
          // Neither may a standing `downloaded` offer: main answers such a
          // check from `heldDownloadedUpdate` without re-broadcasting the
          // status, so overwriting it here tears the Restart card down for
          // good. `downloaded` is not a stale mid-flight value - it is an
          // offer that outlives the check.
          if (
            !isUpdateCheckInProgress(statusRef.current)
            && statusRef.current.status !== "downloaded"
          ) {
            setUpdateStatus(result);
          }
          return;
        }
        if (isUpdateCheckInProgress(result)) {
          // `available` is where PwrAgent's check returns while the download
          // it started keeps running. The card stays up; the status channel
          // carries the rest.
          return;
        }
        settle(result);
      },
    );
    return () => {
      unsubscribe?.();
    };
  }, [desktopApi, isViewerWindow, settle]);

  const version =
    updateStatus.status === "downloaded" ? updateStatus.version : undefined;
  // A downgrade is the operator moving back onto the channel they picked, not
  // an update landing on them, so it gets its own wording.
  const switchingBack =
    updateStatus.status === "downloaded"
    && updateStatus.direction === "downgrade";

  useEffect(() => {
    if (!version || dismissedVersion === version) {
      return;
    }
    setRestartError(undefined);
    setManualCommand(undefined);
    setRestartNote(undefined);
    setRestarting(false);
  }, [dismissedVersion, version]);

  const handleRestart = useCallback(async () => {
    if (!desktopApi?.installAppUpdate) {
      setRestartError("Restart is not available in this build.");
      return;
    }
    setRestarting(true);
    setRestartError(undefined);
    setManualCommand(undefined);
    setRestartNote(undefined);
    setCancelingInstall(false);
    const result = await desktopApi.installAppUpdate();
    if (result.status === "error") {
      setInstallProgress(null);
      setCancelingInstall(false);
      setRestarting(false);
      // A cancel is not an error: the operator got what they asked for.
      // An installed package still needs the restart, so say so.
      if (result.installed) setRestartNote(result.message);
      if (result.canceled) return;
      setRestartError(result.message);
      if (result.manualUpdate) {
        setManualCommand(result.manualUpdate.command);
        // The tray's row carries the command itself. A card for it would put
        // an update back in the stack.
        if (cardOwnsOffer) {
          showNoticeRef.current?.({ ...updateCheckOutcomeNotice(result), title: "Update installation failed" });
        }
      }
    }
  }, [cardOwnsOffer, desktopApi]);

  const handleCancelInstall = useCallback((): void => {
    const cancel = desktopApi?.cancelAppUpdateInstall;
    if (cancelingInstall || !cancel) {
      return;
    }
    setCancelingInstall(true);
    void cancel()
      .then((canceled) => {
        // False: the wait ended as the click landed; the install is already
        // asking for authorization, and that prompt is the way out now.
        if (!canceled) setCancelingInstall(false);
      })
      .catch(() => {
        setCancelingInstall(false);
      });
  }, [cancelingInstall, desktopApi]);

  const handleCancel = (): void => {
    if (canceling) {
      return;
    }
    const cancel = desktopApi?.cancelAppUpdateDownload;
    if (!cancel) {
      // A window whose preload predates this channel. Latching the button
      // would claim a cancel that was never requested.
      return;
    }
    setCanceling(true);
    // No state change on a `canceled: true` reply: main answers the click
    // with a status change either way, and a `canceled: false` race means the
    // download finished - which is about to raise the Restart card, not
    // un-press this. A rejection is different: nothing was asked, so the
    // button must go back to offering the action.
    void cancel().catch(() => {
      setCanceling(false);
    });
  };

  const progress =
    watching && isUpdateCheckInProgress(updateStatus)
      ? updateProgressCopy(updateStatus)
      : undefined;
  const offered = cardOwnsOffer && version !== undefined && dismissedVersion !== version;
  // Any install of this version reports here, whichever surface started it:
  // Settings, an agent or a messaging command can each raise the password
  // prompt this card explains.
  const installCopy =
    installProgress && installProgress.version === version
      ? updateInstallProgressCopy(installProgress)
      : undefined;
  const installing = restarting || installCopy !== undefined;

  const trayItem = useMemo(() => {
    if (isViewerWindow || cardOwnsOffer || version === undefined) return undefined;
    return buildPwrAgentUpdateItem({
      version,
      switchingBack,
      dismissed: dismissedVersion === version,
      restarting,
      install: installProgress?.version === version ? installProgress : undefined,
      cancelingInstall,
      error: restartError,
      manualCommand,
      note: restartNote,
      onRestart: () => {
        void handleRestart();
      },
      onCancelInstall: handleCancelInstall,
      onCopyCommand: (command) => {
        void copyText(command, desktopApi);
      },
      onDismiss: () => {
        setDismissedVersion(version);
      },
    });
  }, [
    cancelingInstall, cardOwnsOffer, desktopApi, dismissedVersion, handleCancelInstall,
    handleRestart, installProgress, isViewerWindow, manualCommand, restartError, restartNote,
    restarting, switchingBack, version,
  ]);
  usePublishedUpdate(props.updates, "pwragent", trayItem);

  if (isViewerWindow || (!progress && !offered)) {
    return null;
  }

  return (
    <>
      {progress ? (
        <div
          className="app-update-banner app-update-banner--progress"
          role="status"
          aria-live="polite"
        >
          {/* The same strip as the managed builds' downloads, so the app has
              one progress card. `role="status"` above makes this card a
              polite live region: the eyebrow announces each phase, which is
              what a screen reader user wants to hear. The strip opts its
              status line and bar out, so "42%... 44%... 47%" cannot bury the
              phase changes; the progressbar keeps its value for anyone who
              asks for it. */}
          <ProgressStrip
            eyebrow={progress.eyebrow}
            flat
            line={progress.message ?? progress.meter}
            lineIsMeter={progress.message === undefined}
            reservedLines={UPDATE_PROGRESS_STATUS_LINES}
            steps={progress.steps}
            tag={progress.tag}
            tone="busy"
            track={{ percent: progress.percent, label: progress.eyebrow }}
          />
          {/* `updateProgressCopy` gives every cancelable phase a version and
              the one phase without a version (`checking`) no Cancel. That
              phase holds the row's space with a hidden copy instead.

              The row sits UNDER the track, never beside it, and is laid out
              the same way as the offer card's below: the link leads, the
              buttons trail, and the way out is the last button. That last
              slot is load-bearing. The stack is bottom-anchored, so this row
              and the offer card's occupy the same pixels, and a download can
              finish between the operator aiming at Cancel and clicking it.
              Whatever replaces Cancel under the pointer has to be Dismiss,
              not Restart. */}
          {progress.cancelable ? (
            <div className="app-update-banner__actions">
              {/* The card names a version it is spending the operator's
                  bandwidth on. Reading what is in it is the one question
                  Cancel exists to answer. */}
              <ReleaseNotesLink
                className="app-update-banner__notes"
                url={progress.notesUrl}
              />
              <div className="app-update-banner__buttons">
                <button
                  className="button button--ghost app-update-banner__cancel"
                  type="button"
                  disabled={canceling}
                  onClick={handleCancel}
                >
                  {canceling ? "Canceling..." : "Cancel"}
                </button>
              </div>
            </div>
          ) : (
            // `checking` has nothing to cancel yet. The row's space is held
            // anyway, so Cancel arriving with the version does not lift the
            // card a row.
            <div
              aria-hidden="true"
              className="app-update-banner__actions app-update-banner__actions--reserved"
            >
              <div className="app-update-banner__buttons">
                <button
                  className="button button--ghost app-update-banner__cancel"
                  disabled
                  tabIndex={-1}
                  type="button"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      ) : null}
      {offered ? (
        <div className="app-update-banner" role="status" aria-live="polite">
          <div className="app-update-banner__content">
            <p className="app-update-banner__eyebrow">
              {switchingBack ? "Switch ready" : "Update ready"}
            </p>
            <p className="app-update-banner__message">
              {switchingBack
                ? `Restart to switch to v${version}.`
                : `Restart to update to v${version}.`}
            </p>
            {installCopy ? (
              <p className="app-update-banner__detail">{installCopy.message}</p>
            ) : restartNote ? (
              <p className="app-update-banner__detail">{restartNote}</p>
            ) : null}
            {restartError ? (
              <p className="app-update-banner__error">{restartError}</p>
            ) : null}
          </div>
          <div className="app-update-banner__actions">
            {/* Rendered as quiet text rather than a third pill: the card
                already asks the operator to choose between Restart and
                Dismiss, and a third control that looked equally like the
                point would make that a three-way decision. It leads the row
                here for the same reason it leads the live card's: the link
                stays put while the phases change around it. */}
            <ReleaseNotesLink
              className="app-update-banner__notes"
              url={releaseNotesUrl(version)}
            />
            <div className="app-update-banner__buttons">
              <button
                className="button button--primary app-update-banner__restart"
                type="button"
                disabled={installing}
                onClick={() => {
                  void handleRestart();
                }}
              >
                {installing ? installCopy?.button ?? "Restarting..." : "Restart"}
              </button>
              {/* Last, in the slot Cancel held on the live card. See the
                  comment on that row. While the install waits on the system
                  package manager, that slot is its way out. */}
              {installProgress?.cancelable && installCopy ? (
                <button
                  className="button button--ghost app-update-banner__cancel"
                  type="button"
                  disabled={cancelingInstall}
                  onClick={handleCancelInstall}
                >
                  {cancelingInstall ? "Canceling..." : "Cancel"}
                </button>
              ) : (
                <button
                  className="button button--ghost app-update-banner__dismiss"
                  type="button"
                  disabled={installing}
                  aria-label={
                    switchingBack
                      ? "Dismiss channel switch notification"
                      : "Dismiss update notification"
                  }
                  onClick={() => {
                    setDismissedVersion(version);
                    setCardOwnsOffer(false);
                  }}
                >
                  Dismiss
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
