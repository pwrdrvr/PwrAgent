import { describe, expect, it, vi } from "vitest";
import { LaunchpadCreationOperations, LaunchpadCreationCancelledError, type LaunchpadCreationOperation } from "../app-server/launchpad-creation-operations";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";

const request = { operationId: "creation-1", directoryKey: "repo", submittedAt: 1_000 };
const result: MaterializeDirectoryLaunchpadResponse = { backend: "codex", threadId: "thread-1", executionMode: "default", workMode: "local" };

describe("launchpad creation operations", () => {
  it("remembers cancellation that overtakes the startup request, scoped to its authenticated viewer", async () => {
    const operations = new LaunchpadCreationOperations();
    const work = vi.fn(async () => result);
    expect(operations.manage({ operationId: request.operationId, action: "cancel" }, "viewer").cancellationAccepted).toBe(true);
    await expect(operations.run(request, "viewer", work)).rejects.toBeInstanceOf(LaunchpadCreationCancelledError);
    expect(work).not.toHaveBeenCalled();
    expect(operations.manage({ operationId: request.operationId, action: "read" }, "other").operation).toBeUndefined();
    await expect(operations.run(request, "other", work)).resolves.toEqual(result);
  });

  it.each([
    { name: "accepted", response: { ...result, turnId: "accepted-turn" } },
    { name: "refused", response: { ...result, turnStartFailure: { phase: "turn" as const, message: "provider refused" } } },
  ])("retains the created thread and its $name first turn for duplicates and reconnects", async ({ response }) => {
    const operations = new LaunchpadCreationOperations();
    const dispatch = Promise.withResolvers<MaterializeDirectoryLaunchpadResponse>();
    const work = vi.fn((operation: LaunchpadCreationOperation) => {
      operation.commit();
      return dispatch.promise;
    });
    const first = operations.run(request, "viewer", work);
    const duplicate = operations.run(request, "viewer", work);
    expect(first).toBe(duplicate);
    const read = () => operations.manage({ operationId: request.operationId, action: "read" }, "viewer").operation;
    expect(read()).toMatchObject({ phase: "dispatching", cancellable: false });
    expect(read()?.result).toBeUndefined();
    dispatch.resolve(response);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([response, response]);
    expect(read()).toMatchObject({ phase: "completed", submittedAt: 1_000 });
    expect(read()?.result).toEqual(response);
    expect(work).toHaveBeenCalledOnce();
    expect(operations.manage({ operationId: request.operationId, action: "cancel" }, "viewer").cancellationAccepted).toBe(false);
  });

  it("ends a cancelled worktree's running setup step as cancelled, not failed", async () => {
    const operations = new LaunchpadCreationOperations();
    const stopped = Promise.withResolvers<void>();
    const run = operations.run(request, undefined, async (operation) => {
      operation.stage("worktree");
      operation.stage("worktree", "end");
      operation.setupProgress({ phase: "started", at: Date.now() });
      await stopped.promise;
      // Cancelling stops the setup command, which reports failure first.
      operation.setupProgress({ phase: "failed", at: Date.now() });
      operation.check();
      return result;
    });
    const read = () => operations.manage({ operationId: request.operationId, action: "read" }).operation;
    expect(read()?.stages?.map(({ id, endedAt }) => [id, endedAt !== undefined])).toEqual([["worktree", true], ["setup", false]]);
    expect(operations.manage({ operationId: request.operationId, action: "cancel" }).cancellationAccepted).toBe(true);
    stopped.resolve();
    await expect(run).rejects.toBeInstanceOf(LaunchpadCreationCancelledError);
    const stages = read()?.stages;
    expect(stages?.map(({ id, outcome }) => [id, outcome])).toEqual([["worktree", undefined], ["setup", "cancelled"]]);
    expect(stages?.every((stage) => stage.endedAt !== undefined)).toBe(true);
  });

  it("ends a worktree step as cancelled when Git finishes after the cancel, and stamps each read with the owner clock", async () => {
    const operations = new LaunchpadCreationOperations();
    const checkedOut = Promise.withResolvers<void>();
    const run = operations.run(request, undefined, async (operation) => {
      operation.stage("worktree");
      await checkedOut.promise;
      operation.stage("worktree", "end");
      operation.check();
      return result;
    });
    const before = Date.now();
    const cancel = operations.manage({ operationId: request.operationId, action: "cancel" });
    expect(cancel.operation?.observedAt).toBeGreaterThanOrEqual(before);
    checkedOut.resolve();
    await expect(run).rejects.toBeInstanceOf(LaunchpadCreationCancelledError);
    const stages = operations.manage({ operationId: request.operationId, action: "read" }).operation?.stages;
    expect(stages?.map(({ id, outcome }) => [id, outcome])).toEqual([["worktree", "cancelled"]]);
  });

  it("ends the running step when the start completes, and skips a worktree step that fell back", async () => {
    const operations = new LaunchpadCreationOperations();
    await operations.run(request, undefined, async (operation) => {
      operation.stage("worktree");
      operation.stage("worktree", "skip");
      operation.stage("provider");
      return result;
    });
    const stages = operations.manage({ operationId: request.operationId, action: "read" }).operation?.stages;
    expect(stages?.map(({ id, outcome }) => [id, outcome])).toEqual([["worktree", "skipped"], ["provider", undefined]]);
    expect(stages?.every((stage) => stage.endedAt !== undefined)).toBe(true);
  });

  it("shares a creation error without publishing a created thread", async () => {
    const operations = new LaunchpadCreationOperations();
    const creation = Promise.withResolvers<MaterializeDirectoryLaunchpadResponse>();
    const work = vi.fn(() => creation.promise);
    const first = operations.run(request, undefined, work);
    const duplicate = operations.run(request, undefined, work);
    const error = new Error("thread creation failed");
    creation.reject(error);
    await expect(Promise.allSettled([first, duplicate])).resolves.toEqual([
      { status: "rejected", reason: error }, { status: "rejected", reason: error },
    ]);
    const snapshot = operations.manage({ operationId: request.operationId, action: "read" }).operation;
    expect(snapshot?.phase).toBe("failed");
    expect(snapshot?.result).toBeUndefined();
    expect(work).toHaveBeenCalledOnce();
  });

  it("cancels before the dispatch gate but refuses cancellation after it", async () => {
    const operations = new LaunchpadCreationOperations();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const turn = vi.fn();
    const work = vi.fn(async (operation: LaunchpadCreationOperation) => {
      await gate;
      operation.commit();
      turn();
      return result;
    });
    const running = operations.run(request, undefined, work);
    expect(operations.run(request, undefined, work)).toBe(running);
    const rejected = expect(running).rejects.toBeInstanceOf(LaunchpadCreationCancelledError);
    expect(operations.manage({ operationId: request.operationId, action: "cancel" }).cancellationAccepted).toBe(true);
    release();
    await rejected;
    expect(turn).not.toHaveBeenCalled();
    expect(operations.manage({ operationId: request.operationId, action: "read" }).operation?.phase).toBe("cancelled");
  });
});
