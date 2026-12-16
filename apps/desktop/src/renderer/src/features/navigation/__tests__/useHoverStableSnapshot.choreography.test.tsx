import { act, renderHook } from "@testing-library/react";
import type { FocusEvent, PointerEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIST_CHOREOGRAPHY_TIMING as timing } from "../list-choreography";
import { useHoverStableSnapshot, type HoverStableChoreography } from "../useHoverStableSnapshot";

// A list is its keys in order; everything about a row is structure here.
type List = readonly string[];

function choreographyFor(sticky: string[], depart: (keys: string[]) => void): HoverStableChoreography<List> {
  return {
    sameStructure: (a, b) => a.join() === b.join(),
    leavingKeys: (shown, latest) => shown.filter((key) => !latest.includes(key)),
    withSticky: (shown, latest, keys) => {
      const next = [...latest];
      shown.forEach((key, index) => {
        if (keys.has(key) && !next.includes(key)) next.splice(Math.min(index, next.length), 0, key);
      });
      return next;
    },
    stickyKeys: new Set(sticky),
    timing,
    depart,
    now: () => Date.now(),
  };
}

function renderList(initial: List, options: { sticky?: string[] } = {}) {
  const depart = vi.fn<(keys: string[]) => void>();
  let choreography = choreographyFor(options.sticky ?? [], depart);
  let current = initial;
  const view = renderHook((props: { value: List; choreography: HoverStableChoreography<List> }) => useHoverStableSnapshot({
    scope: "attention",
    value: props.value,
    choreography: props.choreography,
  }), { initialProps: { value: initial, choreography } });
  const row = document.createElement("div");
  row.setAttribute("data-hover-stable-row", "thread");
  return {
    view,
    depart,
    update: (value: List) => {
      current = value;
      view.rerender({ value, choreography });
    },
    select: (sticky: string[]) => {
      choreography = choreographyFor(sticky, depart);
      view.rerender({ value: current, choreography });
    },
    enter: () => act(() => {
      view.result.current.onPointerOver({ pointerType: "mouse", target: row } as unknown as PointerEvent<HTMLDivElement>);
    }),
    leave: () => act(() => {
      view.result.current.onPointerLeave({} as PointerEvent<HTMLDivElement>);
    }),
    advance: (ms: number) => act(() => {
      vi.advanceTimersByTime(ms);
    }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useHoverStableSnapshot choreography", () => {
  it("holds a leaving row under the pointer and ships it after the pointer leaves", () => {
    const list = renderList(["a", "b", "c"]);
    list.enter();
    list.update(["a", "c"]);
    list.advance(10_000);
    // Held: nothing leaves, but the row is marked.
    expect(list.view.result.current.value).toEqual(["a", "b", "c"]);
    expect(list.view.result.current.leavingKeys).toEqual(["b"]);
    expect(list.depart).not.toHaveBeenCalled();

    list.leave();
    // A short grace after the release; the mark has already shown for its beat.
    list.advance(timing.graceMs - 1);
    expect(list.depart).not.toHaveBeenCalled();
    list.advance(1);
    expect(list.depart).toHaveBeenCalledWith(["b"]);
    // The slot holds until the envelope has lifted the row out of it.
    expect(list.view.result.current.value).toEqual(["a", "b", "c"]);
    list.advance(timing.liftMs);
    expect(list.view.result.current.value).toEqual(["a", "c"]);
    expect(list.view.result.current.leavingKeys).toEqual([]);
  });

  it("shows a leaving mark for a beat before shipping a row that left while the list was free", () => {
    const list = renderList(["a", "b"]);
    list.update(["a"]);
    expect(list.view.result.current.leavingKeys).toEqual(["b"]);
    list.advance(timing.beatMs - 1);
    expect(list.depart).not.toHaveBeenCalled();
    list.advance(1);
    expect(list.depart).toHaveBeenCalledWith(["b"]);
  });

  it("paces a burst of re-sorts to one commit per window", () => {
    const list = renderList(["a", "b", "c"]);
    const shown: string[] = [];
    const orders = [["c", "b", "a"], ["b", "a", "c"], ["a", "c", "b"], ["c", "a", "b"]];
    // Thirty updates a second for three seconds.
    for (let tick = 0; tick < 90; tick += 1) {
      list.update(orders[tick % orders.length]!);
      list.advance(33);
      const value = list.view.result.current.value.join();
      if (shown.at(-1) !== value) shown.push(value);
    }
    // One commit at once (nothing was committed before), then at most one per
    // pace window: never thirty a second.
    expect(shown.length).toBeLessThanOrEqual(1 + Math.ceil((90 * 33) / timing.paceMs));
  });

  it("never ships the open thread, and ships it once another thread is open", () => {
    const list = renderList(["a", "b"], { sticky: ["b"] });
    list.update(["a"]);
    list.advance(10_000);
    expect(list.depart).not.toHaveBeenCalled();
    expect(list.view.result.current.value).toEqual(["a", "b"]);
    expect(list.view.result.current.leavingKeys).toEqual(["b"]);

    list.select(["a"]);
    list.advance(timing.beatMs);
    expect(list.depart).toHaveBeenCalledWith(["b"]);
    list.advance(timing.liftMs);
    expect(list.view.result.current.value).toEqual(["a"]);
  });

  it("finishes a departure in flight when the pointer comes back onto the list", () => {
    const list = renderList(["a", "b"]);
    list.update(["a"]);
    list.advance(timing.beatMs);
    expect(list.depart).toHaveBeenCalledWith(["b"]);
    // The row is already hidden; holding now would leave its slot blank.
    list.enter();
    list.advance(timing.liftMs);
    expect(list.view.result.current.value).toEqual(["a"]);
  });

  it("ends a keyboard focus hold once the focused row leaves the document without a blur", () => {
    const list = renderList(["a", "b"]);
    const container = document.createElement("div");
    const row = document.createElement("button");
    row.setAttribute("data-hover-stable-row", "thread");
    // jsdom does not track keyboard modality: report the focus as keyboard focus.
    Object.defineProperty(row, "matches", {
      value: (selector: string) => selector === ":focus-visible" || Element.prototype.matches.call(row, selector),
    });
    container.append(row);
    document.body.append(container);
    row.focus();
    act(() => {
      list.view.result.current.onFocusCapture({ target: row, currentTarget: container } as unknown as FocusEvent<HTMLDivElement>);
    });
    list.update(["a"]);
    list.advance(10_000);
    expect(list.depart).not.toHaveBeenCalled();

    // A command removed the focused row: no blur fires.
    row.remove();
    list.update(["a"]);
    list.advance(timing.beatMs);
    expect(list.depart).toHaveBeenCalledWith(["b"]);
    container.remove();
  });

  it("shows rows hidden for a departure again when the list changes scope", () => {
    const depart = vi.fn<(keys: string[]) => void>();
    const settle = vi.fn();
    const choreography = { ...choreographyFor([], depart), settle };
    const view = renderHook((props: { scope: string; value: List }) => useHoverStableSnapshot({
      scope: props.scope,
      value: props.value,
      choreography,
    }), { initialProps: { scope: "inbox", value: ["a", "b"] as List } });
    view.rerender({ scope: "inbox", value: ["a"] });
    act(() => {
      vi.advanceTimersByTime(timing.beatMs);
    });
    expect(depart).toHaveBeenCalledWith(["b"]);
    settle.mockClear();
    // Another lens mid-flight: its rows may reuse the hidden slots.
    view.rerender({ scope: "attention", value: ["a", "b"] });
    expect(settle).toHaveBeenCalled();
  });

  it("shows the latest list at once when a caller releases it on purpose", () => {
    const list = renderList(["a", "b"]);
    list.enter();
    list.update(["b"]);
    act(() => {
      list.view.result.current.release();
    });
    expect(list.view.result.current.value).toEqual(["b"]);
    expect(list.depart).not.toHaveBeenCalled();
  });
});
