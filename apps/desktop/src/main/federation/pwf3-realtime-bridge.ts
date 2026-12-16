import { decodeRealtime } from "@pwragent/federation/pwf3-streams/realtime-io";
import type { Options, Session } from "@pwragent/federation/pwf3-transport/session";

// Resolve stream ownership in the authenticated session, never by a global id.
// The service must authorize TCP_OPEN against its published service list.
export function realtimeBridge(deliver: (
  session: Session, event: ReturnType<typeof decodeRealtime>, signal: AbortSignal,
) => Promise<void>): Options["handle"] {
  return async (frame, signal, session) => {
    signal.throwIfAborted();
    await deliver(session, decodeRealtime(frame), signal);
  };
}
