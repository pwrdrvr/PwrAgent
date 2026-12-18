import { buildThreadUrl, isThreadLinkId, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { DesktopApi } from "../../lib/desktop-api";

// Resolve only on demand. Turn IDs are not message IDs. Never send the user
// to an unrelated message when the owner has no more replay pages.
export async function stageTurnLink(
  read: NonNullable<DesktopApi["readThread"]>,
  reference: string,
  turnId: string,
  active: () => boolean,
): Promise<string | undefined> {
  const ref = parseThreadUrl(reference);
  if (!ref?.backend || ref.profile || !turnId) return;
  const visited = new Set<string>();
  let before: string | undefined;
  for (let page = 0; page < 10 && active(); page++) {
    const { replay, threadId, backend } = await read({
      backend: ref.backend, threadId: ref.threadId, before, limit: 100,
      ...(ref.instanceId ? { federationTarget: { scope: "remote", instanceId: ref.instanceId } } : {}),
      includeTurns: true, viewOnly: true, countsAsActivity: false,
    });
    if (!active() || threadId !== ref.threadId || backend !== ref.backend) return;
    for (const entry of replay.entries) {
      if (entry.type === "message" && entry.turn?.id === turnId && isThreadLinkId(entry.id)) {
        return buildThreadUrl({ ...ref, messageId: entry.id });
      }
    }
    before = replay.pagination.previousCursor;
    if (!replay.pagination.hasPreviousPage || !before || visited.has(before)) return;
    visited.add(before);
  }
}
