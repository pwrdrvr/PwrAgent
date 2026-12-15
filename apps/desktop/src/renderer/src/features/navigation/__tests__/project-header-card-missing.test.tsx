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

it("names a missing checkout, keeps peers, and offers Move or Relink", async () => {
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
  expect(screen.getByText("Studio")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Move or Relink…"));
  expect(onDone).toHaveBeenCalled();
  expect(cardOptions.onMoveProject).toHaveBeenCalledWith(missing, undefined);
});

it("keeps the ordinary card for a checkout on disk", async () => {
  render(<ProjectHeaderCard directory={present} options={options()} onDone={vi.fn()} />);
  await act(async () => undefined);
  expect(screen.getByText("Project")).toBeInTheDocument();
  expect(screen.queryByText(/Missing folder/)).toBeNull();
  expect(screen.queryByText("Move or Relink…")).toBeNull();
  expect(screen.getByText("Show in Finder")).toBeInTheDocument();
  expect(screen.getByText("This Mac")).toBeInTheDocument();
});
