import "@testing-library/jest-dom/vitest";
import { act, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadTerminalHost } from "../ThreadTerminalPanels";

let mounts = 0;

/** Stands in for the terminal panels: counts its mounts, the way xterm would
 *  be torn down and rebuilt. */
function Probe() {
  useEffect(() => {
    mounts += 1;
  }, []);
  return <input aria-label="Shell" />;
}

/** ThreadView's two slots: the host's ref moves between them. */
function Slots({ dock, shown = true }: { dock: "bottom" | "right"; shown?: boolean }) {
  const { host, attach, attached } = useThreadTerminalHost();
  return (
    <>
      {shown ? (
        <>
          <div data-testid="bottom" ref={dock === "bottom" ? attach : undefined} />
          <div data-testid="right" ref={dock === "right" ? attach : undefined} />
        </>
      ) : null}
      <output data-testid="attached">{String(attached)}</output>
      {createPortal(<Probe />, host)}
    </>
  );
}

async function settle() {
  // The slot letting go waits a microtask before taking the host down.
  await act(async () => {
    await Promise.resolve();
  });
}

describe("useThreadTerminalHost", () => {
  afterEach(() => {
    mounts = 0;
    vi.restoreAllMocks();
    delete (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore;
  });

  it("carries the terminal between the bottom and right slots without remounting it", async () => {
    const view = render(<Slots dock="bottom" />);
    await settle();
    const shell = screen.getByRole("textbox", { name: "Shell" });
    expect(screen.getByTestId("bottom")).toContainElement(shell);
    expect(mounts).toBe(1);

    view.rerender(<Slots dock="right" />);
    await settle();
    expect(screen.getByTestId("right")).toContainElement(shell);
    expect(screen.getByTestId("bottom")).toBeEmptyDOMElement();
    expect(screen.getByRole("textbox", { name: "Shell" })).toBe(shell);
    expect(screen.getByTestId("attached")).toHaveTextContent("true");

    view.rerender(<Slots dock="bottom" />);
    await settle();
    expect(screen.getByTestId("bottom")).toContainElement(shell);
    expect(mounts).toBe(1);
  });

  // `moveBefore` keeps the shell's focus across the move, where removing and
  // inserting the host would drop it to the page.
  it("moves the host with moveBefore while both slots are on screen", async () => {
    const moveBefore = vi.fn(function (this: HTMLElement, node: Node, child: Node | null) {
      this.insertBefore(node, child);
    });
    (HTMLElement.prototype as { moveBefore?: unknown }).moveBefore = moveBefore;
    const view = render(<Slots dock="bottom" />);
    await settle();
    view.rerender(<Slots dock="right" />);
    await settle();
    expect(moveBefore).toHaveBeenCalledTimes(1);
    expect(moveBefore.mock.contexts[0]).toBe(screen.getByTestId("right"));
  });

  it("takes the host down once no slot holds it", async () => {
    const view = render(<Slots dock="right" />);
    await settle();
    const shell = screen.getByRole("textbox", { name: "Shell" });
    view.rerender(<Slots dock="right" shown={false} />);
    await settle();
    expect(shell.isConnected).toBe(false);
    expect(screen.getByTestId("attached")).toHaveTextContent("false");

    view.rerender(<Slots dock="bottom" />);
    await settle();
    expect(screen.getByTestId("bottom")).toContainElement(shell);
    expect(mounts).toBe(1);
  });
});
