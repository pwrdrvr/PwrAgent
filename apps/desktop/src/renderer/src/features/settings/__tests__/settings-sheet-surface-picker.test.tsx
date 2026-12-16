// The Messaging Routes surface picker inside the Settings sheet. The picker's
// panel is a non-modal dialog portalled to <body>, so it sits outside the
// sheet's focus trap. Before the picker joined the layer stack, the first Tab
// from its search field made the trap pull focus to the sheet's first control
// and left the panel open over the sheet.
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagingSurfacePicker } from "../../../components/MessagingSurfacePicker";
import { pressEscape, pressTab } from "../../../test/tab-walk";
import { SettingsSheet } from "../SettingsSheet";

afterEach(cleanup);

const options = [
  { value: "channel-a", label: "Orchard", kind: "channel" as const, detail: "C_ORCHARD" },
  { value: "channel-b", label: "Meadow", kind: "channel" as const, detail: "C_MEADOW" },
  { value: "dm", label: "Alex and Sam", kind: "dm" as const, detail: "D_FRIENDS" },
];

function renderPickerInSheet() {
  const onClose = vi.fn();
  const onChange = vi.fn();
  render(
    <SettingsSheet layerRef={createRef<HTMLDivElement>()} onClose={onClose}>
      <button type="button">Before</button>
      <MessagingSurfacePicker
        fieldLabel="Surface"
        value=""
        options={options}
        filterConversations
        onChange={onChange}
      />
      <button type="button">After</button>
    </SettingsSheet>,
  );
  const trigger = screen.getByRole("button", { name: /^Surface: / });
  trigger.focus();
  fireEvent.click(trigger);
  const panel = screen.getByRole("dialog", { name: "Surface" });
  const search = screen.getByRole("combobox", { name: "Find a surface" });
  expect(search).toHaveFocus();
  return { onClose, onChange, trigger, panel, search };
}

const panelOpen = () => screen.queryByRole("dialog", { name: "Surface" }) !== null;

describe("the surface picker inside the Settings sheet", () => {
  it("keeps Tab in the open panel, then closes it and moves on from the trigger", () => {
    const { onClose, panel } = renderPickerInSheet();
    const visited: string[] = [];
    // Walk until the panel closes. While it is open, focus must stay in it:
    // the sheet's trap pulling focus to its first control left the panel
    // open over a sheet the keyboard had already left.
    for (let i = 0; i < 20 && panelOpen(); i++) {
      pressTab();
      const active = document.activeElement as HTMLElement;
      visited.push(active.textContent ?? active.getAttribute("aria-label") ?? active.tagName);
      if (panelOpen()) expect(panel).toContainElement(active);
    }
    expect(panelOpen()).toBe(false);
    // Closed from its last stop, the walk continues from the trigger.
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    // It went through the panel's own controls first.
    expect(visited.length).toBeGreaterThan(1);
  });

  it("does not scan the sheet on a Tab that the open panel owns", () => {
    // Work budget. The trap finds the sheet's first and last stops by walking
    // every node in it, and used to do that walk before asking whether the
    // panel owned the key: a full scan of the sheet per Tab, thrown away.
    renderPickerInSheet();
    const sheet = screen.getByRole("dialog", { name: "Settings" });
    const scan = vi.spyOn(sheet, "querySelectorAll");
    pressTab();
    expect(screen.getByRole("button", { name: "Enter an ID manually..." })).toHaveFocus();
    expect(scan).not.toHaveBeenCalled();
  });

  it("closes on Shift+Tab from the search field and moves back from the trigger", () => {
    const { onClose } = renderPickerInSheet();
    pressTab({ shift: true });
    expect(panelOpen()).toBe(false);
    expect(screen.getByRole("button", { name: "Before" })).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes the picker on Escape before the sheet", () => {
    const { onClose, trigger } = renderPickerInSheet();
    pressEscape();
    expect(panelOpen()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();

    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("returns focus to the trigger on Escape from nowhere", () => {
    // The layer stack hands focus back only from the panel or the trigger.
    // With focus dropped to <body>, the next Tab went to the sheet's first
    // control instead of continuing past the field.
    const { onClose, trigger } = renderPickerInSheet();
    act(() => (document.activeElement as HTMLElement).blur());
    pressEscape();
    expect(panelOpen()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it("closes the picker on Escape from the manual-entry action", () => {
    const { onClose, trigger } = renderPickerInSheet();
    // The rows are steered from the search field and are not Tab stops, so
    // the panel's second stop is the manual-entry action.
    pressTab();
    expect(screen.getByRole("button", { name: "Enter an ID manually..." })).toHaveFocus();
    pressEscape();
    expect(panelOpen()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });
});
