import { expect, it, onTestFinished, vi } from "vitest";
import { ReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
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

async function fixture(routed: boolean, older?: "owner" | "viewer" | "gateway", version = 24) {
  const graph = await network(routed, false, true, undefined, older === "owner" ? version : undefined,
    false, false, older && older !== "owner" ? { side: older, threads: version } : undefined);
  const { db, owner, viewer, gateway } = graph;
  for (const node of [owner, viewer, gateway]) node?.caps.push("scheduled_actions", "thread_todos");
  const cards = new ThreadTodoService({ store: new ThreadTodoStore(db) });
  const getCards = vi.spyOn(todoRuntime, "getThreadTodoService").mockReturnValue(cards);
  onTestFinished(() => getCards.mockRestore());
  const store = new ScheduledThreadActionStore(db);
  store.create({ ...scheduled, id: current.id, now: 1 });
  const service = new ScheduledThreadActionService({
    registry: Object.assign(owner.desktop.registry, { publishLocalEvent: vi.fn() }),
    store, ownerId: "test-scheduler", now: () => 2,
  });
  const action = () => store.get(current.id)!;
  const startReview = vi.fn(async () => ({ ...thread, reviewThreadId: "r", turnId: "t" }));
  const cancel = vi.fn(service.cancel.bind(service));
  Object.assign(owner.desktop, { scheduledAction: async () => action() });
  Object.assign(owner.desktop.registry, {
    resolveThreadWorkspaceCwd: async () => undefined, resolveThreadPrimaryDirectory: async () => undefined,
  });
  Object.assign(owner.desktop.backend, {
    startReview, cancelScheduledThreadAction: cancel,
    listScheduledThreadActions: async () => ({ actions: [action()], observedAt: 1 }),
  });
  const arming = new ReviewAutoFixArming();
  arming.starting(thread, "auto-fix", continuation).accepted("turn");
  const status = () => ({ armedTurnIds: arming.armedTurnIds(thread), runs: {}, nextSteps: arming.nextSteps(thread) });
  Object.assign(owner.desktop.reviews, {
    readReviewAutoFix: () => ({ status: status() }),
    disarmReviewAutoFix: (input: { turnId: string }, beforeDiscard?: (step: string) => void) => ({
      disarmed: arming.disarm(thread, input.turnId, beforeDiscard), status: status(),
    }),
  });
  return { ...graph, startReview, cancel, cards };
}

const olderPeers = [
  [false, "owner"], [true, "owner"], [false, "viewer"], [true, "viewer"], [true, "gateway"],
] as const;
const olderRoutes = [21, 22, 23, 24].flatMap(version => olderPeers.map(([routed, older]) => ({ version, routed, older })));
it.each(olderRoutes)("keeps the released shape with routed=$routed and a v$version $older", async ({ routed, older, version }) => {
  const { backend, client, startReview, cancel, cards, legacy } = await fixture(routed, older, version);
  expect(client.threadsVersion).toBe(version);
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
      expect(await todo(client, "disarmReviewAutoFix", {
        ...thread, turnId: "turn", ...(older === "gateway" && { displayedStep: continuation }),
      })).toEqual({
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
  await todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn", displayedStep: continuation });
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

it("keeps the unseen step armed when the recovery card won't fit", async () => {
  const { client, cards, owner } = await fixture(true, "gateway");
  for (let i = 0; i < 20; i++) cards.add({ ...thread, input: { title: "Task " + i } });
  const disarm = () => todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn" });
  await expect(disarm()).rejects.toThrow();
  expect(owner.desktop.reviews.readReviewAutoFix(thread).status).toMatchObject({
    armedTurnIds: ["turn"], nextSteps: { turn: continuation },
  });
  cards.resolve({ id: cards.list(thread)[0].id, status: "done" });
  expect(await disarm()).toMatchObject({ disarmed: true });
  expect(cards.list(thread).filter(card => card.action)).toMatchObject([{ action: { prompt: continuation } }]);
});

it.each([undefined, "old step"])("recovers a step after reconnect when the viewer displayed %s", async displayedStep => {
  const { client, cards } = await fixture(true);
  await todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn", displayedStep });
  expect(cards.list(thread)).toMatchObject([{ action: { prompt: continuation } }]);
});

it("never resurrects an intentional cancellation on stale legacy Edit", async () => {
  const { backend, cancel, cards } = await fixture(true, "viewer");
  await cancel({ id: current.id });
  await backend.cancelScheduledThreadAction({ id: "id" });
  expect(cards.list(thread)).toEqual([]);
});

it("isolates an oversized legacy step from the rest of the schedule", async () => {
  const { backend, owner, cancel } = await fixture(true);
  const large = { ...current, review: { target, continuation: "😀".repeat(8193) } };
  Object.assign(owner.desktop, { scheduledAction: async () => large });
  Object.assign(owner.desktop.backend, {
    listScheduledThreadActions: async () => ({ actions: [large, { ...current, id: "other" }], observedAt: 1 }),
  });
  const { actions } = await backend.listScheduledThreadActions(thread);
  expect(actions[0].review).toEqual({ target, continuationTooLong: true });
  expect(actions[1].review).toEqual(review);
  await expect(backend.cancelScheduledThreadAction({ id: "id", expectedReviewContinuation: null })).rejects.toThrow("owning computer");
  expect(cancel).not.toHaveBeenCalled();
});

it("budgets the full hidden-step disarm operation", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { client, cards } = await fixture(false, "viewer");
  const { writes } = await measureSqliteWrites(() => todo(client, "disarmReviewAutoFix", { ...thread, turnId: "turn" }));
  expect(cards.list(thread)).toHaveLength(1);
  expectSqliteWriteBudget({ scenario: "review-hidden-disarm", note: "Disarm an armed review and recover its unseen step.", writes });
});
