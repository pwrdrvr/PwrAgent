// Settings as a sheet over the app, and the window's memory of where it was
// left. Settings unmounts on close, so a plain open used to land on General
// every time; these hold the reopen to the page, scroll and nav groups the
// operator left, and the sheet's ways out to the one unsaved-edits prompt.
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "../SettingsScreen";
import { SettingsSheet } from "../SettingsSheet";
import { createSettingsResumeMemory, type SettingsResumeMemory } from "../settings-resume";
import type { SettingsSection } from "../settings-nav";
import type { SettingsOpenRequest } from "../settings-search";
import type { DesktopSettingsState } from "../useDesktopSettings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";

const QUIT = "Confirm quit when threads or terminals are active";

function settingsState(): DesktopSettingsState {
  const snapshot = createSettingsSnapshot();
  return {
    clearSecret: vi.fn(async () => true), composerImplementation: snapshot.experimental.chatReplyComposer.value,
    loading: false, refresh: vi.fn(async () => undefined), replaceSecret: vi.fn(async () => true), saving: false,
    snapshot, writeConfig: vi.fn(async () => true), writeConfigWithSnapshot: vi.fn(async () => snapshot),
  };
}

function openSettings(resume: SettingsResumeMemory, initialSection?: SettingsSection) {
  return render(
    <SettingsScreen
      initialSection={initialSection}
      resume={resume}
      settings={settingsState()}
      onClose={() => undefined}
    />,
  );
}

const nav = () => document.querySelector<HTMLElement>(".settings-nav")!;
const content = () => document.querySelector<HTMLElement>(".settings-content")!;
const onFederation = () => screen.queryByLabelText("Instance name") !== null;
const onGeneral = () => screen.queryByRole("switch", { name: QUIT }) !== null;

function scrollContent(top: number) {
  content().scrollTop = top;
  fireEvent.scroll(content());
}

afterEach(cleanup);

describe("reopening Settings", () => {
  it("comes back to the page, scroll and nav groups it was left on", () => {
    const resume = createSettingsResumeMemory();
    const first = openSettings(resume);
    expect(onGeneral()).toBe(true);
    fireEvent.click(within(nav()).getByRole("button", { name: "Federation" }));
    fireEvent.click(within(nav()).getByRole("button", { name: "Expand Git" }));
    scrollContent(300);
    first.unmount();

    openSettings(resume);
    expect(onFederation()).toBe(true);
    expect(content().scrollTop).toBe(300);
    expect(within(nav()).getByRole("button", { name: "Collapse Git" })).toBeInTheDocument();
  });

  it("opens a named page at the top, and remembers that page next", () => {
    const resume = createSettingsResumeMemory();
    const first = openSettings(resume, "federation");
    scrollContent(300);
    first.unmount();

    const second = openSettings(resume, "general");
    expect(onGeneral()).toBe(true);
    expect(content().scrollTop).toBe(0);
    second.unmount();

    openSettings(resume);
    expect(onGeneral()).toBe(true);
  });

  it("does not carry a page's old scroll back after leaving it at the top", () => {
    // Federation scrolled, then General, then back to Federation: the pane is
    // at the top and nothing scrolled it. A pane already at the top fires no
    // scroll event, so only the route change can drop the old place.
    const resume = createSettingsResumeMemory();
    const first = openSettings(resume, "federation");
    scrollContent(300);
    fireEvent.click(within(nav()).getByRole("button", { name: "General" }));
    content().scrollTop = 0;
    fireEvent.click(within(nav()).getByRole("button", { name: "Federation" }));
    first.unmount();

    openSettings(resume);
    expect(onFederation()).toBe(true);
    expect(content().scrollTop).toBe(0);
  });

  it("does not carry an old scroll past a named open left at the top", () => {
    // A named open starts at the top. Closed without scrolling, no scroll
    // event replaces the place remembered from the visit before it.
    const resume = createSettingsResumeMemory();
    const first = openSettings(resume, "federation");
    scrollContent(300);
    first.unmount();
    openSettings(resume, "federation").unmount();

    openSettings(resume);
    expect(onFederation()).toBe(true);
    expect(content().scrollTop).toBe(0);
  });
});

describe("the Settings sheet", () => {
  function openSheet(openRequest?: SettingsOpenRequest) {
    const onClose = vi.fn();
    render(
      <SettingsSheet layerRef={createRef()} onClose={onClose}>
        <SettingsScreen
          initialSection="general"
          openRequest={openRequest}
          presentation="sheet"
          settings={settingsState()}
          onClose={onClose}
        />
      </SettingsSheet>,
    );
    return onClose;
  }

  it("is a modal dialog whose way out sits in the title bar", () => {
    openSheet();
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveFocus();
    // The way out moves from the nav's foot to the title bar.
    expect(within(nav()).queryByRole("button", { name: /Exit Settings/ })).not.toBeInTheDocument();
    expect(within(document.querySelector<HTMLElement>(".settings-titlebar")!)
      .getByRole("button", { name: "Exit Settings" })).toBeInTheDocument();
  });

  it("leaves the messaging status to the app's title bar behind it", async () => {
    // The status bar belongs to the window's chrome. Settings carries its own
    // only when it fills the window; over the app it would be a second copy.
    const getMessagingPlatformStatuses = vi.fn(async () => [
      { platform: "slack" as const, health: "enabled" as const, changedAt: 0 },
    ]);
    const desktopApi = { getMessagingPlatformStatuses } as unknown as Parameters<
      typeof SettingsScreen
    >[0]["desktopApi"];
    for (const presentation of ["layer", "sheet"] as const) {
      const view = render(
        <SettingsScreen
          desktopApi={desktopApi}
          initialSection="general"
          presentation={presentation}
          settings={settingsState()}
          onClose={() => undefined}
        />,
      );
      const titlebar = view.container.querySelector<HTMLElement>(".settings-titlebar")!;
      if (presentation === "sheet") {
        // The sheet never mounts the bar, so nothing reads the statuses.
        expect(titlebar.querySelector(".messaging-status-bar")).toBeNull();
        expect(getMessagingPlatformStatuses).not.toHaveBeenCalled();
      } else {
        await waitFor(() => {
          expect(titlebar.querySelector(".messaging-status-bar img")).not.toBeNull();
        });
        getMessagingPlatformStatuses.mockClear();
      }
      view.unmount();
    }
  });

  it("closes on Escape, the close button, and a press on the dimmed app", () => {
    const onClose = openSheet();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Settings" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Exit Settings" }));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.mouseDown(document.querySelector(".app-shell__settings-layer--sheet")!);
    expect(onClose).toHaveBeenCalledTimes(3);

    // A press inside the sheet is not a press on the dim.
    fireEvent.mouseDown(content());
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("closes from the dim only on a primary press, without focusing the dim", () => {
    const onClose = openSheet();
    const dim = document.querySelector<HTMLElement>(".app-shell__settings-layer--sheet")!;
    fireEvent.mouseDown(dim, { button: 2 });
    fireEvent.mouseDown(dim, { button: 1 });
    expect(onClose).not.toHaveBeenCalled();

    // Focusing the dim would leave focus outside the dialog, where no layer
    // takes Escape if the unsaved-edits prompt keeps Settings open.
    const press = createEvent.mouseDown(dim, { button: 0 });
    fireEvent(dim, press);
    expect(press.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lets a filled search field take Escape before the sheet does", () => {
    const onClose = openSheet();
    const search = screen.getByRole("combobox", { name: "Search settings" });
    fireEvent.change(search, { target: { value: "theme" } });
    search.focus();
    const escape = createEvent.keyDown(search, { key: "Escape" });
    fireEvent(search, escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(search).toHaveValue("");
    expect(onClose).not.toHaveBeenCalled();

    // Empty, the next Escape leaves Settings.
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves focus where Settings put it on open", () => {
    // The pane's open effects run before the sheet's: ⌘K's "search settings"
    // focuses the field, and the sheet must not take focus back.
    openSheet({ id: 1, query: "theme" });
    const search = screen.getByRole("combobox", { name: "Search settings" });
    expect(search).toHaveValue("theme");
    expect(search).toHaveFocus();
  });

  it("focuses search on / inside its own sheet", () => {
    openSheet();
    const close = screen.getByRole("button", { name: "Exit Settings" });
    // Focus shows the button's tooltip, a state update.
    act(() => close.focus());
    fireEvent.keyDown(close, { key: "/" });
    expect(screen.getByRole("combobox", { name: "Search settings" })).toHaveFocus();
  });
});
