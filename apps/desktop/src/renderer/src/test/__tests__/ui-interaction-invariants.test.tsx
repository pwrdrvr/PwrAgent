import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { BranchPicker, type LaunchpadBranchOption } from "../../features/composer/BranchPicker";
import { FactoryViewBar } from "../../features/factory/FactoryViewBar";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
  checkPopoverDismissalContract,
} from "../ui-interaction-invariants";

const BRANCH_OPTIONS: LaunchpadBranchOption[] = [
  { name: "main", current: true, isDefault: true, lastCommitAt: 1_795_700_000 },
  { name: "feat/ui-invariants", lastCommitAt: 1_795_699_000 },
  { name: "fix/sidebar-docking", inUse: true, lastCommitAt: 1_795_698_000 },
];

const FACTORY_PROJECTS: FactoryProjectOption[] = [
  {
    key: "directory:/example/pwragent",
    label: "PwrAgent",
    path: "/example/pwragent",
    repositoryKey: "github.com/pwrdrvr/PwrAgnt",
    origin: { owner: "pwrdrvr", repository: "PwrAgnt" },
  },
  {
    key: "directory:/example/docs",
    label: "Docs",
    path: "/example/docs",
    repositoryKey: "github.com/pwrdrvr/docs",
    origin: { owner: "pwrdrvr", repository: "docs" },
  },
];

function FactoryViewBarHarness() {
  const [scopeOpen, setScopeOpen] = useState(false);
  return (
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <FactoryViewBar
        scope="all"
        projects={FACTORY_PROJECTS}
        projectItemCounts={new Map([
          [FACTORY_PROJECTS[0]!.key, 3],
          [FACTORY_PROJECTS[1]!.key, 1],
        ])}
        totalItemCount={4}
        scopeOpen={scopeOpen}
        onToggleScopeMenu={setScopeOpen}
        onSelectScope={vi.fn()}
        onCycleScopeProject={vi.fn()}
        homeView="queue"
        onSelectHomeView={vi.fn()}
        queueCount={4}
        backlogCount={2}
        boardViewMode="kanban"
        onSelectBoardViewMode={vi.fn()}
        busy={false}
        online={true}
        onRefresh={vi.fn()}
        onOpenShortcuts={vi.fn()}
      />
    </div>
  );
}

function BranchPickerHarness() {
  const [value, setValue] = useState("main");
  return (
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <BranchPicker
        ariaLabel="Base branch"
        value={value}
        options={BRANCH_OPTIONS}
        onChange={setValue}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe("Vitest/jsdom reusable UI interaction invariants", () => {
  it("BranchPicker satisfies outside-click dismissal, Escape focus restoration, and a11y name/nesting laws", () => {
    const { container } = render(<BranchPickerHarness />);
    const trigger = screen.getByRole("button", { name: /^Base branch/ });
    const outside = screen.getByTestId("outside-target");

    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.querySelector<HTMLElement>(".branch-picker__menu"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: true,
    });
    expect(dismissalViolations).toEqual([]);

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);
  });

  it("FactoryViewBar scope menu satisfies outside-click dismissal, WCAG 2.5.3 label-content-name, and non-nesting laws (#5106, #5107)", () => {
    const { container } = render(<FactoryViewBarHarness />);
    const trigger = screen.getByTestId("factory-scope");
    const outside = screen.getByTestId("outside-target");

    // Check closed state first.
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    // Check open/outside-dismiss/Escape contract.
    const dismissalViolations = checkPopoverDismissalContract({
      trigger,
      queryPanel: () => document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]"),
      outsideTarget: outside,
      expectFocusRestoreOnEscape: false,
    });
    expect(dismissalViolations).toEqual([]);

    // Reopen and verify WCAG 2.5.3 + nested-interactive inside the open tri-state menu (#5107).
    fireEvent.click(trigger);
    const menu = document.querySelector<HTMLElement>("[data-testid=\"factory-scope-menu\"]");
    expect(menu).not.toBeNull();
    expect(checkLabelContentNameMatch(menu!)).toEqual([]);
    expect(checkNoNestedInteractive(menu!)).toEqual([]);
  });

  it("mutation verification: jsdom invariants catch label-content-name mismatch (#5107), nested interactive, and sticky-open popovers (#5106)", () => {
    // 1. Reproduces #5107 / #5043: aria-label omits visible text.
    const mismatchHost = document.createElement("div");
    mismatchHost.innerHTML = "<button type=\"button\" aria-label=\"Scope filter\">PwrAgent</button>";
    const mismatchViolations = checkLabelContentNameMatch(mismatchHost);
    expect(mismatchViolations).toHaveLength(1);
    expect(mismatchViolations[0]!.invariant).toBe("label-content-name-mismatch");

    // 1b. Adjacent spans without whitespace ("Pinned1") must not falsely match "Pinned 1".
    const joinedSpansHost = document.createElement("div");
    joinedSpansHost.innerHTML = "<button type=\"button\" aria-label=\"Pinned 1\"><span>Pinned</span><span>1</span></button>";
    expect(checkLabelContentNameMatch(joinedSpansHost)).toHaveLength(1);

    // 1c. Visible aria-hidden="true" text (e.g. count badge) is still visible to speech users.
    const ariaHiddenTextHost = document.createElement("div");
    ariaHiddenTextHost.innerHTML = "<button type=\"button\" aria-label=\"Pinned\"><span>Pinned</span> <span aria-hidden=\"true\">3</span></button>";
    expect(checkLabelContentNameMatch(ariaHiddenTextHost)).toHaveLength(1);

    // 1d. Whole-word sequence matching prevents substring false passes ("pin" in "spinning", "1" in "10").
    const partialWordHost = document.createElement("div");
    partialWordHost.innerHTML = [
      "<button type=\"button\" aria-label=\"Spinning\">Pin</button>",
      "<button type=\"button\" aria-label=\"Items 10\">1</button>",
    ].join("");
    expect(checkLabelContentNameMatch(partialWordHost)).toHaveLength(2);

    // 2. Reproduces nested interactive control.
    const nestedHost = document.createElement("div");
    nestedHost.innerHTML = "<div role=\"button\">Row <button type=\"button\">Pin</button></div>";
    const nestedViolations = checkNoNestedInteractive(nestedHost);
    expect(nestedViolations).toHaveLength(1);
    expect(nestedViolations[0]!.invariant).toBe("nested-interactive");

    // 3. Reproduces #5106: dropdown that ignores outside pointerdown.
    function BrokenDropdown() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="outside">Outside</button>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Filter
          </button>
          {open && <div className="broken-menu">Menu</div>}
        </div>
      );
    }
    render(<BrokenDropdown />);
    const brokenViolations = checkPopoverDismissalContract({
      trigger: screen.getByRole("button", { name: "Filter" }),
      queryPanel: () => document.querySelector<HTMLElement>(".broken-menu"),
      outsideTarget: screen.getByTestId("outside"),
    });
    expect(brokenViolations.some((v) => v.invariant === "popover-outside-dismiss")).toBe(true);
  });
});
