import { describe, expect, it } from "vitest";
import {
  navigationInvalidationMayChangeMembership,
  navigationInvalidationOnlyThreadId,
  navigationQueryEventRequiresRefresh,
} from "../navigation-query-events";
import { isThreadPendingWakeInvalidation } from "../contracts/thread-pending-wakes";

describe("navigation query events", () => {
  it("recognizes direct and federated wake-source changes without membership churn", () => {
    for (const sourceMethod of ["thread/dependencies/updated", "thread/scheduledAction/updated"]) {
      expect(isThreadPendingWakeInvalidation(sourceMethod, {})).toBe(true);
      expect(isThreadPendingWakeInvalidation("navigation/invalidated", { sourceMethod })).toBe(true);
      expect(navigationInvalidationMayChangeMembership(sourceMethod)).toBe(false);
    }
    expect(isThreadPendingWakeInvalidation("thread/subAgents/updated", { navigationChanged: false })).toBe(false);
  });
  // Background tasks that outlive a turn mark the owning row (working for
  // Claude, a running command for Codex), so their start and end must reach
  // the thread list.
  it("refreshes rows when a thread's background tasks change", () => {
    expect(navigationQueryEventRequiresRefresh("thread/backgroundTasks/updated", {
      threadId: "thread", tasks: [],
    })).toBe(true);
    expect(navigationQueryEventRequiresRefresh("thread/backgroundTasks/updated", {
      threadId: "thread",
      tasks: [{ itemId: "command-1", processId: "session-1", command: "pnpm dev", cwd: "/fixture/project" }],
    })).toBe(true);
    expect(navigationInvalidationMayChangeMembership("thread/backgroundTasks/updated")).toBe(false);
  });

  it("refreshes a scheduled return on the row even when the last timer clears", () => {
    expect(navigationQueryEventRequiresRefresh("thread/sessionWakes/updated", {
      threadId: "thread", wakes: [], navigationChanged: true,
    })).toBe(true);
  });

  // Claude's own wake-ups change no row; only the thread's Waiting for list re-reads.
  it("keeps Claude's scheduled wakes out of the thread list", () => {
    expect(navigationQueryEventRequiresRefresh("thread/sessionWakes/updated", { threadId: "thread", wakes: [] })).toBe(false);
    expect(navigationInvalidationMayChangeMembership("thread/sessionWakes/updated")).toBe(false);
  });

  // A row carries its owner's CI watch marks, so a viewer's peer row must
  // re-read when a watch is armed, stopped or ends.
  it("refreshes a row, and only that row, when its PR watches change", () => {
    expect(navigationQueryEventRequiresRefresh("thread/prWatches/updated", {
      backend: "codex", threadId: "thread",
    })).toBe(true);
    expect(navigationInvalidationMayChangeMembership("thread/prWatches/updated")).toBe(false);
  });

  it.each([
    ["thread/prWatches/updated", {}],
    ["navigation/invalidated", { sourceMethod: "thread/prWatches/updated" }],
  ] as const)("keeps an Auto-fix-only %s notice on the selected-thread path", (method, source) => {
    const params = { ...source, threadId: "thread", ciWatchMarksChanged: false };
    expect(navigationQueryEventRequiresRefresh(method, params)).toBe(false);
    expect(isThreadPendingWakeInvalidation(method, params)).toBe(true);
    // Old owners and notices without a named thread carry no exclusion proof.
    expect(navigationQueryEventRequiresRefresh(method, { ...source, threadId: "thread" })).toBe(true);
    expect(navigationQueryEventRequiresRefresh(method, { ...params, threadId: undefined })).toBe(true);
  });

  it.each([
    ["thread/name/updated", "thread", "thread"],
    ["turn/completed", "thread", "thread"],
    ["thread/name/updated", undefined, undefined],
    ["thread/name/updated", "", undefined],
    // Membership can change for more threads than the one named.
    ["thread/parent/set", "thread", undefined],
    ["some/future/event", "thread", undefined],
    // Every thread on the worktree, directory or pull request shows these.
    ["navigation/threadGitWorkingState/updated", "thread", undefined],
    ["navigation/directoryGitStatus/updated", "thread", undefined],
    ["pullRequest/status/updated", "thread", undefined],
  ])("limits %s naming %j to %j", (method, threadId, only) => {
    expect(navigationInvalidationOnlyThreadId(method, threadId)).toBe(only);
  });

  it("ignores streamed output", () => {
    expect(navigationQueryEventRequiresRefresh("item/commandExecution/outputDelta")).toBe(false);
  });
});
