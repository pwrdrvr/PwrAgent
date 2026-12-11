import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadTerminalHost } from "../ThreadTerminalPanels";

/**
 * A model of the terminal host's handoff between ThreadView's two slots.
 * ThreadView keeps both slots mounted and moves the host's ref between them
 * on a dock change; leaving the thread view unmounts both, and a new layout
 * box (the empty state giving way to a thread) mounts two new slots in the
 * same commit that removes the old ones. Whatever the order, the portal's
 * children (xterm, in the app) must mount once, and the host must sit in the
 * slot the ref names, or nowhere when there is none.
 */
type Command =
  | { kind: "dock"; dock: "bottom" | "right" }
  | { kind: "hide" }
  | { kind: "show" }
  | { kind: "remount" }
  | { kind: "focus" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("dock" as const), dock: fc.constantFrom("bottom" as const, "right" as const) }),
  fc.constant({ kind: "hide" as const }),
  fc.constant({ kind: "show" as const }),
  fc.constant({ kind: "remount" as const }),
  fc.constant({ kind: "focus" as const }),
);

type Scenario = { moveBefore: boolean; commands: Command[] };

const scenario: fc.Arbitrary<Scenario> = fc.record({
  moveBefore: fc.boolean(),
  commands: fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
});

let mounts = 0;

function Shell() {
  useEffect(() => {
    mounts += 1;
  }, []);
  return <input aria-label="Shell" />;
}

type View = { dock: "bottom" | "right"; shown: boolean; generation: number };

function Slots({ view }: { view: View }) {
  const { host, attach, attached } = useThreadTerminalHost();
  return (
    <>
      {view.shown ? (
        <div key={view.generation}>
          <div data-testid="bottom" ref={view.dock === "bottom" ? attach : undefined} />
          <div data-testid="right" ref={view.dock === "right" ? attach : undefined} />
        </div>
      ) : null}
      <output data-testid="attached">{String(attached)}</output>
      {createPortal(<Shell />, host)}
    </>
  );
}

type MovableNode = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };

async function replay({ moveBefore, commands }: Scenario) {
  mounts = 0;
  if (moveBefore) {
    // Chromium's state-preserving move: unlike insertBefore, it keeps focus.
    (HTMLElement.prototype as MovableNode).moveBefore = function moveBeforeKeepingFocus(node, child) {
      const focused = document.activeElement;
      this.insertBefore(node, child);
      if (focused instanceof HTMLElement && node.contains(focused)) focused.focus();
    };
  }
  let view: View = { dock: "bottom", shown: true, generation: 0 };
  const rendered = render(<Slots view={view} />);
  const settle = () => act(async () => {
    await Promise.resolve();
  });
  await settle();
  const shell = screen.getByRole("textbox", { name: "Shell" });
  let focusHeld = false;
  try {
    for (const [step, cmd] of commands.entries()) {
      const before = view;
      if (cmd.kind === "dock") view = { ...view, dock: cmd.dock };
      else if (cmd.kind === "hide") view = { ...view, shown: false };
      else if (cmd.kind === "show") view = { ...view, shown: true };
      else if (cmd.kind === "remount") view = { ...view, generation: view.generation + 1 };
      else if (view.shown) {
        act(() => shell.focus());
        focusHeld = true;
      }
      rendered.rerender(<Slots view={view} />);
      await settle();
      // Focus survives only a move between two slots that stay on screen,
      // and only where the browser can move a node without reinserting it.
      const moved = before.shown && view.shown && before.generation === view.generation;
      if (!(moved && moveBefore) && (before.dock !== view.dock || !moved)) focusHeld = false;
      const label = `${step}: ${JSON.stringify(cmd)}`;
      const slot = view.shown ? screen.getByTestId(view.dock) : undefined;
      expect({
        label,
        inSlot: slot ? slot.contains(shell) : !shell.isConnected,
        attached: screen.getByTestId("attached").textContent,
        mounts,
        focused: focusHeld ? document.activeElement === shell : true,
      }).toEqual({ label, inSlot: true, attached: String(view.shown), mounts: 1, focused: true });
    }
  } finally {
    rendered.unmount();
    delete (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore;
  }
}

describe("useThreadTerminalHost handoff model", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps a focused shell across a dock change where the browser can move it", () =>
    replay({ moveBefore: true, commands: [{ kind: "focus" }, { kind: "dock", dock: "right" }, { kind: "dock", dock: "bottom" }] }));

  it("follows a new layout box that replaces both slots in one commit", () =>
    replay({ moveBefore: true, commands: [{ kind: "dock", dock: "right" }, { kind: "remount" }, { kind: "dock", dock: "bottom" }] }));

  it("comes back after leaving the thread view", () =>
    replay({ moveBefore: false, commands: [{ kind: "dock", dock: "right" }, { kind: "hide" }, { kind: "dock", dock: "bottom" }, { kind: "show" }] }));

  it("puts the host in the slot the ref names after any order of dock changes, unmounts and remounts", async () => {
    // Five runs in CI. Raise it for a local search: 500 runs found nothing
    // with the deferred removal, and immediate removal fails within 200.
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  });
});
