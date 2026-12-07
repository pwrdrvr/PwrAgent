import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptActivity } from "../TranscriptActivity";

afterEach(cleanup);

function activity(): AppServerThreadActivityEntry {
  return {
    type: "activity", id: "activity-command", summary: "Ran build", status: "completed",
    turn: { id: "turn", status: "completed" },
    details: [{ id: "command", kind: "command", label: "Ran build", command: { displayCommand: "" } }],
    detailsRef: { backend: "codex", threadId: "thread", turnId: "turn", entryId: "activity-command", revision: "revision" },
  };
}
function full(): AppServerReadThreadResponse {
  return {
    backend: "codex", threadId: "thread", fetchedAt: 100,
    replay: { entries: [{ ...activity(), detailsRef: undefined, details: [{
      id: "command", kind: "command", label: "Ran build", command: { displayCommand: "pnpm build", output: "Complete build output", exitCode: 0 },
    }] }], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
  };
}

it("fetches nothing while collapsed, shares repeated expansion reads and keeps loaded details when collapsed again", async () => {
  let finish: ((value: AppServerReadThreadResponse) => void) | undefined;
  const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>((resolve) => { finish = resolve; }));
  const copyText = vi.fn(async () => undefined);
  render(<TranscriptActivity entry={activity()} desktopApi={{ readThread, copyText }} threadLinkSource={{ backend: "codex", instanceId: "remote-owner" }} />);
  expect(readThread).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ran build" }));
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("status")).toHaveTextContent("Loading activity details");
  fireEvent.click(screen.getByRole("button", { name: "Ran build" }));
  fireEvent.click(screen.getByRole("button", { name: "Ran build" }));
  await act(async () => finish?.(full()));
  expect(readThread).toHaveBeenCalledExactlyOnceWith({
    backend: "codex", threadId: "thread", federationTarget: { scope: "remote", instanceId: "remote-owner" },
    display: { resource: "activity", activity: { turnId: "turn", entryId: "activity-command" } }, viewOnly: true,
  });
  expect(screen.getByText("Complete build output")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Ran build" }));
  fireEvent.click(screen.getByRole("button", { name: "Ran build" }));
  expect(readThread).toHaveBeenCalledTimes(1);
});

it("forwards exact group IDs and retains the base row's timestamps and completed status", async () => {
  const entry = activity();
  entry.createdAt = 1234;
  entry.turn = { id: "turn", status: "completed", startedAt: 1000, completedAt: 2000 };
  entry.detailsRef!.itemIds = ["command"];
  const response = full();
  const returned = response.replay.entries[0] as AppServerThreadActivityEntry;
  returned.createdAt = 9999;
  returned.turn = { id: "turn", status: "in_progress" };
  returned.status = "in_progress";
  const readThread = vi.fn(async () => response);
  const { useTranscriptActivityDetails } = await import("../../../lib/useTranscriptActivityDetails");
  let resolved: AppServerThreadActivityEntry | undefined;
  function Probe() {
    const details = useTranscriptActivityDetails({ entry, expanded: true, desktopApi: { readThread } });
    resolved = details.entry;
    return <span>{details.entry.detailsRef ? "Loading" : "Loaded"}</span>;
  }
  render(<Probe />);
  await screen.findByText("Loaded");
  expect(readThread).toHaveBeenCalledExactlyOnceWith({
    backend: "codex", threadId: "thread", viewOnly: true,
    display: { resource: "activity", activity: { turnId: "turn", entryId: "activity-command", itemIds: ["command"] } },
  });
  expect(resolved).toEqual({ ...entry, details: returned.details, detailsRef: undefined });
});

it("reads the finished sibling on reopen when the owner revises a cached activity", async () => {
  const { useTranscriptActivityDetails } = await import("../../../lib/useTranscriptActivityDetails");
  const entry = activity();
  entry.detailsRef!.itemIds = ["command", "sibling"];
  const updated = { ...entry, detailsRef: { ...entry.detailsRef!, revision: "sibling-finished" } };
  const response = (status: "in_progress" | "completed") => {
    const result = full();
    const group = result.replay.entries[0] as AppServerThreadActivityEntry;
    group.details.push({ id: "sibling", kind: "command", label: "Second command", status,
      command: { displayCommand: "second", output: status === "completed" ? "Final output" : undefined } });
    return result;
  };
  const readThread = vi.fn().mockResolvedValueOnce(response("in_progress")).mockResolvedValueOnce(response("completed"));
  const { result, rerender } = renderHook(
    (props) => useTranscriptActivityDetails({ ...props, desktopApi: { readThread } }),
    { initialProps: { entry, expanded: true } },
  );
  await waitFor(() => expect(result.current.entry.details[1]?.status).toBe("in_progress"));
  rerender({ entry: updated, expanded: false });
  expect(readThread).toHaveBeenCalledTimes(1);
  rerender({ entry: updated, expanded: true });
  await waitFor(() => expect(result.current.entry.details[1]?.command?.output).toBe("Final output"));
  expect(readThread).toHaveBeenCalledTimes(2);
});

it("copies the existing activity summary without fetching hidden details", async () => {
  const readThread = vi.fn(async () => full());
  const copyText = vi.fn(async () => undefined);
  render(<TranscriptActivity entry={activity()} desktopApi={{ readThread, copyText }} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy activity" }));
  await waitFor(() => expect(copyText).toHaveBeenCalledWith("Ran build\nRan build"));
  expect(screen.getByRole("button", { name: "Ran build" })).toHaveAttribute("aria-expanded", "false");
  expect(readThread).not.toHaveBeenCalled();
});

it("offers an explicit retry on failure and ignores a late response from another owner", async () => {
  let finishOld: ((value: AppServerReadThreadResponse) => void) | undefined;
  const readThread = vi.fn()
    .mockImplementationOnce(() => new Promise<AppServerReadThreadResponse>((resolve) => { finishOld = resolve; }))
    .mockRejectedValueOnce(new Error("Owner is unavailable"))
    .mockResolvedValue(full());
  const rendered = render(<TranscriptActivity entry={activity()} expanded desktopApi={{ readThread }} threadLinkSource={{ backend: "codex", instanceId: "old" }} />);
  await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
  rendered.rerender(<TranscriptActivity entry={activity()} expanded desktopApi={{ readThread }} threadLinkSource={{ backend: "codex", instanceId: "new" }} />);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Owner is unavailable"));
  await act(async () => finishOld?.(full()));
  expect(screen.queryByText("Complete build output")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByText("Complete build output")).toBeVisible());
  expect(readThread).toHaveBeenCalledTimes(3);
});

it("waits for sustained pointer or focus intent and reuses a prefetched activity across remounts", async () => {
  vi.useFakeTimers();
  try {
    const readThread = vi.fn(async () => full());
    const card = <TranscriptActivity entry={activity()} desktopApi={{ readThread }} />;
    const first = render(card);
    const toggle = screen.getByRole("button", { name: "Ran build" });
    fireEvent.pointerEnter(toggle);
    await act(() => vi.advanceTimersByTimeAsync(79));
    fireEvent.pointerLeave(toggle);
    fireEvent.focus(toggle);
    await act(() => vi.advanceTimersByTimeAsync(79));
    fireEvent.blur(toggle);
    await act(() => vi.advanceTimersByTimeAsync(80));
    expect(readThread).not.toHaveBeenCalled();
    fireEvent.focus(toggle);
    await act(() => vi.advanceTimersByTimeAsync(80));
    expect(readThread).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    first.unmount();
    render(card);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ran build" })));
    expect(screen.getByText("Complete build output")).toBeVisible();
    expect(readThread).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a retry instead of an empty result when a previously omitted command body is missing", async () => {
  const entry = activity();
  entry.details[0].command!.outputDeferred = true;
  const incomplete = full();
  const row = incomplete.replay.entries[0] as AppServerThreadActivityEntry;
  row.details[0].command!.output = "";
  const readThread = vi.fn().mockResolvedValueOnce(incomplete).mockResolvedValue(full());
  render(<TranscriptActivity entry={entry} expanded desktopApi={{ readThread }} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Saved command output is unavailable");
  expect(screen.queryByText("No output captured.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Complete build output")).toBeVisible();
});

it("waits for expansion before reading native command output even after sustained focus", async () => {
  vi.useFakeTimers();
  try {
    const entry = activity();
    entry.details[0].command!.outputDeferred = true;
    const readThread = vi.fn(async () => full());
    render(<TranscriptActivity entry={entry} desktopApi={{ readThread }} />);
    const toggle = screen.getByRole("button", { name: "Ran build" });
    fireEvent.focus(toggle);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(readThread).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(toggle));
    expect(readThread).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Complete build output")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});
