import {
  buildHotCpuProfileHandoffMessage,
  formatHotCpuProfileTriggerLines,
  type HotCpuFinalCaptureFailedEvent,
  type HotCpuPostCapEvent,
  type HotCpuProfileCapturedEvent,
  type RearmHotCpuProfileRequest,
} from "../../../../shared/hot-cpu-profile";
import type { UncoalescedDurableNotice } from "./app-notice-state";

export const CPU_PROFILE_DISMISS_GROUP = { key: "hot-cpu-profile", label: "CPU profile notices" };

/**
 * Every CPU profile notice is one shape: a title, one line of text, and six
 * fact rows. A batch fills the stack with them, and paging between a
 * capture, a failed capture and a post-cap warning, or rearming one, must
 * not move the stack's top edge. Six is the capture notice's row count.
 */
export const CPU_PROFILE_NOTICE_SHAPE = { factRows: 6 };

/**
 * The capture toast and the post-cap toast can both offer one batch's Rearm.
 * Toasts registered under the same offer show the rearmed state together, so
 * neither is left holding a Rearm the main process will refuse.
 */
export type HotCpuRearmGroup = Map<string, Set<() => void>>;

function formatObservationTime(timestamp: string): string {
  return new Date(timestamp).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
}

export function buildHotCpuCaptureNotice(
  event: HotCpuProfileCapturedEvent | HotCpuFinalCaptureFailedEvent,
  rearm?: (request: RearmHotCpuProfileRequest) => Promise<boolean>,
  updateNotice?: (notice: UncoalescedDurableNotice) => void,
  rearmGroup?: HotCpuRearmGroup,
): UncoalescedDurableNotice {
  const capture = "profilePath" in event ? event : undefined;
  const heapSnapshotCount = capture?.heapSnapshotArtifacts?.length ?? 0;
  const process = event.target === "main" ? "Main" : "Renderer";
  const captureLimit = event.captureLimit;
  const trigger = capture ? formatHotCpuProfileTriggerLines(capture) : undefined;
  const captureMessage = trigger?.headline ?? "The final capture did not complete.";
  const profile = heapSnapshotCount === 0 ? event.profileFilename
    : `${event.profileFilename} + ${heapSnapshotCount} heap snapshot${heapSnapshotCount === 1 ? "" : "s"}`;
  const notice: UncoalescedDurableNotice = {
    autoDismiss: false,
    copyText: capture ? buildHotCpuProfileHandoffMessage(capture) : undefined,
    facts: [
      ...trigger ? [{ label: "Rule", value: trigger.rule }, { label: "CPU", value: trigger.cpu }] : [],
      { label: "Profile", value: profile },
      { label: capture ? "Captured" : "Attempted", value: formatObservationTime(event.capturedAt) },
      { label: "Session", value: event.sessionDirectoryName },
      {
        label: "Source",
        value: `Local app${capture?.sourceHostname ? ` on ${capture.sourceHostname}` : ""}`,
      },
    ],
    dismissGroup: CPU_PROFILE_DISMISS_GROUP,
    fixedShape: CPU_PROFILE_NOTICE_SHAPE,
    id: `hot-cpu-profile:${event.sessionDirectoryName}:${event.profileFilename}`,
    title: capture ? `${process} CPU profile captured` : `${process} CPU profile capture failed`,
    tone: capture ? undefined : "warning",
    message: captureLimit === undefined ? captureMessage
      : capture ? `Capture limit (${captureLimit}) reached. CPU sampling continues.`
      : `The final capture (${captureLimit} of ${captureLimit}) did not complete.`,
  };
  if (captureLimit === undefined || !rearm || !updateNotice) return notice;
  return withRearmAction(notice, {
    captureLimit,
    rearm,
    rearmedMessage: captureMessage,
    rearmGroup,
    request: { sessionDirectoryName: event.sessionDirectoryName, profileFilename: event.profileFilename },
    updateNotice,
  });
}

/** Every CPU profile notice offers Rearm, and reports its progress, the same way. */
function withRearmAction(notice: UncoalescedDurableNotice, options: {
  captureLimit: number;
  rearm: (request: RearmHotCpuProfileRequest) => Promise<boolean>;
  rearmedMessage: string;
  rearmGroup?: HotCpuRearmGroup;
  request: RearmHotCpuProfileRequest;
  updateNotice: (notice: UncoalescedDurableNotice) => void;
}): UncoalescedDurableNotice {
  const { captureLimit, rearm, rearmedMessage, rearmGroup, request, updateNotice } = options;
  const rearmableNotice = { ...notice, revealOnArrival: true };
  const showRearmed = () => updateNotice({
    ...rearmableNotice,
    message: rearmedMessage,
    status: { label: `Rearmed for up to ${captureLimit} more captures.`, state: "success" },
  });
  const offerKey = `${request.sessionDirectoryName}\0${request.profileFilename}`;
  const siblings = rearmGroup?.get(offerKey) ?? new Set<() => void>();
  siblings.add(showRearmed);
  rearmGroup?.set(offerKey, siblings);
  const rearmCapture = async () => {
    updateNotice({ ...rearmableNotice, status: { label: "Rearming CPU profiling…", state: "progress" } });
    try {
      if (await rearm(request)) {
        rearmGroup?.delete(offerKey);
        for (const show of siblings) show();
        return;
      }
      updateNotice({
        ...rearmableNotice,
        status: { label: "This capture can no longer be rearmed.", state: "error" },
      });
    } catch {
      updateNotice({
        ...rearmableNotice,
        actions: [{ label: "Rearm", onClick: rearmCapture }],
        status: { label: "Could not rearm CPU profiling.", state: "error" },
      });
    }
  };
  return { ...rearmableNotice, actions: [{ label: "Rearm", onClick: rearmCapture }] };
}

export function buildHotCpuPostCapNotice(
  event: HotCpuPostCapEvent,
  rearm?: (request: RearmHotCpuProfileRequest) => Promise<boolean>,
  updateNotice?: (notice: UncoalescedDurableNotice) => void,
  rearmGroup?: HotCpuRearmGroup,
): UncoalescedDurableNotice {
  const process = event.target === "main" ? "Main" : "Renderer";
  const rearmedMessage = "CPU sampling continues.";
  const notice: UncoalescedDurableNotice = {
    autoDismiss: false,
    dismissGroup: CPU_PROFILE_DISMISS_GROUP,
    facts: [
      { label: "Detected", value: formatObservationTime(event.capturedAt) },
      // The count alone: Rearm keeps these facts, and a rearmed batch is no
      // longer at its limit. The title says when this was detected.
      { label: "Captures", value: String(event.captureCount) },
      ...event.rearm ? [
        { label: "Last", value: event.rearm.profileFilename },
        { label: "Session", value: event.rearm.sessionDirectoryName },
      ] : [],
    ],
    fixedShape: CPU_PROFILE_NOTICE_SHAPE,
    id: `hot-cpu-post-cap:${event.target}:${event.sessionId}:${event.captureCount}`,
    revealOnArrival: true,
    tone: "warning",
    title: `${process} CPU high after capture limit`,
    message: rearmedMessage,
  };
  if (!event.rearm || !rearm || !updateNotice) return notice;
  const { captureLimit, ...request } = event.rearm;
  return withRearmAction(notice, { captureLimit, rearm, rearmedMessage, rearmGroup, request, updateNotice });
}
