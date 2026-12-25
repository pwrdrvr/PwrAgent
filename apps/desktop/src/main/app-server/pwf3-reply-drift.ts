import { mainBoundaryTripwire, sanitizeBoundaryDetailCode } from "@pwragent/shared/boundary-tripwire";
import { projectValue, type Schema } from "@pwragent/shared/contracts/pwf3-schema";
import type { ReplyDrift } from "@pwragent/owner-core/pwf3-command-receipts";
import { getMainLogger } from "../log";

const log = getMainLogger("pwragent:pwf3-reply-drift");
const MAX_REPORTED = 256;
const reported = new Set<string>();

/**
 * An owner's local result carried a field PWF3 has no key for, or a value the
 * schema cannot represent. The reply still went out without it. Each operation
 * and field is reported once per process, so a polled read cannot flood the log.
 */
export function reportReplyDrift(operation: string, { dropped, lost }: ReplyDrift): void {
  for (const path of lost === undefined ? dropped : [lost]) {
    const field = sanitizeBoundaryDetailCode(path.split(".").at(-1)) ?? "result";
    const key = `${operation}:${field}`;
    if (reported.has(key) || reported.size >= MAX_REPORTED) continue;
    reported.add(key);
    log.warn(lost === undefined ? "PWF3 reply left out an unregistered field" : "PWF3 result could not be encoded",
      { operation, field });
    mainBoundaryTripwire.record({
      kind: "federated-reply-field-drift", surface: "main",
      reason: lost === undefined ? "unregistered-reply-field" : "unencodable-reply", detailCode: key.slice(0, 48),
    });
  }
}

export const reportDropped = (operation: string, dropped: readonly string[]) => reportReplyDrift(operation, { dropped });

/** Encode an owner row or reply for the wire, reporting anything that stays local. */
export function projectReply<T>(operation: string, schema: Schema<T>, value: unknown) {
  const projected = projectValue(schema, value);
  if (projected.dropped.length) reportReplyDrift(operation, projected);
  return projected;
}
