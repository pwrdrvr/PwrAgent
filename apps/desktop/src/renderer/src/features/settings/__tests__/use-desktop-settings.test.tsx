import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { isToolManagedWorktreePath, setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import type { DesktopApi } from "../../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../../lib/useBackendSummaries";
import { followUpBehavior, publishFollowUpBehavior } from "../../../lib/follow-up-behavior";
import { useDesktopSettings } from "../useDesktopSettings";

describe("useDesktopSettings", () => {
  it("teaches this window's path recognition the worktree folder from each snapshot", async () => {
    // Worktrees in the folder have no `.pwragent/worktrees` in their path.
    const worktree = "/Volumes/Dev/Worktrees/mwqrxb7t/Orbit";
    const folderSnapshot = {
      worktrees: { baseDirectory: "/Volumes/Dev/Worktrees" },
    } as unknown as DesktopSettingsSnapshot;
    const homeSnapshot = { worktrees: {} } as unknown as DesktopSettingsSnapshot;
    let runtimeChanged: Parameters<NonNullable<DesktopApi["onSettingsRuntimeChanged"]>>[0] | undefined;
    const readSettings = vi
      .fn<NonNullable<DesktopApi["readSettings"]>>()
      .mockResolvedValueOnce({ snapshot: folderSnapshot })
      .mockResolvedValueOnce({ snapshot: homeSnapshot });
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => {
          runtimeChanged = undefined;
        };
      },
      readSettings,
    };
    try {
      const { result } = renderHook(() => useDesktopSettings(desktopApi));
      await waitFor(() => expect(result.current.snapshot).toBe(folderSnapshot));
      expect(isToolManagedWorktreePath(worktree)).toBe(true);

      act(() => runtimeChanged?.({ version: 2, configRevision: "home", changedDomains: ["worktrees"] }));
      await waitFor(() => expect(result.current.snapshot).toBe(homeSnapshot));
      expect(isToolManagedWorktreePath(worktree)).toBe(false);
    } finally {
      setConfiguredWorktreeFolder(undefined);
    }
  });

  it("gives this window's composers the follow-up behavior from each snapshot", async () => {
    const snapshotWith = (value?: string) => ({
      general: value ? { followUpBehavior: { value, source: "config" } } : {},
    }) as unknown as DesktopSettingsSnapshot;
    let runtimeChanged: Parameters<NonNullable<DesktopApi["onSettingsRuntimeChanged"]>>[0] | undefined;
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => undefined;
      },
      readSettings: vi
        .fn<NonNullable<DesktopApi["readSettings"]>>()
        .mockResolvedValueOnce({ snapshot: snapshotWith("queue") })
        .mockResolvedValueOnce({ snapshot: snapshotWith() }),
    };
    try {
      act(() => publishFollowUpBehavior("steer"));
      const { result } = renderHook(() => useDesktopSettings(desktopApi));
      await waitFor(() => expect(result.current.snapshot).toBeDefined());
      expect(followUpBehavior()).toBe("queue");

      // Saved from another window, and absent means the default.
      act(() => runtimeChanged?.({ version: 2, configRevision: "b", changedDomains: ["general"] }));
      await waitFor(() => expect(followUpBehavior()).toBe("steer"));
    } finally {
      publishFollowUpBehavior("queue");
    }
  });

  it("refreshes when a delayed managed runtime switch completes", async () => {
    let runtimeChanged: (() => void) | undefined;
    const readSettings = vi
      .fn<NonNullable<DesktopApi["readSettings"]>>()
      .mockResolvedValue({ snapshot: {} as DesktopSettingsSnapshot });
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => {
          runtimeChanged = undefined;
        };
      },
      readSettings,
    };
    renderHook(() => useDesktopSettings(desktopApi));
    await waitFor(() => expect(readSettings).toHaveBeenCalledTimes(1));

    act(() => runtimeChanged?.());

    await waitFor(() => expect(readSettings).toHaveBeenCalledTimes(2));
  });

  it("observes normalized config changes published by another process", async () => {
    let runtimeChanged:
      | Parameters<NonNullable<DesktopApi["onSettingsRuntimeChanged"]>>[0]
      | undefined;
    const firstSnapshot = {} as DesktopSettingsSnapshot;
    const externalSnapshot = {
      models: { codex: { path: { value: "/external/codex" } } },
    } as unknown as DesktopSettingsSnapshot;
    const readSettings = vi
      .fn<NonNullable<DesktopApi["readSettings"]>>()
      .mockResolvedValueOnce({ snapshot: firstSnapshot })
      .mockResolvedValueOnce({ snapshot: externalSnapshot });
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => {
          runtimeChanged = undefined;
        };
      },
      readSettings,
    };
    const { result } = renderHook(() => useDesktopSettings(desktopApi));
    await waitFor(() => expect(result.current.snapshot).toBe(firstSnapshot));

    act(() => runtimeChanged?.({
      version: 2,
      configRevision: "external",
      changedDomains: ["providers"],
    }));

    await waitFor(() => {
      expect(readSettings).toHaveBeenCalledTimes(2);
      expect(result.current.snapshot).toBe(externalSnapshot);
    });
  });

  it("discards an older settings read that resolves after a newer refresh", async () => {
    type ReadResponse = Awaited<ReturnType<
      NonNullable<DesktopApi["readSettings"]>
    >>;
    let runtimeChanged:
      | Parameters<NonNullable<DesktopApi["onSettingsRuntimeChanged"]>>[0]
      | undefined;
    const resolveReads: Array<(response: ReadResponse) => void> = [];
    const readSettings = vi
      .fn<NonNullable<DesktopApi["readSettings"]>>()
      .mockImplementation(async () => await new Promise((resolve) => {
        resolveReads.push(resolve);
      }));
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => {
          runtimeChanged = undefined;
        };
      },
      readSettings,
    };
    const { result } = renderHook(() => useDesktopSettings(desktopApi));
    await waitFor(() => {
      expect(readSettings).toHaveBeenCalledOnce();
      expect(runtimeChanged).toBeDefined();
    });

    act(() => runtimeChanged?.({
      version: 2,
      configRevision: "newer",
      changedDomains: ["providers"],
    }));
    await waitFor(() => expect(readSettings).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveReads[1]?.({ snapshot: {
        fetchedAt: 2,
      } as DesktopSettingsSnapshot });
    });
    expect(result.current.snapshot?.fetchedAt).toBe(2);

    await act(async () => {
      resolveReads[0]?.({ snapshot: {
        fetchedAt: 1,
      } as DesktopSettingsSnapshot });
    });
    expect(result.current.snapshot?.fetchedAt).toBe(2);
  });

  it("coalesces its own config event while preserving a newer external edit", async () => {
    let runtimeChanged:
      | Parameters<NonNullable<DesktopApi["onSettingsRuntimeChanged"]>>[0]
      | undefined;
    let resolveWrite:
      | ((value: Awaited<ReturnType<
        NonNullable<DesktopApi["writeSettingsConfig"]>
      >>) => void)
      | undefined;
    const initialSnapshot = {} as DesktopSettingsSnapshot;
    const writtenSnapshot = {
      models: { codex: { path: { value: "/written/codex" } } },
    } as unknown as DesktopSettingsSnapshot;
    const externalSnapshot = {
      models: { codex: { path: { value: "/external/codex" } } },
    } as unknown as DesktopSettingsSnapshot;
    const readSettings = vi
      .fn<NonNullable<DesktopApi["readSettings"]>>()
      .mockResolvedValueOnce({ snapshot: initialSnapshot })
      .mockResolvedValueOnce({ snapshot: externalSnapshot });
    const writeSettingsConfig = vi
      .fn<NonNullable<DesktopApi["writeSettingsConfig"]>>()
      .mockImplementation(async () => await new Promise((resolve) => {
        resolveWrite = resolve;
      }));
    const desktopApi: DesktopApi = {
      onSettingsRuntimeChanged: (callback) => {
        runtimeChanged = callback;
        return () => {
          runtimeChanged = undefined;
        };
      },
      readSettings,
      writeSettingsConfig,
    };
    const { result } = renderHook(() => useDesktopSettings(desktopApi));
    await waitFor(() => expect(result.current.snapshot).toBe(initialSnapshot));

    let write!: Promise<boolean>;
    act(() => {
      write = result.current.writeConfig({
        models: { codex: { path: "/written/codex" } },
      });
    });
    await waitFor(() => expect(writeSettingsConfig).toHaveBeenCalledOnce());
    act(() => {
      runtimeChanged?.({
        version: 2,
        configRevision: "written",
        changedDomains: ["providers"],
      });
      runtimeChanged?.({
        version: 3,
        configRevision: "external",
        changedDomains: ["providers"],
      });
    });
    await act(async () => {
      resolveWrite?.({
        update: {
          version: 2,
          configRevision: "written",
          changedDomains: ["providers"],
          normalizedPatch: {
            models: { codex: { path: "/written/codex" } },
          },
          scheduledProviderRefreshes: [],
        },
        snapshot: writtenSnapshot,
      });
      await write;
    });

    await waitFor(() => {
      expect(readSettings).toHaveBeenCalledTimes(2);
      expect(result.current.snapshot).toBe(externalSnapshot);
    });
  });

  it("refreshes backend summaries after ACP provider settings change", async () => {
    const onRefresh = vi.fn();
    const normalizedSnapshot = {
      worktrees: {
        storage: { value: "custom" },
        effectivePath: "/normalized/worktrees",
      },
    } as unknown as DesktopSettingsSnapshot;
    const writeSettingsConfig = vi
      .fn<NonNullable<DesktopApi["writeSettingsConfig"]>>()
      .mockResolvedValue({
        update: {
          version: 2,
          configRevision: "next",
          changedDomains: ["providers"],
          normalizedPatch: {
            acpAgents: { gemini: { enabled: false } },
          },
          scheduledProviderRefreshes: ["gemini"],
        },
        snapshot: normalizedSnapshot,
      });
    const desktopApi: DesktopApi = {
      writeSettingsConfig,
    };
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefresh);

    try {
      const { result } = renderHook(() => useDesktopSettings(desktopApi));

      await act(async () => {
        await expect(
          result.current.writeConfig({
            acpAgents: {
              gemini: {
                enabled: false,
              },
            },
          }),
        ).resolves.toBe(true);
      });

      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(result.current.snapshot).toBe(normalizedSnapshot);
    } finally {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefresh);
    }
  });
});
