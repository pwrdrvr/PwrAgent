import { expect, it, vi } from "vitest";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { network } from "./helpers/pwf3-desktop-network";

it.each([false, true])("preserves held reviews and uses owner actions on edit, release and cancel (gateway %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("scheduled_actions", "messaging_route");
  const thread = { backend: "claude", threadId: "work" } as const;
  const create = { ...thread, kind: "review", origin: "messaging", scheduledFor: 400, manualReleaseRequired: true,
    displayText: "review", review: { target: { type: "branch", branch: "main" }, runMode: "claude-code-review",
      messagingSource: { ownerId: "contact", requestId: "message" }, todo: { id: "to-do" } } } as const;
  let action = { ...create, id: "id", createdAt: 123, updatedAt: 123, status: "held",
    review: { ...create.review, messagingSource: { ...create.review.messagingSource, instanceId: "viewer" } } };
  const admit = vi.fn(async () => ({ action }));
  const list = vi.fn(async (_input: unknown) => ({ actions: [action], observedAt: 888, projectionProtocol: 2, complete: true, revision: "1" }));
  const update = vi.fn(async (input) => ({ action: action = { ...action, ...input, updatedAt: 124 } }));
  const send = vi.fn(async () => ({ action: action = { ...action, status: "queued", updatedAt: 125 } }));
  const cancel = vi.fn(async () => ({ action: action = { ...action, status: "cancelled", updatedAt: 126 } }));
  Object.assign(owner.desktop, { scheduledAction: async () => action });
  Object.assign(owner.desktop.backend, { createScheduledThreadAction: admit, listScheduledThreadActions: list,
    updateScheduledThreadAction: update, sendScheduledThreadActionNow: send, cancelScheduledThreadAction: cancel });
  expect(await backend.createScheduledThreadAction(create)).toEqual({ action });
  expect(admit.mock.calls[0]).toEqual([{ ...create, review: action.review }]);
  await expect(backend.createScheduledThreadAction({ ...create,
    review: { ...action.review, messagingSource: { ...action.review.messagingSource, instanceId: "forged" } },
  })).rejects.toThrow();
  expect(admit).toHaveBeenCalledTimes(1);
  const page = { ...thread, projectionProtocol: 2, includeFailed: true } as const;
  expect(await backend.listScheduledThreadActions(page)).toEqual({ actions: [action], observedAt: 888,
    projectionProtocol: 2, complete: true, revision: "1" });
  expect(list.mock.calls[0][0]).toEqual(page);
  const patch = { id: "id", scheduledFor: 555 };
  expect(await backend.updateScheduledThreadAction(patch)).toEqual({ action });
  expect(update).toHaveBeenCalledWith(patch);
  expect(await backend.sendScheduledThreadActionNow({ id: "id" })).toMatchObject({ action: { status: "queued" } });
  expect(await backend.cancelScheduledThreadAction({ id: "id" })).toMatchObject({ action: { status: "cancelled" } });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("persists only owner-captured review commits and bounded scheduled attachments (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, db, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("scheduled_actions");
  const thread = { backend: "codex", threadId: "t" } as const;
  const url = "https://github.com/fixture/project/pull/1";
  const snapshot = {
    pullRequest: { provider: "github.com", org: "fixture", repo: "project", number: 1, url },
    baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "a".repeat(40), capturedAt: 101,
  };
  const prepare = vi.fn(async (input) => ({ ...input, cwd: "/fixture", target: { ...input.target, snapshot } }));
  const store = new ScheduledThreadActionStore(db);
  const service = new ScheduledThreadActionService({
    registry: Object.assign(owner.desktop.registry, { prepareReviewRequest: prepare, publishLocalEvent: vi.fn() }),
    store, ownerId: "isolated-scheduler", now: () => 100,
  });
  Object.assign(owner.desktop, { scheduledAction: async (id: string) => service.get(id) });
  Object.assign(owner.desktop.backend, {
    createScheduledThreadAction: service.create.bind(service), updateScheduledThreadAction: service.update.bind(service),
    listScheduledThreadActions: async (input: typeof thread) => service.list(input),
  });
  const review = { target: { type: "pullRequest", url }, continuation: "Make a PR", runMode: "codex-sub-agent" } as const;
  const { action } = await backend.createScheduledThreadAction({
    ...thread, kind: "review", review, scheduledFor: 3000, displayText: "Review PR",
  });
  expect(action).toEqual(store.get(action.id));
  expect(action.review?.target).toEqual({ ...review.target, snapshot });
  expect(action.review?.continuation).toBe(review.continuation);
  expect(prepare).toHaveBeenCalledOnce();
  const changed = await backend.updateScheduledThreadAction({ id: action.id, review: { ...review, continuation: "Push" } });
  expect(changed.action.review?.continuation).toBe("Push");
  const preserved = await backend.updateScheduledThreadAction({ id: action.id, review: { target: review.target } });
  expect(preserved.action.review?.continuation).toBe("Push");
  const file = { id: "file", label: "image.txt", path: "/fixture/image.txt",
    originalInput: { type: "localFile", path: "/fixture/image.txt", name: "image.txt" } } as const;
  const create = { ...thread, kind: "turn" as const, scheduledFor: 4000, displayText: "Next",
    turn: { input: [{ type: "text" as const, text: "Next" }] }, fileAttachments: [file] };
  const turn = await backend.createScheduledThreadAction(create);
  expect(turn.action.fileAttachments).toEqual([file]);
  expect(turn.action).toEqual(store.get(turn.action.id));
  const images = Array.from({ length: 8 }, (_, index) => ({
    id: "image-" + index, size: 30000, name: "image", type: "image/png", url: "x".repeat(30000),
  }));
  const largeTurn = { input: [{ type: "text" as const, text: "x".repeat(16000) }] };
  const stable = await backend.updateScheduledThreadAction({ id: turn.action.id, turn: largeTurn });
  await expect(backend.updateScheduledThreadAction({ id: turn.action.id, imageAttachments: images })).rejects.toThrow();
  expect(store.get(turn.action.id)).toEqual(stable.action);
  await expect(backend.createScheduledThreadAction({ ...create, fileAttachments: Array(33).fill(file) })).rejects.toThrow();
  expect(service.list(thread).actions).toHaveLength(2);
  expect(legacy).not.toHaveBeenCalled();
});
