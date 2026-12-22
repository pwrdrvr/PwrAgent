import fc from "fast-check";
import { expect, it, vi } from "vitest";
import "./helpers/backend-registry-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";

type Scope = "all" | "codex";
type Reply = "empty" | "overlap" | "incomplete";
type Fence = "none" | "firstPending" | "beforeFollowUp";
type Scenario = { scopes: Scope[]; first: Reply; second: Reply; fence: Fence; jumpMs: number };

async function replay(scheduler: fc.Scheduler, scenario: Scenario, archiveRows = 51) {
  const userAgent = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const clock = createSimulatedClock();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "pinned", cwd: "/fixture/active" }],
      archived: Array.from({ length: archiveRows }, (_, i) => ({ id: `archived-${i}`, cwd: "/fixture/archive" })),
    };
    const probes: string[][] = [];
    let fullPages = 0;
    transport.listReply = ({ archived, includedThreadIds }) => {
      if (!archived) return undefined;
      if (!includedThreadIds) {
        fullPages++;
        return undefined;
      }
      probes.push(includedThreadIds);
      const reply = probes.length === 1 ? scenario.first : scenario.second;
      if (reply === "overlap") return { result: { data: [{ id: "pinned", name: "Archive title", updatedAt: 2 }], nextCursor: null } };
      return { result: { data: [], nextCursor: reply === "empty" ? null : "partial" } };
    };

    const read = async (scope: Scope) => {
      const inventory = await client.listThreads({ enrichDirectories: false, cacheOnlyArchivedMetadata: true });
      expect(inventory.some(({ id }) => id === "pinned")).toBe(true);
      const fallback = () => { client.scheduleArchivedThreadMetadataRefresh(); };
      const displayed = new Set(inventory.map(({ id }) => id));
      if (!client.checkPinnedNavigationArchiveDisplay(scope, displayed, { callerReason: "pinned-dst" }, fallback)) fallback();
    };

    transport.holdNextListing(true);
    await read("all");
    await vi.advanceTimersByTimeAsync(1);
    expect(probes).toEqual([["pinned"]]);
    for (const [step, scope] of scenario.scopes.entries()) {
      transport.rows.active.push({ id: `new-${step}`, cwd: "/fixture/active" });
      client.invalidateThreadListings(undefined, "active");
      const readers: Scope[] = [scope, scope === "all" ? "codex" : "all"];
      const publication = Promise.all(readers.map((reader) =>
        scheduler.schedule(Promise.resolve(), `admit ${reader} reader after active change ${step}`).then(() => read(reader))));
      let published = false;
      void publication.then(() => { published = true; }, () => { published = true; });
      await drainSchedulerUntil(scheduler, () => published);
      await publication;
    }
    clock.jump(scenario.jumpMs);
    if (scenario.fence === "firstPending") client.invalidateThreadListings();

    const release = scheduler.schedule(Promise.resolve(), "deliver first archive reply").then(() => transport.releaseListings(true));
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && scheduler.report().some(({ label, status }) =>
      label === "deliver first archive reply" && status === "resolved"));
    await release;
    if (scenario.fence === "beforeFollowUp") client.invalidateThreadListings();
    await vi.advanceTimersByTimeAsync(5);

    const needsFull = scenario.fence === "none" && (scenario.first !== "empty" || (scenario.scopes.length > 0 && scenario.second !== "empty"));
    const followUp = scenario.fence === "none" && scenario.first === "empty" && scenario.scopes.length > 0;
    expect({ fullPages, probes: probes.length }).toEqual({
      fullPages: needsFull ? Math.ceil(archiveRows / 50) : 0,
      probes: followUp ? 2 : 1,
    });
    if (followUp) {
      // The current observation must check the IDs added while the first
      // reply was held. Its negative result cannot certify that new cohort.
      expect(probes[1]?.slice().sort()).toEqual(transport.rows.active.map(({ id }) => id).sort());
    }
  } finally {
    await client.close();
    vi.useRealTimers();
    clock.restore();
    userAgent.mockRestore();
  }
}

it("uses one follow-up indexed check when a new active ID arrives during a probe", () =>
  replay(fc.schedulerFor([1, 2, 3]), { scopes: ["all"], first: "empty", second: "empty", fence: "none", jumpMs: 0 }));

it("keeps complete fallback and archive fences when active cohorts change during a probe", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.record({
    scopes: fc.array(fc.constantFrom<Scope>("all", "codex"), { maxLength: 6 }),
    first: fc.constantFrom<Reply>("empty", "overlap", "incomplete"),
    second: fc.constantFrom<Reply>("empty", "overlap", "incomplete"),
    fence: fc.constantFrom<Fence>("none", "firstPending", "beforeFollowUp"),
    jumpMs: fc.integer({ min: -60_000, max: 60_000 }),
  }), (scheduler, scenario) => replay(scheduler, scenario)), { numRuns: dstRunCount(5) });
});
