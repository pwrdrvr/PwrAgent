import { expect, it, vi } from "vitest";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("uses the observed owner revision and preserves FIFO results (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  const thread = { backend: "claude", threadId: "owned" };
  const row = { ...thread, queueEntryId: "a", createdAt: 12, origin: "agent", position: 1, displayText: "a" };
  for (const node of [owner, gateway, viewer]) node?.caps.push("turn_queue_reorder", "turn_queue_pause");
  const move = vi.fn(async (input, guard) => {
    guard(thread);
    return { queueEntryId: input.queueEntryId, disposition: "anchor_not_found" };
  });
  const cancel = vi.fn(() => ({ queueEntryId: "a", cancelled: false, disposition: "content_changed" }));
  let changed = false;
  const pause = vi.fn(async (input, _, guard) => {
    if (changed) row.position++;
    guard(thread);
    return { ...input, disposition: "unchanged", pauseRevision: 8 };
  });
  Object.assign(owner.desktop.registry, {
    locateQueuedEntry: (id: string) => id === "a" ? { thread } : undefined,
    getQueuedTurnsForThread: () => [row],
    moveQueuedTurn: move, cancelQueuedTurnWithDisposition: cancel, setQueuedTurnPaused: pause,
    releaseQueuedTurnWithDisposition: async () => ({ queueEntryId: "a", disposition: "not_head" }),
  });
  const request = { queueEntryId: "a" };
  expect(await backend.moveQueuedTurn({ ...request, beforeQueueEntryId: "gone" }))
    .toEqual({ ...request, disposition: "anchor_not_found" });
  expect(move.mock.calls[0][0]).toEqual({ ...request, beforeQueueEntryId: "gone" });
  expect(await backend.cancelQueuedTurn({ ...request, expectedContentHash: "old" }))
    .toEqual({ ...request, cancelled: false, disposition: "content_changed" });
  expect(cancel.mock.calls[0]).toEqual(["a", expect.any(String), "old"]);
  expect(await backend.releaseQueuedTurn(request)).toEqual({ ...request, disposition: "not_head" });
  expect(await backend.setQueuedTurnPaused({ ...request, paused: false }))
    .toEqual({ ...request, paused: false, disposition: "unchanged", pauseRevision: 8 });
  changed = true;
  await expect(backend.setQueuedTurnPaused({ ...request, paused: true })).rejects.toThrow();
  expect(await backend.releaseQueuedTurn({ queueEntryId: "gone" })).toEqual({ queueEntryId: "gone", disposition: "not_found" });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("rejects an unrepresentable FIFO receipt before moving an entry (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, gateway, viewer]) node?.caps.push("turn_queue_reorder");
  const thread = { backend: "codex", threadId: "owned" };
  const rows = Array.from({ length: 4097 }, (_, position) => ({
    ...thread, queueEntryId: String(position), position: position + 1, origin: "agent", createdAt: 12, displayText: "ready",
  }));
  const move = vi.fn(async (input, guard) => {
    guard(thread);
    return { queueEntryId: input.queueEntryId, queueEntryIds: rows.map(row => row.queueEntryId), disposition: "unchanged" };
  });
  Object.assign(owner.desktop.registry, {
    locateQueuedEntry: () => ({ thread }), getQueuedTurnsForThread: () => rows, moveQueuedTurn: move,
  });
  const request = { queueEntryId: "0", beforeQueueEntryId: "1" };
  await expect(backend.moveQueuedTurn(request)).rejects.toThrow();
  expect(move).not.toHaveBeenCalled();
  rows.pop();
  expect((await backend.moveQueuedTurn(request)).queueEntryIds).toEqual(rows.map(row => row.queueEntryId));
  expect(move).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});
