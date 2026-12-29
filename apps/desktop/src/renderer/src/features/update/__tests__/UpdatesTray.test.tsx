import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUpdatesStore, type UpdateItem, type UpdateItemKey, type UpdatesStore } from "../updates-store";
import { UpdatesButton } from "../UpdatesButton";
import { UpdatesAnnouncer, UpdatesTray } from "../UpdatesTray";
import { usePublishedUpdate, UPDATE_SUCCESS_VISIBLE_MS } from "../usePublishedUpdate";
import { failedItem, offerItem, runningItem, succeededItem } from "./update-item-fixture";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function seeded(...items: UpdateItem[]): UpdatesStore {
  const store = createUpdatesStore();
  for (const item of items) store.set(item.key, item);
  return store;
}

const tray = () => screen.getByTestId("updates-tray");
const rowNames = () => screen.queryAllByRole("listitem").map((row) => row.getAttribute("data-update-item"));
const dismissButton = (product: string) => screen.getByRole("button", { name: `Dismiss ${product} update` });

/** The sidebar around the tray, with the thread row focus falls back to. */
function renderTray(store: UpdatesStore) {
  render(
    <>
      <button className="thread-row__open" type="button">First thread</button>
      <button className="thread-row__open" type="button" aria-current="true">Open thread</button>
      <UpdatesTray store={store} />
    </>,
  );
}

describe("UpdatesTray", () => {
  it("is absent with nothing to say, and one item is one row without a summary", () => {
    const store = createUpdatesStore();
    renderTray(store);
    expect(screen.queryByTestId("updates-tray")).toBeNull();
    act(() => store.set("codex", offerItem("codex").item));
    expect(rowNames()).toEqual(["codex"]);
    expect(within(tray()).queryByRole("button", { expanded: false })).toBeNull();
    expect(screen.getByRole("button", { name: "Update Codex to 2.0.0" })).toHaveClass("is-accent");
  });

  it("collapses two offers behind one summary, whose rows come before it", () => {
    renderTray(seeded(offerItem("grok").item, offerItem("codex").item));
    const toggle = within(tray()).getByRole("button", { expanded: false });
    expect(toggle).toHaveAccessibleName("2 updates Codex, Grok Build");
    expect(rowNames()).toEqual([]);
    fireEvent.click(toggle);
    expect(rowNames()).toEqual(["codex", "grok"]);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(list.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // One accent button per tray.
    expect(tray().querySelectorAll(".is-accent")).toHaveLength(1);
  });

  it("runs every Update from Update all, and leaves the restart alone", () => {
    const app = offerItem("pwragent");
    const codex = offerItem("codex");
    const grok = offerItem("grok");
    renderTray(seeded(app.item, codex.item, grok.item));
    fireEvent.click(screen.getByRole("button", { name: "Update all: Codex and Grok Build" }));
    expect(codex.run).toHaveBeenCalledOnce();
    expect(grok.run).toHaveBeenCalledOnce();
    expect(app.run).not.toHaveBeenCalled();
  });

  // Rule 5: whatever the state, the last control is the way out or nothing.
  it.each([
    ["offer", offerItem("codex").item, "Dismiss Codex update"],
    ["offer with nothing to press", offerItem("codex", { action: undefined }).item, "Dismiss Codex update"],
    ["failure", failedItem("codex"), "Dismiss Codex update"],
    ["success", succeededItem("codex"), "Dismiss Codex update"],
  ])("ends an %s with Dismiss", (_state, item, name) => {
    renderTray(seeded(item));
    expect(within(tray()).getAllByRole("button").at(-1)).toHaveAccessibleName(name);
  });

  it("ends a run with nothing, and holds the room its result needs", () => {
    renderTray(seeded(runningItem("codex", 40)));
    expect(within(tray()).queryByRole("button")).toBeNull();
    expect(tray().querySelector(".update-row__action--reserved")).not.toBeNull();
  });

  it("holds rows still under the pointer, with a gone offer's button off", () => {
    const codex = offerItem("codex");
    const store = seeded(codex.item, offerItem("grok").item);
    renderTray(store);
    fireEvent.click(within(tray()).getByRole("button", { expanded: false }));
    fireEvent.pointerEnter(tray());
    act(() => {
      store.set("codex", undefined);
      store.set("antigravity", offerItem("antigravity").item);
    });
    expect(rowNames()).toEqual(["codex", "grok"]);
    const update = screen.getByRole("button", { name: "Update Codex to 2.0.0" });
    expect(update).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(update);
    expect(codex.run).not.toHaveBeenCalled();
    fireEvent.pointerLeave(tray());
    expect(rowNames()).toEqual(["grok", "antigravity"]);
  });

  it("does not stay frozen on the focus a mouse click leaves behind", async () => {
    const user = userEvent.setup();
    const store = seeded(offerItem("codex").item);
    renderTray(store);
    const button = screen.getByRole("button", { name: "Update Codex to 2.0.0" });
    // jsdom has no pointer modality, so say what a browser says after a click.
    const matches = button.matches.bind(button);
    vi.spyOn(button, "matches").mockImplementation((selector) => selector !== ":focus-visible" && matches(selector));
    await user.click(button);
    await user.unhover(tray());
    expect(button).toHaveFocus();
    expect(store.inUse()).toBe(false);
  });
});

describe("Keyboard focus in the tray", () => {
  /** A producer that starts and finishes a run like the real ones. */
  function Producer(props: { store: UpdatesStore; itemKey: UpdateItemKey; result: Promise<void> }) {
    const [state, setState] = useState<"offer" | "running" | "failed">("offer");
    const [item] = useState(() => ({
      offer: offerItem(props.itemKey, {
        action: {
          kind: "update",
          label: "Update",
          name: `Update ${props.itemKey}`,
          run: () => {
            // The click answers in a later commit, as a request does.
            queueMicrotask(() => act(() => setState("running")));
            void props.result.then(() => act(() => setState("failed")));
          },
        },
      }).item,
      running: runningItem(props.itemKey),
      failed: failedItem(props.itemKey),
    }));
    usePublishedUpdate(props.store, props.itemKey, item[state]);
    return null;
  }

  it("moves to the row while its button is a run, then Tab reaches Try again", async () => {
    const user = userEvent.setup();
    const store = createUpdatesStore();
    const result = Promise.withResolvers<void>();
    render(<><Producer store={store} itemKey="codex" result={result.promise} /><UpdatesTray store={store} /></>);
    act(() => screen.getByRole("button", { name: "Update codex" }).focus());
    await user.keyboard("{Enter}");
    expect(screen.getByRole("listitem", { name: "Codex update" })).toHaveFocus();
    await act(async () => result.resolve());
    expect(screen.getByRole("listitem", { name: "Codex update" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Try again to update Codex" })).toHaveFocus();
  });

  it("moves from Update all to the summary, and still lets the rows go", async () => {
    const user = userEvent.setup();
    const store = createUpdatesStore();
    const result = Promise.withResolvers<void>();
    render(
      <>
        <button type="button">Elsewhere</button>
        <Producer store={store} itemKey="codex" result={result.promise} />
        <Producer store={store} itemKey="grok" result={result.promise} />
        <UpdatesTray store={store} />
      </>,
    );
    act(() => screen.getByRole("button", { name: "Update all: Codex and Grok Build" }).focus());
    await user.keyboard("{Enter}");
    expect(rowNames()).toEqual(["codex", "grok"]);
    expect(within(tray()).getByRole("button", { expanded: true })).toHaveFocus();
    act(() => screen.getByRole("button", { name: "Elsewhere" }).focus());
    expect(store.inUse()).toBe(false);
  });

  // Settings can start the run, or main can take a Cancel away: no click here
  // asked for focus to move.
  it("keeps focus in the row when something else takes its button away", () => {
    const store = seeded(offerItem("codex").item, runningItem("grok"));
    renderTray(store);
    act(() => screen.getByRole("button", { name: "Update Codex to 2.0.0" }).focus());
    act(() => store.set("codex", runningItem("codex", 1)));
    expect(screen.getByRole("listitem", { name: "Codex update" })).toHaveFocus();
    expect(store.inUse()).toBe(true);
  });

  it("releases the rows when focus has gone elsewhere without a blur", () => {
    const store = seeded(offerItem("codex").item, runningItem("grok"));
    renderTray(store);
    const update = screen.getByRole("button", { name: "Update Codex to 2.0.0" });
    act(() => update.focus());
    // What React does while it commits: the event is never delivered.
    const swallow = (event: Event) => event.stopImmediatePropagation();
    document.addEventListener("focusout", swallow, true);
    window.addEventListener("focusout", swallow, true);
    act(() => screen.getByRole("button", { name: "Open thread" }).focus());
    document.removeEventListener("focusout", swallow, true);
    window.removeEventListener("focusout", swallow, true);
    expect(store.inUse()).toBe(true);
    act(() => store.set("antigravity", offerItem("antigravity").item));
    expect(store.inUse()).toBe(false);
    expect(rowNames()).toEqual(["codex", "grok", "antigravity"]);
    expect(screen.getByRole("button", { name: "Open thread" })).toHaveFocus();
  });

  it("moves to the Dismiss above after a Dismiss, else below, else the open thread", async () => {
    const user = userEvent.setup();
    renderTray(seeded(offerItem("codex").item, offerItem("grok").item, offerItem("antigravity").item));
    fireEvent.click(within(tray()).getByRole("button", { expanded: false }));
    act(() => dismissButton("Grok Build").focus());
    await user.keyboard("{Enter}");
    expect(dismissButton("Codex")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(dismissButton("Antigravity")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("updates-tray")).toBeNull();
    expect(screen.getByRole("button", { name: "Open thread" })).toHaveFocus();
  });

  it("does the same for Tomorrow, and never moves focus that was elsewhere", async () => {
    const user = userEvent.setup();
    const snooze = vi.fn();
    const store = seeded(
      offerItem("codex").item,
      offerItem("grok", { link: { kind: "snooze", label: "Tomorrow", name: "Tomorrow, remind me", run: snooze } }).item,
    );
    renderTray(store);
    fireEvent.click(within(tray()).getByRole("button", { expanded: false }));
    act(() => screen.getByRole("button", { name: "Tomorrow, remind me" }).focus());
    await user.keyboard("{Enter}");
    expect(snooze).toHaveBeenCalledOnce();
    expect(dismissButton("Codex")).toHaveFocus();
    const thread = screen.getByRole("button", { name: "First thread" });
    act(() => thread.focus());
    act(() => {
      store.set("antigravity", offerItem("antigravity").item);
      store.set("codex", undefined);
    });
    expect(thread).toHaveFocus();
  });
});

describe("a finished update", () => {
  function Success(props: { store: UpdatesStore }) {
    const [shown, setShown] = useState(true);
    const [item] = useState(() => succeededItem("codex", { dismiss: () => setShown(false) }));
    usePublishedUpdate(props.store, "codex", shown ? item : undefined);
    return null;
  }

  it("leaves by itself, but not from under the pointer", () => {
    vi.useFakeTimers();
    const store = createUpdatesStore();
    render(<><Success store={store} /><UpdatesTray store={store} /></>);
    fireEvent.pointerEnter(tray());
    act(() => vi.advanceTimersByTime(UPDATE_SUCCESS_VISIBLE_MS));
    expect(rowNames()).toEqual(["codex"]);
    fireEvent.pointerLeave(tray());
    expect(screen.queryByTestId("updates-tray")).toBeNull();
  });
});

describe("UpdatesButton", () => {
  it("shows only with something to update, and lists every row without a summary", async () => {
    const user = userEvent.setup();
    const store = createUpdatesStore();
    render(<UpdatesButton store={store} />);
    expect(screen.queryByTestId("updates-button")).toBeNull();
    act(() => {
      store.set("codex", offerItem("codex").item);
      store.set("grok", offerItem("grok").item);
    });
    const trigger = screen.getByRole("button", { name: "Updates, 2 available" });
    await user.click(trigger);
    const popover = screen.getByRole("dialog", { name: "Updates" });
    expect(within(popover).getAllByRole("listitem")).toHaveLength(2);
    expect(within(popover).getByRole("button", { name: "Update all: Codex and Grok Build" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("names a run or a failure, and closes with the last row", async () => {
    const user = userEvent.setup();
    const store = seeded(failedItem("codex"));
    render(<><button className="thread-row__open" type="button">Thread</button><UpdatesButton store={store} /></>);
    await user.click(screen.getByRole("button", { name: "Updates, 1 listed, Codex update failed" }));
    await user.click(dismissButton("Codex"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("updates-button")).toBeNull();
    expect(document.body).not.toHaveFocus();
  });

  it("names a success by its count alone, and marks a failure on the badge", () => {
    const store = seeded(succeededItem("codex"), offerItem("grok").item);
    render(<UpdatesButton store={store} />);
    const button = screen.getByRole("button", { name: "Updates, 2 listed" });
    expect(button.querySelector(".is-error")).toBeNull();
    act(() => store.set("codex", failedItem("codex")));
    expect(screen.getByRole("button", { name: "Updates, 2 listed, Codex update failed" }).querySelector(".is-error"))
      .toHaveTextContent("2");
  });

  it("stays closed for the next offer after its last row was dismissed", async () => {
    const user = userEvent.setup();
    const store = seeded(offerItem("codex").item);
    render(<UpdatesButton store={store} />);
    await user.click(screen.getByTestId("updates-button"));
    act(() => dismissButton("Codex").focus());
    await user.keyboard("{Enter}");
    act(() => store.set("grok", offerItem("grok").item));
    expect(screen.getByTestId("updates-button")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // Thread search with the sidebar hidden: no thread row or composer to go to.
  it("rests focus on the main region when the last dismissal leaves nothing else", async () => {
    const user = userEvent.setup();
    render(
      <>
        <aside hidden><button className="thread-row__open" type="button" disabled>Hidden thread</button></aside>
        <main className="app-main" tabIndex={-1}><UpdatesButton store={seeded(offerItem("codex").item)} /></main>
      </>,
    );
    await user.click(screen.getByTestId("updates-button"));
    act(() => dismissButton("Codex").focus());
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("updates-button")).toBeNull();
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("moves focus from Update all to the open list", async () => {
    const user = userEvent.setup();
    const store = createUpdatesStore();
    for (const key of ["codex", "grok"] as const) {
      const { item } = offerItem(key);
      store.set(key, { ...item, action: { ...item.action!, run: () => store.set(key, runningItem(key)) } });
    }
    render(<UpdatesButton store={store} />);
    await user.click(screen.getByTestId("updates-button"));
    act(() => screen.getByRole("button", { name: "Update all: Codex and Grok Build" }).focus());
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Updates" })).toHaveFocus();
  });

  it("keeps a run through a move between the sidebar and the masthead", () => {
    const store = seeded(runningItem("codex", 40), offerItem("grok").item);
    const view = render(<UpdatesTray store={store} />);
    expect(rowNames()).toEqual(["codex", "grok"]);
    fireEvent.pointerEnter(tray());
    view.rerender(<UpdatesButton store={store} />);
    // The hidden tray gets no leave event, and must not stay held.
    expect(store.inUse()).toBe(false);
    expect(screen.getByRole("button", { name: "Updates, 2 listed, Updating Codex · 40%" })).toBeInTheDocument();
  });
});

describe("UpdatesAnnouncer", () => {
  it("says each arrival and result once, without a tray on screen", () => {
    const store = createUpdatesStore();
    const { container } = render(<UpdatesAnnouncer store={store} />);
    const region = container.querySelector<HTMLElement>("[aria-live='polite']")!;
    act(() => {
      store.set("codex", offerItem("codex").item);
      store.set("codex", runningItem("codex", 10));
      store.set("codex", runningItem("codex", 60));
      store.set("codex", failedItem("codex"));
    });
    expect(within(region).getAllByText(/./u).map((line) => line.textContent))
      .toEqual(["Codex 2.0.0 is available", "Codex update failed"]);
  });
});
