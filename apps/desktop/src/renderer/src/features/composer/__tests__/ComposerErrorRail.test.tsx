import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerErrorRail, type ComposerErrorEntry } from "../ComposerErrorRail";
import { turnFailureAcknowledgements, turnFailureScopeKey } from "../../notifications/turn-failure-acknowledgements";
import {
  cleanComposerErrorMessage,
  summarizeComposerError,
} from "../composer-error-message";

afterEach(cleanup);

const CLIXML =
  '#< CLIXML\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN></Obj></Objs>';

describe("composer error message cleanup", () => {
  it("drops the IPC wrapper and PowerShell progress stream", () => {
    const raw =
      `Error invoking remote method 'agent:set-codex-thread-environment': Error: handler_failed: Codex environment command exited with 1: check-node-version\n${CLIXML}`;
    expect(cleanComposerErrorMessage(raw)).toBe(
      "Codex environment command exited with 1: check-node-version",
    );
  });

  it("keeps a short single-line message as its own summary", () => {
    expect(summarizeComposerError("Choose a project to review.")).toEqual({
      summary: "Choose a project to review.",
    });
  });

  it("offers the whole message when more than the first line exists", () => {
    const result = summarizeComposerError("Setup failed\nnpm ERR! network timeout");
    expect(result.summary).toBe("Setup failed");
    expect(
      summarizeComposerError("Command exited with 1:\n. step").summary,
    ).toBe("Command exited with 1");
    expect(result.detail).toBe("Setup failed\nnpm ERR! network timeout");
  });
});

describe("ComposerErrorRail", () => {
  const entry = (
    overrides: Partial<ComposerErrorEntry> = {},
  ): ComposerErrorEntry => ({
    id: "environment",
    label: "Environment error",
    message: "Setup failed\nnpm ERR! network timeout",
    ...overrides,
  });

  it("renders nothing without a message", () => {
    const { container } = render(
      <ComposerErrorRail entries={[entry({ message: undefined })]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("broadcasts inline dismissal of a linked turn failure", () => {
    const scope = turnFailureScopeKey("codex", "rail-failure-fixture");
    turnFailureAcknowledgements.report(scope, "rail-failed-turn", "Capacity");
    const acknowledged = vi.fn();
    const unsubscribe = turnFailureAcknowledgements.subscribeDismissals(acknowledged);
    try {
      render(<ComposerErrorRail failureScope={scope} entries={[entry({ message: "Capacity" })]} />);
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(acknowledged).toHaveBeenCalledExactlyOnceWith("rail-failed-turn");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("dismisses one error without hiding another", () => {
    render(
      <ComposerErrorRail
        entries={[
          entry(),
          entry({ id: "action", label: "Action failed", message: "Nope." }),
        ]}
      />,
    );
    const rows = screen.getAllByRole("alert");
    expect(rows).toHaveLength(2);

    fireEvent.click(rows[0]!.querySelector("button.composer__queued-env-action-dismiss")!);

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByText("Nope.")).toBeInTheDocument();
  });

  it("shows a dismissed source again when it reports a new message", () => {
    const { rerender } = render(<ComposerErrorRail entries={[entry()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(<ComposerErrorRail entries={[entry({ message: "Different failure." })]} />);
    expect(screen.getByText("Different failure.")).toBeInTheDocument();
  });

  it("presents a new error occurrence without a follow-up cleanup commit", () => {
    const onRender = vi.fn();
    const rail = (occurrence: number) => (
      <Profiler id="error-rail" onRender={onRender}>
        <ComposerErrorRail entries={[entry({ occurrence })]} />
      </Profiler>
    );
    const { rerender } = render(rail(1));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    onRender.mockClear();

    rerender(rail(2));

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  it("does not carry a dismissal into another thread with the same error", () => {
    const { rerender } = render(
      <ComposerErrorRail failureScope="codex:thread-one" entries={[entry()]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(<ComposerErrorRail failureScope="codex:thread-two" entries={[entry()]} />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("isolates launchpad dismissals by scopeKey even when failureScope is undefined", () => {
    const { rerender } = render(
      <ComposerErrorRail scopeKey="launchpad:dir-one" entries={[entry({ id: "launchpad", label: "Couldn't start thread" })]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(
      <ComposerErrorRail scopeKey="launchpad:dir-two" entries={[entry({ id: "launchpad", label: "Couldn't start thread" })]} />,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("keeps a dismissed persisted error hidden after switching away and back, until it clears", () => {
    const persisted = entry({ id: "agent-change", label: "Agent change failed", message: "Agent change failed: offline" });
    const { rerender } = render(
      <ComposerErrorRail scopeKey="codex:thread-one" failureScope="codex:thread-one" entries={[persisted]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(
      <ComposerErrorRail scopeKey="codex:thread-two" failureScope="codex:thread-two" entries={[{ ...persisted, message: undefined }]} />,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(
      <ComposerErrorRail scopeKey="codex:thread-one" failureScope="codex:thread-one" entries={[persisted]} />,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    // Clearing the persisted error on thread-one allows a future failure with the same message to show.
    rerender(
      <ComposerErrorRail scopeKey="codex:thread-one" failureScope="codex:thread-one" entries={[{ ...persisted, message: undefined }]} />,
    );
    rerender(
      <ComposerErrorRail scopeKey="codex:thread-one" failureScope="codex:thread-one" entries={[persisted]} />,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("invokes entry.onDismiss when the operator dismisses the row", () => {
    const onDismiss = vi.fn();
    render(<ComposerErrorRail scopeKey="codex:thread-one" entries={[entry({ onDismiss })]} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a dismissal when unchanged entries are recreated by background updates", () => {
    const onRender = vi.fn();
    const rail = () => (
      <Profiler id="error-rail" onRender={onRender}>
        <ComposerErrorRail entries={[entry()]} />
      </Profiler>
    );
    const { rerender } = render(rail());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    onRender.mockClear();

    for (let update = 0; update < 60; update += 1) {
      rerender(rail());
    }

    expect(screen.queryByRole("alert")).toBeNull();
    expect(onRender).toHaveBeenCalledTimes(60);
  });

  it("shows the same message again after the source cleared in between", () => {
    const { rerender } = render(<ComposerErrorRail entries={[entry()]} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    rerender(<ComposerErrorRail entries={[entry({ message: undefined })]} />);
    rerender(<ComposerErrorRail entries={[entry()]} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("copies the raw message, not the cleaned one", async () => {
    const copyText = vi.fn().mockResolvedValue(undefined);
    const raw = "Error invoking remote method 'x': Error: Boom";
    render(
      <ComposerErrorRail
        desktopApi={{ copyText }}
        entries={[entry({ message: raw })]}
      />,
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Copy error: Environment error" }),
      );
    });
    expect(copyText).toHaveBeenCalledWith(raw);
  });

  it("has no disclosure button for a message with nothing more to show", () => {
    render(
      <ComposerErrorRail entries={[entry({ message: "Choose a project to review." })]} />,
    );
    expect(screen.queryByRole("button", { expanded: false })).toBeNull();
  });

  it("does not toggle the row when the copy or dismiss buttons are used", async () => {
    render(<ComposerErrorRail entries={[entry()]} />);
    const toggle = screen.getByRole("button", { expanded: false });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Copy error/ }));
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/npm ERR! network timeout/)).toBeInTheDocument();
  });
});

describe("ComposerErrorRail occurrences", () => {
  it("shows an identical message again when its occurrence changes", () => {
    const at = (occurrence: number) => [
      { id: "action", label: "Action failed", message: "Choose a project.", occurrence },
    ];
    const { rerender } = render(<ComposerErrorRail entries={at(1)} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<ComposerErrorRail entries={at(3)} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
