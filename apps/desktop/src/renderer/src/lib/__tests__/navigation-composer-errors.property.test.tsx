import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  navigationOwnerApiFixture,
  type NavigationOwnerFixtureApi,
} from "../../test/navigation-owner-api-fixture";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";
import { useThreadSkills } from "../useThreadSkills";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const THREAD_A: NavigationThreadSummary = {
  id: "thread-a",
  title: "Thread A",
  titleSource: "explicit",
  source: "acp:antigravity",
  executionMode: "default",
  linkedDirectories: [{ id: "dir-a", label: "repo-a", path: "/repo/a", kind: "local" }],
  inbox: { inInbox: false },
};

const THREAD_B: NavigationThreadSummary = {
  id: "thread-b",
  title: "Thread B",
  titleSource: "explicit",
  source: "acp:antigravity",
  executionMode: "default",
  linkedDirectories: [{ id: "dir-b", label: "repo-b", path: "/repo/b", kind: "local" }],
  inbox: { inInbox: false },
};

const DIRECTORY_A: NavigationDirectorySummary = {
  key: "directory:/repo/a",
  kind: "directory",
  label: "repo-a",
  path: "/repo/a",
  threadKeys: ["acp:antigravity:thread-a"],
  needsAttentionCount: 0,
  launchpad: {
    directoryKey: "directory:/repo/a",
    directoryKind: "directory",
    directoryLabel: "repo-a",
    directoryPath: "/repo/a",
    backend: "acp:antigravity",
    executionMode: "default",
    prompt: "",
    workMode: "local",
    createdAt: 1,
    updatedAt: 1,
  },
};

const DIRECTORY_B: NavigationDirectorySummary = {
  key: "directory:/repo/b",
  kind: "directory",
  label: "repo-b",
  path: "/repo/b",
  threadKeys: ["acp:antigravity:thread-b"],
  needsAttentionCount: 0,
  launchpad: {
    directoryKey: "directory:/repo/b",
    directoryKind: "directory",
    directoryLabel: "repo-b",
    directoryPath: "/repo/b",
    backend: "acp:antigravity",
    executionMode: "default",
    prompt: "",
    workMode: "local",
    createdAt: 1,
    updatedAt: 1,
  },
};

describe("navigation and skills composer-rail errors", () => {
  it("clears pickDirectoryError, execution-mode, model-settings, and launchpad errors on switch and explicit clear", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [THREAD_A, THREAD_B],
      directories: [DIRECTORY_A, DIRECTORY_B],
      launchpadDefaults: { backend: "acp:antigravity" as const, executionMode: "default" as const },
    }));
    let rejectExecMode!: (error: Error) => void;
    const setThreadExecutionMode = vi.fn(() => new Promise<never>((_, reject) => { rejectExecMode = reject; }));
    let rejectModelSettings!: (error: Error) => void;
    const setThreadModelSettings = vi.fn(() => new Promise<never>((_, reject) => { rejectModelSettings = reject; }));
    let rejectLaunchpadUpdate!: (error: Error) => void;
    const updateDirectoryLaunchpad = vi.fn(() => new Promise<never>((_, reject) => { rejectLaunchpadUpdate = reject; }));
    let resolveMaterialize!: (value: {
      backend: "acp:antigravity";
      threadId: string;
      executionMode: "default";
      workMode: "local";
      turnStartFailure?: { message: string; phase: "review" | "turn" };
    }) => void;
    let rejectMaterialize!: (error: Error) => void;
    const materializeDirectoryLaunchpad = vi.fn(() => new Promise<{
      backend: "acp:antigravity";
      threadId: string;
      executionMode: "default";
      workMode: "local";
      turnStartFailure?: { message: string; phase: "review" | "turn" };
    }>((resolve, reject) => {
      resolveMaterialize = resolve;
      rejectMaterialize = reject;
    }));
    const pickDirectoryFromDisk = vi.fn(async () => ({ canceled: false as const, path: "/not-a-repo" }));
    const registerDirectoryFromDisk = vi.fn(async () => ({
      ok: false as const,
      reason: "not-a-directory" as const,
      message: "Folder is not a git repo",
    }));

    const ownerApi: NavigationOwnerFixtureApi = {
      readPopulation,
      setThreadExecutionMode,
      setThreadModelSettings,
      updateDirectoryLaunchpad,
      materializeDirectoryLaunchpad,
      pickDirectoryFromDisk,
      registerDirectoryFromDisk,
      onAgentEvent: () => () => undefined,
    };
    const desktopApi = navigationOwnerApiFixture(ownerApi);

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));

    // Trigger pickDirectoryError on Launchpad A, then clear it explicitly,
    // then trigger again and verify switching to Launchpad B clears it.
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_A.key);
    });
    await act(async () => {
      await result.current.pickAndRegisterDirectory();
    });
    expect(result.current.pickDirectoryError).toBe("Folder is not a git repo");
    await act(async () => {
      result.current.clearPickDirectoryError();
    });
    expect(result.current.pickDirectoryError).toBeUndefined();

    await act(async () => {
      await result.current.pickAndRegisterDirectory();
    });
    expect(result.current.pickDirectoryError).toBe("Folder is not a git repo");
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_B.key);
    });
    expect(result.current.pickDirectoryError).toBeUndefined();

    // Switching back to Launchpad A must not resurrect the abandoned error.
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_A.key);
    });
    expect(result.current.pickDirectoryError).toBeUndefined();

    // Trigger launchpadError on Launchpad A, clear via clearLaunchpadError,
    // then trigger again and verify switching to Launchpad B clears it.
    updateDirectoryLaunchpad.mockRejectedValueOnce(new Error("Draft save failed on A"));
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(DIRECTORY_A.key, { prompt: "hello" });
    });
    expect(result.current.launchpadError).toBe("Draft save failed on A");
    await act(async () => {
      result.current.clearLaunchpadError();
    });
    expect(result.current.launchpadError).toBeUndefined();

    updateDirectoryLaunchpad.mockRejectedValueOnce(new Error("Draft save failed again on A"));
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(DIRECTORY_A.key, { prompt: "hello 2" });
    });
    expect(result.current.launchpadError).toBe("Draft save failed again on A");
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_B.key);
    });
    expect(result.current.launchpadError).toBeUndefined();
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_A.key);
    });
    expect(result.current.launchpadError).toBeUndefined();

    // Late async updateDirectoryLaunchpad rejection after switching away must not leak onto Thread B.
    let lateUpdatePromise!: Promise<void>;
    await act(async () => {
      lateUpdatePromise = result.current.updateDirectoryLaunchpad(DIRECTORY_A.key, { prompt: "in flight" });
    });
    await waitFor(() => expect(updateDirectoryLaunchpad).toHaveBeenCalledTimes(3));
    await act(async () => {
      result.current.selectThread(THREAD_B);
    });
    await act(async () => {
      rejectLaunchpadUpdate(new Error("Late draft save failure on A"));
      await lateUpdatePromise;
    });
    expect(result.current.launchpadError).toBeUndefined();

    // Late async pre-materialization rejection after switching away must not leak onto Thread B.
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_A.key);
    });
    let latePreMatPromise!: Promise<void>;
    await act(async () => {
      latePreMatPromise = result.current.materializeDirectoryLaunchpad(DIRECTORY_A.key).catch(() => undefined);
    });
    await waitFor(() => expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(1));
    await act(async () => {
      result.current.selectThread(THREAD_B);
    });
    await act(async () => {
      rejectMaterialize(new Error("Late pre-materialization failure on A"));
      await latePreMatPromise;
    });
    expect(result.current.launchpadError).toBeUndefined();

    // Late post-materialization turnStartFailure when user switched away must not leak onto Thread B.
    await act(async () => {
      result.current.selectDirectoryLaunchpad(DIRECTORY_A.key);
    });
    let latePostMatPromise!: Promise<void>;
    await act(async () => {
      latePostMatPromise = result.current.materializeDirectoryLaunchpad(DIRECTORY_A.key);
    });
    await waitFor(() => expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(2));
    await act(async () => {
      result.current.selectThread(THREAD_B);
    });
    await act(async () => {
      resolveMaterialize({
        backend: "acp:antigravity",
        threadId: "thread-new-a",
        executionMode: "default",
        workMode: "local",
        turnStartFailure: { message: "Turn start failed after switching away", phase: "turn" },
      });
      await expect(latePostMatPromise).rejects.toThrow("Turn start failed after switching away");
    });
    expect(result.current.selectedThread?.id).toBe(THREAD_B.id);
    expect(result.current.launchpadError).toBeUndefined();

    // Late async execution-mode & model-settings rejections started on Thread A must not leak onto Thread B.
    await act(async () => {
      result.current.selectThread(THREAD_A);
    });
    let execPromise!: Promise<void>;
    let modelPromise!: Promise<void>;
    await act(async () => {
      execPromise = result.current.setThreadExecutionMode(THREAD_A, "full-access");
      modelPromise = result.current.setThreadModelSettings(THREAD_A, { model: "gemini" });
    });
    await waitFor(() => {
      expect(setThreadExecutionMode).toHaveBeenCalledTimes(1);
      expect(setThreadModelSettings).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      result.current.selectThread(THREAD_B);
    });
    await act(async () => {
      rejectExecMode(new Error("Access rejected on A"));
      rejectModelSettings(new Error("Model rejected on A"));
      await Promise.all([execPromise, modelPromise]);
    });
    expect(result.current.setThreadExecutionModeError).toBeUndefined();
    expect(result.current.setThreadModelSettingsError).toBeUndefined();

    // Explicit clear callbacks immediately dismiss execution-mode & model-settings errors on the active thread.
    setThreadExecutionMode.mockRejectedValueOnce(new Error("Access rejected on B"));
    await act(async () => {
      await result.current.setThreadExecutionMode(THREAD_B, "full-access");
    });
    expect(result.current.setThreadExecutionModeError).toBe("Access rejected on B");
    await act(async () => {
      result.current.clearSetThreadExecutionModeError();
    });
    expect(result.current.setThreadExecutionModeError).toBeUndefined();

    setThreadModelSettings.mockRejectedValueOnce(new Error("Model rejected on B"));
    await act(async () => {
      await result.current.setThreadModelSettings(THREAD_B, { model: "gemini" });
    });
    expect(result.current.setThreadModelSettingsError).toBe("Model rejected on B");
    await act(async () => {
      result.current.clearSetThreadModelSettingsError();
    });
    expect(result.current.setThreadModelSettingsError).toBeUndefined();
  });

  it("clears useThreadSkills.error on clearError so switching away and back never resurrects it", async () => {
    const listSkills = vi.fn(async () => {
      throw new Error("Skills endpoint offline");
    });
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: () => () => undefined,
    };

    const { result, rerender } = renderHook(
      ({ thread }) => useThreadSkills({ desktopApi, thread }),
      { initialProps: { thread: THREAD_A } },
    );

    await act(async () => {
      await result.current.ensureLoaded({ force: true });
    });
    expect(result.current.error).toBe("Skills endpoint offline");

    await act(async () => {
      result.current.clearError();
    });
    expect(result.current.error).toBeUndefined();

    // Switching away and back must keep it cleared.
    rerender({ thread: THREAD_B });
    expect(result.current.error).toBeUndefined();
    rerender({ thread: THREAD_A });
    expect(result.current.error).toBeUndefined();

    // A fresh failing load reopens the error.
    await act(async () => {
      await result.current.ensureLoaded({ force: true });
    });
    expect(result.current.error).toBe("Skills endpoint offline");
  });

  it("keeps skill errors scoped and permanently cleared on dismissal across random thread switches", async () => {
    type SkillCommand =
      | { kind: "switch"; thread: "a" | "b" }
      | { kind: "fail" }
      | { kind: "clear" };
    const commandArb: fc.Arbitrary<SkillCommand> = fc.oneof(
      fc.record({ kind: fc.constant("switch" as const), thread: fc.constantFrom("a", "b") }),
      fc.constant({ kind: "fail" as const }),
      fc.constant({ kind: "clear" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 1, maxLength: 14, size: "max" }),
        async (commands) => {
          const listSkills = vi.fn(async () => {
            throw new Error("Skill listing failed");
          });
          const desktopApi: DesktopApi = {
            listSkills,
            onAgentEvent: () => () => undefined,
          };
          let current: "a" | "b" = "a";
          const expectedError: Record<"a" | "b", string | undefined> = { a: undefined, b: undefined };
          const { result, rerender, unmount } = renderHook(
            ({ thread }) => useThreadSkills({ desktopApi, thread }),
            { initialProps: { thread: THREAD_A } },
          );
          try {
            for (const cmd of commands) {
              if (cmd.kind === "switch") {
                current = cmd.thread;
                rerender({ thread: current === "a" ? THREAD_A : THREAD_B });
              } else if (cmd.kind === "fail") {
                await act(async () => {
                  await result.current.ensureLoaded({ force: true });
                });
                expectedError[current] = "Skill listing failed";
              } else {
                await act(async () => {
                  result.current.clearError();
                });
                expectedError[current] = undefined;
              }
              expect(result.current.error).toBe(expectedError[current]);
            }
          } finally {
            unmount();
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});
