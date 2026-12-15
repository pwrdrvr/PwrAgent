import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ThreadAlreadyActiveError } from "../app-server/backend-registry-runtime-helpers";
import { ManagedReviewService, type ManagedReviewServiceHost } from "../app-server/managed-review-service";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";

const thread = { backend: "codex" as const, threadId: "parent" };

function fixture() {
  let active: string | undefined = "author";
  const context = registryContextStandIn();
  const host = {
    assertThreadNotLocked: async () => {},
    getActiveTurnForThread: () => active ? { ...thread, turnId: active } : undefined,
    getPendingTurnForThread: () => undefined,
  } as unknown as ManagedReviewServiceHost;
  const service = new ManagedReviewService(context, () => host);
  const starts: string[] = [];
  const start = vi.spyOn(service, "startReview").mockImplementation(async ({ target }) => {
    if (target.type !== "commit") throw new Error("Expected a commit review");
    starts.push(target.sha);
    active = `review-${starts.length}`;
    return { ...thread, reviewThreadId: thread.threadId, turnId: active };
  });
  return {
    service, starts, start, state: context.turnState,
    observe(turnId: string) { active = turnId; },
    async submit(index: number) {
      const sha = index.toString(16).padStart(40, "0");
      const result = await service.submitReview({
        ...thread, idempotencyKey: sha, target: { type: "commit", sha, title: null },
      });
      if (result.status !== "scheduled") throw new Error("Expected a scheduled review");
      return { id: result.pendingReviewId, sha };
    },
    async finish(contender?: string, replayTerminal = false) {
      if (!active) throw new Error("No turn to complete");
      const turnId = active;
      active = undefined;
      if (contender) start.mockImplementationOnce(async () => {
        active = contender;
        throw new ThreadAlreadyActiveError("Another turn started during review preparation");
      });
      const terminal = { ...thread, turnId, method: "turn/completed" as const };
      await service.drainPendingReviewStartsForTerminalTurn(terminal);
      if (replayTerminal) await service.drainPendingReviewStartsForTerminalTurn(terminal);
    },
  };
}

// Only provider acceptance consumes the head. Every waiting request stays
// cancellable and keeps its place across competing starts and redeliveries.
async function replay(steps: readonly { count: number; busy: boolean; cancel: boolean; duplicate?: boolean }[]) {
  const owner = fixture();
  const waiting: { id: string; sha: string }[] = [];
  const started: string[] = [];
  let index = 0;
  for (const [step, action] of steps.entries()) {
    for (let i = 0; i < action.count; i++) waiting.push(await owner.submit(++index));
    if (action.duplicate) expect(await owner.submit(index)).toEqual(waiting.at(-1));
    await owner.finish(action.busy ? `contender-${step}` : undefined, action.duplicate);
    if (!action.busy) started.push(waiting.shift()!.sha);
    expect(owner.starts).toEqual(started);
    if (action.cancel && waiting.length) {
      expect(owner.service.cancelPendingReview(waiting.shift()!.id, "cancel")).toBe(true);
    }
    expect(waiting.map(({ id }) => owner.state.reviewAdmission(id)?.status)).toEqual(waiting.map(() => "scheduled"));
  }
  while (waiting.length) {
    await owner.finish();
    started.push(waiting.shift()!.sha);
    expect(owner.starts).toEqual(started);
  }
}

it("requeues the claimed head when another turn wins during preparation", async () => {
  await replay([{ count: 1, busy: true, cancel: false }]);
});

it("keeps admission order and cancellation across competing starts", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    count: fc.integer({ min: 1, max: 3 }), busy: fc.boolean(), cancel: fc.boolean(), duplicate: fc.boolean(),
  }), { minLength: 1, maxLength: 6, size: "max" }), replay), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("preserves both requests when a wait joins an existing turn", async () => {
  const owner = fixture();
  const first = await owner.submit(1);
  owner.observe("other");
  const second = await owner.submit(2);
  const original = owner.state.reviewAdmission(second.id);
  owner.service.rebindPendingReviewStartsForStartedTurn({ ...thread, pendingTurnId: "other", turnId: "author" });
  expect(original?.invokingTurnId).toBe("other");
  expect(owner.state.reviewAdmission(second.id)?.invokingTurnId).toBe("author");
  owner.observe("author");
  await owner.finish();
  await owner.finish();
  expect(owner.starts).toEqual([first.sha, second.sha]);
});

it("hands off a review queue without rewriting the tail or scanning receipt history", async () => {
  const count = 8;
  const history = 8;
  const owner = fixture();
  for (let i = 0; i < history; i++) {
    await owner.submit(i);
    await owner.finish();
  }
  const writes = vi.spyOn(owner.state, "setReviewAdmission");
  const reads = vi.spyOn(owner.state, "reviewAdmissionsForThread");
  const requests = [];
  for (let i = 0; i < count; i++) requests.push(await owner.submit(history + i));
  for (let i = 0; i < count; i++) await owner.finish();
  expect(owner.starts.slice(history)).toEqual(requests.map(({ sha }) => sha));
  // One schedule, claim and final receipt per request, independent of its position.
  expect(writes).toHaveBeenCalledTimes(3 * count);
  expect(reads).not.toHaveBeenCalled();
});

it.each([false, true])("keeps workflow review attribution through queue contention, cancelled=%s", async (cancel) => {
  const owner = fixture();
  const signal = new AbortController();
  const attribution = { parentTurnId: "original", rootTurnId: "root" };
  const result = owner.service.submitWorkflowReview({
    ...thread, target: { type: "commit", sha: "a".repeat(40), title: null },
  }, attribution, signal.signal);
  await vi.waitFor(() => expect(owner.state.reviewAdmissions()).toHaveLength(1));
  expect(owner.starts).toEqual([]);
  if (cancel) {
    signal.abort();
    await expect(result).rejects.toThrow();
    await owner.finish();
    expect(owner.starts).toEqual([]);
  } else {
    await owner.finish("contender");
    await owner.finish();
    expect((await result).turnId).toBe("review-1");
    expect(owner.start.mock.calls.at(-1)?.[2]).toEqual(attribution);
  }
});

it("dispatches a workflow through the same automated queue when the parent is already idle", async () => {
  const owner = fixture();
  await owner.finish();
  const result = await owner.service.submitWorkflowReview({
    ...thread, target: { type: "commit", sha: "a".repeat(40), title: null },
  }, {}, new AbortController().signal);
  expect(result.turnId).toBe("review-1");
  expect(owner.start.mock.calls[0]?.[2]).toEqual({});
});
