import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announceExplicitMarkRead } from "../../../lib/explicit-mark-read-signal";
import { TranscriptList } from "../TranscriptList";
import { useUnreadVisitWatermark } from "../useUnreadVisitWatermark";

const original = HTMLElement.prototype.getBoundingClientRect;

beforeEach(() => {
  // jsdom has no layout. Give the transcript list a wide pane so the outline
  // renders; every other box keeps jsdom's zero rect.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("transcript-list")
      ? DOMRect.fromRect({ x: 0, y: 0, width: 1200, height: 800 })
      : original.call(this);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function conversation(turns: number): AppServerThreadEntry[] {
  return Array.from({ length: turns }, (_, turn): AppServerThreadEntry[] => [
    { type: "message", role: "user", id: `prompt-${turn}`, text: `Prompt ${turn}`, createdAt: turn * 10, turn: { id: `turn-${turn}` } },
    { type: "message", role: "assistant", id: `reply-${turn}`, text: `Reply ${turn}`, phase: "final", createdAt: turn * 10 + 5, turn: { id: `turn-${turn}` } },
  ]).flat();
}

function list(entries: AppServerThreadEntry[], props: Partial<Parameters<typeof TranscriptList>[0]> = {}) {
  return <TranscriptList threadId="codex:thread" entries={entries} loading={false} loadingMore={false} onLoadOlder={vi.fn()} {...props} />;
}

it("lists one outline row per prompt and shows the running and failed turns", () => {
  const view = render(list(conversation(4), {
    activeTurnId: "turn-3",
    turnFailures: [{ id: "f", turnId: "turn-1", error: "closed", occurredAt: 15 }],
  }));
  const rail = view.getByRole("button", { name: /Turn outline, 4 turns/ });
  act(() => rail.focus());
  fireEvent.keyDown(rail, { key: "ArrowDown" });
  const items = view.container.querySelectorAll(".turn-outline__item");
  expect([...items].map(item => item.querySelector(".turn-outline__text")?.textContent)).toEqual([
    "Prompt 0", "Prompt 1", "Prompt 2", "Prompt 3",
  ]);
  expect(items[1]!.querySelector(".turn-outline__meta")?.textContent).toBe("Failed");
  expect(items[3]!.querySelector(".turn-outline__meta")?.textContent).toBe("Running");
  expect(view.container.querySelectorAll(".turn-outline__tick")).toHaveLength(4);
});

it("hides the outline in a narrow pane and with a single prompt", () => {
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("transcript-list")
      ? DOMRect.fromRect({ x: 0, y: 0, width: 650, height: 800 })
      : original.call(this);
  });
  const narrow = render(list(conversation(4)));
  expect(narrow.container.querySelector(".turn-outline")).toBeNull();
  cleanup();
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("transcript-list")
      ? DOMRect.fromRect({ x: 0, y: 0, width: 1200, height: 800 })
      : original.call(this);
  });
  const single = render(list(conversation(1)));
  expect(single.container.querySelector(".turn-outline")).toBeNull();
});

it("jumps to a prompt the windowed transcript has not mounted or measured", () => {
  const entries = conversation(150);
  const view = render(list(entries));
  expect(view.container.querySelector("[data-windowed]")).not.toBeNull();
  expect(view.container.querySelector('[data-entry-id="prompt-0"]')).toBeNull();
  const rail = view.getByRole("button", { name: /Turn outline, 150 turns/ });
  act(() => rail.focus());
  fireEvent.keyDown(rail, { key: "ArrowDown" });
  const first = view.container.querySelector<HTMLButtonElement>(".turn-outline__item")!;
  act(() => fireEvent.click(first));
  expect(view.container.querySelector('[data-entry-id="prompt-0"]')).not.toBeNull();
  expect(first.getAttribute("aria-current")).toBe("true");
});

it("closes the outline when the pointer leaves after a mouse click", () => {
  vi.useFakeTimers();
  try {
    const view = render(list(conversation(3)));
    const nav = view.container.querySelector<HTMLElement>(".turn-outline")!;
    const rail = view.container.querySelector<HTMLButtonElement>(".turn-outline__rail")!;
    const panel = () => view.container.querySelector(".turn-outline__panel")!;
    fireEvent.pointerEnter(nav, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(300); });
    expect(panel().hasAttribute("hidden")).toBe(false);
    // Chromium focuses a clicked button; that focus is not the keyboard's.
    act(() => rail.focus());
    fireEvent.click(rail, { detail: 1, clientY: 0 });
    fireEvent.pointerLeave(nav, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(600); });
    expect(panel().hasAttribute("hidden")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("drops a jump's landing check once the reader scrolls or jumps again", () => {
  const view = render(list(conversation(3)));
  const scroller = view.container.querySelector<HTMLElement>(".transcript-list__items")!;
  const writes: number[] = [];
  let top = 0;
  Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = value; writes.push(value); } });
  const rail = view.container.querySelector<HTMLButtonElement>(".turn-outline__rail")!;
  const item = (index: number) => view.container.querySelectorAll<HTMLButtonElement>(".turn-outline__item")[index]!;
  act(() => rail.focus());
  fireEvent.keyDown(rail, { key: "ArrowDown" });

  // Uncorrected, the settle pass moves the pane once the scroll ends.
  act(() => fireEvent.click(item(0)));
  const afterJump = writes.length;
  fireEvent(scroller, new Event("scrollend"));
  expect(writes.length).toBeGreaterThan(afterJump);

  // The reader's wheel cancels the pending check.
  act(() => fireEvent.click(item(1)));
  const afterSecondJump = writes.length;
  fireEvent.wheel(scroller, { deltaY: 40 });
  fireEvent(scroller, new Event("scrollend"));
  expect(writes.length).toBe(afterSecondJump);

  // So does a newer jump: only its own check runs.
  act(() => fireEvent.click(item(0)));
  act(() => fireEvent.click(item(2)));
  const beforeSettle = writes.length;
  fireEvent(scroller, new Event("scrollend"));
  expect(writes.length).toBe(beforeSettle + 1);
});

it("draws the New line above the first row after the watermark and keeps it as rows arrive", () => {
  const entries = conversation(5);
  const view = render(list(entries, { unreadWatermark: 25 }));
  const divider = () => view.container.querySelector(".transcript-new-divider");
  const owner = () => divider()?.closest(".transcript-list__item")?.getAttribute("data-entry-id");
  expect(owner()).toBe("prompt-3");
  expect(divider()?.getAttribute("role")).toBe("separator");
  // The label is CSS content: find and copy never see it.
  expect(divider()?.textContent).toBe("");

  view.rerender(list([...entries, ...conversation(7).slice(10)], { unreadWatermark: 25 }));
  expect(owner()).toBe("prompt-3");
  expect(view.container.querySelectorAll(".transcript-new-divider")).toHaveLength(1);

  view.rerender(list(entries, { unreadWatermark: undefined }));
  expect(divider()).toBeNull();
});

it("draws no New line when every loaded row is new", () => {
  const view = render(list(conversation(5), { unreadWatermark: -1 }));
  expect(view.container.querySelector(".transcript-new-divider")).toBeNull();
});

it("keeps the visit's watermark through mark-seen and drops it on an explicit Mark Read", () => {
  const unread: ThreadInboxState = { inInbox: true, reason: "updated-since-seen", lastSeenUpdatedAt: 25 };
  const read: ThreadInboxState = { inInbox: false, lastSeenUpdatedAt: 50 };
  const hook = renderHook(({ threadKey, inbox }) => useUnreadVisitWatermark(threadKey, inbox), {
    initialProps: { threadKey: "codex:a" as string | undefined, inbox: unread as ThreadInboxState | undefined },
  });
  expect(hook.result.current).toBe(25);
  hook.rerender({ threadKey: "codex:a", inbox: read });
  expect(hook.result.current).toBe(25);
  act(() => announceExplicitMarkRead(["codex:other"]));
  expect(hook.result.current).toBe(25);
  act(() => announceExplicitMarkRead(["codex:a"]));
  expect(hook.result.current).toBeUndefined();
  hook.rerender({ threadKey: "codex:b", inbox: unread });
  expect(hook.result.current).toBe(25);
  hook.rerender({ threadKey: "codex:a", inbox: read });
  expect(hook.result.current).toBeUndefined();
});
