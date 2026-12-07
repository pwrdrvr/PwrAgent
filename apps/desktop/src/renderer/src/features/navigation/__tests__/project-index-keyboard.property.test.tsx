import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { ProjectIndex, type ProjectIndexEntry } from "../ProjectIndex";

// The project index is one Tab stop. ↑/↓/Home/End walk the names; → reaches
// a name's "+" and then its chevron, ← walks back to the name, and ↑/↓ from
// either button carry on walking names. The model is a (row, column) cursor
// over each row's controls, which follow the header's: a local project has
// "+" (and the chevron while peers are connected), a project set up only on
// a peer has one "+" (only while peers are connected), others have none.

type Launch = "none" | "local" | "remote";
type KeyScenario = { rows: Launch[]; peers: boolean; keys: string[] };

function controlsFor(launch: Launch, peers: boolean): number {
  if (launch === "local") return peers ? 2 : 1;
  if (launch === "remote") return peers ? 1 : 0;
  return 0;
}

function replayKeyboard({ rows, peers, keys }: KeyScenario): void {
  const projects: ProjectIndexEntry[] = rows.map((launch, index) => ({
    key: `dir:p${index}`,
    label: `p${index}`,
    containsSelection: index === 0,
    active: false,
    review: false,
    ...(launch === "none" ? {} : { launch }),
  }));
  const view = render(
    <ProjectIndex
      projects={projects}
      scrollRegionRef={createRef()}
      scrollRegionId="lanes"
      spy={false}
      width={null}
      onJump={() => undefined}
      onWidthChange={() => undefined}
      onNewThread={() => undefined}
      {...(peers ? { onOpenMachineMenu: () => undefined } : {})}
    />,
  );
  try {
    const nav = view.container.querySelector<HTMLElement>("nav.project-index")!;
    const items = [...nav.querySelectorAll<HTMLElement>(".project-index__item")];
    const controls = (row: number) =>
      [...items[row]!.closest("li")!.querySelectorAll<HTMLElement>(":scope > .project-index__launch > button")];
    let cursor = { row: 0, col: -1 };
    const at = () => (cursor.col === -1 ? items[cursor.row]! : controls(cursor.row)[cursor.col]!);
    act(() => items[0]!.focus());

    const check = (label: string): void => {
      const stops = [...nav.querySelectorAll<HTMLElement>("button")].filter((button) => button.tabIndex === 0);
      expect({
        label,
        focus: document.activeElement === at(),
        controls: rows.map((_, row) => controls(row).length),
        stops: stops.length,
        stopIsName: stops[0]?.classList.contains("project-index__item") ?? false,
      }).toEqual({
        label,
        focus: true,
        controls: rows.map((launch) => controlsFor(launch, peers)),
        stops: 1,
        stopIsName: true,
      });
    };

    check("start");
    for (const [step, key] of keys.entries()) {
      fireEvent.keyDown(document.activeElement!, { key });
      const last = rows.length - 1;
      const width = controlsFor(rows[cursor.row]!, peers);
      if (key === "ArrowDown") cursor = { row: Math.min(cursor.row + 1, last), col: -1 };
      else if (key === "ArrowUp") cursor = { row: Math.max(cursor.row - 1, 0), col: -1 };
      else if (key === "Home") cursor = { row: 0, col: -1 };
      else if (key === "End") cursor = { row: last, col: -1 };
      else if (key === "ArrowRight") cursor = { ...cursor, col: Math.min(cursor.col + 1, width - 1) };
      else if (key === "ArrowLeft") cursor = { ...cursor, col: Math.max(cursor.col - 1, -1) };
      check(`${step}: ${key}`);
    }
  } finally {
    cleanup();
  }
}

const scenario: fc.Arbitrary<KeyScenario> = fc.record({
  rows: fc.array(fc.constantFrom<Launch>("none", "local", "remote"), { minLength: 1, maxLength: 5 }),
  peers: fc.boolean(),
  keys: fc.array(fc.constantFrom("ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"), {
    minLength: 1,
    maxLength: 16,
    size: "max",
  }),
});

describe("project index keyboard", () => {
  it("reaches a peer-only + and walks past rows without one", () => {
    replayKeyboard({
      rows: ["local", "remote", "none"],
      peers: true,
      keys: ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "ArrowLeft", "ArrowLeft",
        "ArrowDown", "ArrowRight", "ArrowDown", "ArrowRight", "ArrowUp", "End", "Home"],
    });
  });

  it("walks names and each name's + and chevron as the cursor model does", () => {
    fc.assert(fc.property(scenario, replayKeyboard), { numRuns: 5 });
  });
});
