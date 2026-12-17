import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import type { NavigationThreadSummary, ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announceDirectoriesMarkedRead, announceExplicitMarkRead } from "../../../lib/explicit-mark-read-signal";
import { TranscriptList } from "../TranscriptList";
import { useUnreadVisitWatermark } from "../useUnreadVisitWatermark";

const original = HTMLElement.prototype.getBoundingClientRect;

function paneWidth(width: number) {
  // jsdom has no layout. Give the transcript list a pane so the outline
  // renders; every other box keeps jsdom's zero rect.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("transcript-list")
      ? DOMRect.fromRect({ x: 0, y: 0, width, height: 800 })
      : original.call(this);
  });
}

beforeEach(() => {
  paneWidth(1200);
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

it("keeps the rail in a narrower pane, insetting the rows, and shows nothing below 512px or with a single prompt", () => {
  vi.restoreAllMocks();
  paneWidth(650);
  const inset = render(list(conversation(4)));
  expect(inset.container.querySelector(".turn-outline")!.getAttribute("data-placement")).toBe("inset");
  const rail = inset.getByRole("button", { name: /Turn outline, 4 turns/ });
  expect(rail.classList.contains("turn-outline__rail")).toBe(true);
  expect(inset.container.querySelectorAll(".turn-outline__tick")).toHaveLength(4);
  cleanup();

  vi.restoreAllMocks();
  paneWidth(480);
  const narrow = render(list(conversation(4)));
  expect(narrow.container.querySelector(".turn-outline")).toBeNull();
  cleanup();

  vi.restoreAllMocks();
  paneWidth(1200);
  const single = render(list(conversation(1)));
  expect(single.container.querySelector(".turn-outline")).toBeNull();
});

it("previews the mark under the pointer in a short thread: prompt, answer and state", () => {
  const view = render(list(conversation(4), { turnFailures: [{ id: "f", turnId: "turn-1", error: "closed", occurredAt: 15 }] }));
  const rail = view.container.querySelector<HTMLButtonElement>(".turn-outline__rail")!;
  const marks = rail.querySelector<HTMLElement>(".turn-outline__marks")!;
  vi.spyOn(marks, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 0, y: 100, width: 14, height: 40 }));
  // The second of four marks: 10px of a 40px rail.
  fireEvent.pointerMove(rail, { clientY: 115, pointerType: "mouse" });
  const card = document.body.querySelector(".turn-outline__preview")!;
  expect(card.textContent).toContain("Turn 2 of 4");
  expect(card.textContent).toContain("Failed");
  expect(card.querySelector(".turn-outline__preview-prompt")?.textContent).toBe("Prompt 1");
  expect(card.querySelector(".turn-outline__preview-reply")?.textContent).toBe("Reply 1");
  expect(rail.querySelectorAll(".turn-outline__tick")[1]!.hasAttribute("data-hovered")).toBe(true);
  // Hovering a short thread opens no list.
  expect(view.container.querySelector(".turn-outline__panel")!.hasAttribute("hidden")).toBe(true);
});

it("filters a long thread's list by prompt and answer text", () => {
  const view = render(list(conversation(25)));
  const rail = view.getByRole("button", { name: /Turn outline, 25 turns/ });
  act(() => rail.focus());
  fireEvent.keyDown(rail, { key: "ArrowDown" });
  const filter = view.getByRole("searchbox", { name: "Filter prompts" });
  fireEvent.change(filter, { target: { value: "reply 7" } });
  // "Reply 7" and "Reply 17".
  expect(view.container.querySelectorAll(".turn-outline__item")).toHaveLength(2);
  expect(view.container.querySelector(".turn-outline__count")?.textContent).toBe("2 of 25");
  fireEvent.change(filter, { target: { value: "nothing like this" } });
  expect(view.queryByText("No prompts match")).not.toBeNull();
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
    // A long thread: hovering its rail opens the list.
    const view = render(list(conversation(25)));
    const nav = view.container.querySelector<HTMLElement>(".turn-outline")!;
    const rail = view.container.querySelector<HTMLButtonElement>(".turn-outline__rail")!;
    const panel = () => view.container.querySelector(".turn-outline__panel")!;
    fireEvent.pointerEnter(nav, { pointerType: "mouse" });
    act(() => { vi.advanceTimersByTime(300); });
    expect(panel().hasAttribute("hidden")).toBe(false);
    // Chromium focuses a clicked button; that focus is not the keyboard's.
    // jsdom does not model input modality for :focus-visible.
    const matches = rail.matches.bind(rail);
    vi.spyOn(rail, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? false : matches(selector),
    );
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

it("drops the visit's watermark when a project holding the thread is marked read, and only then", () => {
  const unread: ThreadInboxState = { inInbox: true, reason: "updated-since-seen", lastSeenUpdatedAt: 25 };
  const project = { id: "pwragent", kind: "local" as const, label: "PwrAgent", path: "/work/PwrAgent" };
  const other = { id: "other", kind: "local" as const, label: "Other", path: "/work/Other" };
  const projectKey = classifyDirectory(project).key;
  const hook = renderHook(({ threadKey, linked }) => useUnreadVisitWatermark(threadKey, unread, linked), {
    initialProps: { threadKey: "codex:a", linked: [other, project] as NavigationThreadSummary["linkedDirectories"] },
  });
  expect(hook.result.current).toBe(25);
  // A linked thread is not in the "unlinked" group, nor in another project.
  act(() => announceDirectoriesMarkedRead(["unlinked"]));
  expect(hook.result.current).toBe(25);
  act(() => announceDirectoriesMarkedRead([classifyDirectory({ ...project, id: "x", path: "/work/Elsewhere" }).key]));
  expect(hook.result.current).toBe(25);
  act(() => announceDirectoriesMarkedRead([projectKey]));
  expect(hook.result.current).toBeUndefined();

  // A thread with no project sits in the "unlinked" group.
  hook.rerender({ threadKey: "codex:b", linked: [] });
  expect(hook.result.current).toBe(25);
  act(() => announceDirectoriesMarkedRead([projectKey]));
  expect(hook.result.current).toBe(25);
  act(() => announceDirectoriesMarkedRead(["unlinked"]));
  expect(hook.result.current).toBeUndefined();
});

it("offers Jump to new while the New line is above the view, and drops it once used", () => {
  const entries = conversation(150);
  const view = render(list(entries, { unreadWatermark: 105 }));
  // The line sits above prompt-11, far above the windowed tail.
  expect(view.container.querySelector('[data-entry-id="prompt-11"]')).toBeNull();
  const pill = view.getByRole("button", { name: "Jump to new" });
  act(() => fireEvent.click(pill));
  expect(view.container.querySelector('[data-entry-id="prompt-11"]')).not.toBeNull();
  expect(view.queryByRole("button", { name: "Jump to new" })).toBeNull();
});

function turnKey(key: "ArrowUp" | "ArrowDown") {
  // CmdOrCtrl resolves per platform; an unknown one (this test window) takes either.
  const event = new KeyboardEvent("keydown", { key, code: key, ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event;
}

it("claims the previous/next turn keys in the open thread's transcript", () => {
  const thread = { id: "thread", source: "codex", title: "Thread", linkedDirectories: [], inbox: { inInbox: false } } as unknown as NavigationThreadSummary;
  render(list(conversation(150), { prContextThread: thread }));
  // jsdom has no layout, so where the jump lands is the step rule's own
  // property test (stepTurnIndex); here the keys reach a jump and are claimed.
  expect(turnKey("ArrowUp").defaultPrevented).toBe(true);
});

it("leaves the turn keys to the open thread: a transcript without one ignores them", () => {
  render(list(conversation(150)));
  expect(turnKey("ArrowUp").defaultPrevented).toBe(false);
  expect(turnKey("ArrowDown").defaultPrevented).toBe(false);
});
