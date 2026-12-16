import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  MoveProjectPreflightRequest,
  MoveProjectPreflightResponse,
  MoveProjectRequest,
  MoveProjectResponse,
} from "@pwragent/shared/contracts/navigation";
import { tabEscapes } from "../../../test/tab-walk";
import {
  MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS,
  MoveProjectDialog,
  type MoveProjectTarget,
} from "../MoveProjectDialog";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const SOURCE = "/src/pwrdrvr/PwrSuiteLab";

function preflightResponse(
  request: MoveProjectPreflightRequest,
  patch: Partial<MoveProjectPreflightResponse> = {},
): MoveProjectPreflightResponse {
  return {
    sourcePath: request.sourcePath,
    sourceExists: true,
    sourceIsGitRepo: true,
    sourceIsWorktree: false,
    repositoryKey: "github.com/pwrdrvr/PwrSuiteLab",
    suggestedTargets: [],
    activeMainCheckoutThreadCount: 3,
    worktreeThreadCount: 2,
    settledThreadCount: 1,
    archivedOrHibernatedSnapshotCount: 0,
    linkedWorktreePaths: ["/wt/a", "/wt/b"],
    blockers: [],
    canProceed: Boolean(request.targetPath),
    ...patch,
  };
}

function renderDialog(options: {
  target?: Partial<MoveProjectTarget>;
  preflight?: (request: MoveProjectPreflightRequest) => Promise<MoveProjectPreflightResponse>;
  move?: (request: MoveProjectRequest) => Promise<MoveProjectResponse>;
  pickFolder?: () => Promise<string | undefined>;
} = {}) {
  const preflight = vi.fn(options.preflight ?? (async (request) => preflightResponse(request)));
  const move = vi.fn(options.move ?? (async (request: MoveProjectRequest): Promise<MoveProjectResponse> => ({
    ...request,
    movedOnDisk: request.mode === "move",
    repairedWorktreePaths: ["/wt/a", "/wt/b"],
    movedMainCheckoutThreads: 3,
    skippedThreads: [{ threadId: "t9", title: "Spike", reason: "locked by its owner" }],
    updatedSnapshots: 0,
    warnings: [],
  })));
  const onClose = vi.fn();
  const onMoved = vi.fn();
  render(
    <MoveProjectDialog
      target={{ key: `directory:${SOURCE}`, label: "PwrSuiteLab", path: SOURCE, ...options.target } as MoveProjectTarget & { path: string }}
      preflight={preflight}
      move={move}
      pickFolder={options.pickFolder}
      returnFocus={createRef<HTMLElement>()}
      onClose={onClose}
      onMoved={onMoved}
    />,
  );
  return { preflight, move, onClose, onMoved };
}

const dialog = () => screen.getByRole("dialog", { name: /^(Move|Locate) Project$/ });
const destination = () => screen.getByRole("textbox", { name: /^(New location|Existing folder)$/ });
const primary = (name: RegExp) => within(dialog()).getByRole("button", { name });

it("defaults to Move for a folder on disk and shows what the move touches", async () => {
  const { preflight } = renderDialog();
  await waitFor(() => expect(preflight).toHaveBeenCalledWith({ sourcePath: SOURCE, mode: "move" }));
  expect(screen.getByRole("dialog", { name: "Move Project" })).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /^Move folder/ })).toHaveAttribute("aria-checked", "true");
  const impact = await screen.findByRole("region", { name: "What changes" });
  expect(impact).toHaveTextContent("3threads in the main checkout follow the project");
  expect(impact).toHaveTextContent("2linked worktrees are repaired");
  expect(impact).toHaveTextContent("1settled thread follows through a redirect");
  expect(impact).toHaveTextContent("0archived or hibernated snapshots are updated");
  expect(screen.getByText("github.com/pwrdrvr/PwrSuiteLab")).toBeInTheDocument();
  // No destination yet: nothing to move to.
  expect(primary(/^Move Project$/)).toBeDisabled();
  expect(destination()).toHaveFocus();
});

it("defaults to Already moved when the folder is gone, even before the status poll says so", async () => {
  const { preflight } = renderDialog({
    preflight: async (request) => preflightResponse(request, { sourceExists: false }),
  });
  await waitFor(() => expect(screen.getByRole("radio", { name: /^Already moved/ })).toHaveAttribute("aria-checked", "true"));
  await waitFor(() => expect(preflight).toHaveBeenLastCalledWith({ sourcePath: SOURCE, mode: "relink" }));
  expect(screen.getByRole("dialog", { name: "Locate Project" })).toBeInTheDocument();
  expect(screen.getByText("Not found")).toBeInTheDocument();
  expect(primary(/^Update Location$/)).toBeInTheDocument();
});

it("starts in Relink for a project already known to be missing", async () => {
  const { preflight } = renderDialog({
    target: { gitStatus: { directoryMissing: true } },
    preflight: async (request) => preflightResponse(request, { sourceExists: false }),
  });
  await waitFor(() => expect(preflight).toHaveBeenCalled());
  expect(preflight.mock.calls[0]![0]).toEqual({ sourcePath: SOURCE, mode: "relink" });
});

it("re-checks on every mode or destination change and keeps blocked moves off", async () => {
  vi.useFakeTimers();
  const { preflight } = renderDialog({
    preflight: async (request) => preflightResponse(request, request.targetPath === "/elsewhere/PwrSuiteLab"
      ? {
        canProceed: false,
        blockers: [{ code: "active-turn", message: "“Fix lab lease” is running a turn.", threadId: "t1" }],
      }
      : {}),
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(preflight).toHaveBeenCalledTimes(1);

  fireEvent.change(destination(), { target: { value: "/elsewhere/PwrSuiteLab" } });
  // Typing waits for a pause before asking again.
  await act(async () => { await vi.advanceTimersByTimeAsync(MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS - 1); });
  expect(preflight).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(preflight).toHaveBeenLastCalledWith({ sourcePath: SOURCE, mode: "move", targetPath: "/elsewhere/PwrSuiteLab" });
  expect(within(dialog()).getByRole("list", { name: "Blocked" })).toHaveTextContent("“Fix lab lease” is running a turn.");
  expect(primary(/^Move Project$/)).toBeDisabled();

  fireEvent.click(screen.getByRole("radio", { name: /^Already moved/ }));
  await act(async () => { await vi.advanceTimersByTimeAsync(MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS); });
  expect(preflight).toHaveBeenLastCalledWith({ sourcePath: SOURCE, mode: "relink", targetPath: "/elsewhere/PwrSuiteLab" });

  fireEvent.change(destination(), { target: { value: "/ok/PwrSuiteLab" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS); });
  expect(within(dialog()).queryByRole("list", { name: "Blocked" })).toBeNull();
  expect(primary(/^Update Location$/)).toBeEnabled();
});

it("never sends a relative destination and says what it needs", async () => {
  const { preflight } = renderDialog();
  await waitFor(() => expect(preflight).toHaveBeenCalledTimes(1));
  fireEvent.change(destination(), { target: { value: "code/PwrSuiteLab" } });
  expect(screen.getByText("Enter a full path, starting with / or ~.")).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS + 20));
  expect(preflight.mock.calls.every(([request]) => request.targetPath === undefined)).toBe(true);
  expect(primary(/^Move Project$/)).toBeDisabled();
});

it("uses a suggested checkout as a relink destination", async () => {
  const { preflight } = renderDialog({
    preflight: async (request) => preflightResponse(request, {
      suggestedTargets: [{ path: "/src/github/PwrSuiteLab", label: "PwrSuiteLab", repositoryKey: "github.com/pwrdrvr/pwrsuitelab" }],
    }),
  });
  const suggestion = await screen.findByRole("button", { name: "Use /src/github/PwrSuiteLab" });
  expect(suggestion).toHaveTextContent("Same remote");
  fireEvent.click(suggestion);
  expect(screen.getByRole("radio", { name: /^Already moved/ })).toHaveAttribute("aria-checked", "true");
  expect(destination()).toHaveValue("/src/github/PwrSuiteLab");
  await waitFor(() => expect(preflight).toHaveBeenLastCalledWith({
    sourcePath: SOURCE, mode: "relink", targetPath: "/src/github/PwrSuiteLab",
  }));
  expect(suggestion).toHaveAttribute("aria-pressed", "true");
});

it("Choose Folder places a moved project inside the picked folder, and a relink at it", async () => {
  const pickFolder = vi.fn(async () => "/picked");
  renderDialog({ pickFolder });
  fireEvent.click(screen.getByRole("button", { name: "Choose Folder…" }));
  await waitFor(() => expect(destination()).toHaveValue("/picked/PwrSuiteLab"));
  fireEvent.click(screen.getByRole("radio", { name: /^Already moved/ }));
  fireEvent.click(screen.getByRole("button", { name: "Choose Folder…" }));
  await waitFor(() => expect(destination()).toHaveValue("/picked"));
});

it("shows progress while moving, then a receipt of what changed", async () => {
  let finish!: (response: MoveProjectResponse) => void;
  const { move, onMoved, onClose } = renderDialog({
    move: (request) => new Promise((resolve) => {
      finish = (response) => resolve({ ...response, ...request });
    }),
  });
  fireEvent.change(destination(), { target: { value: "/code/PwrSuiteLab" } });
  await waitFor(() => expect(primary(/^Move Project$/)).toBeEnabled());
  fireEvent.click(primary(/^Move Project$/));
  expect(move).toHaveBeenCalledWith({ sourcePath: SOURCE, targetPath: "/code/PwrSuiteLab", mode: "move" });
  expect(primary(/^Moving…$/)).toBeDisabled();
  expect(within(dialog()).getByRole("button", { name: "Cancel" })).toBeDisabled();
  expect(dialog()).toHaveAttribute("aria-busy", "true");
  // Escape is refused while the move runs.
  fireEvent.keyDown(dialog(), { key: "Escape" });
  expect(onClose).not.toHaveBeenCalled();

  await act(async () => {
    finish({
      sourcePath: SOURCE,
      targetPath: "/code/PwrSuiteLab",
      mode: "move",
      movedOnDisk: true,
      repairedWorktreePaths: ["/wt/a"],
      movedMainCheckoutThreads: 2,
      skippedThreads: [{ threadId: "t9", title: "Spike", reason: "locked by its owner" }],
      updatedSnapshots: 1,
      warnings: ["Could not refresh one remote"],
    });
  });
  const receipt = within(dialog()).getByRole("status");
  expect(receipt).toHaveTextContent("Moved to /code/PwrSuiteLab");
  expect(receipt).toHaveTextContent("2 threads follow the project");
  expect(receipt).toHaveTextContent("1 worktree repaired");
  expect(receipt).toHaveTextContent("1 snapshot updated");
  expect(receipt).toHaveTextContent("Skipped “Spike”: locked by its owner");
  expect(receipt).toHaveTextContent("Could not refresh one remote");
  expect(onMoved).toHaveBeenCalledOnce();
  const done = within(dialog()).getByRole("button", { name: "Done" });
  expect(done).toHaveFocus();
  fireEvent.click(done);
  expect(onClose).toHaveBeenCalledOnce();
});

it("reports a failed move and lets the operator try again", async () => {
  renderDialog({ move: async () => { throw new Error("Destination is not writable"); } });
  fireEvent.change(destination(), { target: { value: "/code/PwrSuiteLab" } });
  await waitFor(() => expect(primary(/^Move Project$/)).toBeEnabled());
  fireEvent.click(primary(/^Move Project$/));
  expect(await screen.findByRole("alert")).toHaveTextContent("Destination is not writable");
  expect(primary(/^Move Project$/)).toBeEnabled();
});

it("keeps Tab inside the dialog", async () => {
  renderDialog({ pickFolder: async () => undefined });
  await screen.findByRole("region", { name: "What changes" });
  expect(tabEscapes(dialog())).toEqual({ forward: [], backward: [] });
});
