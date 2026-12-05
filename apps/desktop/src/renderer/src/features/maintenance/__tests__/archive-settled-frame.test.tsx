import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ARCHIVE_SETTLED_AGE_OPTIONS } from "../../navigation/archive-settled";
import { ArchiveSettledLedger } from "../archive-settled-run";
import { ArchiveSettledFrame } from "../ArchiveSettledView";
import { ThreadMaintenanceDialog } from "../ThreadMaintenanceDialog";
import type { ArchiveSettledController, ArchiveSettledState } from "../useArchiveSettledRun";

afterEach(cleanup);

const PROJECT = { key: "/contrived/harbor", kind: "directory", label: "harbor" };

function controller(state: ArchiveSettledState): ArchiveSettledController {
  return { state, find: vi.fn(), toggle: vi.fn(), start: vi.fn(), stop: vi.fn(), reset: vi.fn() };
}

function running(finish: boolean): ArchiveSettledState {
  const ledger = new ArchiveSettledLedger(3);
  ledger.archived({ id: "a", source: "codex", title: "Fence archive reconciliation" }, { key: "codex:a", cleanup: [], cleanupPending: true });
  ledger.archived({ id: "b", source: "codex", title: "MCP bearer token stored flag" }, {
    key: "codex:b", cleanupPending: false,
    cleanup: [{ removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/kept", skippedReason: "Git has it locked." }],
  });
  if (finish) {
    ledger.finishArchiving();
    ledger.cleanupCompleted("codex:a", { cleanup: [] });
  }
  return {
    phase: "running",
    scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT },
    projects: [], selected: new Set(), run: ledger.view(),
  };
}

function frame(state: ArchiveSettledState) {
  const onClose = vi.fn();
  const onMinimize = vi.fn();
  const view = render(
    <ArchiveSettledFrame dialogRef={() => {}} compact controller={controller(state)} directories={[PROJECT]}
      defaultProject={PROJECT} onClose={onClose} onMinimize={onMinimize} />,
  );
  return { onClose, onMinimize, dialog: within(view.getByRole("dialog")) };
}

it("never traps the operator while it archives: Close minimizes and nothing is disabled", () => {
  const { onClose, onMinimize, dialog } = frame(running(false));
  expect(dialog.getByRole("heading").textContent).toBe("Archiving settled threads");
  for (const button of dialog.getAllByRole("button")) expect(button.getAttribute("aria-disabled")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Close; archiving keeps going" }));
  fireEvent.click(dialog.getByRole("button", { name: "Minimize" }));
  expect(onMinimize).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  // Results arrive as one count, not a notice per thread.
  expect(dialog.getByRole("button", { name: /Worktree kept.*Git has it locked.*1/ })).toBeDefined();
  expect(screen.queryByText("Worktree cleanup skipped")).toBeNull();
});

it("closes when finished and lists each kept thread under its reason", () => {
  const { onClose, onMinimize, dialog } = frame(running(true));
  expect(dialog.getByRole("heading").textContent).toBe("Archived 2 settled threads");
  const group = dialog.getByRole("button", { name: /Worktree kept/ });
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(dialog.getByText("MCP bearer token stored flag")).toBeDefined();
  fireEvent.click(dialog.getByRole("button", { name: "Done" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onMinimize).not.toHaveBeenCalled();
});

function dialog(state: ArchiveSettledState) {
  const onClose = vi.fn();
  const onMinimize = vi.fn();
  render(
    <ThreadMaintenanceDialog onClose={onClose} onMinimize={onMinimize}
      settled={{ controller: controller(state), directories: [PROJECT], project: PROJECT, open: true, compact: true }} />,
  );
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  return { onClose, onMinimize };
}

it("cancels the compact confirmation on Escape, as Cancel does", () => {
  const review: ArchiveSettledState = {
    phase: "review", scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT },
    projects: [], selected: new Set(),
  };
  const { onClose, onMinimize } = dialog(review);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onMinimize).not.toHaveBeenCalled();
});

it("only minimizes on Escape while the compact run is archiving", () => {
  const { onClose, onMinimize } = dialog(running(false));
  expect(onMinimize).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});
