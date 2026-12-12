import { createElement, useState } from "react";
import { archiveCleanupSlotRows } from "../../lib/archive-cleanup-notice";
import { AppNoticeToast, type AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { ArchiveCleanupProgressBody } from "../notifications/ArchiveCleanupProgressBody";
import { archiveSettledRunText } from "./archive-settled-run";
import { archiveSettledCounts, type ArchiveSettledCleanup } from "./ArchiveSettledView";
import {
  sessionCanDiscard,
  sessionNoticeText,
  type ThreadMaintenanceSessionController,
} from "./thread-maintenance-session";
import type { ArchiveSettledController } from "./useArchiveSettledRun";

/**
 * The minimized thread maintenance session, as a notice. Reopen shows the
 * dialog as it was left. Closing the notice only hides it: the session stays
 * for File → Thread Maintenance…, and the notice returns when a scan or run
 * moves on. Discard is its own button, offered only when no scan or run is
 * under way, and it never stops anything.
 *
 * An Archive Settled run keeps the archive cleanup notice's look: its counts,
 * one bar and the four cleanup rows, at one height for the whole run.
 */
export function ThreadMaintenanceMinimizedNotice(props: {
  controller: ThreadMaintenanceSessionController;
  settled?: ArchiveSettledController;
  cleanup?: ArchiveSettledCleanup;
  /** A window fronting a peer, which has no File → Thread Maintenance…: the
   * sidebar's Archive Settled reopens a session only while it scans or runs,
   * and otherwise starts a new search in its place. */
  settledOnly?: boolean;
}) {
  const { session, status, restore, hideNotice, discard } = props.controller;
  const hideLabel = (what: string): string => !props.settledOnly
    ? `Hide this notice; File → Thread Maintenance… reopens ${what}`
    : sessionCanDiscard(status)
      ? "Hide this notice; Archive Settled in the sidebar starts a new search"
      : `Hide this notice; Archive Settled in the sidebar reopens ${what}`;
  const [folded, setFolded] = useState(false);
  if (!session?.minimized || session.noticeHidden) return null;
  const settledState = props.settled?.state;
  if (status?.settled && settledState?.phase === "running") {
    const { run, scope } = settledState;
    const counts = archiveSettledCounts(run);
    const percent = run.total ? Math.round((run.processed / run.total) * 100) : 100;
    const rows = props.cleanup && !run.finished
      ? archiveCleanupSlotRows(props.cleanup.progress, { slots: props.cleanup.slots })
      : [undefined, undefined, undefined, undefined];
    const scopeName = scope.project?.label ?? "All projects";
    const unconfirmed = run.finished && run.unconfirmed > 0;
    const notice: AppNoticeToastNotice = {
      id: `thread-maintenance-session:${session.id}`,
      title: run.finished
        ? run.unconfirmed ? "Settled thread archive results" : "Archived settled threads"
        : "Archiving settled threads",
      message: unconfirmed ? `${counts.status} · ${counts.message}` : counts.message,
      autoDismiss: false,
      ...(!unconfirmed ? { status: { label: counts.status, state: run.finished ? "success" : "progress" } } : {}),
      dismissLabel: hideLabel("it"),
      ...(run.finished ? {} : {
        minimize: { minimized: folded, onToggle: () => setFolded((value) => !value), title: `Archiving settled threads · ${run.archived} of ${run.total}` },
        body: createElement(ArchiveCleanupProgressBody, { percent, label: counts.status, rows, minimized: folded }),
      }),
      copyText: archiveSettledRunText(run, scopeName),
      actions: [
        ...(run.archivingDone ? [{ label: "Discard", tone: "secondary" as const, onClick: discard }] : []),
        { label: "Reopen", tone: "primary", onClick: restore },
      ],
    };
    return <AppNoticeToast notice={notice} onDismiss={hideNotice} />;
  }
  const text = sessionNoticeText(status);
  return (
    <AppNoticeToast
      notice={{
        id: `thread-maintenance-session:${session.id}`,
        title: props.settledOnly ? "Archive settled threads" : "Thread maintenance",
        message: text.message,
        autoDismiss: false,
        ...(text.state ? { status: { label: text.label, state: text.state } } : {}),
        dismissLabel: hideLabel("the session"),
        actions: [
          { label: "Reopen", tone: "primary", onClick: restore },
          ...(sessionCanDiscard(status) ? [{ label: "Discard", tone: "secondary" as const, onClick: discard }] : []),
        ],
      }}
      onDismiss={hideNotice}
    />
  );
}
