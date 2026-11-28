import { useEffect, type Dispatch } from "react";
import type { HotCpuFinalCaptureFailedEvent, HotCpuPostCapEvent, HotCpuProfileCapturedEvent } from "../../../../shared/hot-cpu-profile";
import type { DesktopApi } from "../../lib/desktop-api";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import type { AppNoticeAction, UncoalescedDurableNotice } from "./app-notice-state";
import {
  buildHotCpuCaptureNotice,
  buildHotCpuPostCapNotice,
  CPU_PROFILE_DISMISS_GROUP,
  type HotCpuRearmGroup,
} from "./hot-cpu-profile-notice";

// Bulk dismissal can acknowledge each visible notice without invoking its individual dispatch.
const dismissalKeys = new WeakMap<() => void, string>();

function wasNoticeDismissed(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function rememberDismissal(key: string): void {
  try {
    window.sessionStorage.setItem(key, "1");
  } catch {
    // The toast can still be dismissed when storage is unavailable.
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
    const dismissGroup = {
      ...CPU_PROFILE_DISMISS_GROUP,
      onDismissAll(members: readonly AppNoticeToastNotice[]) {
        const ids = members.map(({ id, onDismiss }) => {
          const key = onDismiss && dismissalKeys.get(onDismiss);
          if (key) rememberDismissal(key);
          return id;
        });
        dispatchNotice({ type: "dismiss-ids", ids });
      },
    };
    // Keep dismissals local to this window across reloads, while the
    // profiler keeps its Rearm offer until it is consumed.
    const prepareNotice = (
      dismissalKey: string | undefined,
      buildNotice: (updateNotice: (notice: UncoalescedDurableNotice) => void) => UncoalescedDurableNotice,
    ) => {
      if (dismissalKey && wasNoticeDismissed(dismissalKey)) return;
      const decorate = (notice: UncoalescedDurableNotice): UncoalescedDurableNotice => {
        if (!dismissalKey) return { ...notice, dismissGroup };
        const onDismiss = () => {
          rememberDismissal(dismissalKey);
          dispatchNotice({ type: "dismiss", id: notice.id });
        };
        dismissalKeys.set(onDismiss, dismissalKey);
        return { ...notice, dismissGroup, onDismiss };
      };
      return decorate(buildNotice((notice) => dispatchNotice({ type: "update-durable", notice: decorate(notice) })));
    };
    const prepareCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) =>
      prepareNotice(
        event.captureLimit === undefined ? undefined
          : `pwragent:hot-cpu-dismissed:${event.sessionDirectoryName}:${event.profileFilename}`,
        (update) => buildHotCpuCaptureNotice(event, desktopApi.rearmHotCpuProfile, update, rearmGroup),
      );
    const preparePostCap = (event: HotCpuPostCapEvent) => {
      const offer = event.rearm;
      return prepareNotice(
        offer ? `pwragent:hot-cpu-post-cap-dismissed:${offer.sessionDirectoryName}:${offer.profileFilename}` : undefined,
        (update) => buildHotCpuPostCapNotice(event, desktopApi.rearmHotCpuProfile, update, rearmGroup),
      );
    };
    const showLiveCapture = (event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent) => {
      if (event.captureLimit !== undefined) liveSessions?.add(event.sessionDirectoryName);
      const notice = prepareCapture(event);
      if (notice) dispatchNotice({ type: "show", notice });
    };
    const unsubscribeCapture = desktopApi.onHotCpuProfileCaptured?.(showLiveCapture);
    const unsubscribeFailure = desktopApi.onHotCpuFinalCaptureFailed?.(showLiveCapture);
    const unsubscribePostCap = desktopApi.onHotCpuPostCap?.((event) => {
      if (event.rearm) liveSessions?.add(event.rearm.sessionDirectoryName);
      const notice = preparePostCap(event);
      if (notice) dispatchNotice({ type: "show", notice });
    });
    void desktopApi.listRearmableHotCpuProfiles?.().then((captures) => {
      if (cancelled) return;
      const notices: UncoalescedDurableNotice[] = [];
      for (const capture of captures) {
        if (liveSessions?.has(capture.sessionDirectoryName)) continue;
        const captureNotice = prepareCapture(capture);
        if (captureNotice) notices.push(captureNotice);
        const warning = capture.postCapWarning && preparePostCap(capture.postCapWarning);
        if (warning) notices.push(warning);
      }
      if (notices.length > 0) dispatchNotice({ type: "show-durable-batch", notices });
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
