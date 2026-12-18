import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerMenuCascade } from "../../features/composer/ComposerMenuCascade";
import { ComposerRunMenuItems, ComposerRunSplit } from "../../features/composer/ComposerRunSplit";
import { LaunchpadWorkspaceBar } from "../../features/composer/LaunchpadWorkspaceBar";
import { cssWithOnlyProperties } from "./css-property-cascade";

// The rule: a composer action menu's rows have the ⋮ menu's density. The Run
// split's environment menu replaced the dense Environment chip, lost the
// chip's wrapper class, and went back to the pickers' 40px, 14px rows with
// a focus ring painted over the rows next to it. The launchpad's Environment
// chip never asked for the density at all. The oracle is the ⋮ menu: every
// metric of a row in the other menus must equal that of a row in it.
const DENSITY_PROPERTIES = ["min-height", "font-size", "line-height", "border-radius", "outline-offset"];

const densityCss = cssWithOnlyProperties(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app.css"), "utf8"),
  DENSITY_PROPERTIES,
);

/**
 * The ⋮ menu's own class list, from `ComposerThreadOptionsMenu`. composer.test
 * asserts the real ⋮ menu carries `composer-dropdown__menu--dense`.
 */
const THREAD_OPTIONS_MENU = "composer-dropdown__menu composer-dropdown__menu--dense composer-thread-options__menu";

function rowMetrics(row: HTMLElement) {
  row.focus();
  const style = getComputedStyle(row);
  return Object.fromEntries(DENSITY_PROPERTIES.map((property) => [property, style.getPropertyValue(property)]));
}

function threadOptionsRowMetrics(offsets?: { row: string; text: string }) {
  const menu = document.createElement("div");
  menu.className = THREAD_OPTIONS_MENU;
  if (offsets) {
    menu.style.setProperty("--menu-row-offset", offsets.row);
    menu.style.setProperty("--menu-text-offset", offsets.text);
  }
  const row = document.createElement("button");
  row.className = "composer-dropdown__option";
  row.textContent = "Agent thread";
  menu.append(row);
  document.body.append(menu);
  const metrics = rowMetrics(row);
  menu.remove();
  return metrics;
}

beforeEach(() => {
  const style = document.createElement("style");
  style.dataset.menuDensityTest = "";
  style.textContent = densityCss;
  document.head.append(style);
});

afterEach(() => {
  cleanup();
  document.head.querySelectorAll("style[data-menu-density-test]").forEach((node) => node.remove());
});

describe("composer menu density", () => {
  it("gives the ⋮ menu 28px rows with an inset ring", () => {
    expect(threadOptionsRowMetrics()).toMatchObject({
      "min-height": "28px",
      "font-size": "13px",
      "line-height": "16px",
      "outline-offset": "-2px",
    });
    // Operator-controlled offsets must still change each computed metric.
    expect(threadOptionsRowMetrics({ row: "4px", text: "2px" })).toMatchObject({
      "min-height": "32px",
      "font-size": "15px",
      "line-height": "18px",
    });
  });

  it("gives the Run split's environment menu the ⋮ menu's rows", () => {
    const oracle = threadOptionsRowMetrics();
    render(
      <ComposerRunSplit
        commands={[{ id: "build", name: "Build" }, { id: "test", name: "Test" }]}
        environmentId="trader"
        environments={[{ id: "trader", name: "PwrTrader" }]}
        selectedCommandId="build"
        onRun={vi.fn()}
        onSelectCommand={vi.fn()}
        onSelectEnvironment={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Environment: PwrTrader" }));
    const menu = screen.getByRole("menu", { name: "Environment and commands" });
    const rows = [...menu.querySelectorAll<HTMLElement>(".composer-dropdown__option")];
    expect(rows.map((row) => row.textContent)).toEqual(["No environment", "✓PwrTrader", "✓Build", "Test"]);
    for (const row of rows) expect({ row: row.textContent, ...rowMetrics(row) }).toEqual({ row: row.textContent, ...oracle });
  });

  it("gives a ⋮ submenu the ⋮ menu's rows", () => {
    const oracle = threadOptionsRowMetrics();
    render(
      <ComposerMenuCascade closeMenu={vi.fn()} label="Environment" menuLabel="Environment and commands">
        {(close) => (
          <ComposerRunMenuItems
            close={close}
            commands={[{ id: "build", name: "Build" }]}
            environmentId="trader"
            environments={[{ id: "trader", name: "PwrTrader" }]}
            selectedCommandId="build"
            onRun={vi.fn()}
            onSelectCommand={vi.fn()}
            onSelectEnvironment={vi.fn()}
          />
        )}
      </ComposerMenuCascade>,
    );
    const row = screen.getByRole("menuitem", { name: "Environment" });
    fireEvent.click(row);
    // jsdom cannot place the portalled submenu, and it stays hidden from the
    // accessibility tree until placed; reach it through the row instead.
    const submenu = document.getElementById(row.getAttribute("aria-controls") ?? "");
    expect(submenu).toHaveClass("composer-menu-cascade__flyout");
    if (!submenu) return;
    const rows = [...submenu.querySelectorAll<HTMLElement>(".composer-dropdown__option")];
    expect(rows.map((row) => row.textContent)).toEqual(["No environment", "✓PwrTrader", "✓Build"]);
    for (const row of rows) expect({ row: row.textContent, ...rowMetrics(row) }).toEqual({ row: row.textContent, ...oracle });
  });

  it("gives the launchpad's Environment chip the ⋮ menu's rows", () => {
    const oracle = threadOptionsRowMetrics();
    render(
      <LaunchpadWorkspaceBar
        branchOptions={[]}
        branchValue=""
        canUpdateLaunchpad
        directories={[]}
        disabled={false}
        environmentBusy={false}
        environmentOptions={[{ id: "trader", name: "PwrTrader" } as never]}
        hasProjectPicker={false}
        isSameWorktreeSubthread={false}
        launchpad={{ directoryKey: "", workMode: "local", codexEnvironmentId: "trader" } as unknown as NavigationLaunchpadDraft}
        nativePickingDisabled
        workspaceOptions={[]}
        workspaceValue="local"
        onChangeBranch={vi.fn()}
        onChangeEnvironment={vi.fn()}
        onChangeWorkMode={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Environment/ }));
    const listbox = screen.getByRole("listbox", { name: "Environment" });
    const rows = [...listbox.querySelectorAll<HTMLElement>(".composer-dropdown__option")];
    expect(rows.length).toBe(2);
    for (const row of rows) expect({ row: row.textContent, ...rowMetrics(row) }).toEqual({ row: row.textContent, ...oracle });
  });
});

// The rule: nothing in the branch list shrinks. The list is a flex column
// that scrolls once a repository has more branches than fit, and flex items
// shrink by default: the rows stop at their min-height, but the 1px divider
// under the pinned branches went to 0px, leaving an unexplained gap. jsdom
// does no layout, so this reads the declaration that prevents it.
describe("branch picker list", () => {
  const flexCss = cssWithOnlyProperties(
    readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app.css"), "utf8"),
    ["flex", "flex-shrink", "display"],
  );

  it("never shrinks the divider or a row", () => {
    const style = document.createElement("style");
    style.dataset.menuDensityTest = "";
    style.textContent = flexCss;
    document.head.append(style);
    const list = document.createElement("div");
    list.className = "branch-picker__list";
    const row = document.createElement("button");
    row.className = "branch-picker__option";
    const divider = document.createElement("div");
    divider.className = "branch-picker__divider";
    list.append(row, divider);
    document.body.append(list);
    expect(getComputedStyle(list).display).toBe("flex");
    expect(getComputedStyle(divider).flexShrink).toBe("0");
    expect(getComputedStyle(row).flexShrink).toBe("0");
    list.remove();
  });
});

// The rule: a name from the operator's configuration never widens an action
// menu past its cap. Environment and command names, and a skill profile's
// name in a section heading, can be one long token. The local Chromium
// menu-layout search found three ways one escaped: a command name ran under
// its ▶ and scrolled the menu sideways, a ⋮ switch's label pushed the switch
// past the row's edge, and a section heading widened the menu. jsdom does no
// layout, so these read the declarations that make the text wrap instead.
describe("long names in action menus", () => {
  const LONG = `pwrtrader-${"x".repeat(80)}`;
  const wrapCss = cssWithOnlyProperties(
    readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../app.css"), "utf8"),
    ["overflow-wrap", "min-width"],
  );

  beforeEach(() => {
    const style = document.createElement("style");
    style.dataset.menuDensityTest = "";
    style.textContent = wrapCss;
    document.head.append(style);
  });

  it("breaks a long command name in the Run split instead of running under its ▶", () => {
    render(
      <ComposerRunSplit
        commands={[{ id: "long", name: LONG }]}
        environmentId="trader"
        environments={[{ id: "trader", name: "PwrTrader" }]}
        selectedCommandId="long"
        onRun={vi.fn()}
        onSelectCommand={vi.fn()}
        onSelectEnvironment={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Environment: PwrTrader" }));
    const menu = screen.getByRole("menu", { name: "Environment and commands" });
    const command = [...menu.querySelectorAll<HTMLElement>(".composer-dropdown__option")].find((row) => row.textContent?.includes(LONG));
    expect(command).toBeDefined();
    expect(getComputedStyle(command!).overflowWrap).toBe("anywhere");
    for (const heading of menu.querySelectorAll<HTMLElement>(".composer-thread-options__section")) {
      expect(getComputedStyle(heading).overflowWrap).toBe("anywhere");
    }
  });

  it("lets a ⋮ switch's label shrink beside its switch", () => {
    const menu = document.createElement("div");
    menu.className = THREAD_OPTIONS_MENU;
    menu.innerHTML = `<button class="composer-dropdown__option composer-thread-options__option"><span class="composer-thread-options__label">${LONG}</span><span class="composer-thread-options__toggle"></span></button>`;
    document.body.append(menu);
    const label = menu.querySelector<HTMLElement>(".composer-thread-options__label")!;
    expect(getComputedStyle(label).minWidth).toBe("0px");
    expect(getComputedStyle(label.parentElement!).overflowWrap).toBe("anywhere");
    menu.remove();
  });
});
