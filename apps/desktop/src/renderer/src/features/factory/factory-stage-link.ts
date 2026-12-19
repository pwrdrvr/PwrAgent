import { buildThreadUrl, isThreadLinkId, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { DesktopApi } from "../../lib/desktop-api";

// Resolve only on demand. Turn IDs are not message IDs. Never send the user
// to an unrelated message when the owner has no more replay pages.
export async function stageTurnLink(
  read: NonNullable<DesktopApi["readThread"]>,
  reference: string,
  turnId: string,
  active: () => boolean,
  peerInstanceId?: string,
): Promise<string | undefined> {
  const ref = parseThreadUrl(reference);
  if (!ref?.backend || ref.profile || !turnId) return;
  // Owner-validated retained runs can include this machine's ID. Only a
  // peer-owned inventory row is authority to route a read off-machine.
  if (peerInstanceId && ref.instanceId !== peerInstanceId) return;
  const instanceId = peerInstanceId ? ref.instanceId : undefined;
  const visited = new Set<string>();
  let before: string | undefined;
  for (let page = 0; page < 10 && active(); page++) {
    const { replay, threadId, backend } = await read({
      backend: ref.backend, threadId: ref.threadId, before, limit: 100,
      ...(instanceId ? { federationTarget: { scope: "remote", instanceId } } : {}),
      includeTurns: true, viewOnly: true, countsAsActivity: false,
    });
    if (!active() || threadId !== ref.threadId || backend !== ref.backend) return;
    for (const entry of replay.entries) {
      if ((entry.type === "message" || entry.type === "review") && entry.turn?.id === turnId && isThreadLinkId(entry.id)) {
        return buildThreadUrl({ ...ref, instanceId, messageId: entry.id });
      }
    }
    before = replay.pagination.previousCursor;
    if (!replay.pagination.hasPreviousPage || !before || visited.has(before)) return;
    visited.add(before);
  }
}
