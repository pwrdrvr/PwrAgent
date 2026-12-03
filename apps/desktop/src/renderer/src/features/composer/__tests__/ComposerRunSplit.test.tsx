import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerRunSplit, type ComposerRunSplitProps } from "../ComposerRunSplit";
import { ComposerWhere } from "../ComposerWhere";
import { menuEndTarget } from "../composer-menu-start-at-end";

afterEach(() => {
  cleanup();
});

function renderRunSplit(overrides: Partial<ComposerRunSplitProps> = {}) {
  const props: ComposerRunSplitProps = {
    environmentId: "demo",
    environments: [
      { id: "demo", name: "Demo" },
      { id: "gone", name: "Gone", unavailableReason: "Not found in this workspace" },
    ],
    commands: [
      { id: "work", name: "Work" },
      { id: "test", name: "Test" },
    ],
    selectedCommandId: "work",
    onRun: vi.fn(),
    onSelectCommand: vi.fn(),
    onSelectEnvironment: vi.fn(),
    ...overrides,
  };
  render(<ComposerRunSplit {...props} />);
  return props;
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: /^Environment:/ }));
  return screen.getByRole("menu", { name: "Environment and commands" });
}

describe("ComposerRunSplit", () => {
  it("names the run half for the selected command and runs it", () => {
    const props = renderRunSplit();
    const run = screen.getByRole("button", { name: "Run Work" });
    expect(run).toHaveTextContent("Work");
    expect(screen.getByRole("button", { name: "Environment: Demo" })).toBeEnabled();
    fireEvent.click(run);
    expect(props.onRun).toHaveBeenCalledWith();
  });

  it("selects a command without running it, and runs another from its own ▶", () => {
    const props = renderRunSplit();
    const commands = within(openMenu()).getByRole("group", { name: "Command" });
    fireEvent.click(within(commands).getByRole("menuitemradio", { name: "Test" }));
    expect(props.onSelectCommand).toHaveBeenCalledWith("test");
    expect(props.onRun).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Run Test" }));
    expect(props.onRun).toHaveBeenCalledWith(expect.objectContaining({ id: "test" }));
    expect(props.onSelectCommand).toHaveBeenCalledTimes(1);
  });

  it("lists an environment the workspace no longer has without choosing it", () => {
    const props = renderRunSplit();
    const environments = within(openMenu()).getByRole("group", { name: "Environment" });
    expect(within(environments).getByRole("menuitemradio", { name: "Demo" }))
      .toHaveAttribute("aria-checked", "true");
    const gone = within(environments).getByRole("menuitemradio", { name: "Gone" });
    expect(gone).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(gone);
    expect(props.onSelectEnvironment).not.toHaveBeenCalled();
    fireEvent.click(within(environments).getByRole("menuitemradio", { name: "No environment" }));
    expect(props.onSelectEnvironment).toHaveBeenCalledWith("");
  });

  it("shows only the menu half without an environment", () => {
    renderRunSplit({ environmentId: "", commands: [] });
    expect(screen.queryByRole("button", { name: /^Run / })).not.toBeInTheDocument();
    const menu = openMenu();
    expect(within(menu).queryByRole("group", { name: "Command" })).not.toBeInTheDocument();
    expect(within(menu).getByRole("menuitemradio", { name: "No environment" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("holds both halves while the environment switches", () => {
    renderRunSplit({ busy: true });
    expect(screen.getByRole("button", { name: "Run Work" })).toBeDisabled();
    const menuButton = screen.getByRole("button", { name: "Environment: Demo" });
    expect(menuButton).toBeDisabled();
    expect(menuButton).toHaveAttribute("aria-busy", "true");
  });

  it("puts the commands nearest the trigger and Edit environments farthest", () => {
    const onSelect = vi.fn();
    renderRunSplit({ editAction: { label: "Edit environments…", onSelect } });
    const menu = openMenu();
    // The menu opens up, so its last rows sit beside the trigger: the
    // commands, then the environments above them, then Edit environments.
    const edit = within(menu).getByRole("menuitem", { name: "Edit environments…" });
    const environments = within(menu).getByRole("group", { name: "Environment" });
    const commands = within(menu).getByRole("group", { name: "Command" });
    const rows = Array.from(menu.children);
    expect(rows[0]).toBe(edit);
    expect(rows.at(-1)).toBe(commands);
    expect(edit.compareDocumentPosition(environments) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(environments.compareDocumentPosition(commands) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(edit);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("ends the menu on the environments when there are no commands", () => {
    renderRunSplit({ commands: [], editAction: { label: "Edit environments…", onSelect: vi.fn() } });
    const menu = openMenu();
    const rows = Array.from(menu.children);
    expect(rows.at(-1)).toBe(within(menu).getByRole("group", { name: "Environment" }));
    // One separator, between Edit environments and the environments.
    expect(within(menu).getAllByRole("separator")).toHaveLength(1);
  });

  it("opens on the selected command, not the far-end Edit environments row", () => {
    const commands = Array.from({ length: 30 }, (_, index) => ({ id: `c${index}`, name: `Command ${index}` }));
    renderRunSplit({ commands, selectedCommandId: "c12", editAction: { label: "Edit environments…", onSelect: vi.fn() } });
    const menu = openMenu();
    // A tall menu scrolls; focusing the command brings it into view.
    expect(document.activeElement).toBe(within(menu).getByRole("menuitemradio", { name: "Command 12" }));
  });

  it("opens on the selected environment when the commands cannot be used", () => {
    renderRunSplit({ runDisabled: true, editAction: { label: "Edit environments…", onSelect: vi.fn() } });
    const menu = openMenu();
    expect(document.activeElement).toBe(within(menu).getByRole("menuitemradio", { name: "Demo" }));
  });

  it("never opens on a command's ▶ when no usable row is checked", () => {
    // The selected environment is gone from the workspace (checked but
    // aria-disabled) and no command is selected: Enter on open must not run.
    renderRunSplit({ environmentId: "gone", selectedCommandId: undefined });
    const menu = openMenu();
    expect(document.activeElement).toBe(within(menu).getByRole("menuitemradio", { name: "Test" }));
  });

  it("opens any menu on a usable row, choosing a checked one, then a choice, before an action", () => {
    const row = fc.record({
      role: fc.constantFrom("menuitem", "menuitemradio", "menuitemcheckbox"),
      checked: fc.boolean(),
      off: fc.constantFrom("no", "disabled", "aria-disabled"),
    });
    fc.assert(fc.property(fc.array(row, { maxLength: 8 }), (specs) => {
      const menu = document.createElement("div");
      for (const spec of specs) {
        const button = document.createElement("button");
        button.setAttribute("role", spec.role);
        if (spec.role !== "menuitem") button.setAttribute("aria-checked", String(spec.checked));
        if (spec.off === "disabled") button.disabled = true;
        if (spec.off === "aria-disabled") button.setAttribute("aria-disabled", "true");
        menu.append(button);
      }
      const usable = specs.flatMap((spec, index) => (spec.off === "no" ? [index] : []));
      const checked = usable.filter((index) => specs[index].role !== "menuitem" && specs[index].checked);
      const choices = usable.filter((index) => specs[index].role !== "menuitem");
      const target = menuEndTarget(menu);
      const expected = checked.at(-1) ?? choices.at(-1) ?? usable.at(-1);
      expect(target).toBe(expected === undefined ? undefined : menu.children[expected]);
    }), {
      numRuns: 5,
      examples: [
        // A checked but unavailable environment, then a command and its ▶.
        [[
          { role: "menuitemradio", checked: true, off: "aria-disabled" },
          { role: "menuitemradio", checked: false, off: "no" },
          { role: "menuitem", checked: false, off: "no" },
        ]],
      ],
    });
  });

  it("orders any menu as Edit environments, environments, then commands", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: 0, max: 4 }),
      fc.boolean(),
      (environmentCount, commandCount, withEdit) => {
        const environments = Array.from({ length: environmentCount }, (_, index) => ({ id: `e${index}`, name: `Env ${index}` }));
        const commands = Array.from({ length: commandCount }, (_, index) => ({ id: `c${index}`, name: `Cmd ${index}` }));
        renderRunSplit({
          environmentId: environments[0]?.id ?? "",
          environments,
          commands,
          selectedCommandId: commands[0]?.id,
          editAction: withEdit ? { label: "Edit environments…", onSelect: vi.fn() } : undefined,
        });
        try {
          const menu = openMenu();
          const rows = Array.from(menu.children, (row) => (
            row.getAttribute("role") === "menuitem" ? row.textContent : row.getAttribute("aria-label") ?? row.getAttribute("role")
          ));
          expect(rows).toEqual([
            ...(withEdit ? ["Edit environments…", "separator"] : []),
            "Environment",
            ...(commandCount > 0 ? ["separator", "Command"] : []),
          ]);
        } finally {
          cleanup();
        }
      },
    ), { numRuns: 5, examples: [[2, 2, true], [1, 0, true], [0, 3, false]] });
  });
});

type DismissStep = "trigger" | "inside" | "run" | "outside" | "escape";

/**
 * Replays presses against the split beside an unrelated control and checks
 * the menu against a model of when it should be open: the trigger toggles
 * it, a press inside it keeps it, and a press anywhere else (the split's own
 * Run half included) or Escape closes it. A press is a pointerdown followed by a click, as a mouse sends them.
 */
function replayDismiss(steps: readonly DismissStep[]): void {
  render(
    <div>
      <button type="button">Elsewhere</button>
      <ComposerRunSplit
        environmentId="demo"
        environments={[{ id: "demo", name: "Demo" }]}
        commands={[{ id: "work", name: "Work" }]}
        selectedCommandId="work"
        onRun={vi.fn()}
        onSelectCommand={vi.fn()}
        onSelectEnvironment={vi.fn()}
      />
    </div>,
  );
  try {
    let open = false;
    const press = (target: Element) => {
      fireEvent.pointerDown(target);
      fireEvent.click(target);
    };
    for (const [index, step] of steps.entries()) {
      const menu = screen.queryByRole("menu", { name: "Environment and commands" });
      if (step === "trigger") {
        press(screen.getByRole("button", { name: /^Environment:/ }));
        open = !open;
      } else if (step === "inside") {
        // The section heading: inside the menu, but not a row that acts.
        if (menu === null) continue;
        press(within(menu).getByText("Environment", { selector: ".composer-thread-options__section" }));
      } else if (step === "run") {
        press(screen.getByRole("button", { name: "Run Work" }));
        open = false;
      } else if (step === "outside") {
        press(screen.getByRole("button", { name: "Elsewhere" }));
        open = false;
      } else {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        open = false;
      }
      expect({
        step: `${index}: ${step}`,
        open: screen.queryByRole("menu", { name: "Environment and commands" }) !== null,
      }).toEqual({ step: `${index}: ${step}`, open });
    }
  } finally {
    cleanup();
  }
}

describe("ComposerRunSplit dismissal", () => {
  // The reported bug: clicks outside the open menu never closed it.
  it("closes on a press outside the menu", () => replayDismiss(["trigger", "outside"]));

  it("stays open for a press inside the menu, then closes on one outside", () =>
    replayDismiss(["trigger", "inside", "outside"]));

  it("closes on a press on the split's Run half", () => replayDismiss(["trigger", "run"]));

  it("toggles closed from its own trigger rather than reopening", () =>
    replayDismiss(["trigger", "trigger", "trigger"]));

  it("agrees with the open/closed model for any sequence of presses", () => {
    const step = fc.constantFrom<DismissStep>("trigger", "inside", "run", "outside", "escape");
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), replayDismiss), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});

describe("ComposerWhere", () => {
  it.each([
    { mode: "local" as const, directoryCount: 1, count: null },
    { mode: "worktree" as const, directoryCount: 1, count: null },
    { mode: "worktree" as const, directoryCount: 3, count: "3" },
    { mode: "local" as const, directoryCount: 12, count: "9+" },
  ])("draws $mode with $directoryCount directories as one icon", ({ mode, directoryCount, count }) => {
    render(
      <ComposerWhere directoryCount={directoryCount} label="Where: Demo, local checkout" mode={mode}
        panelLabel="Where this thread runs">
        <p>Panel</p>
      </ComposerWhere>,
    );
    const trigger = screen.getByRole("button", { name: "Where: Demo, local checkout" });
    expect(trigger).toHaveAttribute("data-mode", mode);
    if (mode === "worktree") expect(trigger).toHaveClass("composer-where__trigger--worktree");
    else expect(trigger).not.toHaveClass("composer-where__trigger--worktree");
    expect(trigger.querySelector(".composer__toggle-count")?.textContent ?? null).toBe(count);
    // The words are the name and the tooltip, never drawn in the row.
    expect(trigger).not.toHaveTextContent("Demo");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Where this thread runs" })).toHaveTextContent("Panel");
  });
});
