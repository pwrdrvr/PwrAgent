import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadBusyRefusal } from "@pwragent/shared/contracts/normalized-app-server";
import { threadArchiveRefusalText, threadSettleRefusal } from "@pwragent/shared/contracts/thread-settle";
import type { ThreadActionErrorEvent } from "../../features/notifications/thread-action-error-notice";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";

afterEach(cleanup);

// Rule: Archive never quietly does nothing. A thread this window shows as
// working is held back with the refusal's reason, and a thread the owner
// finds working is not archived and says why; an idle thread archives.
it("archives exactly the idle threads and gives every refusal its reason (oracle)", async () => {
  const queued = [{ queueEntryId: "q1", origin: "manual" as const, displayText: "hi", createdAt: 1, position: 0 }];
  await fc.assert(fc.asyncProperty(
    fc.record({ active: fc.boolean(), subAgent: fc.boolean(), background: fc.boolean(), queued: fc.boolean() }),
    fc.option(fc.constantFrom<ThreadBusyRefusal>("running", "queued"), { nil: undefined }),
    async (row, owner) => {
      const thread: NavigationThreadSummary = {
        id: "worker", source: "codex", title: "Repair build caching", titleSource: "explicit", inbox: { inInbox: true },
        linkedDirectories: [],
        ...(row.active ? { threadStatus: "active" as const } : {}),
        ...(row.subAgent ? { hasActiveSubAgent: true } : {}),
        ...(row.background ? { hasBackgroundTasks: true } : {}),
        ...(row.queued ? { queuedTurns: queued } : {}),
      };
      const onThreadActionError = vi.fn<(event: ThreadActionErrorEvent) => void>();
      const archiveRequest = vi.fn<NonNullable<DesktopApi["archiveThread"]>>(async ({ threadId }) => owner
        ? { backend: "codex", threadId, archivedAt: 0, cleanup: [], refusal: owner }
        : { backend: "codex", threadId, archivedAt: 1, cleanup: [] });
      const api: DesktopApi = { onAgentEvent: () => () => {}, archiveThread: archiveRequest };
      const hook = renderHook(() => useThreadNavigation(api, { onThreadActionError }));
      try {
        let archived: Awaited<ReturnType<typeof hook.result.current.archiveThread>> = [];
        await act(async () => { archived = await hook.result.current.archiveThread(thread); });
        const local = threadSettleRefusal(thread);
        const reason = local ?? owner;
        expect(archiveRequest).toHaveBeenCalledTimes(local ? 0 : 1);
        expect(archived.map((ref) => ref.threadId)).toEqual(reason ? [] : [thread.id]);
        const messages = onThreadActionError.mock.calls
          .filter(([event]) => event.kind === "archive-thread" && event.message)
          .map(([event]) => event.message);
        expect(messages).toEqual(reason ? [threadArchiveRefusalText(reason)] : []);
      } finally { hook.unmount(); }
    },
  ), { numRuns: 5, examples: [
    // The row is busy: nothing reaches the owner.
    [{ active: true, subAgent: false, background: false, queued: false }, undefined],
    // The row looks idle but the owner found a turn running.
    [{ active: false, subAgent: false, background: false, queued: false }, "running"],
  ] });
});
