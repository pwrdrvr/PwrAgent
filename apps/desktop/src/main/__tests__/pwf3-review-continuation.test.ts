import { expect, it, onTestFinished, vi } from "vitest";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { requestNativeThreadTodoOperation as todo } from "../federation/pwf3-desktop-remote-services";
import { recoverHiddenReviewStep } from "../federation/pwf3-owner-work";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "work" } as const;
const target = { type: "uncommittedChanges" } as const;
const continuation = "Make a PR";
const review = { target, continuation };
const scheduled = { ...thread, kind: "review", origin: "desktop", scheduledFor: 100, displayText: "Review", review } as const;
const current = { ...scheduled, id: "id", createdAt: 1, updatedAt: 1, status: "scheduled" } as const;

async function fixture(routed: boolean, older?: "owner" | "viewer" | "gateway") {
  const graph = await network(routed, false, true, undefined, older === "owner" ? 21 : undefined,
    false, false, older && older !== "owner" ? { side: older, threads: 21 } : undefined);
  const { db, owner, viewer, gateway } = graph;
  for (const node of [owner, viewer, gateway]) node?.caps.push("scheduled_actions", "thread_todos");
  const cards = new ThreadTodoService({ store: new ThreadTodoStore(db) });
  const getCards = vi.spyOn(todoRuntime, "getThreadTodoService").mockReturnValue(cards);
  onTestFinished(() => getCards.mockRestore());
  let cancelled = false;
  const action = () => cancelled ? { ...current, status: "cancelled" as const } : current;
  const startReview = vi.fn(async () => ({ ...thread, reviewThreadId: "r", turnId: "t" }));
  const cancel = vi.fn(async () => {
    cancelled = true;
    return { action: action() };
  });
  Object.assign(owner.desktop, { scheduledAction: async () => action() });
  Object.assign(owner.desktop.registry, {
    resolveThreadWorkspaceCwd: async () => undefined, resolveThreadPrimaryDirectory: async () => undefined,
  });
  Object.assign(owner.desktop.backend, {
    startReview, cancelScheduledThreadAction: cancel,
    listScheduledThreadActions: async () => ({ actions: [action()], observedAt: 1 }),
  });
  let armed = true;
  const status = () => ({ armedTurnIds: armed ? ["turn"] : [], runs: {},
    ...(armed && { nextSteps: { turn: continuation } }) });
  Object.assign(owner.desktop.reviews, {
    readReviewAutoFix: () => ({ status: status() }),
    disarmReviewAutoFix: () => {
      const disarmed = armed;
      armed = false;
      return { disarmed, status: status() };
    },
  });
  return { ...graph, startReview, cancel, cards };
}

it.each([
  [false, "owner"], [true, "owner"], [false, "viewer"], [true, "viewer"], [true, "gateway"],
] as const)("keeps the released shape with routed=%s and a v21 %s", async (routed, older) => {
  const { backend, client, startReview, cancel, cards, legacy } = await fixture(routed, older);
  expect(client.threadsVersion).toBe(21);
  await expect(backend.startReview({ ...thread, ...review })).rejects.toThrow("next step");
  await expect(backend.createScheduledThreadAction(scheduled)).rejects.toThrow("next step");
  await expect(backend.updateScheduledThreadAction({ id: "id", review })).rejects.toThrow("next step");
  expect(startReview).not.toHaveBeenCalled();
  await backend.startReview({ ...thread, target });
  expect(startReview).toHaveBeenCalledExactlyOnceWith({ ...thread, target });
  expect((await backend.listScheduledThreadActions(thread)).actions).toEqual([{ ...current, review: { target } }]);
  await expect(backend.cancelScheduledThreadAction({ id: "id", expectedReviewContinuation: continuation })).rejects.toThrow("Edit");
  expect(cancel).not.toHaveBeenCalled();
  expect(await todo(client, "readReviewAutoFix", thread)).toEqual({ status: { armedTurnIds: ["turn"], runs: {} } });
  if (older !== "owner") {
    // Released viewers do not distinguish Edit from Delete or know that
    // Don't auto-fix also drops an instruction. Recovery is once per change.
    for (let i = 0; i < 2; i++) {
      await backend.cancelScheduledThreadAction({ id: "id", ...(i && { expectedReviewContinuation: null }) });
      expect(await todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn" })).toEqual({
        disarmed: !i, status: { armedTurnIds: [], runs: {} },
      });
    }
    const recovered = cards.list(thread);
    expect(recovered).toHaveLength(2);
    for (const card of recovered) expect(card.action).toMatchObject({ type: "send_message", prompt: continuation, target: thread });
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("checks the step shown before cancelling to edit, routed=%s", async routed => {
  const { backend, client, cancel, cards } = await fixture(routed);
  for (const stale of [null, "Different"]) {
    expect(await backend.cancelScheduledThreadAction({ id: "id", expectedReviewContinuation: stale }))
      .toEqual({ action: current, reviewChanged: true });
  }
  expect(cancel).not.toHaveBeenCalled();
  const { actions } = await backend.listScheduledThreadActions(thread);
  expect(actions).toEqual([current]);
  await backend.cancelScheduledThreadAction({ id: "id", expectedReviewContinuation: actions[0].review?.continuation });
  expect(cancel).toHaveBeenCalledOnce();
  await todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn" });
  expect(cards.list(thread)).toEqual([]);
});

it("budgets one recovery card for a hidden next step", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { owner, cards } = await fixture(false);
  const { writes } = await measureSqliteWrites(() => recoverHiddenReviewStep(owner.desktop.registry, thread, continuation, "id"));
  expect(cards.list(thread)).toHaveLength(1);
  expectSqliteWriteBudget({ scenario: "review-hidden-step", note: "One unseen review step returned to the operator.", writes });
});

it.each([1, 2])("repairs %s recovery write failure(s) without reopening settled cards", async failures => {
  const { backend, cards } = await fixture(true, "gateway");
  const add = vi.spyOn(cards, "add");
  for (let i = 0; i < failures; i++) add.mockImplementationOnce(() => { throw new Error("write failed"); });
  const edit = () => backend.cancelScheduledThreadAction({ id: "id", expectedReviewContinuation: null });
  if (failures === 2) {
    await expect(edit()).rejects.toThrow();
    expect(cards.list(thread)).toEqual([]);
  }
  await edit();
  const [card] = cards.list(thread);
  expect(card.action).toMatchObject({ prompt: continuation });
  cards.resolve({ id: card.id, status: "done" });
  await edit();
  expect(cards.list({ ...thread, status: "all" })).toEqual([expect.objectContaining({ status: "done" })]);
  expect(add).toHaveBeenCalledTimes(failures + 1);
});
