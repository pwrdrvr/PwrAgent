import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";

/**
 * Notices PwrAgent writes itself and steers into a running turn. Each carries
 * fixed text and no one's request, so it must leave the turn's authority as it
 * was. Any other steer without the turn's contact makes that turn ambiguous.
 *
 * A notice is recognized by its object here, never by its fields: origins also
 * arrive from peers and storage, and a copy of this metadata must not opt a
 * steer out of the authority merge. Do not add a message that carries text
 * from a thread, a person or a registered wake.
 */
const hostNotices = new WeakSet<AppServerThreadMessageOrigin>();

function hostNotice(systemReason: NonNullable<AppServerThreadMessageOrigin["systemReason"]>): AppServerThreadMessageOrigin {
  const origin: AppServerThreadMessageOrigin = Object.freeze({ kind: "pwragent", systemReason });
  hostNotices.add(origin);
  return origin;
}

export const QUIET_RESTART_STEER_ORIGIN = hostNotice("app-restart");
export const MONITOR_JOB_SUGGESTION_ORIGIN = hostNotice("monitor-job-suggestion");
/** Auto-compaction messages carry this origin, so the transcript names them. */
export const AUTO_COMPACTION_ORIGIN = hostNotice("auto-compaction");
export const HANDOFF_ORIGIN = hostNotice("thread-handoff");

export function isHostNoticeSteer(origin: AppServerThreadMessageOrigin): boolean {
  return hostNotices.has(origin);
}
