import { useEffect, type Dispatch } from "react";
import type { HotCpuFinalCaptureFailedEvent, HotCpuPostCapEvent, HotCpuProfileCapturedEvent } from "../../../../shared/hot-cpu-profile";
import type { DesktopApi } from "../../lib/desktop-api";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import type { AppNoticeAction } from "./app-notice-state";
import {
  buildHotCpuCaptureNotice,
  buildHotCpuPostCapNotice,
  type HotCpuRearmGroup,
} from "./hot-cpu-profile-notice";

function wasNoticeDismissed(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function useHotCpuProfileNotices(
  desktopApi: Pick<
    DesktopApi,
    "listRearmableHotCpuProfiles" | "rearmHotCpuProfile" | "onHotCpuProfileCaptured"
    | "onHotCpuFinalCaptureFailed" | "onHotCpuPostCap"
  > | undefined,
  dispatchNotice: Dispatch<AppNoticeAction>,
): void {
  useEffect(() => {
    if (!desktopApi) return;
    let cancelled = false;
    // A live offer takes precedence over a snapshot already in flight for
    // that session, even if its notice has since been rearmed or dismissed.
    let liveSessions = desktopApi.listRearmableHotCpuProfiles ? new Set<string>() : undefined;
    const rearmGroup: HotCpuRearmGroup = new Map();
    // Keep dismissals local to this window across reloads, while the
    // profiler keeps its Rearm offer until it is consumed.
    const showNotice = (
      dismissalKey: string | undefined,
      buildNotice: (updateNotice: (notice: AppNoticeToastNotice) => void) => AppNoticeToastNotice,
    ) => {
      if (dismissalKey && wasNoticeDismissed(dismissalKey)) return;

      const publish = (type: "show" | "update-durable", notice: AppNoticeToastNotice) => dispatchNotice({
        type,
        notice: dismissalKey ? {
          ...notice,
          onDismiss: () => {
            try {
              window.sessionStorage.setItem(dismissalKey, "1");
            } catch {
              // The toast can still be dismissed when storage is unavailable.
            }
            dispatchNotice({ type: "dismiss", id: notice.id });
          },
        } : notice,
      });
      publish("show", buildNotice((notice) => publish("update-durable", notice)));
    };
    const showCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) => {
      showNotice(
        event.captureLimit === undefined ? undefined
          : `pwragent:hot-cpu-dismissed:${event.sessionDirectoryName}:${event.profileFilename}`,
        (update) => buildHotCpuCaptureNotice(event, desktopApi.rearmHotCpuProfile, update, rearmGroup),
      );
    };
    const showPostCap = (event: HotCpuPostCapEvent) => {
      const offer = event.rearm;
      showNotice(
        offer ? `pwragent:hot-cpu-post-cap-dismissed:${offer.sessionDirectoryName}:${offer.profileFilename}` : undefined,
        (update) => buildHotCpuPostCapNotice(event, desktopApi.rearmHotCpuProfile, update, rearmGroup),
      );
    };
    const showLiveCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) => {
      if (event.captureLimit !== undefined) liveSessions?.add(event.sessionDirectoryName);
      showCapture(event);
    };
    const unsubscribeCapture = desktopApi.onHotCpuProfileCaptured?.(showLiveCapture);
    const unsubscribeFailure = desktopApi.onHotCpuFinalCaptureFailed?.(showLiveCapture);
    const unsubscribePostCap = desktopApi.onHotCpuPostCap?.((event) => {
      if (event.rearm) liveSessions?.add(event.rearm.sessionDirectoryName);
      showPostCap(event);
    });
    void desktopApi.listRearmableHotCpuProfiles?.().then((captures) => {
      if (cancelled) return;
      for (const capture of captures) {
        if (liveSessions?.has(capture.sessionDirectoryName)) continue;
        showCapture(capture);
        if (capture.postCapWarning) showPostCap(capture.postCapWarning);
      }
    }).catch(() => {
      // Diagnostics can continue to deliver live notices if the snapshot fails.
    }).finally(() => {
      liveSessions = undefined;
    });
    return () => {
      cancelled = true;
      unsubscribeCapture?.();
      unsubscribeFailure?.();
      unsubscribePostCap?.();
    };
  }, [desktopApi, dispatchNotice]);
}
