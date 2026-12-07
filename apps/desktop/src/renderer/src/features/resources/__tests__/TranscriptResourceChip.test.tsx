import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ResourceAllocation } from "@pwragent/shared/contracts/resource-checkouts";
import { buildPreviewSnapshot } from "../preview/resource-checkouts-preview";
import { TranscriptResourceChip } from "../TranscriptResourceChip";
import { TranscriptResourceProvider } from "../transcript-resource-context";
import { pressTab } from "../../../test/tab-walk";
import { formatTranscriptTime } from "../../../lib/transcript-time";

afterEach(() => { cleanup(); vi.useRealTimers(); });

function setup() {
  const snapshot = buildPreviewSnapshot(1_800_000_000_000);
  const resource = snapshot.resources[0]!;
  const first = resource.allocations[0]!;
  const second = { ...first, allocationId: "a-second-allocation-for-the-same-thread", generation: first.generation + 1 };
  const catalog = (...grants: ResourceAllocation[]) => ({
    ...snapshot, resources: [{ ...resource, allocations: grants }],
  });
  const read = vi.fn(async () => catalog(first));
  const api = { readResourceCheckouts: read, openResourceCheckoutsWindow: vi.fn(async () => {}) };
  function thread(...grants: ResourceAllocation[]) {
    return <TranscriptResourceProvider read={read}>
      {grants.map((grant) => <TranscriptResourceChip key={grant.allocationId} checkout={{
        name: resource.displayName, resourceId: resource.resourceId, detail: "", requestKey: "bench",
        allocation: { id: grant.allocationId, generation: grant.generation, epoch: grant.authorityEpoch },
      }} failed={false} threadId="thr-index" backend="codex" api={api} />)}
    </TranscriptResourceProvider>;
  }
  return { snapshot, resource, first, second, catalog, read, thread };
}

it("a new notification waits for a catalog read started after its arrival", async () => {
  const { first, second, read, catalog, thread } = setup();
  const view = render(thread(first));
  await act(async () => {});
  let complete!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { complete = () => resolve(catalog(second)); }));
  view.rerender(thread(first, second));
  const chips = screen.getAllByRole("button", { name: /resource / });
  expect(chips[1]).toHaveAccessibleName(/resource status unknown$/);
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => complete());
  expect(chips[1]).toHaveAccessibleName(/resource held$/);
  expect(chips[0]).toHaveAccessibleName(/resource released$/);
});

it("coalesces arrivals during a read and never confirms a new notification from the older response", async () => {
  const { first, second, read, catalog, thread } = setup();
  const third = { ...second, allocationId: "third", generation: second.generation + 1 };
  let finishFirst!: () => void;
  let failSecond!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = () => resolve(catalog(first)); }));
  read.mockImplementationOnce(() => new Promise((_, reject) => { failSecond = () => reject(new Error("offline")); }));
  const view = render(thread(first));
  view.rerender(thread(first, second));
  view.rerender(thread(first, second, third));
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => finishFirst());
  expect(read).toHaveBeenCalledTimes(2);
  const chips = screen.getAllByRole("button");
  expect(chips[0]).toHaveAccessibleName(/resource held$/);
  expect(chips[2]).toHaveAccessibleName(/resource status unknown$/);
  await act(async () => failSecond());
  fireEvent.click(chips[2]!);
  expect(within(screen.getByRole("dialog")).getByText("Current status unavailable")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps a previous notification’s first-read failure off a newly arriving grant", async () => {
  const { first, second, read, catalog, thread } = setup();
  read.mockRejectedValueOnce(new Error("offline"));
  const view = render(thread(first));
  await act(async () => {});
  let finish!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(catalog(second)); }));
  view.rerender(thread(first, second));
  const chip = screen.getAllByRole("button")[1]!;
  fireEvent.click(chip);
  expect(within(screen.getByRole("dialog")).getByText("Reading current status…")).toBeVisible();
  await act(async () => finish());
  expect(chip).toHaveAccessibleName(/resource held$/);
});

it("marks a cached observation with its time after a failed poll, then clears the warning on success", async () => {
  vi.useFakeTimers();
  const { snapshot, first, read, thread } = setup();
  render(thread(first));
  await act(async () => {});
  const chip = screen.getByRole("button", { name: /resource held$/ });
  fireEvent.click(chip);
  read.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(chip).toHaveAccessibleName(/resource status unknown$/);
  const popup = within(screen.getByRole("dialog"));
  expect(popup.getByText(`Last confirmed · ${formatTranscriptTime(snapshot.observedAt)}`)).toBeVisible();
  expect(popup.getByText(/couldn’t refresh/i)).toBeVisible();
  expect(popup.getByText("Held by this thread")).toBeVisible();
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(popup.getByText("Now")).toBeVisible();
  expect(chip).toHaveAccessibleName(/resource held$/);
});

it.each([
  ["draining", "Releasing", "releasing"],
  ["recovery_required", "Needs recovery", "failed"],
] as const)("attributes %s only to the allocation that needs cleanup", async (state, title, mark) => {
  const { first, second, read, catalog, thread } = setup();
  read.mockResolvedValue(catalog({ ...second, state }));
  render(thread(first, second));
  await act(async () => {});
  const [older, newer] = screen.getAllByRole("button");
  expect(older).toHaveAccessibleName(/resource released$/);
  expect(newer).toHaveAccessibleName(new RegExp(`resource ${mark}$`));
  fireEvent.click(older!);
  expect(within(screen.getByRole("dialog")).queryByText(title)).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.click(newer!);
  expect(within(screen.getByRole("dialog")).getByText(title)).toBeVisible();
});

it.each(["active", "draining"] as const)("shows the latest live generation even when the catalog lists an earlier %s grant first", async (state) => {
  const { first, second, read, catalog, thread } = setup();
  const third = { ...second, allocationId: "third", generation: second.generation + 1 };
  read.mockResolvedValue(catalog({ ...second, state }, third));
  render(thread(first));
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: /resource released$/ }));
  const popup = within(screen.getByRole("dialog"));
  expect(popup.getByText("Held again")).toBeVisible();
  expect(popup.getByText(`· generation ${third.generation}`)).toBeVisible();
});

it("distinguishes an earlier surviving hold from a reacquisition", async () => {
  const { second, thread } = setup();
  render(thread(second));
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: /resource released$/ }));
  expect(within(screen.getByRole("dialog")).getByText("Another grant held")).toBeVisible();
});

it("uses both directions of document tab order at the portal boundaries", async () => {
  const { first, thread } = setup();
  render(<><button>Before</button>{thread(first)}<button>After</button></>);
  await act(async () => {});
  const chip = screen.getByRole("button", { name: /resource held$/ });
  fireEvent.click(chip);
  expect(screen.getByRole("dialog")).toHaveFocus();
  pressTab();
  expect(screen.getByRole("button", { name: "Copy allocation id" })).toHaveFocus();
  pressTab({ shift: true });
  expect(screen.getByRole("button", { name: "Before" })).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(chip);
  pressTab();
  pressTab();
  expect(screen.getByRole("button", { name: "Copy request key" })).toHaveFocus();
  pressTab();
  pressTab();
  expect(screen.getByRole("button", { name: "Open in Resources" })).toHaveFocus();
  pressTab();
  expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
  expect(screen.queryByRole("dialog")).toBeNull();
});
