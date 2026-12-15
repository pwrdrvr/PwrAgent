import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import fc from "fast-check";
import { useComposerDraftStore } from "../../features/composer/useComposerDraftStore";
import {
  navigationOwnerApiFixture,
  type NavigationOwnerFixtureApi,
} from "../../test/navigation-owner-api-fixture";
import { useThreadNavigation } from "../useThreadNavigation";

// Model of the unread rule (docs/thread-navigation-rules.md#unread-behavior):
//
// - While a thread stays selected, nothing writes its read watermark, in any
//   lens. The owner keeps it unread, so every count and filtered list keeps
//   the thread the operator is reading.
// - Leaving it writes the newest revision this window showed: the one the
//   operator opened, advanced only while the window was foreground and the
//   thread view visible. Activity that arrived otherwise stays unread.
// - An automatic selection (launch restore) was never opened, so leaving it
//   writes nothing.
// - A departure never moves the owner's watermark back. A single-thread write
//   sets it exactly, so a read another surface wrote at a newer revision must
//   survive this window leaving an older one.
//
// With `slowWrites`, each read write stays in flight until `settle`, so the
// operator can come back to a thread before the write for leaving it lands.

type Command =
  | { kind: "select"; index: number }
  | { kind: "activity"; index: number }
  | { kind: "lens"; mode: "inbox" | "attention" }
  | { kind: "visible"; visible: boolean }
  | { kind: "focus"; focused: boolean }
  // Another window, peer, or messaging surface reads the thread at its
  // current revision; the owner broadcasts it and this window refreshes.
  | { kind: "externalRead"; index: number }
  // Every in-flight read write lands, in the order it was sent.
  | { kind: "settle" };

const THREAD_COUNT = 3;
const threadId = (index: number) => `thread-${index}`;

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("select" as const), index: fc.integer({ min: 0, max: THREAD_COUNT - 1 }) }),
  fc.record({ kind: fc.constant("activity" as const), index: fc.integer({ min: 0, max: THREAD_COUNT - 1 }) }),
  fc.record({ kind: fc.constant("lens" as const), mode: fc.constantFrom("inbox" as const, "attention" as const) }),
  fc.record({ kind: fc.constant("visible" as const), visible: fc.boolean() }),
  fc.record({ kind: fc.constant("focus" as const), focused: fc.boolean() }),
  fc.record({ kind: fc.constant("externalRead" as const), index: fc.integer({ min: 0, max: THREAD_COUNT - 1 }) }),
  fc.constant({ kind: "settle" as const }),
);

type ModelOptions = { slowWrites?: boolean };

afterEach(() => {
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function runModel(commands: Command[], { slowWrites = false }: ModelOptions = {}): Promise<void> {
  // Owner state. Thread 0 starts unread, the others read.
  const owner = Array.from({ length: THREAD_COUNT }, (_, index) => ({
    updatedAt: 1_000 + index * 10,
    lastSeenUpdatedAt: index === 0 ? 900 : 1_000 + index * 10,
  }));
  const unread = (index: number) => owner[index]!.updatedAt > owner[index]!.lastSeenUpdatedAt;

  // Model state.
  const expectedLastSeen = owner.map((thread) => thread.lastSeenUpdatedAt);
  let selected: number | undefined;
  let manual = false;
  let watermark: number | undefined;
  let visible = true;
  let focused = true;
  const hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const violations: string[] = [];
  const pendingWrites: Array<() => void> = [];
  // Work budget: a departure sends at most one read write.
  let writes = 0;
  let departures = 0;

  const source: NavigationOwnerFixtureApi = {
    readPopulation: async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: owner.flatMap((_, index) => unread(index) ? [`codex:${threadId(index)}`] : []),
      threads: owner.map((thread, index) => ({
        id: threadId(index),
        title: `Thread ${index}`,
        titleSource: "explicit" as const,
        summary: `Thread ${index} summary`,
        source: "codex" as const,
        linkedDirectories: [],
        inbox: unread(index)
          ? { inInbox: true, reason: "updated-since-seen" as const, lastSeenUpdatedAt: thread.lastSeenUpdatedAt }
          : { inInbox: false, lastSeenUpdatedAt: thread.lastSeenUpdatedAt },
        updatedAt: thread.updatedAt,
      })),
      directories: [],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    }),
    markThreadSeen: (request) => {
      const index = Number(request.threadId.replace("thread-", ""));
      writes += 1;
      if (index === selected) {
        violations.push(`wrote ${request.threadId} read while it was still selected`);
      }
      const response = {
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      };
      const apply = () => {
        const seenUpdatedAt = request.seenUpdatedAt ?? owner[index]!.updatedAt;
        if (seenUpdatedAt < owner[index]!.lastSeenUpdatedAt) {
          violations.push(
            `moved ${request.threadId}'s watermark back from ${owner[index]!.lastSeenUpdatedAt} to ${seenUpdatedAt}`,
          );
        }
        owner[index]!.lastSeenUpdatedAt = seenUpdatedAt;
      };
      if (!slowWrites) {
        apply();
        return Promise.resolve(response);
      }
      return new Promise((resolve) => {
        pendingWrites.push(() => {
          apply();
          resolve(response);
        });
      });
    },
    onAgentEvent: () => () => undefined,
  };

  const api = navigationOwnerApiFixture(source);
  const hook = renderHook(
    ({ threadViewVisible }: { threadViewVisible: boolean }) => {
      const composerDraftStore = useComposerDraftStore();
      return useThreadNavigation(api, { threadViewVisible, composerDraftStore });
    },
    { initialProps: { threadViewVisible: true } },
  );
  const indexOf = (id: string | undefined) =>
    id === undefined ? undefined : Number(id.replace("thread-", ""));

  const depart = () => {
    if (selected !== undefined) departures += 1;
    if (selected !== undefined && manual && watermark !== undefined) {
      expectedLastSeen[selected] = Math.max(expectedLastSeen[selected]!, watermark);
    }
    watermark = undefined;
  };
  const observe = () => {
    if (selected !== undefined && manual && visible && focused && unread(selected)) {
      watermark = owner[selected]!.updatedAt;
    }
  };

  try {
    await waitFor(() => {
      expect(hook.result.current.threads).toHaveLength(THREAD_COUNT);
    });
    await flush();
    selected = indexOf(hook.result.current.selectedThread?.id);
    manual = false;

    for (const command of commands) {
      if (command.kind === "select") {
        const thread = hook.result.current.threads.find((row) => row.id === threadId(command.index));
        // A lens lists only its members (Attention omits read threads); the
        // operator cannot open a row that is not shown.
        if (!thread) continue;
        if (selected !== command.index) {
          depart();
        }
        // The departure write fires inside selectThread, so the model moves
        // first: a write for the thread being left is not a violation.
        selected = command.index;
        manual = true;
        act(() => {
          hook.result.current.selectThread(thread);
        });
        // The click itself shows the thread, even with the view hidden.
        if (unread(command.index)) watermark = owner[command.index]!.updatedAt;
        observe();
      } else if (command.kind === "activity") {
        owner[command.index]!.updatedAt += 100;
        await act(() => hook.result.current.refresh());
        if (command.index === selected) observe();
      } else if (command.kind === "lens") {
        act(() => {
          hook.result.current.setBrowseMode(command.mode);
        });
      } else if (command.kind === "visible") {
        visible = command.visible;
        hook.rerender({ threadViewVisible: visible });
        observe();
      } else if (command.kind === "focus") {
        focused = command.focused;
        act(() => {
          window.dispatchEvent(new Event(focused ? "focus" : "blur"));
        });
        observe();
      } else if (command.kind === "externalRead") {
        // Out of scope: a write still in flight from here racing another
        // surface's read. The owner applies single-thread writes in arrival
        // order, and this window cannot know the other read is coming.
        if (pendingWrites.length > 0) continue;
        const thread = owner[command.index]!;
        thread.lastSeenUpdatedAt = thread.updatedAt;
        expectedLastSeen[command.index] = thread.updatedAt;
        await act(() => hook.result.current.refresh());
      } else {
        await act(async () => {
          while (pendingWrites.length > 0) pendingWrites.shift()!();
          await Promise.resolve();
        });
      }
      await flush();

      // A lens switch may move the selection on its own; that is a departure.
      const actual = indexOf(hook.result.current.selectedThread?.id);
      if (actual !== selected) {
        depart();
        selected = actual;
        manual = false;
      }
      await flush();

      expect(violations).toEqual([]);
      expect(writes).toBeLessThanOrEqual(departures);
      // A departure write still in flight has not reached the owner yet.
      if (pendingWrites.length === 0) {
        expect(owner.map((thread) => thread.lastSeenUpdatedAt)).toEqual(expectedLastSeen);
      }
    }
    await act(async () => {
      while (pendingWrites.length > 0) pendingWrites.shift()!();
      await Promise.resolve();
    });
    await flush();
    expect(violations).toEqual([]);
    expect(owner.map((thread) => thread.lastSeenUpdatedAt)).toEqual(expectedLastSeen);
  } finally {
    hook.unmount();
    hasFocus.mockRestore();
  }
}

it("never reads the selected thread, and reads the seen revision on departure", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(commandArb, { minLength: 1, maxLength: 12 }),
      (slowWrites, commands) => runModel(commands, { slowWrites }),
    ),
    { numRuns: 5 },
  );
});

// The reported case: open an unread thread under a filter, switch lens while
// still on it, then leave. Pre-fix, the open wrote the read at once, so a
// filtered list dropped the thread the operator was reading.
it("keeps an opened unread thread unread through a lens switch until it is left", async () => {
  await runModel([
    { kind: "lens", mode: "attention" },
    { kind: "select", index: 0 },
    { kind: "lens", mode: "inbox" },
    { kind: "activity", index: 0 },
    { kind: "select", index: 1 },
  ]);
});

// CI counterexample: Attention does not list a read thread, so it cannot be
// opened there; activity on the auto-selected thread must not read it.
it("cannot open a thread its lens does not list", async () => {
  await runModel([
    { kind: "lens", mode: "attention" },
    { kind: "select", index: 1 },
    { kind: "activity", index: 0 },
  ]);
});

it("leaves activity that arrived while the window was in the background unread", async () => {
  await runModel([
    { kind: "select", index: 0 },
    { kind: "focus", focused: false },
    { kind: "activity", index: 0 },
    { kind: "select", index: 1 },
  ]);
});

it("leaves activity that arrived while the thread view was hidden unread", async () => {
  await runModel([
    { kind: "select", index: 0 },
    { kind: "visible", visible: false },
    { kind: "activity", index: 0 },
    { kind: "select", index: 2 },
  ]);
});

// Another surface read the thread past the revision this window held, then
// unseen activity made it unread again. Pre-fix, the departure saw an unread
// row and wrote the older revision, moving the owner's watermark back.
it("never moves a newer watermark back when the thread is unread again", async () => {
  await runModel([
    { kind: "select", index: 0 },
    { kind: "focus", focused: false },
    { kind: "activity", index: 0 },
    { kind: "externalRead", index: 0 },
    { kind: "activity", index: 0 },
    { kind: "select", index: 1 },
  ]);
});
