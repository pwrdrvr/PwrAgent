import { act, render } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadReasoningEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { useTranscriptReasoningBody } from "../useTranscriptReasoningBody";

type PendingRead = {
  id: number;
  request: AppServerReadThreadRequest;
  resolve: (response: AppServerReadThreadResponse) => void;
  reject: (error: Error) => void;
  settled: boolean;
};

type HookSnapshot = {
  loading?: boolean;
  error?: string;
  entry: AppServerThreadReasoningEntry;
  load: () => Promise<AppServerThreadReasoningEntry>;
};

type HookCommand =
  | { kind: "expand" }
  | { kind: "collapse" }
  | { kind: "switchEntry"; entryKey: "a" | "b" }
  | { kind: "bumpDuration" }
  | { kind: "switchInline" }
  | { kind: "resolve"; index: number; emptyBody: boolean }
  | { kind: "reject"; index: number }
  | { kind: "retry" };

const commandArb: fc.Arbitrary<HookCommand> = fc.oneof(
  fc.constant({ kind: "expand" as const }),
  fc.constant({ kind: "collapse" as const }),
  fc.record({ kind: fc.constant("switchEntry" as const), entryKey: fc.constantFrom("a" as const, "b" as const) }),
  fc.constant({ kind: "bumpDuration" as const }),
  fc.constant({ kind: "switchInline" as const }),
  fc.record({
    kind: fc.constant("resolve" as const),
    index: fc.integer({ min: 0, max: 3 }),
    emptyBody: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("reject" as const), index: fc.integer({ min: 0, max: 3 }) }),
  fc.constant({ kind: "retry" as const }),
);

function makeDeferredEntry(entryKey: "a" | "b", durationMs: number): AppServerThreadReasoningEntry {
  const id = `reason-${entryKey}`;
  return {
    type: "reasoning",
    id,
    createdAt: 1_000,
    durationMs,
    status: "completed",
    summary: [],
    content: [],
    preview: `Preview for ${id}`,
    bodyDeferred: true,
    bodyRef: {
      backend: "codex",
      threadId: "thread-1",
      turnId: `turn-${entryKey}`,
      entryId: id,
      revision: `rev-${entryKey}`,
    },
    turn: { id: `turn-${entryKey}`, status: "completed" },
  };
}

function makeInlineEntry(entryKey: "a" | "b", durationMs: number): AppServerThreadReasoningEntry {
  const id = `reason-${entryKey}`;
  return {
    type: "reasoning",
    id,
    createdAt: 1_000,
    durationMs,
    status: "completed",
    summary: [`Inline summary ${id}`],
    content: [`Inline content ${id}`],
    turn: { id: `turn-${entryKey}`, status: "completed" },
  };
}

async function replayHookCommands(commands: HookCommand[]) {
  const pendingReads: PendingRead[] = [];
  let nextReadId = 0;

  const readThread = vi.fn((request: AppServerReadThreadRequest) => {
    const id = nextReadId++;
    return new Promise<AppServerReadThreadResponse>((resolve, reject) => {
      pendingReads.push({ id, request, resolve, reject, settled: false });
    });
  });

  let latest!: HookSnapshot;
  function Probe(props: { entry: AppServerThreadReasoningEntry; expanded: boolean }) {
    latest = useTranscriptReasoningBody({
      entry: props.entry,
      expanded: props.expanded,
      desktopApi: { readThread },
      instanceId: "inst-1",
    });
    return null;
  }

  let currentKey: "a" | "b" = "a";
  let expanded = false;
  let inlineMode = false;
  let durationMs = 1_000;
  const currentEntry = () =>
    inlineMode ? makeInlineEntry(currentKey, durationMs) : makeDeferredEntry(currentKey, durationMs);

  const view = render(<Probe entry={currentEntry()} expanded={expanded} />);
  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const rerender = async () => {
    await act(async () => {
      view.rerender(<Probe entry={currentEntry()} expanded={expanded} />);
    });
    await flushMicrotasks();
  };

  try {
    // Collapsed initial render must never fetch.
    expect(readThread).not.toHaveBeenCalled();

    for (const [step, cmd] of commands.entries()) {
      const readsBefore = pendingReads.length;
      if (cmd.kind === "expand") {
        expanded = true;
        await rerender();
      } else if (cmd.kind === "collapse") {
        expanded = false;
        await rerender();
        expect(pendingReads.length).toBe(readsBefore);
      } else if (cmd.kind === "switchEntry") {
        currentKey = cmd.entryKey;
        inlineMode = false;
        await rerender();
      } else if (cmd.kind === "bumpDuration") {
        durationMs += 500;
        await rerender();
        // Metadata refresh on same bodyRef must immediately show new durationMs.
        expect({ step, durationMs: latest.entry.durationMs }).toEqual({ step, durationMs });
      } else if (cmd.kind === "switchInline") {
        inlineMode = true;
        await rerender();
        expect(latest.loading).toBeFalsy();
        expect(latest.error).toBeUndefined();
        expect(latest.entry.bodyDeferred).toBeUndefined();
        expect(latest.entry.content).toEqual([`Inline content reason-${currentKey}`]);
      } else if (cmd.kind === "resolve") {
        const unsettled = pendingReads.filter((r) => !r.settled);
        if (unsettled.length === 0) continue;
        const target = unsettled[cmd.index % unsettled.length]!;
        target.settled = true;
        const entryId = target.request.display?.reasoning?.entryId ?? "reason-a";
        const turnId = target.request.display?.reasoning?.turnId ?? "turn-a";
        await act(async () => {
          target.resolve({
            backend: "codex",
            threadId: "thread-1",
            fetchedAt: 5_000,
            replay: {
              entries: [
                {
                  type: "reasoning",
                  id: entryId,
                  createdAt: 1_000,
                  status: "completed",
                  summary: cmd.emptyBody ? [] : [`Hydrated summary ${entryId}`],
                  content: cmd.emptyBody ? [] : [`Hydrated content ${entryId}`],
                  turn: { id: turnId, status: "completed" },
                },
              ],
              messages: [],
              pagination: { supportsPagination: true, hasPreviousPage: false },
            },
          });
        });
        await flushMicrotasks();
      } else if (cmd.kind === "reject") {
        const unsettled = pendingReads.filter((r) => !r.settled);
        if (unsettled.length === 0) continue;
        const target = unsettled[cmd.index % unsettled.length]!;
        target.settled = true;
        await act(async () => {
          target.reject(new Error(`boom-${target.id}`));
        });
        await flushMicrotasks();
      } else if (cmd.kind === "retry") {
        await act(async () => {
          void latest.load().catch(() => undefined);
        });
        await flushMicrotasks();
      }

      // Universal invariants after EVERY step:
      // 1. Metadata always matches the latest props.entry.
      expect({ step, durationMs: latest.entry.durationMs, id: latest.entry.id }).toEqual({
        step,
        durationMs,
        id: `reason-${currentKey}`,
      });
      // 2. If non-deferred, never shows loading/error.
      if (inlineMode) {
        expect(latest.loading).toBeFalsy();
        expect(latest.error).toBeUndefined();
      }
      // 3. If resolved (not loading, no error, and not deferred), it MUST have inline body text
      // (never silently resolved to an empty box!).
      if (!inlineMode && !latest.loading && !latest.error && !latest.entry.bodyDeferred) {
        expect(latest.entry.summary.length + latest.entry.content.length).toBeGreaterThan(0);
      }
      // 4. At most 1 in-flight request per key (ABA switch back reuses in-flight request),
      // while an active request is pending no stale rejection may set an error,
      // and when no request is pending (or body is already cached) loading must be false.
      const activeUnsettledForCurrent = pendingReads.filter(
        (r) => !r.settled && r.request.display?.reasoning?.entryId === `reason-${currentKey}`,
      );
      expect(activeUnsettledForCurrent.length).toBeLessThanOrEqual(1);
      if (!inlineMode) {
        if (activeUnsettledForCurrent.length > 0 && latest.entry.bodyDeferred) {
          expect({ step, loading: latest.loading, error: latest.error }).toEqual({
            step,
            loading: true,
            error: undefined,
          });
        } else {
          expect({ step, loading: latest.loading }).toEqual({
            step,
            loading: false,
          });
        }
      }
    }
  } finally {
    view.unmount();
  }
}

describe("useTranscriptReasoningBody concurrent model", () => {
  it("rejects an empty hydrated reasoning body instead of rendering a blank box (shrunk counterexample)", () =>
    replayHookCommands([
      { kind: "expand" },
      { kind: "collapse" },
      { kind: "resolve", index: 0, emptyBody: true },
    ]));

  it("preserves fresh metadata updates after caching a hydrated reasoning body", () =>
    replayHookCommands([
      { kind: "expand" },
      { kind: "resolve", index: 0, emptyBody: false },
      { kind: "bumpDuration" },
    ]));

  it("reuses in-flight reads and ignores stale rejections across ABA entry switches", () =>
    replayHookCommands([
      { kind: "expand" },
      { kind: "switchEntry", entryKey: "b" },
      { kind: "switchEntry", entryKey: "a" },
      { kind: "reject", index: 0 },
    ]));

  it("clears loading when an off-key read settles while switched to inline or collapsed", async () => {
    // Off-key success: returning to key A must immediately show hydrated content with loading=false.
    await replayHookCommands([
      { kind: "expand" },
      { kind: "switchInline" },
      { kind: "resolve", index: 0, emptyBody: false },
      { kind: "switchEntry", entryKey: "a" },
    ]);
    // Off-key failure while collapsed: returning to collapsed key A must not stay stuck loading=true.
    await replayHookCommands([
      { kind: "expand" },
      { kind: "collapse" },
      { kind: "switchEntry", entryKey: "b" },
      { kind: "reject", index: 0 },
      { kind: "switchEntry", entryKey: "a" },
    ]);
  });

  it("merges resolved reasoning body onto the matching entry when props switch mid-flight", async () => {
    let resolveRead!: (response: AppServerReadThreadResponse) => void;
    const readThread = vi.fn(
      () => new Promise<AppServerReadThreadResponse>((resolve) => {
        resolveRead = resolve;
      }),
    );

    let latest!: HookSnapshot;
    function Probe(props: { entry: AppServerThreadReasoningEntry; expanded: boolean }) {
      latest = useTranscriptReasoningBody({
        entry: props.entry,
        expanded: props.expanded,
        desktopApi: { readThread },
        instanceId: "inst-1",
      });
      return null;
    }

    const view = render(<Probe entry={makeDeferredEntry("a", 1_500)} expanded={false} />);
    try {
      let loadPromise!: Promise<AppServerThreadReasoningEntry>;
      await act(async () => {
        loadPromise = latest.load();
        await Promise.resolve();
      });

      // Switch props to entry B while entry A's load is still in flight.
      await act(async () => {
        view.rerender(<Probe entry={makeDeferredEntry("b", 2_500)} expanded={false} />);
      });

      await act(async () => {
        resolveRead({
          backend: "codex",
          threadId: "thread-1",
          fetchedAt: 5_000,
          replay: {
            entries: [
              {
                type: "reasoning",
                id: "reason-a",
                createdAt: 1_000,
                status: "completed",
                summary: ["Hydrated summary A"],
                content: ["Hydrated content A"],
                turn: { id: "turn-a", status: "completed" },
              },
            ],
            messages: [],
            pagination: { supportsPagination: true, hasPreviousPage: false },
          },
        });
      });

      const resolved = await loadPromise;
      expect(resolved.id).toBe("reason-a");
      expect(resolved.turn?.id).toBe("turn-a");
      expect(resolved.durationMs).toBe(1_500);
      expect(resolved.summary).toEqual(["Hydrated summary A"]);
      expect(resolved.content).toEqual(["Hydrated content A"]);
    } finally {
      view.unmount();
    }
  });

  it("preserves metadata, rejects empty bodies, and survives ABA out-of-order races", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 2, maxLength: 20, size: "max" }),
        replayHookCommands,
      ),
      { numRuns: 5 },
    );
  });
});

it("a focused reasoning disclosure joins the same body read on expansion", async () => {
  const { TranscriptReasoning } = await import("../../features/thread-detail/TranscriptReasoning");
  const { fireEvent } = await import("@testing-library/react");
  const entry = makeDeferredEntry("a", 1000);
  const body = makeInlineEntry("a", 1000);
  const readThread = vi.fn(async () => ({
    backend: "codex" as const, threadId: "thread-1", fetchedAt: 1,
    replay: { entries: [body], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
  }));
  vi.useFakeTimers();
  const view = render(<TranscriptReasoning entry={entry} desktopApi={{ readThread }} />);
  try {
    const toggle = view.container.querySelector("button[aria-expanded]")!;
    fireEvent.focus(toggle);
    await act(() => vi.advanceTimersByTimeAsync(80));
    expect(readThread).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(toggle));
    expect(view.container.textContent).toContain("Inline content reason-a");
    expect(readThread).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
