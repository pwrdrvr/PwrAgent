import "@testing-library/jest-dom/vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { DesktopApi } from "../desktop-api";
import type { AppServerListSkillsRequest, AppServerListSkillsResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationLaunchpadDraft, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadSkills } from "../useThreadSkills";

describe("useThreadSkills", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads skills for a Codex directory launchpad from the local project path", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      data: [
        {
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
          skills: [
            {
              name: "local-fix",
              description: "Project-local skill",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent/.agents/skills/local-fix/SKILL.md",
              scope: "local",
              enabled: true,
            },
            {
              name: "frontend-design",
              description: "User skill",
              path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
              scope: "user",
              enabled: true,
            },
          ],
        },
      ],
    }));

    const desktopApi: DesktopApi = {
      listSkills,
    };

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi,
        launchpad: {
          directoryKey: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
          directoryKind: "directory",
          directoryLabel: "PwrAgent",
          directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
          backend: "codex",
          executionMode: "default",
          prompt: "",
          workMode: "local",
          branchName: "main",
          createdAt: 1,
          updatedAt: 1,
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });

    expect(listSkills).toHaveBeenCalledWith({
      backend: "codex",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      cwds: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual([
        "frontend-design",
        "local-fix",
      ]);
    });
  });

  it.each([
    { backend: "acp:grok" as const, directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent" },
    { backend: "acp:kimi" as const, directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent" },
    { backend: "codex" as const, directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent" },
  ])(
    "loads provider commands for an unborn $backend launchpad draft",
    async ({ backend, directoryPath }) => {
      const listSkills = vi.fn(async () => ({
        backend,
        fetchedAt: Date.now(),
        data: [
          {
            skills: [],
            commands: [
              {
                name: "compact",
                description: "Compact this thread's context.",
                backend,
                scope: "session" as const,
                source: "provider" as const,
              },
            ],
          },
        ],
      }));

      const { result } = renderHook(() =>
        useThreadSkills({
          desktopApi: { listSkills },
          launchpad: {
            directoryKey: `directory:${directoryPath}`,
            directoryKind: "directory",
            directoryLabel: "PwrAgent",
            directoryPath,
            backend,
            executionMode: "default",
            prompt: "",
            workMode: "local",
            createdAt: 1,
            updatedAt: 1,
          },
        })
      );

      await act(async () => {
        await result.current.ensureLoaded({ includeCommands: true });
      });

      expect(listSkills).toHaveBeenCalledWith({
        backend,
        cwd: directoryPath,
        cwds: [directoryPath],
      });

      await waitFor(() => {
        expect(result.current.providerCommands.map((command) => command.name)).toEqual([
          "compact",
        ]);
      });
    },
  );

  it("requests the base repository path for a worktree-mode launchpad draft", async () => {
    // `workMode: "worktree"` drafts carry the *source* checkout in
    // `directoryPath` — the worktree itself does not exist until launch — so
    // the hook must forward that path unchanged rather than invent one.
    const listSkills = vi.fn(async () => ({
      backend: "acp:grok" as const,
      fetchedAt: Date.now(),
      data: [{ skills: [], commands: [] }],
    }));

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi: { listSkills },
        launchpad: {
          directoryKey: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
          directoryKind: "directory",
          directoryLabel: "PwrAgent",
          directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
          backend: "acp:grok",
          executionMode: "default",
          prompt: "",
          workMode: "worktree",
          branchName: "feature/x",
          createdAt: 1,
          updatedAt: 1,
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });

    expect(listSkills).toHaveBeenCalledWith({
      backend: "acp:grok",
      catalog: "skills",
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
      cwds: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
    });
    await act(async () => { await result.current.ensureLoaded({ force: true }); });
    expect(listSkills).toHaveBeenLastCalledWith({
      backend: "acp:grok", catalog: "skills", refresh: true,
      cwd: "/Users/fixture-user/pwrdrvr/PwrAgent", cwds: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
    });
  });

  it("issues one launchpad skills request across a burst of composer triggers", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "acp:grok" as const,
      fetchedAt: Date.now(),
      data: [{ skills: [], commands: [] }],
    }));

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi: { listSkills },
        launchpad: {
          directoryKey: "directory:/repo",
          directoryKind: "directory",
          directoryLabel: "repo",
          directoryPath: "/repo",
          backend: "acp:grok",
          executionMode: "default",
          prompt: "",
          workMode: "local",
          createdAt: 1,
          updatedAt: 1,
        },
      })
    );

    // The composer calls `onEnsureSkillsLoaded` on every keystroke after `/`.
    await act(async () => {
      await Promise.all([
        result.current.ensureLoaded(),
        result.current.ensureLoaded(),
        result.current.ensureLoaded(),
      ]);
    });
    await act(async () => {
      await result.current.ensureLoaded();
    });

    expect(listSkills).toHaveBeenCalledTimes(1);
  });

  it("loads provider commands for an ACP thread session", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "acp:kimi" as const,
      fetchedAt: Date.now(),
      data: [
        {
          skills: [],
          commands: [
            {
              name: "skill:frontend-design",
              description: "Load frontend-design",
              aliases: ["fd"],
              backend: "acp:kimi" as const,
              scope: "session" as const,
              source: "provider" as const,
            },
          ],
        },
      ],
    }));

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi: { listSkills },
        thread: {
          id: "session-1",
          title: "Kimi session",
          titleSource: "explicit",
          source: "acp:kimi",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });

    expect(listSkills).toHaveBeenCalledWith({
      backend: "acp:kimi",
      threadId: "session-1",
    });

    await waitFor(() => {
      expect(result.current.skills).toEqual([]);
      expect(result.current.providerCommands.map((command) => command.name)).toEqual([
        "skill:frontend-design",
      ]);
    });
  });

  it("refreshes cached Codex skills when the backend reports skill metadata changed", async () => {
    const listSkills = vi
      .fn()
      .mockResolvedValueOnce({
        backend: "codex" as const,
        fetchedAt: Date.now(),
        data: [
          {
            skills: [
              {
                name: "old-skill",
                description: "Old skill",
                path: "/Users/fixture-user/.codex/skills/old-skill/SKILL.md",
                scope: "user" as const,
                enabled: true,
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        backend: "codex" as const,
        fetchedAt: Date.now(),
        data: [
          {
            skills: [
              {
                name: "new-skill",
                description: "New skill",
                path: "/Users/fixture-user/.codex/skills/new-skill/SKILL.md",
                scope: "user" as const,
                enabled: true,
              },
            ],
          },
        ],
      });
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi,
        thread: {
          id: "thread-1",
          title: "Create skill",
          titleSource: "explicit",
          source: "codex",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual([
        "old-skill",
      ]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "skills/changed",
          params: {},
        },
      });
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual([
        "new-skill",
      ]);
    });
    expect(listSkills).toHaveBeenCalledTimes(2);
    expect(listSkills).toHaveBeenLastCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
  });

  it("ignores stale in-flight skill responses for cache keys cleared by skills/changed", async () => {
    const createThread = (id: string): NavigationThreadSummary => ({
      id,
      title: id,
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      linkedDirectories: [],
      inbox: { inInbox: false },
    });
    const createResponse = (name: string): AppServerListSkillsResponse => ({
      backend: "codex",
      fetchedAt: Date.now(),
      data: [
        {
          skills: [
            {
              name,
              description: name,
              path: `/Users/fixture-user/.codex/skills/${name}/SKILL.md`,
              scope: "user",
              enabled: true,
            },
          ],
        },
      ],
    });
    let resolveThreadA:
      | ((response: AppServerListSkillsResponse) => void)
      | undefined;
    let threadARequestCount = 0;
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const listSkills = vi.fn((request) => {
      if (request?.threadId === "thread-a") {
        threadARequestCount += 1;
        if (threadARequestCount === 1) {
          return new Promise<AppServerListSkillsResponse>((resolve) => {
            resolveThreadA = resolve;
          });
        }
        return Promise.resolve(createResponse("fresh-a"));
      }

      return Promise.resolve(createResponse("thread-b"));
    });
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };

    const { result, rerender } = renderHook(
      ({ thread }) =>
        useThreadSkills({
          desktopApi,
          thread,
        }),
      {
        initialProps: {
          thread: createThread("thread-a"),
        },
      },
    );

    act(() => {
      void result.current.ensureLoaded();
    });

    await waitFor(() => {
      expect(listSkills).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-a",
      });
    });

    rerender({ thread: createThread("thread-b") });
    await act(async () => {
      await result.current.ensureLoaded();
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual([
        "thread-b",
      ]);
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "skills/changed",
          params: {},
        },
      });
    });

    await act(async () => {
      resolveThreadA?.(createResponse("stale-a"));
      await Promise.resolve();
    });

    rerender({ thread: createThread("thread-a") });
    await act(async () => {
      await result.current.ensureLoaded();
    });

    await waitFor(() => {
      expect(result.current.skills.map((skill) => skill.name)).toEqual([
        "fresh-a",
      ]);
    });
    expect(threadARequestCount).toBe(2);
  });

  it("keeps a Claude thread's loaded skills when its live command list arrives", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "claude" as const,
      fetchedAt: Date.now(),
      data: [
        {
          skills: [{ name: "release", path: "/repo/.claude/skills/release/SKILL.md", enabled: true }],
          commands: [{ name: "init", backend: "claude" as const, scope: "session" as const, source: "provider" as const }],
        },
      ],
    }));
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi,
        thread: {
          id: "claude-1",
          title: "Claude thread",
          titleSource: "explicit",
          source: "claude",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });
    expect(result.current.skills.map((skill) => skill.name)).toEqual(["release"]);

    act(() => {
      agentEventHandler?.({
        backend: "claude",
        notification: {
          method: "thread/availableCommands/updated",
          params: {
            threadId: "claude-1",
            commands: [
              { name: "init", backend: "claude", scope: "session", source: "provider" },
              { name: "compact", backend: "claude", scope: "session", source: "provider" },
            ],
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.providerCommands.map((command) => command.name)).toEqual(["compact", "init"]);
    });
    expect(result.current.skills.map((skill) => skill.name)).toEqual(["release"]);
    expect(listSkills).toHaveBeenCalledTimes(1);
  });

  it("still loads a Claude thread's skills when its live command list arrives first", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "claude" as const,
      fetchedAt: Date.now(),
      data: [
        {
          skills: [{ name: "release", path: "/repo/.claude/skills/release/SKILL.md", enabled: true }],
          commands: [{ name: "init", backend: "claude" as const, scope: "session" as const, source: "provider" as const }],
        },
      ],
    }));
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi,
        thread: {
          id: "claude-1",
          title: "Claude thread",
          titleSource: "explicit",
          source: "claude",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      })
    );

    // The thread's first turn reports its commands before any picker opens.
    act(() => {
      agentEventHandler?.({
        backend: "claude",
        notification: {
          method: "thread/availableCommands/updated",
          params: {
            threadId: "claude-1",
            commands: [{ name: "init", backend: "claude", scope: "session", source: "provider" }],
          },
        },
      });
    });

    await act(async () => {
      await result.current.ensureLoaded();
    });
    expect(listSkills).toHaveBeenCalledTimes(1);
    expect(result.current.skills.map((skill) => skill.name)).toEqual(["release"]);
  });

  describe("a remote Claude launchpad", () => {
    const launchpad = {
      backend: "claude", directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "repo",
      directoryPath: "/repo", executionMode: "default", workMode: "local", createdAt: 1, updatedAt: 1, prompt: "",
      federationTarget: { scope: "remote", instanceId: "owner" },
    } as unknown as NavigationLaunchpadDraft;
    const answer = (data: AppServerListSkillsResponse["data"]): AppServerListSkillsResponse =>
      ({ backend: "claude", fetchedAt: 1, data });
    const listed = answer([{ commands: [], skills: [{ name: "release", path: "/repo/.claude/skills/release/SKILL.md", enabled: true }] }]);
    const mount = (listSkills: DesktopApi["listSkills"], onAgentEvent?: DesktopApi["onAgentEvent"]) => {
      const desktopApi: DesktopApi = { listSkills, onAgentEvent };
      return renderHook(() => useThreadSkills({ desktopApi, launchpad })).result;
    };

    // An owner on an older build answers a failed probe with an empty list and no error.
    it.each([
      ["an empty list", answer([])],
      ["an error", answer([{ commands: [], skills: [], errors: ["Claude did not answer."] }])],
      ["commands alone", answer([{ commands: [{ name: "init", backend: "claude", scope: "session", source: "provider" }], skills: [] }])],
    ])("asks again when the picker reopens after %s, then keeps the skills", async (_name, first) => {
      const listSkills = vi.fn(async () => listed).mockResolvedValueOnce(first);
      const result = mount(listSkills);
      await act(async () => { await result.current.ensureLoaded(); });
      expect(result.current.skills).toEqual([]);
      expect(result.current.error).toBe(first.data[0]?.errors?.[0]);
      await act(async () => { await result.current.ensureLoaded(); });
      expect(result.current.skills.map((skill) => skill.name)).toEqual(["release"]);
      expect(result.current.error).toBeUndefined();
      await act(async () => { await result.current.ensureLoaded(); });
      expect(listSkills).toHaveBeenCalledTimes(2);
    });

    it("shares one request between openings while the owner is still answering", async () => {
      const slow = Promise.withResolvers<AppServerListSkillsResponse>();
      const listSkills = vi.fn(() => slow.promise);
      const result = mount(listSkills);
      await act(async () => {
        const openings = [result.current.ensureLoaded(), result.current.ensureLoaded(), result.current.ensureLoaded()];
        slow.resolve(listed);
        await Promise.all(openings);
      });
      expect(listSkills).toHaveBeenCalledTimes(1);
    });

    it("tells the owner to retry only when the operator chooses Refresh", async () => {
      const listSkills = vi.fn(async (_request?: AppServerListSkillsRequest) => answer([]));
      let emit: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0] | undefined;
      const result = mount(listSkills, (handler) => { emit = handler; return () => { emit = undefined; }; });
      await act(async () => { await result.current.ensureLoaded(); });
      await act(async () => { await result.current.ensureLoaded(); });
      await act(async () => {
        emit?.({
          backend: "claude", federationTarget: { scope: "remote", instanceId: "owner" },
          notification: { method: "skills/changed", params: {} },
        });
      });
      await act(async () => { await result.current.ensureLoaded({ force: true }); });
      expect(listSkills.mock.calls.map(([request]) => request?.refresh)).toEqual([undefined, undefined, undefined, true]);
    });
  });

  it("updates cached ACP provider commands when session metadata changes", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "acp:kimi" as const,
      fetchedAt: Date.now(),
      data: [
        {
          skills: [],
          commands: [],
        },
      ],
    }));
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi: DesktopApi = {
      listSkills,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };

    const { result } = renderHook(() =>
      useThreadSkills({
        desktopApi,
        thread: {
          id: "session-1",
          title: "Kimi session",
          titleSource: "explicit",
          source: "acp:kimi",
          executionMode: "default",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      })
    );

    await act(async () => {
      await result.current.ensureLoaded();
    });

    expect(result.current.providerCommands).toEqual([]);

    act(() => {
      agentEventHandler?.({
        backend: "acp:kimi",
        notification: {
          method: "thread/availableCommands/updated",
          params: {
            threadId: "session-1",
            commands: [
              {
                name: "skill:frontend-design",
                description: "Load frontend-design",
                backend: "acp:kimi",
                scope: "session",
                source: "provider",
              },
            ],
          },
        },
      });
    });

    await waitFor(() => {
      expect(result.current.providerCommands.map((command) => command.name)).toEqual([
        "skill:frontend-design",
      ]);
    });
    expect(listSkills).toHaveBeenCalledTimes(1);
  });

  describe("skill origins", () => {
    const linkedDirectories: NavigationThreadSummary["linkedDirectories"] = [
      {
        id: "dir-snap",
        kind: "local",
        label: "PwrSnap",
        path: "/Users/fixture-user/pwrdrvr/PwrSnap",
      },
      {
        id: "dir-agent",
        kind: "local",
        label: "PwrAgnt",
        path: "/Users/fixture-user/pwrdrvr/PwrAgnt",
      },
      {
        id: "dir-git",
        kind: "local",
        label: "PwrGit",
        path: "/Users/fixture-user/pwrdrvr/PwrGit",
      },
    ];
    const createThread = (
      directories = linkedDirectories,
    ): NavigationThreadSummary => ({
      id: "thread-release",
      title: "PwrSnap - Release",
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      // Fresh objects, as a rebuilt navigation summary carries.
      linkedDirectories: directories.map((directory) => ({ ...directory })),
      inbox: { inInbox: false },
    });
    const releaseSkill = (project: string) => ({
      name: "release",
      description: `Release ${project}`,
      path: `/Users/fixture-user/pwrdrvr/${project}/.agents/skills/release/SKILL.md`,
      scope: "repo",
      enabled: true,
    });
    // Codex answers per cwd, in the order it scanned, so the linked projects'
    // skills arrive in whatever order the cwds were sent - not thread order.
    const listSkills = vi.fn(async (): Promise<AppServerListSkillsResponse> => ({
      backend: "codex",
      fetchedAt: 1,
      data: [
        { cwd: "/Users/fixture-user/pwrdrvr/PwrGit", skills: [releaseSkill("PwrGit")] },
        {
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgnt",
          skills: [
            releaseSkill("PwrAgnt"),
            {
              name: "slidev",
              path: "/Users/fixture-user/.agents/skills/slidev/SKILL.md",
              scope: "user",
            },
          ],
        },
        { cwd: "/Users/fixture-user/pwrdrvr/PwrSnap", skills: [releaseSkill("PwrSnap")] },
      ],
    }));

    it("labels each same-named skill with its project and puts the primary first", async () => {
      const { result } = renderHook(() =>
        useThreadSkills({ desktopApi: { listSkills }, thread: createThread() })
      );

      await act(async () => {
        await result.current.ensureLoaded();
      });

      await waitFor(() => {
        expect(
          result.current.skills.map((skill) => [skill.name, skill.origin?.label]),
        ).toEqual([
          ["release", "PwrSnap"],
          ["release", "PwrAgnt"],
          ["release", "PwrGit"],
          ["slidev", "Personal"],
        ]);
      });
      expect(result.current.skills[0]?.origin).toEqual({
        kind: "project",
        label: "PwrSnap",
        directoryIndex: 0,
      });
    });

    it("labels PwrAgent's bundled skills PwrAgent on a local thread only", async () => {
      const bundledRoot = "/srv/fixture-home/pwragent/skills/bundled";
      const bundledListSkills = vi.fn(async (): Promise<AppServerListSkillsResponse> => ({
        backend: "codex",
        fetchedAt: 1,
        bundledSkillRoots: [bundledRoot],
        data: [
          {
            cwd: "/Users/fixture-user/pwrdrvr/PwrSnap",
            skills: [
              { name: "tool-guide", path: `${bundledRoot}/tool-guide/SKILL.md`, scope: "user" },
              {
                name: "notes",
                path: "/Users/fixture-user/.codex/skills/notes/SKILL.md",
                scope: "user",
              },
            ],
          },
        ],
      }));
      const labels = async (thread: NavigationThreadSummary) => {
        const { result } = renderHook(() =>
          useThreadSkills({ desktopApi: { listSkills: bundledListSkills }, thread })
        );
        await act(async () => {
          await result.current.ensureLoaded();
        });
        await waitFor(() => expect(result.current.skills).toHaveLength(2));
        return result.current.skills.map((skill) => [skill.name, skill.origin?.kind]);
      };

      expect(await labels(createThread([linkedDirectories[0]!]))).toEqual([
        ["notes", "codex-home"],
        ["tool-guide", "pwragent"],
      ]);
      // A peer's thread: the paths are on the peer's machine, so this
      // machine's root never claims them, even if one arrived.
      expect(
        await labels({
          ...createThread([linkedDirectories[0]!]),
          federation: {
            instanceLabel: "Studio Mac",
            ref: {
              backend: "codex",
              threadId: "thread-release",
              target: { scope: "remote", instanceId: "peer-1" },
            },
          },
        } as NavigationThreadSummary),
      ).toEqual([
        ["notes", "codex-home"],
        ["tool-guide", "codex-home"],
      ]);
    });

    it("loads the catalog itself for a multi-project thread, and not for one project", async () => {
      // The transcript's sent chips need the catalog to know that two skills
      // answer to `$release`, and nothing in a transcript opens the picker.
      listSkills.mockClear();
      const { result } = renderHook(() =>
        useThreadSkills({ desktopApi: { listSkills }, thread: createThread() })
      );
      await waitFor(() => {
        expect(result.current.skills).toHaveLength(4);
      });
      expect(listSkills).toHaveBeenCalledTimes(1);

      listSkills.mockClear();
      renderHook(() =>
        useThreadSkills({
          desktopApi: { listSkills },
          thread: createThread([linkedDirectories[0]!]),
        })
      );
      // One project cannot hold two `$release`s, so it waits for the picker.
      await act(async () => {
        await Promise.resolve();
      });
      expect(listSkills).not.toHaveBeenCalled();
    });

    it("does not re-ask for a whole turn when the first request failed", async () => {
      // `loadTarget`'s own guard lets an error through, and its identity
      // changes with the thread summary - which a streamed item replaces.
      // Without a per-thread record, a failed catalog load would re-request
      // on every delta of the turn.
      const failing = vi.fn(async () => {
        throw new Error("app server is restarting");
      });
      const { rerender } = renderHook(
        ({ thread }) => useThreadSkills({ desktopApi: { listSkills: failing }, thread }),
        { initialProps: { thread: createThread() } },
      );
      await waitFor(() => {
        expect(failing).toHaveBeenCalledTimes(1);
      });

      for (let updatedAt = 2; updatedAt <= 6; updatedAt += 1) {
        rerender({ thread: { ...createThread(), updatedAt } });
      }
      await act(async () => {
        await Promise.resolve();
      });

      expect(failing).toHaveBeenCalledTimes(1);
    });

    it("keeps the skill list's identity while the thread streams", async () => {
      const { result, rerender } = renderHook(
        ({ thread }) => useThreadSkills({ desktopApi: { listSkills }, thread }),
        { initialProps: { thread: createThread() } },
      );

      await act(async () => {
        await result.current.ensureLoaded();
      });
      await waitFor(() => {
        expect(result.current.skills).toHaveLength(4);
      });
      const before = result.current.skills;

      // A streamed item replaces the summary; the directories are unchanged.
      rerender({ thread: { ...createThread(), updatedAt: 2 } });
      expect(result.current.skills).toBe(before);

      // Reordering the linked projects is a real change.
      rerender({
        thread: createThread([linkedDirectories[2]!, linkedDirectories[0]!, linkedDirectories[1]!]),
      });
      expect(result.current.skills).not.toBe(before);
      expect(
        result.current.skills
          .filter((skill) => skill.name === "release")
          .map((skill) => skill.origin?.label),
      ).toEqual(["PwrGit", "PwrSnap", "PwrAgnt"]);
    });
  });
});
