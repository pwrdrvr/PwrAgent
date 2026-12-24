import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryLinearScopeOptions } from "@pwragent/shared/factory-delivery-loop";
import { FactoryLinearScopeFields, useLinearScopeOptions, type LinearScopeSelection } from "../FactoryLinearScope";
import { LINEAR_PROJECT_SEARCH_THRESHOLD } from "../factory-linear-project-options";

afterEach(cleanup);

const NAMES = [
  "Aster Web", "Billing", "Cartography", "Dormer", "Echo", "Fjord", "Garnet", "Harbor", "Iris", "Juniper",
  "Kestrel", "Lumen", "Mesa", "Nimbus", "Onyx", "Pylon", "Quill", "Rgit", "Sable", "Tern", "Umber",
  "Vesper", "Willow", "Xenon", "Yarrow", "Zephyr", "Alder", "Basalt", "Cobalt", "Delta", "Ember", "Flint",
];

function projects(count: number): NonNullable<FactoryLinearScopeOptions["projects"]> {
  return NAMES.slice(0, count).map((name, index) => ({
    id: `id-${index}`,
    name,
    identifier: `P-${name.slice(0, 3).toUpperCase()}${index}`,
  }));
}

function Harness(props: {
  count?: number;
  initial?: LinearScopeSelection;
  awaitingProject?: boolean;
  onChange?: (scope: LinearScopeSelection) => void;
}) {
  const [selection, setSelection] = useState<LinearScopeSelection>(
    props.initial ?? { linearTeamKey: "PWR", linearProjectId: null },
  );
  return (
    <FactoryLinearScopeFields
      selection={selection}
      awaitingProject={props.awaitingProject}
      options={{ teams: [{ key: "PWR", name: "PwrDrvr" }], projects: projects(props.count ?? NAMES.length) }}
      repositoryName="rgit"
      onChange={(scope) => {
        props.onChange?.(scope);
        setSelection(scope);
      }}
    />
  );
}

function projectTrigger() {
  return screen.getByRole("combobox", { name: "Linear project" });
}

function openPicker() {
  fireEvent.click(projectTrigger());
  return screen.getByRole("dialog", { name: "Linear project" });
}

function optionNames(dialog: HTMLElement) {
  return within(dialog).getAllByRole("option").map((option) => option.querySelector(".select-option__label")?.textContent);
}

describe("FactoryLinearProjectPicker", () => {
  it("keeps the plain Select up to the threshold and searches past it", () => {
    const view = render(<Harness count={LINEAR_PROJECT_SEARCH_THRESHOLD} />);
    expect(projectTrigger()).toHaveAttribute("aria-haspopup", "listbox");
    view.unmount();

    render(<Harness count={LINEAR_PROJECT_SEARCH_THRESHOLD + 1} />);
    expect(projectTrigger()).toHaveAttribute("aria-haspopup", "dialog");
    expect(document.querySelector("select")).toBeNull();
  });

  it("opens with focus in the search field over Scope and the team's projects A→Z", () => {
    render(<Harness />);
    const dialog = openPicker();
    const search = within(dialog).getByRole("combobox", { name: "Find a Linear project" });
    expect(search).toHaveFocus();
    expect(projectTrigger()).toHaveAttribute("aria-expanded", "true");
    expect(within(dialog).getByRole("group", { name: "Scope" })).toHaveTextContent("Whole team");
    const team = within(dialog).getByRole("group", { name: "Projects in PWR" });
    const names = within(team).getAllByRole("option").map((option) => option.querySelector(".select-option__label")?.textContent);
    expect(names.slice(0, -1)).toEqual([...NAMES].sort((left, right) => left.localeCompare(right)));
    expect(names.at(-1)).toBe("Enter project manually");
    expect(within(team).getByRole("option", { name: "Rgit" })).toHaveAccessibleDescription("Matches this repository");
  });

  it("filters by name and identifier, then commits the cursor row with Enter", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const dialog = openPicker();
    const search = within(dialog).getByRole("combobox", { name: "Find a Linear project" });

    fireEvent.change(search, { target: { value: "ber" } });
    expect(optionNames(dialog)).toEqual(["Ember", "Umber", "Enter project manually"]);

    fireEvent.change(search, { target: { value: "p-dor" } });
    expect(optionNames(dialog)).toEqual(["Dormer", "Enter project manually"]);
    expect(search).toHaveAttribute("aria-activedescendant", within(dialog).getByRole("option", { name: "Dormer" }).id);

    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ linearTeamKey: "PWR", linearProjectId: "id-3" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(projectTrigger()).toHaveFocus();
    expect(projectTrigger()).toHaveTextContent("Dormer");
  });

  it("walks the list with the arrows and PageUp/PageDown", () => {
    render(<Harness />);
    const dialog = openPicker();
    const search = within(dialog).getByRole("combobox", { name: "Find a Linear project" });
    const cursorName = () => document.getElementById(search.getAttribute("aria-activedescendant") ?? "")
      ?.querySelector(".select-option__label")?.textContent;

    expect(cursorName()).toBe("Whole team");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(cursorName()).toBe("Alder");
    fireEvent.keyDown(search, { key: "PageDown" });
    expect(cursorName()).toBe(optionNames(dialog)[11]);
    fireEvent.keyDown(search, { key: "PageUp" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(cursorName()).toBe("Whole team");
  });

  it("opens from a printable key on the closed field with that key typed", () => {
    render(<Harness />);
    fireEvent.keyDown(projectTrigger(), { key: "z" });
    const dialog = screen.getByRole("dialog", { name: "Linear project" });
    expect(within(dialog).getByRole("combobox", { name: "Find a Linear project" })).toHaveValue("z");
    expect(optionNames(dialog)).toEqual(["Zephyr", "Enter project manually"]);
  });

  it("says so when nothing matches and still offers manual entry", () => {
    render(<Harness />);
    const dialog = openPicker();
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Find a Linear project" }), { target: { value: "qqq" } });
    expect(within(dialog).getByRole("status")).toHaveTextContent("No projects match “qqq”.");
    expect(optionNames(dialog)).toEqual(["Enter project manually"]);
    fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Find a Linear project" }), { key: "Enter" });
    expect(screen.getByRole("textbox", { name: "Linear project" })).toHaveFocus();
  });

  it("never chooses a project on its own: Escape closes, returns focus and saves nothing", () => {
    const onChange = vi.fn();
    render(<Harness awaitingProject onChange={onChange} />);
    expect(projectTrigger()).toHaveTextContent("Choose project");
    const dialog = openPicker();
    expect(within(dialog).queryByRole("option", { selected: true })).toBeNull();
    const search = within(dialog).getByRole("combobox", { name: "Find a Linear project" });
    fireEvent.change(search, { target: { value: "aster" } });
    act(() => {
      fireEvent.keyDown(search, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(projectTrigger()).toHaveFocus();
    expect(projectTrigger()).toHaveTextContent("Choose project");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("offers Whole team without a list only once the new team's projects cannot be read", async () => {
    // The button once showed during the read too, on a line of its own that
    // vanished when the list arrived and moved every row below.
    let failRead: () => void = () => undefined;
    const read = (teamKey?: string): Promise<FactoryLinearScopeOptions> => teamKey
      ? new Promise((_resolve, reject) => { failRead = () => reject(new Error("Linear read failed")); })
      : Promise.resolve({ teams: [{ key: "PWR", name: "PwrDrvr" }] });
    const onChange = vi.fn();
    function Loading() {
      const options = useLinearScopeOptions(true, "PWR", read);
      return (
        <FactoryLinearScopeFields selection={{ linearTeamKey: "PWR", linearProjectId: null }} awaitingProject
          options={options} onChange={onChange} />
      );
    }
    render(<Loading />);
    expect(await screen.findByRole("combobox", { name: "Linear team" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Linear project" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Whole team" })).toBeNull();

    await act(async () => { failRead(); });
    fireEvent.click(screen.getByRole("button", { name: "Whole team" }));
    expect(onChange).toHaveBeenCalledWith({ linearTeamKey: "PWR", linearProjectId: null });
  });

  it("closes on a press outside without saving", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    openPicker();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("marks the saved project selected and commits Whole team as a null project", () => {
    const onChange = vi.fn();
    render(<Harness initial={{ linearTeamKey: "PWR", linearProjectId: "id-0" }} onChange={onChange} />);
    expect(projectTrigger()).toHaveTextContent("Aster Web");
    const dialog = openPicker();
    expect(within(dialog).getByRole("option", { selected: true })).toHaveTextContent("Aster Web");
    fireEvent.click(within(dialog).getByRole("option", { name: "Whole team" }));
    expect(onChange).toHaveBeenCalledWith({ linearTeamKey: "PWR", linearProjectId: null });
  });

  it("re-places the panel when the page scrolls, not when its own list does", () => {
    render(<Harness />);
    const measure = vi.spyOn(projectTrigger(), "getBoundingClientRect");
    const dialog = openPicker();
    measure.mockClear();
    fireEvent.scroll(within(dialog).getByRole("listbox"));
    expect(measure).not.toHaveBeenCalled();
    fireEvent.scroll(document.body);
    expect(measure).toHaveBeenCalled();
  });
});
