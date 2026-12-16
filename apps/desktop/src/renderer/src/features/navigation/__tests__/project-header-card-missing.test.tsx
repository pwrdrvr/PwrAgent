import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import type { FederationThreadTarget } from "../../chrome/federation-thread-targets";
import { ProjectHeaderCard, type ProjectHeaderCardOptions } from "../ProjectHeaderCard";

/**
 * A project whose checkout is gone from disk. The card says so, keeps the
 * peers that can still start threads, drops the local row that would fail
 * and the reveal that has nothing to show, and offers Move or Relink….
 */

afterEach(cleanup);

const present = {
  key: "directory:/repo/lab",
  label: "PwrSuiteLab",
  path: "/repo/lab",
  kind: "directory",
} as unknown as NavigationDirectoryView;

const missing = {
  ...present,
  gitStatus: { syncState: "status-unavailable", directoryMissing: true },
} as unknown as NavigationDirectoryView;

const peer = {
  instanceId: "peer-1",
  label: "Studio",
  availability: "available",
} as unknown as FederationThreadTarget;

function options(patch: Partial<ProjectHeaderCardOptions> = {}): ProjectHeaderCardOptions {
  return {
    localLabel: "This Mac",
    onStartLocal: vi.fn(),
    onStartOnPeer: vi.fn(),
    revealLabel: "Show in Finder",
    onReveal: vi.fn(),
    onMoveProject: vi.fn(),
    peers: [peer],
    threads: [],
    ...patch,
  };
}

it("names a missing checkout, keeps peers, and offers Locate Folder", async () => {
  const cardOptions = options();
  const onDone = vi.fn();
  render(<ProjectHeaderCard directory={missing} options={cardOptions} onDone={onDone} />);
  await act(async () => undefined);
  expect(screen.getByText("Project · Missing folder")).toBeInTheDocument();
  expect(screen.getByText(/The folder isn't on this machine anymore\./)).toHaveTextContent(
    "Threads on other machines can still start here.",
  );
  expect(screen.queryByText("Show in Finder")).toBeNull();
  expect(screen.queryByText("This Mac")).toBeNull();
  expect(screen.queryByText("Move…")).toBeNull();
  expect(screen.getByText("Studio")).toBeInTheDocument();
  const locate = screen.getByText("Locate Folder…");
  expect(locate).toHaveClass("project-card__action--relink");
  fireEvent.click(locate);
  expect(onDone).toHaveBeenCalled();
  expect(cardOptions.onMoveProject).toHaveBeenCalledWith(missing, undefined);
});

it("offers Move alongside Show in Finder and Copy Path for a checkout on disk", async () => {
  const cardOptions = options();
  const onDone = vi.fn();
  render(<ProjectHeaderCard directory={present} options={cardOptions} onDone={onDone} />);
  await act(async () => undefined);
  expect(screen.getByText("Project")).toBeInTheDocument();
  expect(screen.queryByText(/Missing folder/)).toBeNull();
  expect(screen.queryByText("Locate Folder…")).toBeNull();
  expect(screen.getByText("Show in Finder")).toBeInTheDocument();
  expect(screen.getByText("Copy Path")).toBeInTheDocument();
  expect(screen.getByText("This Mac")).toBeInTheDocument();
  const move = screen.getByText("Move…");
  expect(move).not.toHaveClass("project-card__action--relink");
  fireEvent.click(move);
  expect(onDone).toHaveBeenCalled();
  expect(cardOptions.onMoveProject).toHaveBeenCalledWith(present, undefined);
});

it("omits Move when the window cannot move folders or the row is unconfigured", async () => {
  render(<ProjectHeaderCard directory={present} options={options({ onMoveProject: undefined })} onDone={vi.fn()} />);
  await act(async () => undefined);
  expect(screen.queryByText("Move…")).toBeNull();
  expect(screen.queryByText("Locate Folder…")).toBeNull();
  cleanup();

  const unconfigured = {
    ...present,
    key: "unconfigured-directory:pwrsuitelab",
    path: undefined,
    localAvailability: "unconfigured",
  } as unknown as NavigationDirectoryView;
  render(<ProjectHeaderCard directory={unconfigured} options={options()} onDone={vi.fn()} />);
  await act(async () => undefined);
  expect(screen.queryByText("Move…")).toBeNull();
  expect(screen.queryByText("Locate Folder…")).toBeNull();
});
