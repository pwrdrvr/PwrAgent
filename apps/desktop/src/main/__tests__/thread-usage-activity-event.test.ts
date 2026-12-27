import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { createHistoryJournal } from "../federation/pwf3-history-journal";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import type { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

vi.mock(import("../app-server/backend-registry"), async (load) => ({
  ...await load(),
  getDesktopBackendRegistry: vi.fn(),
}));

let db: StateDb | undefined;
afterEach(() => {
  resetDesktopOverlayStoreForTests();
  db?.close();
});

// The owner's window stores this row once the turn is over, often after the
// next one started. The transcript shows it, so the journal must hear of it.
it("reports a finished turn's usage row once, when it is stored", async () => {
  db = openInMemoryStateDb();
  setDesktopOverlayStoreForTests(new SqliteOverlayStore(db));
  resetAppServerServiceForTests();
  const thread = { backend: "codex", threadId: "t" } as const;
  const journal = createHistoryJournal(() => "running");
  const events: AgentEvent[] = [];
  vi.mocked(getDesktopBackendRegistry).mockReturnValue({
    publishLocalEvent: async (event: AgentEvent) => {
      events.push(event);
      journal.record(event.backend, event.notification);
    },
  } as never);
  const activity: AppServerThreadActivityEntry = {
    type: "activity", id: "live-turn-usage-settled", summary: "Turn usage: 1,200 uncached in", status: "completed",
    createdAt: 1, turn: { id: "settled", status: "completed" }, details: [],
  };
  const before = journal.earlierRevision(thread);

  expect(await appServerService.persistThreadUsageActivity({ ...thread, activity })).toMatchObject({ persisted: true });
  const stored = journal.earlierRevision(thread);
  expect(stored).not.toEqual(before);
  expect(events).toEqual([{ backend: "codex", federationLocalOnly: true, notification: {
    method: "thread/usageActivity/recorded", params: { threadId: "t", turnId: "settled" },
  } }]);

  expect(await appServerService.persistThreadUsageActivity({ ...thread, activity })).toMatchObject({ persisted: false });
  expect(journal.earlierRevision(thread)).toEqual(stored);

  // The row is safe once it is stored, whatever happens to its event.
  vi.mocked(getDesktopBackendRegistry).mockImplementation(() => { throw new Error("shutting down"); });
  await expect(appServerService.persistThreadUsageActivity({ ...thread, activity: { ...activity, id: "live-turn-usage-next" } }))
    .resolves.toMatchObject({ persisted: true });
});
