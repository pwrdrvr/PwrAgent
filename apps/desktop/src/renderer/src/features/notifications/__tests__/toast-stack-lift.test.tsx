import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUpdatesStore } from "../../update/updates-store";
import { offerItem } from "../../update/__tests__/update-item-fixture";
import { useToastStackLift } from "../useToastStackLift";

describe("useToastStackLift", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function mount() {
    const store = createUpdatesStore();
    const trayElement = document.createElement("div");
    const size = { stack: 0, trayTop: 700, trayHeight: 46 };
    trayElement.getBoundingClientRect = () =>
      ({ top: size.trayTop, height: size.trayHeight }) as DOMRect;
    store.trayRef.current = trayElement;
    function Stack(props: { covered: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useToastStackLift(ref, store, props.covered);
      return (
        <div
          data-testid="stack"
          ref={(element) => {
            ref.current = element;
            if (element) element.getBoundingClientRect = () => ({ height: size.stack }) as DOMRect;
          }}
        />
      );
    }
    const view = render(<Stack covered={false} />);
    const lift = () => view.getByTestId("stack").style.getPropertyValue("--app-toast-stack-lift");
    const settle = () => act(() => vi.advanceTimersByTime(50));
    return { store, size, lift, settle, cover: (covered: boolean) => view.rerender(<Stack covered={covered} />) };
  }

  it("follows the tray while the stack is empty", () => {
    const { store, size, lift, settle } = mount();
    expect(lift()).toBe(`${window.innerHeight - 700 + 8}px`);
    size.trayTop = 500;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe(`${window.innerHeight - 500 + 8}px`);
  });

  it("never moves a card for an update nobody is touching, and catches up after it", () => {
    const { store, size, lift, settle } = mount();
    const before = lift();
    size.stack = 208;
    size.trayTop = 500;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe(before);
    // The operator opens the tray: their own click may move the card.
    act(() => store.hold(true));
    settle();
    expect(lift()).toBe(`${window.innerHeight - 500 + 8}px`);
    act(() => store.hold(false));
    size.trayTop = 700;
    act(() => store.set("grok", offerItem("grok").item));
    settle();
    expect(lift()).toBe(`${window.innerHeight - 500 + 8}px`);
    size.stack = 0;
    act(() => store.set("grok", offerItem("grok").item));
    settle();
    expect(lift()).toBe(before);
  });

  // Caught by a capture script: it clicked the summary and moved away at once,
  // and the tray opened underneath the approval. A tap does the same.
  it("lifts a card for a tap, whose hover ends before its click", () => {
    const { store, size, lift, settle } = mount();
    act(() => {
      store.set("codex", offerItem("codex").item);
      store.set("grok", offerItem("grok").item);
    });
    settle();
    size.stack = 208;
    act(() => store.hold(true));
    act(() => store.hold(false));
    settle();
    size.trayTop = 500;
    act(() => store.toggle());
    settle();
    expect(lift()).toBe(`${window.innerHeight - 500 + 8}px`);
    // The tap is over: nobody asked for what follows.
    size.trayTop = 400;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe(`${window.innerHeight - 500 + 8}px`);
  });

  it("drops a card back when the operator opens the list elsewhere", () => {
    const { store, size, lift, settle } = mount();
    size.stack = 208;
    size.trayHeight = 0;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).not.toBe("0px");
    act(() => store.opened());
    settle();
    expect(lift()).toBe("0px");
  });

  // An approval that arrived over Settings would otherwise cover the tray.
  it("makes room for the tray when the operator closes Settings, or shows the sidebar", () => {
    const { store, size, lift, settle, cover } = mount();
    cover(true);
    size.stack = 208;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe("0px");
    cover(false);
    expect(lift()).toBe(`${window.innerHeight - 700 + 8}px`);

    size.stack = 0;
    size.trayHeight = 0;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe("0px");
    size.stack = 208;
    size.trayHeight = 46;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe(`${window.innerHeight - 700 + 8}px`);
  });

  it("has nothing to clear while Settings covers the sidebar, or the sidebar is hidden", () => {
    const { store, size, lift, settle, cover } = mount();
    cover(true);
    expect(lift()).toBe("0px");
    cover(false);
    expect(lift()).not.toBe("0px");
    size.trayHeight = 0;
    act(() => store.set("codex", offerItem("codex").item));
    settle();
    expect(lift()).toBe("0px");
  });
});
