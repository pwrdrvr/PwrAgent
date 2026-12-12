import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
  THREAD_HISTORY_PAGE_LIMIT,
} from "../../../lib/thread-history-limits";
import { recordTranscriptAppend, recordTranscriptPrefix } from "../../../lib/transcript-append";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
  isTranscriptAppend,
  isTranscriptTailRevision,
} from "../../../lib/segmented-transcript";
import { useTranscriptWindow } from "../useTranscriptWindow";

function entries(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `e${index}`);
}

type MessageEntry = {
  id: string;
  role: "assistant" | "user";
  text: string;
  type: "message";
};

function assistantEntries(count: number): MessageEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `assistant-${index}`,
    role: "assistant",
    text: `Assistant entry ${index}`,
    type: "message",
  }));
}

const SERVER_HAS_MORE = {
  supportsPagination: true,
  hasPreviousPage: true,
  previousCursor: "cursor-1",
};

describe("useTranscriptWindow", () => {
  it("mounts only the newest entries", () => {
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: entries(200),
        onLoadOlder: vi.fn(),
        threadKey: "t",
      }),
    );

    expect(result.current.visibleEntries).toHaveLength(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
    );
    // The TAIL, not the head: a transcript opens at its newest message.
    expect(result.current.visibleEntries.at(-1)).toBe("e199");
    expect(result.current.hiddenCount).toBe(
      200 - DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
    );
  });

  it("leaves a short transcript whole", () => {
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: entries(3),
        onLoadOlder: vi.fn(),
        threadKey: "t",
      }),
    );

    expect(result.current.visibleEntries).toHaveLength(3);
    expect(result.current.hiddenCount).toBe(0);
    expect(result.current.hasMoreHistory).toBe(false);
  });

  it("keeps the latest user prompt visible when one long turn crosses the render limit", () => {
    const prompt: MessageEntry = {
      id: "user-prompt",
      role: "user",
      text: "Investigate the noisy canary error logs.",
      type: "message",
    };
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: [
          prompt,
          ...assistantEntries(DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT),
        ],
        onLoadOlder: vi.fn(),
        threadKey: "long-first-turn",
      }),
    );

    expect(
      result.current.visibleEntries.filter((entry) => entry.role === "user"),
    ).toEqual([prompt]);
    expect(result.current.contiguousStartEntry?.id).toBe("assistant-0");
    expect(result.current.visibleEntries.at(-1)?.id).toBe("assistant-39");
  });

  it("pins only the newest copy when optimistic and authoritative prompts precede the window", () => {
    const promptText = "Investigate the noisy canary error logs.";
    const optimisticPrompt: MessageEntry = {
      id: "optimistic-launchpad-thread-1",
      role: "user",
      text: promptText,
      type: "message",
    };
    const authoritativePrompt: MessageEntry = {
      id: "authoritative-user-message",
      role: "user",
      text: promptText,
      type: "message",
    };
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: [
          optimisticPrompt,
          authoritativePrompt,
          ...assistantEntries(DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT),
        ],
        onLoadOlder: vi.fn(),
        threadKey: "reconciled-first-turn",
      }),
    );

    expect(
      result.current.visibleEntries.filter((entry) => entry.role === "user"),
    ).toEqual([authoritativePrompt]);
  });

  it("reports the moving contiguous boundary behind a pinned prompt", () => {
    const prompt: MessageEntry = {
      id: "user-prompt",
      role: "user",
      text: "Investigate the noisy canary error logs.",
      type: "message",
    };
    const transcriptEntries = [prompt, ...assistantEntries(100)];
    const { result, rerender } = renderHook(
      ({ limit }) =>
        useTranscriptWindow({
          entries: transcriptEntries,
          limit,
          onLoadOlder: vi.fn(),
          threadKey: "expanding-first-turn",
        }),
      { initialProps: { limit: 40 } },
    );

    expect(result.current.visibleEntries[0]).toBe(prompt);
    expect(result.current.contiguousStartEntry?.id).toBe("assistant-60");

    rerender({ limit: 90 });

    expect(result.current.visibleEntries[0]).toBe(prompt);
    expect(result.current.contiguousStartEntry?.id).toBe("assistant-10");
  });

  it("claims a previous page while entries are held back locally", () => {
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: entries(200),
        onLoadOlder: vi.fn(),
        threadKey: "t",
      }),
    );

    // The server has nothing more, but we do — without this the transcript
    // hides its load-older affordance over entries it already holds.
    expect(result.current.visiblePagination).toMatchObject({
      hasPreviousPage: true,
      supportsPagination: true,
    });
    expect(result.current.hasMoreHistory).toBe(true);
  });

  it("widens the window before it goes back to the server", async () => {
    const onLoadOlder = vi.fn();
    const onLimitChange = vi.fn();
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: entries(200),
        limit: DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
        onLimitChange,
        onLoadOlder,
        pagination: SERVER_HAS_MORE,
        threadKey: "t",
      }),
    );

    await act(async () => {
      await result.current.loadOlder();
    });

    expect(onLimitChange).toHaveBeenCalledWith(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT + THREAD_HISTORY_PAGE_LIMIT,
    );
    // Nothing fetched: the entries it just revealed were already here.
    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it("fetches once the window has caught up with what was fetched", async () => {
    const onLoadOlder = vi.fn();
    const onLimitChange = vi.fn();
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: entries(10),
        limit: DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
        onLimitChange,
        onLoadOlder,
        pagination: SERVER_HAS_MORE,
        threadKey: "t",
      }),
    );

    await act(async () => {
      await result.current.loadOlder();
    });

    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    // Capacity is reserved first, or the prepended page stays hidden behind
    // the existing tail window until a second upward scroll.
    expect(onLimitChange).toHaveBeenCalledWith(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT + THREAD_HISTORY_PAGE_LIMIT,
    );
  });

  it("reserves server-page capacity for the prompt pinned outside the limit", async () => {
    const onLoadOlder = vi.fn();
    const onLimitChange = vi.fn();
    const { result } = renderHook(() =>
      useTranscriptWindow({
        entries: [
          {
            id: "user-prompt",
            role: "user",
            text: "Investigate the noisy canary error logs.",
            type: "message",
          } satisfies MessageEntry,
          ...assistantEntries(90),
        ],
        limit: 90,
        onLimitChange,
        onLoadOlder,
        pagination: SERVER_HAS_MORE,
        threadKey: "server-page-after-pinned-prompt",
      }),
    );

    expect(result.current.hiddenCount).toBe(0);
    expect(result.current.visibleEntries).toHaveLength(91);

    await act(async () => {
      await result.current.loadOlder();
    });

    expect(onLimitChange).toHaveBeenCalledWith(
      90 + THREAD_HISTORY_PAGE_LIMIT + 1,
    );
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it("owns the limit itself when nobody else does", async () => {
    const { result, rerender } = renderHook(
      (props: { entries: string[] }) =>
        useTranscriptWindow({
          entries: props.entries,
          onLoadOlder: vi.fn(),
          threadKey: "t",
        }),
      { initialProps: { entries: entries(200) } },
    );

    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ entries: entries(200) });

    expect(result.current.visibleEntries).toHaveLength(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT + THREAD_HISTORY_PAGE_LIMIT,
    );
  });

  it("anchors the window start across live appends instead of evicting top entries", () => {
    const initial = [
      { id: "prompt-0", role: "user" as const, text: "First prompt", type: "message" as const },
      ...assistantEntries(100),
    ];
    let current = initial;
    const { result, rerender } = renderHook(
      (props: { entries: MessageEntry[] }) =>
        useTranscriptWindow({
          entries: props.entries,
          onLoadOlder: vi.fn(),
          threadKey: "t-append",
        }),
      { initialProps: { entries: current } },
    );

    const firstVisible = result.current.visibleEntries;
    const initialStart = result.current.contiguousStartEntry;
    expect(firstVisible[0]?.id).toBe("prompt-0");
    expect(initialStart?.id).toBe("assistant-60");

    // Append 10 entries including a new user steer prompt.
    for (let i = 0; i < 10; i++) {
      const next: MessageEntry = {
        id: `live-${i}`,
        role: i === 5 ? "user" : "assistant",
        text: `Live ${i}`,
        type: "message",
      };
      current = recordTranscriptAppend(current, [...current, next]);
      const prevVisible = result.current.visibleEntries;
      rerender({ entries: current });
      expect(result.current.visibleEntries[0]?.id).toBe("prompt-0");
      expect(result.current.contiguousStartEntry).toBe(initialStart);
      expect(isTranscriptAppend(prevVisible, result.current.visibleEntries)).toBe(true);
    }
    expect(result.current.visibleEntries).toHaveLength(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT + 1 + 10,
    );
  });

  it("still caps initial cold hydration from empty to a long thread", () => {
    const { result, rerender } = renderHook(
      (props: { entries: string[] }) =>
        useTranscriptWindow({
          entries: props.entries,
          onLoadOlder: vi.fn(),
          threadKey: "t-cold",
        }),
      { initialProps: { entries: [] as string[] } },
    );

    expect(result.current.visibleEntries).toHaveLength(0);
    rerender({ entries: entries(200) });
    expect(result.current.visibleEntries).toHaveLength(
      DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
    );
    expect(result.current.visibleEntries[0]).toBe(
      `e${200 - DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT}`,
    );
  });

  it("reveals a full older page on loadOlder even after many live appends", async () => {
    let current = entries(200);
    const { result, rerender } = renderHook(
      (props: { entries: string[] }) =>
        useTranscriptWindow({
          entries: props.entries,
          onLoadOlder: vi.fn(),
          threadKey: "t-older-after-appends",
        }),
      { initialProps: { entries: current } },
    );

    // Append 60 entries (more than THREAD_HISTORY_PAGE_LIMIT).
    for (let i = 0; i < 60; i++) {
      current = recordTranscriptAppend(current, [...current, `live-${i}`]);
      rerender({ entries: current });
    }
    const beforeCount = result.current.visibleEntries.length;
    expect(beforeCount).toBe(DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT + 60);

    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ entries: current });

    expect(result.current.visibleEntries.length).toBe(
      beforeCount + THREAD_HISTORY_PAGE_LIMIT,
    );
  });

  it("keeps segmented history lazy on loadOlder and preserves a pinned prompt across non-append updates", async () => {
    const makePage = (pageEntries: AppServerThreadEntry[]): AppServerReadThreadResponse => ({
      backend: "codex",
      threadId: "seg-thread",
      fetchedAt: 1,
      threadStatus: "idle",
      replay: {
        entries: pageEntries,
        messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
    });

    let oldestPageReads = 0;
    const oldestPageEntries: AppServerThreadEntry[] = Array.from({ length: 60 }, (_, i) => ({
      type: "message" as const,
      role: "assistant" as const,
      text: `Old ${i}`,
      get id() {
        oldestPageReads += 1;
        return `old-${i}`;
      },
    }));
    const pinnedPrompt: AppServerThreadEntry = {
      type: "message",
      id: "seg-prompt-0",
      role: "user",
      text: "Original prompt",
    };
    const middlePageEntries: AppServerThreadEntry[] = [
      pinnedPrompt,
      ...assistantEntries(59),
    ];
    const index = createTranscriptHistoryIndex();
    let history = appendTranscriptHistoryPage({
      history: undefined,
      index,
      page: makePage(oldestPageEntries),
      tailEntries: [],
    });
    history = appendTranscriptHistoryPage({
      history,
      index,
      page: makePage(middlePageEntries),
      tailEntries: [],
    });
    const tailEntries: AppServerThreadEntry[] = assistantEntries(40).map((e, i) => ({
      ...e,
      id: `tail-${i}`,
    }));

    const initialCombined = combineTranscriptEntries(history, index, tailEntries);
    const { result, rerender } = renderHook(
      (props: { entries: readonly AppServerThreadEntry[] }) =>
        useTranscriptWindow({
          entries: props.entries,
          onLoadOlder: vi.fn(),
          threadKey: "t-segmented",
        }),
      { initialProps: { entries: initialCombined } },
    );

    expect(result.current.visibleEntries[0]?.id).toBe("seg-prompt-0");
    expect(result.current.contiguousStartEntry?.id).toBe("tail-0");

    // Non-append update (fresh tail with a newer user prompt + mutated last row)
    // must keep seg-prompt-0 pinned and must not materialize the oldest page.
    oldestPageReads = 0;
    const updatedTail: AppServerThreadEntry[] = [
      ...tailEntries.slice(0, -1),
      { ...tailEntries.at(-1)!, id: "tail-39", text: "Updated tail" } as AppServerThreadEntry,
      { type: "message", id: "steer-prompt", role: "user", text: "New steer" },
    ];
    const updatedCombined = combineTranscriptEntries(history, index, updatedTail);
    rerender({ entries: updatedCombined });

    expect(result.current.visibleEntries[0]?.id).toBe("seg-prompt-0");
    expect(result.current.contiguousStartEntry?.id).toBe("tail-0");
    expect(oldestPageReads).toBe(0);

    // Expanding the window by one page stays inside the middle page and must
    // still avoid materializing the oldest page.
    await act(async () => {
      await result.current.loadOlder();
    });
    rerender({ entries: updatedCombined });
    expect(oldestPageReads).toBe(0);
  });

  it("preserves tail-revision metadata, pinned prompt, and sole-contiguous anchor across streaming tail revisions", () => {
    const prompt: MessageEntry = {
      id: "pinned-prompt",
      role: "user",
      text: "Run audit",
      type: "message",
    };
    const baseTail: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-sole",
      status: "in_progress",
      summary: ["Chunk 0"],
      content: [],
      turn: { id: "turn-1", status: "in_progress" },
    };
    const initial: AppServerThreadEntry[] = [prompt, baseTail];
    const { result, rerender } = renderHook(
      (props: { entries: readonly AppServerThreadEntry[]; limit?: number }) =>
        useTranscriptWindow({
          entries: props.entries,
          limit: props.limit,
          onLoadOlder: vi.fn(),
          threadKey: "t-tail-rev",
        }),
      { initialProps: { entries: initial, limit: 1 } },
    );

    const visibleBefore = result.current.visibleEntries;
    expect(visibleBefore.map((entry) => entry.id)).toEqual(["pinned-prompt", "rs-sole"]);
    expect(result.current.contiguousStartEntry).toBe(baseTail);

    const revisedTail: AppServerThreadEntry = {
      ...baseTail,
      summary: ["Chunk 0 delta-1"],
    };
    const revised = recordTranscriptPrefix(initial, [prompt, revisedTail], 1);
    rerender({ entries: revised, limit: 1 });

    const visibleAfter = result.current.visibleEntries;
    expect(isTranscriptTailRevision(visibleBefore, visibleAfter)).toBe(true);
    expect(visibleAfter[0]).toBe(prompt);
    expect(visibleAfter[1]).toBe(revisedTail);
    expect(result.current.contiguousStartEntry).toBe(revisedTail);

    // Subsequent append after tail revisions still produces a recorded append.
    const nextEntry: AppServerThreadEntry = {
      type: "message",
      id: "reply-1",
      role: "assistant",
      phase: "final",
      text: "Done",
      turn: { id: "turn-1", status: "completed" },
    };
    const appended = recordTranscriptAppend(revised, [...revised, nextEntry]);
    rerender({ entries: appended, limit: 1 });

    expect(isTranscriptAppend(visibleAfter, result.current.visibleEntries)).toBe(true);
    expect(result.current.visibleEntries.map((entry) => entry.id)).toEqual([
      "pinned-prompt",
      "rs-sole",
      "reply-1",
    ]);
  });
});
