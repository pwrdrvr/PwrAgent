import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SettleDirectoryUnpinnedResponse } from "@pwragent/shared/contracts/thread-settle";
import { SettleUnpinnedDialog } from "../SettleUnpinnedDialog";

/**
 * Settle Unpinned… settles exactly the confirmed list, and the owner skips
 * any thread that changed since the list was read. The dialog closes only
 * when everything confirmed was settled; otherwise it says how many stayed.
 */

afterEach(cleanup);

const preview: SettleDirectoryUnpinnedResponse = {
  directoryKey: "directory:/repo",
  candidates: [
    { backend: "codex", threadId: "a", title: "First" },
    { backend: "codex", threadId: "b", title: "Second" },
  ],
  skippedBusy: 0,
};

function renderDialog(settled: number) {
  const onClose = vi.fn();
  const settle = vi.fn(async (_directory: unknown, threads?: unknown[]) =>
    threads ? { ...preview, settled } : preview);
  render(<SettleUnpinnedDialog directory={{ key: "directory:/repo", label: "repo" }} settle={settle} onClose={onClose} />);
  return { onClose, settle };
}

it("closes once every confirmed thread is settled", async () => {
  const { onClose, settle } = renderDialog(2);
  fireEvent.click(await screen.findByRole("button", { name: "Settle 2 threads" }));
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(settle).toHaveBeenLastCalledWith({ key: "directory:/repo", label: "repo" }, preview.candidates);
});

it("says how many stayed when the owner skipped threads that changed", async () => {
  const { onClose } = renderDialog(1);
  fireEvent.click(await screen.findByRole("button", { name: "Settle 2 threads" }));
  expect(await screen.findByRole("heading", { name: "Settled 1 thread in repo" })).toBeInTheDocument();
  expect(screen.getByText("1 thread changed since this list was read and stays where it was.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Settle/ })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});
