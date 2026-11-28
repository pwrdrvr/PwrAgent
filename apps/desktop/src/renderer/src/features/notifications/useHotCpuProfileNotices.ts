import { useEffect, type Dispatch } from "react";
import type { HotCpuFinalCaptureFailedEvent, HotCpuProfileCapturedEvent } from "../../../../shared/hot-cpu-profile";
import type { DesktopApi } from "../../lib/desktop-api";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import type { AppNoticeAction } from "./app-notice-state";
import {
  buildHotCpuCaptureNotice,
  buildHotCpuPostCapNotice,
  type HotCpuRearmGroup,
} from "./hot-cpu-profile-notice";

function wasCaptureDismissed(key: string): boolean {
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
    const updateNotice = (notice: AppNoticeToastNotice) => dispatchNotice({ type: "update-durable", notice });
    const rearmGroup: HotCpuRearmGroup = new Map();
    const showCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) => {
      // Only cap offers can be replayed by main. Keep dismissal local to this
      // window across reloads, while the profiler keeps its Rearm offer.
      const dismissalKey = event.captureLimit === undefined ? undefined
        : `pwragent:hot-cpu-dismissed:${event.sessionDirectoryName}:${event.profileFilename}`;
      if (dismissalKey && wasCaptureDismissed(dismissalKey)) return;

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
      publish("show", buildHotCpuCaptureNotice(
        event, desktopApi.rearmHotCpuProfile, (notice) => publish("update-durable", notice), rearmGroup,
      ));
    };
    const showLiveCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) => {
      if (event.captureLimit !== undefined) liveSessions?.add(event.sessionDirectoryName);
      showCapture(event);
    };
    const unsubscribeCapture = desktopApi.onHotCpuProfileCaptured?.(showLiveCapture);
    const unsubscribeFailure = desktopApi.onHotCpuFinalCaptureFailed?.(showLiveCapture);
    const unsubscribePostCap = desktopApi.onHotCpuPostCap?.((event) => {
      dispatchNotice({
        type: "show",
        notice: buildHotCpuPostCapNotice(event, desktopApi.rearmHotCpuProfile, updateNotice, rearmGroup),
      });
    });
    void desktopApi.listRearmableHotCpuProfiles?.().then((captures) => {
      if (cancelled) return;
      for (const capture of captures) {
        if (!liveSessions?.has(capture.sessionDirectoryName)) showCapture(capture);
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
