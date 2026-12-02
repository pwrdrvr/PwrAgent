import type {
  ArchiveThreadRequest,
  ArchiveThreadResponse,
  ThreadBusyRefusal,
} from "@pwragent/shared/contracts/normalized-app-server";
import { getDesktopBackendRegistry } from "./backend-registry";
import { ThreadArchiveRefusedError } from "./thread-archive-coordinator";

/**
 * Archive a thread this desktop owns for an operator, an Agent or a peer.
 * As with Settle, it is refused while the thread is working or has a queued
 * send: checked before `beforeArchive` ungroups its remote sub-threads, and
 * again at the archive's mutation. Handoff, migration and
 * maintenance archive through the registry and are never refused.
 */
export async function archiveLocalThreadUnlessBusy(
  { acceptsRefusal: _acceptsRefusal, ...request }: ArchiveThreadRequest,
  beforeArchive: () => Promise<void>,
): Promise<ArchiveThreadResponse> {
  const backend = request.backend ?? "codex";
  const registry = getDesktopBackendRegistry();
  const refused = (refusal: ThreadBusyRefusal): ArchiveThreadResponse => ({
    backend, threadId: request.threadId, archivedAt: 0, cleanup: [], refusal,
  });
  const busy = registry.threadArchiveBusy({ backend, threadId: request.threadId });
  if (busy) return refused(busy);
  await beforeArchive();
  try {
    return await registry.archiveThread({ ...request, backend, refuseBusy: true });
  } catch (error) {
    if (error instanceof ThreadArchiveRefusedError) return refused(error.refusal);
    throw error;
  }
}
