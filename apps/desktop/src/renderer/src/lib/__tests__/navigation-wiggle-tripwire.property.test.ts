import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { NAVIGATION_BROWSE_MODES } from "@pwragent/shared/contracts/navigation";
import type { NavigationLoadedRows, NavigationPresentedThread, NavigationDirectoryView } from "../navigation-loaded-rows";
import {
  NAVIGATION_WIGGLE_MAX_PENDING,
  NAVIGATION_WIGGLE_RING_CAPACITY,
  NAVIGATION_WIGGLE_WINDOW_MS,
  NavigationWiggleTripwire,
  formatNavigationWiggleEvent,
  navigationWiggleTripwire,
} from "../navigation-wiggle-tripwire";

function makeThread(
  id: string,
  overrides: Partial<NavigationPresentedThread> = {},
): NavigationPresentedThread {
  return {
    id,
    source: "claude",
    title: `Secret title for ${id}`,
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
    ordinaryChildCount: 0,
    nativeSubAgentGroupPresent: false,
    nativeSubAgentCount: 0,
    ...overrides,
  };
}

function makeDirectory(key: string): NavigationDirectoryView {
  return {
    key,
    kind: "directory",
    label: `SecretDir ${key}`,
    path: `/Users/operator/private/${key}`,
  };
}

function makeRows(
  threads: readonly NavigationPresentedThread[],
  directories: readonly NavigationDirectoryView[] = [],
  federationTarget?: NavigationLoadedRows["federationTarget"],
): NavigationLoadedRows {
  return {
    threadRows: new Map(threads.map((row) => [`${row.source}:${row.id}`, row])),
    directoryRows: new Map(directories.map((dir) => [dir.key, dir])),
    ...(federationTarget ? { federationTarget } : {}),
  };
}

describe("NavigationWiggleTripwire", () => {
  it("detects sub-agents disclosure drop and restore within windowMs", () => {
    let clock = 10_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const withWorker = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);
    const dropped = makeRows([makeThread("t1", { nativeSubAgentCount: 0, nativeSubAgentGroupPresent: false })]);
    const restored = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);

    tripwire.observeLoadedRows(undefined, withWorker, "seed");
    clock += 100;
    tripwire.observeLoadedRows(withWorker, dropped, "thread/subAgents/updated");
    expect(tripwire.snapshot().total).toBe(0);

    clock += 450;
    tripwire.observeLoadedRows(dropped, restored, "navigation/providerThreads/refreshed");
    const snap = tripwire.snapshot();
    expect(snap.total).toBe(1);
    expect(snap.countsByKind.subagents).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "subagents",
      pattern: "drop-restore",
      backend: "claude",
      elapsedMs: 450,
      previousValue: 1,
      droppedValue: 0,
      restoredValue: 1,
      dropTrigger: "thread/subAgents/updated",
      restoreTrigger: "navigation/providerThreads/refreshed",
    });
    expect(snap.countsByPattern).toEqual({ "drop-restore": 1, "bounce-back": 0 });
  });

  it("does not trigger when restoration happens outside windowMs", () => {
    let clock = 10_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock, windowMs: 2_000 });
    const withWorker = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);
    const dropped = makeRows([makeThread("t1", { nativeSubAgentCount: 0, nativeSubAgentGroupPresent: false })]);
    const restored = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);

    tripwire.observeLoadedRows(undefined, withWorker);
    clock += 100;
    tripwire.observeLoadedRows(withWorker, dropped);
    clock += 2_001;
    tripwire.observeLoadedRows(dropped, restored);

    expect(tripwire.snapshot().total).toBe(0);
  });

  it("detects row, children, pin, parent, title, prs, and directory wiggles", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const baseThread = makeThread("t1", {
      ordinaryChildCount: 2,
      pinnedRank: "100",
      parentThreadId: "parent-a",
      title: "Explicit title",
      titleSource: "explicit",
      prCount: 1,
    });
    const baseDir = makeDirectory("dir-a");
    const start = makeRows([baseThread, makeThread("t2")], [baseDir]);
    const dropped = makeRows([
      makeThread("t1", {
        ordinaryChildCount: 0,
        pinnedRank: undefined,
        parentThreadId: undefined,
        title: "Derived fallback",
        titleSource: "derived",
        prCount: 0,
      }),
    ], []);
    const restored = makeRows([baseThread, makeThread("t2")], [baseDir]);

    tripwire.observeLoadedRows(undefined, start);
    clock += 50;
    tripwire.observeLoadedRows(start, dropped);
    clock += 200;
    tripwire.observeLoadedRows(dropped, restored);

    const snap = tripwire.snapshot();
    expect(snap.countsByKind).toEqual({
      subagents: 0,
      row: 1,
      children: 1,
      pin: 1,
      parent: 1,
      title: 1,
      prs: 1,
      directory: 1,
      reactions: 0,
      settled: 0,
      snooze: 0,
      collapsed: 0,
      unread: 0,
    });
    expect(snap.countsByPattern).toEqual({ "drop-restore": 7, "bounce-back": 0 });
    expect(snap.total).toBe(7);
  });

  it("detects ghost resurrection (present -> absent -> present -> absent) and absent -> present -> absent bounce-backs", () => {
    let clock = 5_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const present = makeRows([
      makeThread("t1", {
        pinnedRank: "100",
        reactions: ["🔥"],
        subthreadsCollapsed: false,
        inbox: { inInbox: true },
      }),
      makeThread("t2"),
    ], [makeDirectory("dir-a")]);
    const removed = makeRows([
      makeThread("t1", {
        pinnedRank: undefined,
        reactions: [],
        subthreadsCollapsed: true,
        settledAt: 5_100,
        snoozedUntil: 99_999,
        inbox: { inInbox: false },
      }),
    ], []);

    tripwire.observeLoadedRows(undefined, present, "seed", "inbox");
    // Optimistic remove/settle/unpin/emoji-clear/snooze/collapse.
    clock += 50;
    tripwire.observeLoadedRows(present, removed, "action", "inbox");
    expect(tripwire.snapshot().total).toBe(0);

    // Stale page resurrects every field and row!
    clock += 100;
    tripwire.observeLoadedRows(removed, present, "stale-page", "inbox");
    const afterResurrect = tripwire.snapshot();
    expect(afterResurrect.countsByPattern["drop-restore"]).toBeGreaterThan(0);
    expect(afterResurrect.countsByPattern["bounce-back"]).toBeGreaterThan(0);

    // Next refresh removes them again -> bounce-back recorded for the removed rows/fields.
    clock += 100;
    tripwire.observeLoadedRows(present, removed, "fresh-page", "inbox");
    const snap = tripwire.snapshot();
    expect(snap.countsByKind.row).toBe(2);
    expect(snap.countsByKind.directory).toBe(2);
    expect(snap.countsByKind.pin).toBe(2);
    expect(snap.countsByKind.reactions).toBe(2);
    expect(snap.countsByKind.unread).toBe(2);
    expect(snap.countsByKind.settled).toBe(2);
    expect(snap.countsByKind.snooze).toBe(2);
    expect(snap.countsByKind.collapsed).toBe(2);
    expect(snap.countsByPattern["drop-restore"]).toBe(8);
    expect(snap.countsByPattern["bounce-back"]).toBe(8);
    expect(snap.total).toBe(16);
    expect(JSON.stringify(snap)).not.toContain("🔥");
  });

  it("detects pure absent -> present -> absent ghost flashes without firing on monotonic changes", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const empty = makeRows([]);
    const ghost = makeRows([makeThread("ghost-1")]);
    const growing1 = makeRows([makeThread("m1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);
    const growing2 = makeRows([makeThread("m1", { nativeSubAgentCount: 2, nativeSubAgentGroupPresent: true })]);
    const growing3 = makeRows([makeThread("m1", { nativeSubAgentCount: 3, nativeSubAgentGroupPresent: true })]);

    tripwire.observeLoadedRows(undefined, empty, "seed", "attention");
    clock += 50;
    tripwire.observeLoadedRows(empty, ghost, "stale-page", "attention");
    expect(tripwire.snapshot().total).toBe(0);
    clock += 50;
    tripwire.observeLoadedRows(ghost, empty, "fresh-page", "attention");
    const afterGhost = tripwire.snapshot();
    expect(afterGhost.total).toBe(1);
    expect(afterGhost.countsByKind.row).toBe(1);
    expect(afterGhost.countsByPattern).toEqual({ "drop-restore": 0, "bounce-back": 1 });
    expect(afterGhost.events[0]).toMatchObject({
      kind: "row",
      pattern: "bounce-back",
      previousValue: 0,
      droppedValue: 1,
      restoredValue: 0,
    });

    // Monotonic sub-agent growth never fires.
    tripwire.clear();
    tripwire.observeLoadedRows(undefined, growing1, "seed", "inbox");
    clock += 50;
    tripwire.observeLoadedRows(growing1, growing2, "thread/subAgents/updated", "inbox");
    clock += 50;
    tripwire.observeLoadedRows(growing2, growing3, "thread/subAgents/updated", "inbox");
    expect(tripwire.snapshot().total).toBe(0);
  });

  it("resets pending drops on owner switch without false positives", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const localWith = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);
    const localDropped = makeRows([makeThread("t1", { nativeSubAgentCount: 0, nativeSubAgentGroupPresent: false })]);
    const remote = makeRows(
      [makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })],
      [],
      { scope: "remote", instanceId: "peer-1" },
    );

    tripwire.observeLoadedRows(undefined, localWith);
    clock += 100;
    tripwire.observeLoadedRows(localWith, localDropped);
    clock += 100;
    tripwire.observeLoadedRows(localDropped, remote);
    clock += 100;
    tripwire.observeLoadedRows(remote, localWith);

    expect(tripwire.snapshot().total).toBe(0);
  });

  it("resets pending drops on browse-mode lens switch without false positives", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const inboxRows = makeRows([makeThread("t1")], [makeDirectory("dir-a")]);
    const dirRows = makeRows([], [makeDirectory("dir-a")]);

    tripwire.observeLoadedRows(undefined, inboxRows, undefined, "inbox");
    clock += 100;
    tripwire.observeLoadedRows(inboxRows, dirRows, undefined, "directories");
    clock += 100;
    tripwire.observeLoadedRows(dirRows, inboxRows, undefined, "inbox");

    expect(tripwire.snapshot().total).toBe(0);
  });

  it("resets pending drops when switching away from drafts or an unknown scope", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const draftsRows = makeRows([makeThread("t1")], [makeDirectory("dir-a")]);
    const inboxRows = makeRows([], [makeDirectory("dir-a")]);

    tripwire.observeLoadedRows(undefined, draftsRows, undefined, "drafts");
    clock += 100;
    tripwire.observeLoadedRows(draftsRows, inboxRows, undefined, "inbox");
    clock += 100;
    tripwire.observeLoadedRows(inboxRows, draftsRows, undefined, "drafts");
    expect(tripwire.snapshot().total).toBe(0);

    // Switching from an unallowlisted scope (safeScopeLabel -> undefined) to an
    // allowlisted scope after initialization must also reset instead of diffing.
    tripwire.clear();
    tripwire.observeLoadedRows(undefined, draftsRows, undefined, "unknown-lens");
    clock += 100;
    tripwire.observeLoadedRows(draftsRows, inboxRows, undefined, "inbox");
    clock += 100;
    tripwire.observeLoadedRows(inboxRows, draftsRows, undefined, "inbox");
    expect(tripwire.snapshot().total).toBe(0);
  });

  it("resets on owner switch and immediately detects real wiggles on the new owner", () => {
    let clock = 1_000;
    const tripwire = new NavigationWiggleTripwire({ now: () => clock });
    const localWith = makeRows([makeThread("t1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })]);
    const localDropped = makeRows([makeThread("t1", { nativeSubAgentCount: 0, nativeSubAgentGroupPresent: false })]);
    const remoteTarget = { scope: "remote" as const, instanceId: "peer-1" };
    const remoteWith = makeRows([makeThread("r1", { nativeSubAgentCount: 1, nativeSubAgentGroupPresent: true })], [], remoteTarget);
    const remoteDropped = makeRows([makeThread("r1", { nativeSubAgentCount: 0, nativeSubAgentGroupPresent: false })], [], remoteTarget);

    tripwire.observeLoadedRows(undefined, localWith, undefined, "inbox");
    clock += 100;
    tripwire.observeLoadedRows(localWith, localDropped, undefined, "inbox");
    // Owner-switch frame resets pending drops and establishes the remote owner.
    clock += 100;
    tripwire.observeLoadedRows(localDropped, remoteWith, undefined, "inbox");
    // The very first drop/restore on the remote owner must be detected.
    clock += 100;
    tripwire.observeLoadedRows(remoteWith, remoteDropped, undefined, "inbox");
    clock += 100;
    tripwire.observeLoadedRows(remoteDropped, remoteWith, undefined, "inbox");

    const snap = tripwire.snapshot();
    expect(snap.total).toBe(1);
    expect(snap.countsByKind.subagents).toBe(1);
  });

  it("installs a read-only __pwragentNavigationWiggles global handle", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "__pwragentNavigationWiggles");
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.configurable).toBe(true);
    const handle = (globalThis as unknown as {
      __pwragentNavigationWiggles: {
        snapshot: () => ReturnType<NavigationWiggleTripwire["snapshot"]>;
        clear: () => void;
      };
    }).__pwragentNavigationWiggles;
    handle.clear();
    expect(handle.snapshot().total).toBe(0);
    expect(navigationWiggleTripwire.snapshot().windowMs).toBe(NAVIGATION_WIGGLE_WINDOW_MS);
  });

  it("property: stays strictly content-free and bounded across arbitrary drop/restore bursts", () => {
    const stepArb = fc.record({
      id: fc.stringMatching(/^secret-thread-[a-z0-9]{6,12}$/),
      title: fc.stringMatching(/^PRIVATE_PROMPT_[A-Za-z0-9]{6,12}$/),
      dir: fc.stringMatching(/^secret_repo_[a-z0-9]{4,8}$/),
      subAgents: fc.integer({ min: 0, max: 3 }),
      children: fc.integer({ min: 0, max: 3 }),
      pinned: fc.boolean(),
      prs: fc.integer({ min: 0, max: 2 }),
      dtMs: fc.integer({ min: 10, max: 600 }),
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 2, maxLength: 40 }), (steps) => {
        let clock = 10_000;
        const tripwire = new NavigationWiggleTripwire({ now: () => clock });
        const secrets: string[] = [];
        let previous: NavigationLoadedRows | undefined;

        for (const step of steps) {
          secrets.push(step.id, step.title, step.dir);
          const present = makeRows(
            [makeThread(step.id, {
              title: step.title,
              nativeSubAgentCount: step.subAgents,
              nativeSubAgentGroupPresent: step.subAgents > 0,
              ordinaryChildCount: step.children,
              pinnedRank: step.pinned ? "100" : undefined,
              prCount: step.prs,
            })],
            [makeDirectory(step.dir)],
          );
          const cleared = makeRows(
            [makeThread(step.id, {
              title: "fallback",
              titleSource: "derived",
              nativeSubAgentCount: 0,
              nativeSubAgentGroupPresent: false,
              ordinaryChildCount: 0,
              pinnedRank: undefined,
              prCount: 0,
            })],
            [],
          );
          tripwire.observeLoadedRows(previous, present, "seed");
          clock += step.dtMs;
          tripwire.observeLoadedRows(present, cleared, "drop");
          clock += step.dtMs;
          tripwire.observeLoadedRows(cleared, present, "restore");
          previous = present;
        }

        const snap = tripwire.snapshot();
        expect(snap.events.length).toBeLessThanOrEqual(NAVIGATION_WIGGLE_RING_CAPACITY);
        expect(tripwire.pendingCount()).toBeLessThanOrEqual(NAVIGATION_WIGGLE_MAX_PENDING);
        const serialized = JSON.stringify(snap);
        for (const secret of secrets) {
          expect(serialized).not.toContain(secret);
        }
      }),
      { numRuns: 20 },
    );
  });

  it("formats dev console warnings as a single readable string instead of [object Object]", () => {
    expect(
      formatNavigationWiggleEvent({
        atMs: 20_100,
        elapsedMs: 374,
        kind: "row",
        pattern: "drop-restore",
        subjectTag: 7,
        backend: "codex",
        scope: "inbox",
        previousValue: 1,
        droppedValue: 0,
        restoredValue: 1,
        dropTrigger: "thread/status/changed",
        restoreTrigger: "navigation/refresh",
      }),
    ).toBe(
      "[pwragent:navigation-wiggle] kind=row pattern=drop-restore subjectTag=7 backend=codex scope=inbox values=1->0->1 elapsedMs=374 dropTrigger=thread/status/changed restoreTrigger=navigation/refresh",
    );
  });

  it("property: dev console warnings flatten to readable content-free strings without [object Object]", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const eventArb = fc.record({
        id: fc.stringMatching(/^secret-thread-[a-z0-9]{6,12}$/),
        title: fc.stringMatching(/^PRIVATE_PROMPT_[A-Za-z0-9]{6,12}$/),
        backend: fc.constantFrom("codex", "claude", "acp:antigravity"),
        scope: fc.constantFrom(...NAVIGATION_BROWSE_MODES, "snoozed", "settled"),
        subAgents: fc.integer({ min: 1, max: 3 }),
        dtMs: fc.integer({ min: 10, max: 500 }),
      });

      fc.assert(
        fc.property(eventArb, (sample) => {
          warnSpy.mockClear();
          let clock = 20_000;
          const tripwire = new NavigationWiggleTripwire({
            now: () => clock,
            devConsoleLogging: true,
            onWiggle: (event) => tripwire.warnIfDev(event),
          });
          const present = makeRows([
            makeThread(sample.id, {
              source: sample.backend as NavigationPresentedThread["source"],
              title: sample.title,
              nativeSubAgentCount: sample.subAgents,
              nativeSubAgentGroupPresent: true,
            }),
          ]);
          const dropped = makeRows([
            makeThread(sample.id, {
              source: sample.backend as NavigationPresentedThread["source"],
              title: sample.title,
              nativeSubAgentCount: 0,
              nativeSubAgentGroupPresent: false,
            }),
          ]);

          tripwire.observeLoadedRows(undefined, present, "seed", sample.scope);
          clock += 50;
          tripwire.observeLoadedRows(present, dropped, "thread/subAgents/updated", sample.scope);
          clock += sample.dtMs;
          tripwire.observeLoadedRows(dropped, present, "navigation/refresh", sample.scope);

          expect(warnSpy).toHaveBeenCalledTimes(1);
          const args = warnSpy.mock.calls[0]!;
          // Electron's webContents console-message event flattens arguments via
          // string coercion, so any plain object argument renders as "[object Object]".
          const flattened = args.map((arg) => String(arg)).join(" ");
          expect(args).toHaveLength(1);
          expect(typeof args[0]).toBe("string");
          expect(flattened).not.toContain("[object Object]");
          expect(flattened).toContain("[pwragent:navigation-wiggle]");
          expect(flattened).toContain("kind=subagents");
          expect(flattened).toContain("pattern=drop-restore");
          expect(flattened).toContain(`backend=${sample.backend}`);
          expect(flattened).toContain(`scope=${sample.scope}`);
          expect(flattened).toContain(`values=${sample.subAgents}->0->${sample.subAgents}`);
          expect(flattened).toContain(`elapsedMs=${sample.dtMs}`);
          expect(flattened).toContain("dropTrigger=thread/subAgents/updated");
          expect(flattened).toContain("restoreTrigger=navigation/refresh");
          expect(flattened).not.toContain(sample.id);
          expect(flattened).not.toContain(sample.title);
        }),
        { numRuns: 20 },
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
