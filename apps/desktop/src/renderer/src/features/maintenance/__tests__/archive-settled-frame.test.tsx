import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RemoveLockedThreadWorktreeRequest,
  RemoveLockedThreadWorktreeResponse,
  RemoveLockedThreadWorktreesRequest,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ARCHIVE_SETTLED_AGE_OPTIONS } from "../../navigation/archive-settled";
import { ArchiveSettledLedger } from "../archive-settled-run";
import { ArchiveSettledFrame, archiveSettledStatus } from "../ArchiveSettledView";
import { ThreadMaintenanceMinimizedNotice } from "../ThreadMaintenanceMinimizedNotice";
import { ThreadMaintenanceDialog } from "../ThreadMaintenanceDialog";
import type { ArchiveSettledController, ArchiveSettledState } from "../useArchiveSettledRun";

afterEach(cleanup);

const PROJECT = { key: "/contrived/harbor", kind: "directory", label: "harbor" };

function controller(state: ArchiveSettledState): ArchiveSettledController {
  return {
    state,
    find: vi.fn(),
    toggle: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(),
    startUnlock: vi.fn(() => true),
    recordUnlock: vi.fn(),
  };
}

function running(finish: boolean): Extract<ArchiveSettledState, { phase: "running" }> {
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

function frame(state: ArchiveSettledState, compact = true) {
  const onClose = vi.fn();
  const onMinimize = vi.fn();
  const view = render(
    <ArchiveSettledFrame dialogRef={() => {}} compact={compact} controller={controller(state)} directories={[PROJECT]}
      defaultProject={PROJECT} onClose={onClose} onMinimize={onMinimize} />,
  );
  return { onClose, onMinimize, dialog: within(view.getByRole("dialog")) };
}

it("makes no age claim when no project has an available tray", () => {
  const { dialog } = frame({
    phase: "review", scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT] },
    projects: [], selected: new Set(),
  }, false);
  expect(dialog.getByText("No settled threads available to archive.")).toBeInTheDocument();
  expect(dialog.queryByRole("alert")).toBeNull();
});

it("lists unconfirmed threads without calling them failed or still in Settled", () => {
  const ledger = new ArchiveSettledLedger(1);
  ledger.failed("remote:peer:codex:a", { id: "a", source: "codex", title: "Harbor" }, "Federation peer peer disconnected.");
  ledger.finishArchiving();
  const { dialog } = frame({ ...running(true), run: ledger.view() });
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(dialog.queryAllByText(/not archived|stayed in Settled/i)).toHaveLength(0);
  fireEvent.click(dialog.getByRole("button", { name: /Unconfirmed/ }));
  expect(dialog.getByText("Harbor")).toBeInTheDocument();
});

it("keeps a minimized run neutral when the archive reply was lost", () => {
  const ledger = new ArchiveSettledLedger(1);
  ledger.failed("remote:peer:codex:a", { id: "a", source: "codex", title: "Harbor" }, "Federation peer “Studio” is not connected.");
  ledger.finishArchiving();
  const settled = controller({ ...running(true), run: ledger.view() });
  const view = render(<ThreadMaintenanceMinimizedNotice settled={settled} controller={{
    session: { id: 1, minimized: true, noticeHidden: false },
    status: archiveSettledStatus(settled),
    report: vi.fn(), launch: vi.fn(), expand: vi.fn(), minimize: vi.fn(), restore: vi.fn(), hideNotice: vi.fn(), discard: vi.fn(),
  }} />);
  expect(view.container).toHaveTextContent("1 unconfirmed");
  expect(view.container.querySelector(".app-notice-toast__dot")).toHaveClass("status-dot--neutral");
});

it("does not claim an ineligible age match is too young or running", () => {
  const { dialog } = frame({
    phase: "review", scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT },
    projects: [{ directory: PROJECT, plan: {
      archiveOrder: [], matchedRoots: [], prerequisiteKeysByThreadKey: new Map(), totalCount: 0, descendantCount: 0, skippedCount: 1,
    } }], selected: new Set(),
  });
  expect(dialog.getByText(/1 settled thread/)).not.toHaveTextContent(/running or queued|are older than/);
});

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

function lockedLedger(options: {
  finish?: boolean;
  lockReason?: string;
  includeSnapshotLimit?: boolean;
  remoteInstanceId?: string;
} = {}): ArchiveSettledLedger {
  const { finish = true, lockReason = "release prep, do not remove", includeSnapshotLimit = true, remoteInstanceId } = options;
  const ledger = new ArchiveSettledLedger(includeSnapshotLimit ? 3 : 2);
  ledger.archived(
    {
      id: "t-locked",
      source: "codex",
      title: "MCP bearer token stored flag",
      ...(remoteInstanceId ? { federationTarget: { scope: "remote", instanceId: remoteInstanceId } } : {}),
    },
    {
      key: "codex:t-locked",
      cleanupPending: false,
      cleanup: [{
        removedWorktree: false,
        deletedBranch: false,
        worktreePath: "/contrived/worktrees/mxb3/harbor",
        skippedReason: "Locked worktree",
        kept: { reason: "worktree-locked", worktreePath: "/contrived/worktrees/mxb3/harbor", lockReason },
      }],
    },
  );
  if (includeSnapshotLimit) {
    ledger.archived({ id: "t-limit", source: "codex", title: "Large build output" }, {
      key: "codex:t-limit",
      cleanupPending: false,
      cleanup: [{
        removedWorktree: false,
        deletedBranch: false,
        worktreePath: "/contrived/worktrees/big/harbor",
        skippedReason: "Uncommitted changes over the snapshot limit.",
      }],
    });
  }
  ledger.archived({ id: "t-pending", source: "codex", title: "Fence archive reconciliation" }, {
    key: "codex:t-pending",
    cleanup: [],
    cleanupPending: true,
  });
  if (finish) {
    ledger.finishArchiving();
    ledger.cleanupCompleted("codex:t-pending", { cleanup: [] });
  }
  return ledger;
}

function makeUnlockApi(
  handler: (request: RemoveLockedThreadWorktreeRequest) => Promise<RemoveLockedThreadWorktreeResponse>,
) {
  return {
    removeLockedThreadWorktrees: vi.fn(async (request: RemoveLockedThreadWorktreesRequest) => ({
      results: await Promise.all(request.worktrees.map(handler)),
    })),
  } as unknown as DesktopApi;
}

function StatefulMaintenanceDialog(props: {
  ledger: ArchiveSettledLedger;
  compact: boolean;
  desktopApi?: DesktopApi;
}) {
  const [run, setRun] = useState(() => props.ledger.view());
  const state: ArchiveSettledState = {
    phase: "running",
    scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT },
    projects: [],
    selected: new Set(),
    run,
  };
  const settledController: ArchiveSettledController = {
    state,
    find: vi.fn(),
    toggle: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(),
    startUnlock: (order, groups) => {
      if (groups && !props.ledger.ownsGroups(groups)) return false;
      if (!props.ledger.startUnlock(order)) return false;
      setRun(props.ledger.view());
      return true;
    },
    recordUnlock: (order, item, groups) => {
      if (groups && !props.ledger.ownsGroups(groups)) return;
      props.ledger.recordUnlock(order, item);
      setRun(props.ledger.view());
    },
  };
  return (
    <ThreadMaintenanceDialog
      {...(props.desktopApi ? { desktopApi: props.desktopApi } : {})}
      onClose={vi.fn()}
      onMinimize={vi.fn()}
      settled={{
        controller: settledController,
        directories: [PROJECT],
        project: PROJECT,
        open: true,
        compact: props.compact,
      }}
    />
  );
}

describe("Unlock and Remove in Archive Settled outcomes", () => {
  it("offers Unlock and Remove only on locked kept rows once finished, in both compact and full views", () => {
    const desktopApi = makeUnlockApi(async (request) => ({ status: "removed", worktreePath: request.worktreePath }));
    for (const compact of [true, false]) {
      cleanup();
      render(<StatefulMaintenanceDialog ledger={lockedLedger({ finish: false })} compact={compact} desktopApi={desktopApi} />);
      const busyDialog = within(screen.getByRole("dialog"));
      fireEvent.click(busyDialog.getByRole("button", { name: /Git has it locked: release prep/ }));
      expect(busyDialog.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();

      cleanup();
      render(<StatefulMaintenanceDialog ledger={lockedLedger({ finish: true })} compact={compact} desktopApi={desktopApi} />);
      const doneDialog = within(screen.getByRole("dialog"));
      fireEvent.click(doneDialog.getByRole("button", { name: /Git has it locked: release prep/ }));
      fireEvent.click(doneDialog.getByRole("button", { name: /Uncommitted changes over the snapshot limit/ }));
      expect(doneDialog.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" })).toBeEnabled();
      expect(doneDialog.queryByRole("button", { name: "Unlock and remove Large build output" })).toBeNull();
    }
  });

  it("calls removeLockedThreadWorktrees with the exact lock reason, updates the row to Removed, and persists across tab switches", async () => {
    let answer: (response: RemoveLockedThreadWorktreeResponse) => void = () => {};
    const desktopApi = makeUnlockApi(async () => await new Promise<RemoveLockedThreadWorktreeResponse>((resolve) => {
      answer = resolve;
    }));
    render(<StatefulMaintenanceDialog ledger={lockedLedger({ includeSnapshotLimit: false })} compact={false} desktopApi={desktopApi} />);
    const dialogEl = within(screen.getByRole("dialog"));
    expect(dialogEl.getByText(/1 kept/)).toBeInTheDocument();

    fireEvent.click(dialogEl.getByRole("button", { name: /Git has it locked: release prep/ }));
    const button = dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" });
    fireEvent.click(button);

    expect(desktopApi.removeLockedThreadWorktrees).toHaveBeenCalledWith({
      worktrees: [{
        backend: "codex",
        threadId: "t-locked",
        worktreePath: "/contrived/worktrees/mxb3/harbor",
        approvedLockReason: "release prep, do not remove",
      }],
    });
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Removing…");

    await act(async () => {
      answer({ status: "removed", worktreePath: "/contrived/worktrees/mxb3/harbor" });
    });

    await waitFor(() => expect(dialogEl.getByText("Removed")).toBeInTheDocument());
    expect(dialogEl.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();
    expect(dialogEl.queryByText(/1 kept/)).toBeNull();

    // Switching tabs and coming back keeps the updated Removed outcome.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Combined" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Settled threads" }));
    const reopened = within(screen.getByRole("dialog"));
    fireEvent.click(reopened.getByRole("button", { name: /Git has it locked: release prep/ }));
    expect(reopened.getByText("Removed")).toBeInTheDocument();
    expect(reopened.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();
  });

  it("shows a changed lock and sends the new lock text on retry", async () => {
    const desktopApi = makeUnlockApi(async () => ({
      status: "kept",
      worktreePath: "/contrived/worktrees/mxb3/harbor",
      reason: "Locked worktree",
      kept: { reason: "worktree-locked", worktreePath: "/contrived/worktrees/mxb3/harbor", lockReason: "hotfix in progress" },
    }));
    render(<StatefulMaintenanceDialog ledger={lockedLedger({ includeSnapshotLimit: false })} compact desktopApi={desktopApi} />);
    const dialogEl = within(screen.getByRole("dialog"));
    fireEvent.click(dialogEl.getByRole("button", { name: /Git has it locked: release prep/ }));

    await act(async () => {
      fireEvent.click(dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" }));
    });
    await dialogEl.findByText("hotfix in progress");

    await act(async () => {
      fireEvent.click(dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" }));
    });
    expect(desktopApi.removeLockedThreadWorktrees).toHaveBeenLastCalledWith({
      worktrees: [expect.objectContaining({ approvedLockReason: "hotfix in progress" })],
    });
  });

  it("handles failure, non-lock kept, empty lock reason, and federated targets", async () => {
    const failingApi = makeUnlockApi(async () => ({
      status: "failed",
      worktreePath: "/contrived/worktrees/mxb3/harbor",
      message: "Permission denied",
    }));
    render(<StatefulMaintenanceDialog
      ledger={lockedLedger({ lockReason: "", includeSnapshotLimit: false, remoteInstanceId: "peer-west" })}
      compact
      desktopApi={failingApi}
    />);
    const dialogEl = within(screen.getByRole("dialog"));
    fireEvent.click(dialogEl.getByRole("button", { name: /Git has it locked\./ }));

    await act(async () => {
      fireEvent.click(dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" }));
    });
    expect(failingApi.removeLockedThreadWorktrees).toHaveBeenCalledWith({
      federationTarget: { scope: "remote", instanceId: "peer-west" },
      worktrees: [{
        backend: "codex",
        threadId: "t-locked",
        worktreePath: "/contrived/worktrees/mxb3/harbor",
        approvedLockReason: "",
      }],
    });
    await waitFor(() => expect(dialogEl.getByText("Removal failed")).toBeInTheDocument());
    expect(dialogEl.getByText(/Permission denied/)).toBeInTheDocument();
    expect(dialogEl.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();

    cleanup();
    const keptOtherApi = makeUnlockApi(async () => ({
      status: "kept",
      worktreePath: "/contrived/worktrees/mxb3/harbor",
      reason: "Another thread uses this worktree.",
    }));
    render(<StatefulMaintenanceDialog ledger={lockedLedger({ includeSnapshotLimit: false })} compact desktopApi={keptOtherApi} />);
    const otherDialog = within(screen.getByRole("dialog"));
    fireEvent.click(otherDialog.getByRole("button", { name: /Git has it locked: release prep/ }));
    await act(async () => {
      fireEvent.click(otherDialog.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" }));
    });
    await waitFor(() => expect(otherDialog.getByText("Another thread uses this worktree.")).toBeInTheDocument());
    expect(otherDialog.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();
  });

  it("keeps in-flight pending state across tab switches and blocks synchronous double-clicks", async () => {
    let answer: (response: RemoveLockedThreadWorktreeResponse) => void = () => {};
    const desktopApi = makeUnlockApi(async () => await new Promise<RemoveLockedThreadWorktreeResponse>((resolve) => {
      answer = resolve;
    }));
    render(<StatefulMaintenanceDialog ledger={lockedLedger({ includeSnapshotLimit: false })} compact={false} desktopApi={desktopApi} />);
    const dialogEl = within(screen.getByRole("dialog"));
    fireEvent.click(dialogEl.getByRole("button", { name: /Git has it locked: release prep/ }));
    const button = dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" });

    // Two synchronous clicks in one tick must send only a single IPC.
    act(() => {
      button.click();
      button.click();
    });
    expect(desktopApi.removeLockedThreadWorktrees).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Removing…");

    // Switching tabs while the removal is in flight keeps the button disabled.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Combined" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Settled threads" }));
    const reopened = within(screen.getByRole("dialog"));
    fireEvent.click(reopened.getByRole("button", { name: /Git has it locked: release prep/ }));
    const reopenedButton = reopened.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" });
    expect(reopenedButton).toBeDisabled();
    expect(reopenedButton).toHaveTextContent("Removing…");
    fireEvent.click(reopenedButton);
    expect(desktopApi.removeLockedThreadWorktrees).toHaveBeenCalledTimes(1);

    await act(async () => {
      answer({ status: "removed", worktreePath: "/contrived/worktrees/mxb3/harbor" });
    });
    await waitFor(() => expect(reopened.getByText("Removed")).toBeInTheDocument());
    expect(reopened.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();
    expect(reopened.queryByText(/1 kept/)).toBeNull();
  });

  it("prefers a newer ledger Removed state over a stale local relocked result", async () => {
    const ledger = lockedLedger({ includeSnapshotLimit: false });
    const desktopApi = makeUnlockApi(async () => ({
      status: "kept",
      worktreePath: "/contrived/worktrees/mxb3/harbor",
      reason: "Locked worktree",
      kept: { reason: "worktree-locked", worktreePath: "/contrived/worktrees/mxb3/harbor", lockReason: "hotfix in progress" },
    }));
    const state = (run = ledger.view()): ArchiveSettledState => ({
      phase: "running",
      scope: { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT },
      projects: [],
      selected: new Set(),
      run,
    });
    const view = render(
      <ArchiveSettledFrame dialogRef={() => {}} compact controller={controller(state())} directories={[PROJECT]}
        defaultProject={PROJECT} desktopApi={desktopApi} onClose={vi.fn()} />,
    );
    const dialogEl = within(view.getByRole("dialog"));
    fireEvent.click(dialogEl.getByRole("button", { name: /Git has it locked: release prep/ }));
    await act(async () => {
      fireEvent.click(dialogEl.getByRole("button", { name: "Unlock and remove MCP bearer token stored flag" }));
    });
    await dialogEl.findByText("hotfix in progress");

    // Another surface records a completed removal on the shared ledger.
    ledger.recordUnlock(0, {
      itemId: "0", step: "threads", action: "removeCheckout", object: "MCP bearer token stored flag",
      backend: "codex", threadId: "t-locked", path: "/contrived/worktrees/mxb3/harbor",
      status: "done", finishedOrder: 2, finishedAt: Date.now(),
    });
    view.rerender(
      <ArchiveSettledFrame dialogRef={() => {}} compact controller={controller(state())} directories={[PROJECT]}
        defaultProject={PROJECT} desktopApi={desktopApi} onClose={vi.fn()} />,
    );
    expect(dialogEl.getByText("Removed")).toBeInTheDocument();
    expect(dialogEl.queryByRole("button", { name: /Unlock and remove/i })).toBeNull();
  });
});

it("offers Try again when discovery reports an error and re-runs the same scope", () => {
  const scope = { option: ARCHIVE_SETTLED_AGE_OPTIONS[1]!, directories: [PROJECT], project: PROJECT };
  const ctrl = controller({
    phase: "review",
    scope,
    projects: [{ directory: PROJECT, error: "Reading settled threads timed out. No threads were archived." }],
    selected: new Set(),
  });
  const view = render(
    <ArchiveSettledFrame dialogRef={() => {}} compact controller={ctrl} directories={[PROJECT]}
      defaultProject={PROJECT} onClose={vi.fn()} />,
  );
  const dialogEl = within(view.getByRole("dialog"));
  expect(dialogEl.getByRole("alert")).toHaveTextContent(/timed out/i);
  fireEvent.click(dialogEl.getByRole("button", { name: "Try again" }));
  expect(ctrl.find).toHaveBeenCalledTimes(1);
  expect(ctrl.find).toHaveBeenCalledWith(scope);
});
