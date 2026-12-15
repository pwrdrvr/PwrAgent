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

type Command =
  | { kind: "select"; index: number }
  | { kind: "activity"; index: number }
  | { kind: "lens"; mode: "inbox" | "attention" }
  | { kind: "visible"; visible: boolean }
  | { kind: "focus"; focused: boolean };

const THREAD_COUNT = 3;
const threadId = (index: number) => `thread-${index}`;

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("select" as const), index: fc.integer({ min: 0, max: THREAD_COUNT - 1 }) }),
  fc.record({ kind: fc.constant("activity" as const), index: fc.integer({ min: 0, max: THREAD_COUNT - 1 }) }),
  fc.record({ kind: fc.constant("lens" as const), mode: fc.constantFrom("inbox" as const, "attention" as const) }),
  fc.record({ kind: fc.constant("visible" as const), visible: fc.boolean() }),
  fc.record({ kind: fc.constant("focus" as const), focused: fc.boolean() }),
);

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

async function runModel(commands: Command[]): Promise<void> {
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
    markThreadSeen: async (request) => {
      const index = Number(request.threadId.replace("thread-", ""));
      if (index === selected) {
        violations.push(`wrote ${request.threadId} read while it was still selected`);
      }
      owner[index]!.lastSeenUpdatedAt = request.seenUpdatedAt ?? owner[index]!.updatedAt;
      return {
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      };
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
    if (selected !== undefined && manual && watermark !== undefined) {
      expectedLastSeen[selected] = watermark;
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
      } else {
        focused = command.focused;
        act(() => {
          window.dispatchEvent(new Event(focused ? "focus" : "blur"));
        });
        observe();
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
      expect(owner.map((thread) => thread.lastSeenUpdatedAt)).toEqual(expectedLastSeen);
    }
  } finally {
    hook.unmount();
    hasFocus.mockRestore();
  }
}

it("never reads the selected thread, and reads the seen revision on departure", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(commandArb, { minLength: 1, maxLength: 12 }), runModel),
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
