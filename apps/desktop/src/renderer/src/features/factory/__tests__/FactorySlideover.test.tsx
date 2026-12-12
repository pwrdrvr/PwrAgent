import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { FactoryTabs } from "../FactoryPrimitives";
import { FactoryShortcutsSheet, FactorySlideover } from "../FactorySlideover";

/*
 * Rule (PWR-549 P1-09): Escape closes a Factory slideover or sheet from
 * wherever focus sits inside it, header tabs included, and hands focus back
 * to the control that opened it. Keys go one per act() to the focused
 * element; the assertions read document.activeElement.
 */

afterEach(cleanup);

const press = (key: string) => {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key });
  });
};

function SlideoverHarness() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"overview" | "checks" | "history">("overview");
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open details</button>
      <button type="button">Elsewhere</button>
      {open ? (
        <FactorySlideover
          title="Details"
          titleId="details-title"
          onClose={() => setOpen(false)}
          headerTabs={(
            <FactoryTabs
              idPrefix="details"
              ariaLabel="Detail sections"
              tabs={[
                { value: "overview", label: "Overview" },
                { value: "checks", label: "Checks" },
                { value: "history", label: "History" },
              ]}
              value={tab}
              onChange={setTab}
            />
          )}
        >
          <p>Body</p>
        </FactorySlideover>
      ) : null}
    </>
  );
}

it("returns focus to the slideover's invoker on Escape, after roving its header tabs", () => {
  render(<SlideoverHarness />);
  const invoker = screen.getByRole("button", { name: "Open details" });
  act(() => {
    invoker.focus();
    fireEvent.click(invoker);
  });
  const dialog = screen.getByRole("dialog", { name: "Details" });
  const tabs = within(dialog).getAllByRole("tab");
  act(() => {
    tabs[0]!.focus();
  });
  press("ArrowRight");
  expect(document.activeElement).toBe(tabs[1]);
  press("End");
  expect(document.activeElement).toBe(tabs[2]);
  expect(tabs[2]).toHaveAttribute("aria-selected", "true");
  press("Escape");
  expect(screen.queryByRole("dialog", { name: "Details" })).toBeNull();
  expect(document.activeElement).toBe(invoker);
});

function ShortcutsHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Keyboard shortcuts</button>
      {open ? <FactoryShortcutsSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

it("returns focus to the shortcuts sheet's invoker on Escape", () => {
  render(<ShortcutsHarness />);
  const invoker = screen.getByRole("button", { name: "Keyboard shortcuts" });
  act(() => {
    invoker.focus();
    fireEvent.click(invoker);
  });
  expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
  press("Escape");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(invoker);
});
