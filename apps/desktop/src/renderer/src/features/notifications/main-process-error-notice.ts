import { useEffect, type Dispatch } from "react";
import type { MainProcessErrorEvent } from "../../../../shared/main-process-error";
import type { DesktopApi } from "../../lib/desktop-api";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import type { AppNoticeAction } from "./app-notice-state";

const MAX_DISPLAY_MESSAGE_CHARS = 240;

function formatSummaryLine(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine) return "PwrAgent ran into an unexpected error.";
  return firstLine.length <= MAX_DISPLAY_MESSAGE_CHARS
    ? firstLine
    : `${firstLine.slice(0, MAX_DISPLAY_MESSAGE_CHARS - 1)}…`;
}

function buildCopyText(event: MainProcessErrorEvent): string {
  const lines = [
    `${event.name}: ${event.message}`,
    ...(event.code ? [`Code: ${event.code}`] : []),
    `Origin: ${event.origin}`,
    `Occurred: ${event.occurredAt}`,
    ...(event.count > 1 ? [`Occurrences: ${event.count}`] : []),
    ...(event.stack ? ["", event.stack] : []),
  ];
  return lines.join("\n");
}

export function mainProcessErrorNoticeId(fingerprint: string): string {
  return `main-process-error:${fingerprint}`;
}

export function buildMainProcessErrorNotice(
  event: MainProcessErrorEvent,
): AppNoticeToastNotice {
  const facts: Array<{ label: string; value: string }> = [
    ...(event.code ? [{ label: "Code", value: event.code }] : []),
    ...(event.count > 1 ? [{ label: "Occurrences", value: String(event.count) }] : []),
  ];

  if (event.kind === "disk-full") {
    return {
      autoDismiss: false,
      copyText: buildCopyText(event),
      ...(facts.length > 0 ? { facts } : {}),
      id: mainProcessErrorNoticeId("disk-full"),
      message:
        "PwrAgent could not write to disk because there is no space left. Free up disk space to avoid losing work.",
      revealOnArrival: true,
      title: "Disk is full",
      tone: "error",
    };
  }

  return {
    autoDismiss: false,
    copyText: buildCopyText(event),
    ...(facts.length > 0 ? { facts } : {}),
    id: mainProcessErrorNoticeId(event.fingerprint),
    message: formatSummaryLine(event.message),
    revealOnArrival: true,
    title: "Unexpected app error",
    tone: "error",
  };
}

export function useMainProcessErrorNotices(
  desktopApi: Pick<DesktopApi, "onMainProcessError"> | undefined,
  dispatchNotice: Dispatch<AppNoticeAction>,
): void {
  useEffect(() => {
    if (!desktopApi?.onMainProcessError) return;
    return desktopApi.onMainProcessError((event) => {
      dispatchNotice({
        type: "show",
        notice: buildMainProcessErrorNotice(event),
      });
    });
  }, [desktopApi, dispatchNotice]);
}
