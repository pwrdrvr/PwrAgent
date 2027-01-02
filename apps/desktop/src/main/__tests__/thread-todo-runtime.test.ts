import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { HandoffSourceSettings } from "../app-server/backend-registry-types";
import type { BackendAcpRuntimeCapabilities } from "@pwragent/shared/contracts/backend";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  CreateInstanceThreadResult,
  ListInstanceProjectsResult,
} from "@pwragent/shared/contracts/federation-tools";
import type {
  ThreadTodo,
  ThreadTodoAction,
  ThreadTodoActionType,
  ThreadTodoProject,
} from "@pwragent/shared/contracts/thread-todos";
import { THREAD_TODO_ACTION_TYPES, threadTodoKindForAction } from "@pwragent/shared/contracts/thread-todos";
import { NAVIGATION_QUERY_MAX_PAGE_ROWS } from "@pwragent/shared/contracts/navigation";
import type { PwrAgentFederationHandler } from "../agent-tools/pwragent-federation-agent-tools";
import {
  createThreadTodoRunners,
  raiseThreadTodoPlan,
  resolveExactTodoProject,
  setThreadTodoProject,
  type ThreadTodoRunnerRegistry,
} from "../thread-todos/thread-todo-runtime";
import { withThreadTodoPlanNote } from "../thread-todos/thread-todo-plan";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";
import { listThreadTodoDispatchEnvironments } from "../thread-todos/thread-todo-dispatch";

/** The card whose action the operator ran. */
const CARD = { id: "todo-1", title: "Rewrite the CLI" };

/** The registry's to-do origin: the raising thread, titled, plus the card. */
const buildThreadTodoMessageOrigin = () => vi.fn(async (params: {
  backend: AppServerBackendKind;
  threadId: string;
  todo: { id: string; title?: string };
}): Promise<AppServerThreadMessageOrigin> => ({
  kind: "agent",
  sourceThread: { backend: params.backend, threadId: params.threadId, title: "Source thread" },
  threadTodo: params.todo,
}));

const FULL_ACCESS_SOL: HandoffSourceSettings = {
  executionMode: "full-access",
  model: "gpt-6.1-sol",
  reasoningEffort: "high",
  fastMode: false,
};

function fakeRegistry(source: HandoffSourceSettings) {
  const registry = {
    readThreadHandoffSettings: vi.fn(async () => source),
    readBackendModelOptions: vi.fn(async (_backend: string) => undefined),
    listBackends: vi.fn(async () => ({ fetchedAt: 0, backends: ["codex", "claude", "acp:kimi"].map((kind) => ({
      kind, label: kind, executionModes: [
        { mode: "default", available: true }, { mode: "full-access", available: true },
        ...(kind.startsWith("acp:") ? [] : [{ mode: "auto", available: true }]),
      ],
    })) })),
    startThread: vi.fn(async (params: { backend: "codex" }) => ({
      backend: params.backend,
      threadId: "child-thread",
    })),
    renameThread: vi.fn(async () => undefined),
    startTurn: vi.fn(async (_params: Record<string, unknown>) => ({ turnId: "child-turn" })),
    buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
  };
  return {
    registry,
    runners: createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
    }),
  };
}

describe("thread to-do Start thread", () => {
  it("creates a fresh Scratch directory instead of running in the shared projects root", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    const project = { key: "workspace:/projects", label: "Scratch", path: "/projects" };
    await runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", cwd: project.path, project,
      crossProject: true, todo: CARD, action: { type: "start_thread", prompt: "Go" },
    });
    expect(registry.startThread.mock.calls[0]![0]).not.toHaveProperty("cwd");
  });

  it("gives every run its own starting row, titled without the whole prompt", async () => {
    // A list retires a start's id once it ends. A retried card that reused
    // its card id drew no row while its worktree and setup ran again.
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    const run = async (todo: { id: string; title?: string }, prompt: string) => await runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      cwd: "/repo",
      crossProject: false,
      todo,
      action: { type: "start_thread", prompt, workMode: "worktree" },
    });

    await run(CARD, "Rewrite the CLI");
    await run(CARD, "Rewrite the CLI");
    const longPrompt = `Untitled card\n${"x".repeat(20_000)}`;
    await run({ id: "todo-2" }, longPrompt);

    const starts = registry.startThread.mock.calls.map(([params]) =>
      (params as unknown as { pendingStart: { startId: string; title: string; progressThread: unknown } }).pendingStart);
    expect(starts[0]!.startId).toMatch(/^thread-todo:todo-1:/);
    expect(starts[1]!.startId).toMatch(/^thread-todo:todo-1:/);
    expect(starts[1]!.startId).not.toBe(starts[0]!.startId);
    expect(starts[0]).toMatchObject({ title: "Rewrite the CLI", progressThread: { backend: "codex", threadId: "source-thread" } });
    expect(starts[2]!.title.startsWith("Untitled card\n")).toBe(true);
    expect(starts[2]!.title.length).toBeLessThanOrEqual(500);
  });

  it("starts the new thread with the source thread's access, model, and effort", async () => {
    // A card that names none of them ran from a Full Access GPT-6.1-Sol
    // thread and started a Default Access thread on the catalog's default
    // model, GPT-5.6-Terra.
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);

    await runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      cwd: "/repo",
      crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Rewrite the CLI", workMode: "worktree" },
    });

    expect(registry.readThreadHandoffSettings).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "source-thread",
    });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      cwd: "/repo",
      workMode: "worktree",
      executionMode: "full-access",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      fastMode: false,
      parentThreadId: "source-thread",
      // The card's cwd is the raising thread's worktree. Its branch holds
      // that thread's own work, not a base for a standalone follow-up.
      worktreeBase: "default_branch",
      requiredWorkMode: "worktree",
    }));
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "child-thread",
      executionMode: "full-access",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
    }));
  });

  it("applies the approved program to creation and the first turn and refuses a stale catalog", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    const model = FULL_ACCESS_SOL.model!;
    const request = { sourceBackend: "codex", sourceThreadId: "source", crossProject: false, todo: CARD,
      action: { type: "start_thread", prompt: "Go" }, modelSettings: { backend: "codex", model },
      cyberAccessProgram: "daybreakBlue" } as const;
    await expect(runners.startThread(request)).rejects.toThrow("no longer offers");
    expect(registry.startThread).not.toHaveBeenCalled();
    registry.readBackendModelOptions.mockResolvedValue({ models: [{ id: model,
      availableAccessPrograms: { cyber: ["daybreakBlue"], daybreakAvailability: "available" },
    }] } as never);
    await runners.startThread(request);
    for (const call of [registry.startThread, registry.startTurn]) {
      expect(call).toHaveBeenCalledWith(expect.objectContaining({ model, cyberAccessProgram: "daybreakBlue" }));
    }
  });

  it("lets the card's own settings win over the source thread's", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);

    await runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      crossProject: false,
      todo: CARD,
      action: {
        type: "start_thread",
        prompt: "Review it",
        model: "gpt-5.6-terra",
        reasoningEffort: "medium",
        executionMode: "default",
      },
    });

    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      executionMode: "default",
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
    }));
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      executionMode: "default",
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
    }));
  });

  it("keeps the source's effort when the card names only a model", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);

    await runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Go", model: "gpt-6.1-sol" },
    });

    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      executionMode: "full-access",
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
    }));
    // A local card shares the source directory; it names no worktree base.
    expect(registry.startThread.mock.calls[0]![0]).not.toHaveProperty("worktreeBase");
    expect(registry.startThread.mock.calls[0]![0]).not.toHaveProperty("requiredWorkMode");
  });

  it("sends a peer the source thread's access and leaves model selection to its defaults", async () => {
    // The peer's catalog is its own: a model id from this machine may not
    // exist there, so even an agent suggestion stays on this machine.
    const source = FULL_ACCESS_SOL;
    const registry = {
      readThreadHandoffSettings: vi.fn(async () => source),
      startThread: vi.fn(),
      renameThread: vi.fn(),
      startTurn: vi.fn(),
      buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
    };
    const federation = vi.fn(async (request: { operation: string }) =>
      request.operation === "list_instance_projects"
        ? {
            ok: true as const,
            data: {
              instanceLabel: "Studio",
              complete: true,
              projects: [{ key: "peer-repo", label: "repo", path: "/peer/repo", kind: "directory" }],
            },
          }
        : {
            ok: true as const,
            data: {
              backend: "codex",
              threadId: "peer-thread",
              isLocal: false,
              instanceId: "peer",
              instanceLabel: "Studio",
            },
          });
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      federation: federation as never,
    });

    await runners.startThreadOnInstance!({
      instanceId: "peer",
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      project: { key: "local-repo", label: "repo", path: "/local/repo" },
      crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Go", model: "gpt-6.1-sol", reasoningEffort: "high" },
    });

    const created = federation.mock.calls
      .map(([request]) => request as { operation: string; args: Record<string, unknown> })
      .find((request) => request.operation === "create_instance_thread");
    expect(created?.args).toMatchObject({ executionMode: "full-access" });
    expect(created?.args).not.toHaveProperty("model");
    expect(created?.args).not.toHaveProperty("reasoningEffort");
  });
});

describe("thread to-do Start thread on a peer that names the project differently", () => {
  const ORIGIN = "github.com/pwrdrvr/pwragent";
  const card = { key: "directory:/Users/fixture/src/PwrAgnt", label: "PwrAgnt", path: "/Users/fixture/src/PwrAgnt" };
  const local = [{ ...card, kind: "directory" as const, repositoryKey: ORIGIN }];
  const peerProjects = [
    { key: "directory:C:/scratch/PwrAgnt", label: "PwrAgnt", path: "C:\\scratch\\PwrAgnt", kind: "directory" as const,
      hasLaunchpad: false, repositoryKey: "github.com/fixture-user/pwragnt-notes" },
    { key: "directory:C:/src/PwrAgent", label: "PwrAgent", path: "C:\\src\\PwrAgent", kind: "directory" as const,
      hasLaunchpad: true, repositoryKey: ORIGIN },
  ];

  function setup(params: {
    listProjects?: () => Promise<ThreadTodoProjectCandidate[]>;
    peer?: ListInstanceProjectsResult["projects"];
  }) {
    const { registry } = fakeRegistry(FULL_ACCESS_SOL);
    const federation = vi.fn<PwrAgentFederationHandler>(async (request) => {
      if (request.operation === "list_instance_projects") {
        return { ok: true, data: {
          instanceId: "win", instanceLabel: "DESKTOP-FIXTURE / dev", isLocal: false,
          projects: params.peer ?? peerProjects, complete: true,
        } as ListInstanceProjectsResult };
      }
      return { ok: true, data: {
        backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "win", instanceLabel: "DESKTOP-FIXTURE / dev",
      } as CreateInstanceThreadResult };
    });
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      federation,
      ...(params.listProjects ? { listProjects: params.listProjects } : {}),
    });
    const run = (project = card) => runners.startThreadOnInstance!({
      instanceId: "win", sourceBackend: "codex", sourceThreadId: "source-thread", project,
      crossProject: false, todo: CARD, action: { type: "start_thread", prompt: "Go" },
    });
    const created = () => federation.mock.calls
      .map(([request]) => request)
      .find((request) => request.operation === "create_instance_thread");
    return { run, created };
  }

  it("selects the peer Scratch row even beside a real repository named Scratch", async () => {
    const { run, created } = setup({ peer: [
      { key: "directory:/repo", label: "Scratch", path: "/repo", kind: "directory", hasLaunchpad: true },
      { key: "workspace:/remote", label: "Scratch", path: "/remote", kind: "workspace", hasLaunchpad: true },
    ] });
    await run({ key: "workspace:/local", label: "Scratch", path: "/local" });
    expect(created()?.args).toMatchObject({ projectKey: "workspace:/remote", workMode: "local", environment: "none" });
  });

  it("starts in the peer's checkout of the same origin, not its same-named folder", async () => {
    const { run, created } = setup({ listProjects: async () => local });
    await expect(run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(created()?.args).toMatchObject({ projectKey: "directory:C:/src/PwrAgent" });
  });

  it("names the repository when the peer has no checkout of it", async () => {
    const { run, created } = setup({ listProjects: async () => local, peer: [peerProjects[0]!] });
    await expect(run()).rejects.toThrow(
      "DESKTOP-FIXTURE / dev has no checkout of github.com/pwrdrvr/pwragent (PwrAgnt here).",
    );
    expect(created()).toBeUndefined();
  });

  it("names a fetch remote when the checkout has no origin", async () => {
    const remoteOnly = [{ ...card, kind: "directory" as const, repositoryKeys: [ORIGIN] }];
    const { run } = setup({ listProjects: async () => remoteOnly, peer: [peerProjects[0]!] });
    await expect(run()).rejects.toThrow(`has no checkout of ${ORIGIN} (PwrAgnt here).`);
  });

  it("falls back to the name when this machine's projects cannot be listed", async () => {
    const { run, created } = setup({ listProjects: async () => { throw new Error("index unavailable"); } });
    await expect(run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(created()?.args).toMatchObject({ projectKey: "directory:C:/scratch/PwrAgnt" });
  });
});

describe("thread to-do Start thread on project pagination", () => {
  const project = { key: "local-repo", label: "repo", path: "/local/repo" };
  const peerProject = { key: "peer-repo", label: "repo", path: "/peer/repo", kind: "directory" as const, hasLaunchpad: true };

  function setup(readPage: (cursor?: string) => Partial<ListInstanceProjectsResult>) {
    const { registry } = fakeRegistry(FULL_ACCESS_SOL);
    const federation = vi.fn<PwrAgentFederationHandler>(async (request) => {
      if (request.operation === "list_instance_projects") {
        // Enforce the owner's contract; the former permissive mock hid limit: 500.
        expect(request.args.limit).toBeGreaterThan(0);
        expect(request.args.limit).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_PAGE_ROWS);
        return { ok: true, data: {
          instanceId: "peer", instanceLabel: "Studio", isLocal: false,
          projects: [], complete: true, ...readPage(request.args.cursor),
        } as ListInstanceProjectsResult };
      }
      if (request.operation !== "create_instance_thread") throw new Error("Unexpected operation");
      return { ok: true, data: {
        backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "peer", instanceLabel: "Studio",
      } as CreateInstanceThreadResult };
    });
    const runners = createThreadTodoRunners({ registry: registry as unknown as ThreadTodoRunnerRegistry, federation });
    const run = () => runners.startThreadOnInstance!({
      instanceId: "peer", sourceBackend: "codex", sourceThreadId: "source-thread", project,
      crossProject: false, todo: CARD, action: { type: "start_thread", prompt: "Go" },
    });
    return { run, federation };
  }

  it("finds the destination beyond 500 projects using bounded cursor pages", async () => {
    const projects = [
      ...Array.from({ length: 600 }, (_, index) => ({ ...peerProject, key: `other-${index}`, label: `other-${index}`, path: `/peer/other-${index}` })),
      peerProject,
    ];
    const { run, federation } = setup((cursor) => {
      const offset = Number(cursor ?? 0);
      const end = offset + NAVIGATION_QUERY_MAX_PAGE_ROWS;
      return { projects: projects.slice(offset, end), complete: end >= projects.length,
        ...(end < projects.length ? { nextCursor: String(end) } : {}) };
    });
    await expect(run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(federation.mock.calls.filter(([request]) => request.operation === "list_instance_projects")).toHaveLength(7);
    expect(federation).toHaveBeenLastCalledWith(expect.objectContaining({
      operation: "create_instance_thread", args: expect.objectContaining({ projectKey: peerProject.key }),
    }));
  });

  it("reads empty filtered pages and preserves label priority across pages", async () => {
    const { run, federation } = setup((cursor) => cursor === "last"
      ? { projects: [peerProject] }
      : cursor === "empty"
        ? { projects: [], complete: false, nextCursor: "last" }
        : { projects: [{ ...peerProject, key: "fallback", label: "Other label" }], complete: false, nextCursor: "empty" });
    await run();
    expect(federation).toHaveBeenLastCalledWith(expect.objectContaining({
      operation: "create_instance_thread", args: expect.objectContaining({ projectKey: peerProject.key }),
    }));
  });

  it.each([
    { complete: false },
    { complete: false, nextCursor: "stuck" },
    { complete: true, nextCursor: "contradiction" },
  ])("refuses an incomplete or non-advancing listing: %j", async (page) => {
    const { run, federation } = setup(() => ({ projects: [peerProject], ...page }));
    await expect(run()).rejects.toThrow(/project.*(complete|advance)/i);
    expect(federation.mock.calls.some(([request]) => request.operation === "create_instance_thread")).toBe(false);
  });

  it("propagates a later page failure without starting from partial results", async () => {
    const { run, federation } = setup((cursor) => {
      if (cursor) throw new Error("peer disconnected");
      return { projects: [peerProject], complete: false, nextCursor: "next" };
    });
    await expect(run()).rejects.toThrow("peer disconnected");
    expect(federation.mock.calls.some(([request]) => request.operation === "create_instance_thread")).toBe(false);
  });
});

describe("thread to-do project menu", () => {
  const SNAP: ThreadTodoProject = { key: "directory:/src/pwrsnap", label: "PwrSnap", path: "/src/pwrsnap" };
  const card = { id: "todo-1", kind: "handoff", action: { type: "start_thread", prompt: "Build it" } } as ThreadTodo;
  const deps = (current: ThreadTodo = card) => ({
    todos: { get: vi.fn(() => current), update: vi.fn(() => current) },
    listProjects: vi.fn(async () => [SNAP]),
  });

  it("files the card under the picked project, as the sidebar lists it", async () => {
    const fake = deps();
    await setThreadTodoProject({ id: "todo-1", projectKey: SNAP.key }, fake);
    expect(fake.todos.update).toHaveBeenCalledWith({ id: "todo-1", targetProject: SNAP });
  });

  it("returns the card to its thread's project for null, without listing", async () => {
    const fake = deps();
    await setThreadTodoProject({ id: "todo-1", projectKey: null }, fake);
    expect(fake.todos.update).toHaveBeenCalledWith({ id: "todo-1", targetProject: null });
    expect(fake.listProjects).not.toHaveBeenCalled();
  });

  it("refuses a key the sidebar no longer lists", async () => {
    const fake = deps();
    await expect(setThreadTodoProject({ id: "todo-1", projectKey: "directory:/gone" }, fake))
      .rejects.toThrow("That project is no longer in the sidebar.");
    expect(fake.todos.update).not.toHaveBeenCalled();
  });

  it("never moves a merge, review, hands-off rule or Waiting on you card, and moves every other card", async () => {
    // Oracle: a merge runs gh pr merge in the card's project, a review starts
    // on the card's own thread, a hands-off rule goes to that thread's
    // project, and Mark done marks that thread's own wait, so a pick must not
    // change where any of them runs. Every other action, and a reminder with
    // none, takes the pick.
    const runsInOwnProject = (type: ThreadTodoActionType | undefined) =>
      type === "merge_pull_request" || type === "start_review" || type === "add_forge_hands_off_rule"
      || type === "mark_dependency_done";
    const actionFor = (type: ThreadTodoActionType): ThreadTodoAction => {
      switch (type) {
        case "merge_pull_request": return { type, pullRequest: "42" };
        case "start_review": return { type };
        case "start_thread": return { type, prompt: "Build it" };
        case "send_message": return { type, prompt: "Ship it", target: { backend: "codex", threadId: "other" } };
        case "add_forge_hands_off_rule": return { type, repository: "upstream/canvas", label: "takeover:*" };
        case "mark_dependency_done": return { type, dependencyId: "wait-1", conditionIndex: 0 };
      }
    };
    await fc.assert(fc.asyncProperty(
      fc.option(fc.constantFrom(...THREAD_TODO_ACTION_TYPES), { nil: undefined }),
      fc.constantFrom<string | null>(SNAP.key, null),
      async (type, projectKey) => {
        const action = type ? actionFor(type) : undefined;
        const current = {
          id: "todo-1",
          kind: threadTodoKindForAction(action),
          ...(action ? { action } : {}),
        } as ThreadTodo;
        const fake = deps(current);
        const picked = setThreadTodoProject({ id: "todo-1", projectKey }, fake);
        if (runsInOwnProject(type)) {
          await expect(picked).rejects.toThrow(type === "add_forge_hands_off_rule"
            ? "A hands-off rule card adds the rule to its own thread's project."
            : type === "mark_dependency_done"
            ? "A Waiting on you card releases its own thread's wait."
            : "A review or merge card runs in its own thread's project.");
          expect(fake.todos.update).not.toHaveBeenCalled();
        } else {
          await picked;
          expect(fake.todos.update).toHaveBeenCalledWith({
            id: "todo-1",
            targetProject: projectKey === null ? null : SNAP,
          });
        }
      },
    ));
  });

  it("lets a failed listing reject rather than read as a missing project", async () => {
    const fake = deps();
    fake.listProjects.mockRejectedValueOnce(new Error("navigation unavailable"));
    await expect(setThreadTodoProject({ id: "todo-1", projectKey: SNAP.key }, fake))
      .rejects.toThrow("navigation unavailable");
  });
});

describe("chosen dispatch backend", () => {
  it("validates against the chosen catalog and drops tier and fast mode across backends", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, serviceTier: "fast", fastMode: true });
    registry.readBackendModelOptions.mockResolvedValue({ models: [{ id: "opus", label: "Opus 5.5", reasoningEfforts: ["high"] }] } as never);
    await runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", cwd: "/repo", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it", workMode: "worktree" },
      modelSettings: { backend: "claude", model: "Opus 5.5", reasoningEffort: "high" },
    });
    expect(registry.readBackendModelOptions).toHaveBeenCalledWith("claude");
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "claude", model: "opus", reasoningEffort: "high", executionMode: "full-access", workMode: "worktree",
    }));
    for (const args of [registry.startThread.mock.calls[0]![0], registry.startTurn.mock.calls[0]![0]]) {
      expect(args).not.toHaveProperty("serviceTier");
      expect(args).not.toHaveProperty("fastMode");
    }
  });

  it("refuses an invalid model before starting anything", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    registry.readBackendModelOptions.mockResolvedValue({ models: [{ id: "opus", reasoningEfforts: ["high"] }] } as never);
    await expect(runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" },
      modelSettings: { backend: "claude", model: "gpt-6.1-sol" },
    })).rejects.toThrow('No model named "gpt-6.1-sol"');
    expect(registry.startThread).not.toHaveBeenCalled();
  });

  it("keeps tier and fast mode for a same-backend pick", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, serviceTier: "fast", fastMode: true });
    await runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" },
      modelSettings: { backend: "codex", model: "other", reasoningEffort: "medium" },
    });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ serviceTier: "fast", fastMode: true }));
  });
});

describe("dispatch access mode compatibility", () => {
  it.each([true, false])("requires the provider to honor Default Access only for a claimed Dreaming repair (claimed=%s)", async (claimed) => {
    const { registry } = fakeRegistry({ executionMode: "full-access" });
    const project = { key: "directory:/repo", label: "App", path: "/repo", kind: "directory" as const, hasLaunchpad: true };
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      listProjects: async () => [project],
    });
    const claimBuilder = vi.fn();
    await runners.startThread({
      sourceBackend: "acp:kimi", sourceThreadId: "source", cwd: project.path, project, crossProject: false,
      todo: CARD, action: { type: "start_thread", prompt: "Fix it", workMode: "worktree", executionMode: "default" },
      ...(claimed ? { claimBuilder } : {}),
    });
    const start = registry.startThread.mock.calls[0]![0];
    expect(start).toMatchObject({ backend: "acp:kimi", executionMode: "default", requiredWorkMode: "worktree" });
    if (claimed) {
      expect(claimBuilder).toHaveBeenCalledWith(project);
      expect(start).toHaveProperty("rejectExecutionModePromotion", true);
    } else {
      expect(start).not.toHaveProperty("rejectExecutionModePromotion");
    }
  });

  it.each(["codex", "claude"] as const)("starts on ACP Default Access when inheriting %s Auto", async (sourceBackend) => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "auto" });
    await runners.startThread({ sourceBackend, sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" }, modelSettings: { backend: "acp:kimi" } });
    expect(registry.listBackends).toHaveBeenCalledWith({ includeUnavailable: true });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ backend: "acp:kimi", executionMode: "default" }));
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({ executionMode: "default" }));
  });

  it("keeps Auto when the destination advertises it", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "auto" });
    await runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" }, modelSettings: { backend: "claude" } });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ executionMode: "auto" }));
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({ executionMode: "auto" }));
  });

  it("does not substitute Full Access when the inherited mode and Default Access are unavailable", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "auto" });
    registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [{ kind: "acp:kimi", label: "Kimi", executionModes: [
      { mode: "default", available: false }, { mode: "full-access", available: true },
    ] }] });
    await expect(runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" }, modelSettings: { backend: "acp:kimi" } })).rejects.toThrow("Default Access");
    expect(registry.startThread).not.toHaveBeenCalled();
  });

  it("starts any inherited access on a provider that lists no access modes, without raising it", async () => {
    const order: ThreadExecutionMode[] = ["default", "auto", "full-access"];
    const modeEntry = fc.record({
      mode: fc.constantFrom(...order),
      available: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...order),
      fc.uniqueArray(modeEntry, { selector: (entry) => entry.mode, maxLength: 3 }),
      async (inherited, destinationModes) => {
        const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: inherited });
        registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [
          { kind: "acp:kimi", label: "Kimi", executionModes: destinationModes },
        ] });
        const listed = (mode: ThreadExecutionMode) =>
          destinationModes.some((entry) => entry.mode === mode && entry.available);
        // Oracle: keep a listed inherited mode, else Default when the provider
        // lists none or offers Default, else refuse.
        const expected = listed(inherited)
          ? inherited
          : destinationModes.length === 0 || listed("default") ? "default" : undefined;
        const start = runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
          todo: CARD,
          action: { type: "start_thread", prompt: "Build it" }, modelSettings: { backend: "acp:kimi" } });
        if (expected === undefined) {
          await expect(start).rejects.toThrow("Default Access");
          expect(registry.startThread).not.toHaveBeenCalled();
          return;
        }
        await start;
        const started = registry.startThread.mock.calls[0]?.[0] as unknown as { executionMode: ThreadExecutionMode };
        expect(started.executionMode).toBe(expected);
        expect(order.indexOf(started.executionMode)).toBeLessThanOrEqual(order.indexOf(inherited));
      },
    ), { numRuns: 50 });
  });

  it("preserves explicit card access and same-backend inheritance", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "auto" });
    await runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it", executionMode: "full-access" }, modelSettings: { backend: "acp:kimi" } });
    expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({ executionMode: "full-access" }));
    await runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" } });
    expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({ executionMode: "auto" }));
    // Every start reads its destination's modes, as the card does.
    expect(registry.listBackends).toHaveBeenCalledTimes(2);
  });

  it("refuses a card mode the destination does not offer, before starting anything", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "default" });
    await expect(runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it", executionMode: "auto" }, modelSettings: { backend: "acp:kimi" } }))
      .rejects.toThrow("acp:kimi does not offer Auto. Choose one of its modes.");
    expect(registry.startThread).not.toHaveBeenCalled();
  });
});

/** The modes Antigravity's `session/new` reply listed in a 2026-11-23 capture. */
const ANTIGRAVITY_SESSION_MODES = [
  { id: "default", label: "Default" },
  { id: "accept-edits", label: "Accept edits" },
  { id: "auto", label: "Auto" },
  { id: "plan", label: "Plan" },
];

describe("dispatch onto an agent's native access modes", () => {
  function withNativeDestination(
    registry: ReturnType<typeof fakeRegistry>["registry"],
    runtime: Pick<BackendAcpRuntimeCapabilities, "modes" | "configOptions">,
    executionModes: Array<{ mode: ThreadExecutionMode; available: boolean }> = [],
  ) {
    registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [
      { kind: "acp:antigravity", label: "Antigravity", executionModes, acp: { runtime } },
    ] } as never);
  }
  const startOnAntigravity = (runners: ReturnType<typeof fakeRegistry>["runners"], executionMode?: ThreadExecutionMode) =>
    runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it", ...(executionMode ? { executionMode } : {}) },
      modelSettings: { backend: "acp:antigravity" } });

  const antigravityProcessModes = [
    { mode: "default", available: true }, { mode: "full-access", available: true },
  ] satisfies Array<{ mode: ThreadExecutionMode; available: boolean }>;

  it.each([
    { modes: [], processAccess: false }, { modes: antigravityProcessModes, processAccess: true },
  ])("starts a Codex Auto thread's card in native Auto with process access $processAccess", async ({ modes }) => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "auto" });
    withNativeDestination(registry, { modes: { availableModes: ANTIGRAVITY_SESSION_MODES, currentModeId: "default" } }, modes);
    await startOnAntigravity(runners);
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "acp:antigravity", executionMode: "default", acpRuntime: expect.objectContaining({ currentModeId: "auto" }),
    }));
  });

  it("starts an inherited Full Access card on Antigravity's Full Access process", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    withNativeDestination(registry, { modes: { availableModes: ANTIGRAVITY_SESSION_MODES, currentModeId: "default" } }, antigravityProcessModes);
    await startOnAntigravity(runners);
    const start = registry.startThread.mock.calls[0]?.[0];
    expect(start).toMatchObject({ backend: "acp:antigravity", executionMode: "full-access" });
    expect(start).not.toHaveProperty("acpRuntime");
  });

  it("picks the highest native mode at or below the source's access, and never a mode without a level", async () => {
    const order: ThreadExecutionMode[] = ["default", "auto", "full-access"];
    const levelOf: Record<string, ThreadExecutionMode> = { default: "default", auto: "auto", yolo: "full-access" };
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...order),
      fc.boolean(),
      fc.uniqueArray(fc.constantFrom("default", "accept-edits", "auto", "plan", "yolo", "architect"), { maxLength: 6 }),
      fc.boolean(),
      async (inherited, explicit, ids, asPermissionOption) => {
        const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: explicit ? "default" : inherited });
        withNativeDestination(registry, asPermissionOption
          ? { configOptions: [{ id: "permission_mode", label: "Permissions", type: "select" as const, category: "mode", values: ids.map((value) => ({ value })) }] }
          : { modes: { availableModes: ids.map((id) => ({ id, label: id })) } });
        await startOnAntigravity(runners, explicit ? inherited : undefined);
        const started = registry.startThread.mock.calls[0]?.[0] as unknown as {
          executionMode: ThreadExecutionMode;
          acpRuntime?: { currentModeId?: string; configValues?: Record<string, string> };
        };
        // Oracle: scan the listed ids for the highest level at or below the source's.
        const expected = ids.length < 2 ? undefined : ids
          .filter((id) => levelOf[id] !== undefined && order.indexOf(levelOf[id]) <= order.indexOf(inherited))
          .sort((left, right) => order.indexOf(levelOf[right]) - order.indexOf(levelOf[left]))[0];
        const picked = asPermissionOption ? started.acpRuntime?.configValues?.permission_mode : started.acpRuntime?.currentModeId;
        expect(picked).toBe(expected);
        // Without a native match, an explicit card mode stands as before;
        // an inherited one starts at the agent's default.
        expect(started.executionMode).toBe(expected === "yolo" ? "full-access"
          : expected === undefined && explicit ? inherited : "default");
        expect(order.indexOf(started.executionMode)).toBeLessThanOrEqual(order.indexOf(inherited));
      },
    ), { numRuns: 100 });
  });

  it("starts in the agent mode the operator stored on the card, including one without a PwrAgent level", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "full-access" });
    withNativeDestination(registry, { modes: { availableModes: ANTIGRAVITY_SESSION_MODES, currentModeId: "default" } });
    await runners.startThread({ sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Plan it", executionMode: "default",
        nativeAccessMode: { backend: "acp:antigravity", id: "plan" } },
      modelSettings: { backend: "acp:antigravity" } });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "acp:antigravity", executionMode: "default", acpRuntime: expect.objectContaining({ currentModeId: "plan" }),
    }));
  });

  it("starts an operator's Yolo pick at Full Access, and ignores a pick made for another agent", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, executionMode: "default" });
    withNativeDestination(registry, { configOptions: [{
      id: "permission_mode", label: "Permissions", type: "select", category: "mode",
      values: [{ value: "default" }, { value: "auto" }, { value: "plan" }, { value: "yolo" }],
    }] });
    const start = (backend: AppServerBackendKind, id: string, executionMode: ThreadExecutionMode) => runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", crossProject: false, todo: CARD,
      action: { type: "start_thread", prompt: "Ship it", executionMode, nativeAccessMode: { backend, id } },
      modelSettings: { backend: "acp:antigravity" },
    });
    await start("acp:antigravity", "yolo", "full-access");
    expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({
      executionMode: "full-access", acpRuntime: expect.objectContaining({ configValues: { permission_mode: "yolo" } }),
    }));
    // A Plan pick stored for Kimi leaves this agent to the card's level,
    // mapped onto its own modes.
    await start("acp:kimi", "plan", "default");
    expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({
      executionMode: "default", acpRuntime: expect.objectContaining({ configValues: { permission_mode: "default" } }),
    }));
  });
});

describe("operator dispatch choices", () => {
  it("lists and starts from the main checkout after the raising worktree is deleted", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "todo-deleted-worktree-"));
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    try {
      await mkdir(path.join(repo, ".codex", "environments"), { recursive: true });
      await writeFile(path.join(repo, ".codex", "environments", "dev.toml"), 'name = "Dev"\n');
      await mkdir(worktree);
      await rm(worktree, { recursive: true });
      const project = { key: `directory:${repo}`, label: "Repo", path: repo };
      const own = {
        environmentId: "dev", environmentName: "Dev", executionTarget: "local" as const,
        setupStatus: "completed" as const,
      };
      const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, codexEnvironmentRuntime: own });
      const action = { type: "start_thread" as const, prompt: "Go" };
      const card: ThreadTodo = {
        ...CARD, backend: "codex", threadId: "source", kind: "handoff", status: "open",
        action, cwd: worktree, sourceProject: project,
        createdAt: 0, updatedAt: 0,
      };
      const listed = await listThreadTodoDispatchEnvironments({ id: card.id }, {
        getTodo: () => card, listProjects: async () => [],
        readThreadEnvironmentId: async () => "dev", readProjectPresetId: async () => undefined,
      });
      expect(listed.environments).toEqual([{ id: "dev", name: "Dev" }]);
      for (const workMode of ["local", "worktree"] as const) {
        await runners.startThread({
          sourceBackend: "codex", sourceThreadId: "source", cwd: worktree, project, crossProject: false,
          todo: CARD, action, workMode, environment: listed.defaultEnvironmentId,
        });
        expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({
          cwd: repo, workMode, rerunCodexEnvironmentSetup: true,
          codexEnvironmentRuntime: { environmentId: "dev", environmentName: "Dev", executionTarget: "local" },
          ...(workMode === "worktree" ? { worktreeBase: "default_branch", requiredWorkMode: "worktree" } : {}),
        }));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies the operator's Where, environment and speed to a local start", async () => {
    const { registry, runners } = fakeRegistry({
      ...FULL_ACCESS_SOL,
      codexEnvironmentRuntime: { environmentId: "dev", environmentName: "Dev", executionTarget: "local" },
    });
    registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [{
      kind: "codex", label: "Codex", codexFastAllowed: true,
      executionModes: [{ mode: "full-access", available: true }],
    }] } as never);
    await runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", cwd: "/repo", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" },
      workMode: "worktree",
      speed: "fast",
      // The checkout has no environments, so a named one is refused before anything starts.
      environment: "none",
    });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      workMode: "worktree", worktreeBase: "default_branch", requiredWorkMode: "worktree", fastMode: true,
    }));
    expect(registry.startThread.mock.calls[0]![0]).not.toHaveProperty("codexEnvironmentRuntime");
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({ fastMode: true }));
  });

  it("runs a picked environment's setup in the new thread, and reuses the thread's own", async () => {
    const repo = await mkdtemp(path.join(os.tmpdir(), "todo-dispatch-env-"));
    try {
      await mkdir(path.join(repo, ".codex", "environments"), { recursive: true });
      await writeFile(path.join(repo, ".codex", "environments", "ci.toml"), 'name = "CI"\n');
      await writeFile(path.join(repo, ".codex", "environments", "dev.toml"), 'name = "Dev"\n');
      const own = { environmentId: "dev", environmentName: "Dev", executionTarget: "local" as const };
      const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, codexEnvironmentRuntime: own });
      const start = (environment: string, crossProject = false) => runners.startThread({
        sourceBackend: "codex", sourceThreadId: "source", cwd: repo, crossProject,
        todo: CARD,
        action: { type: "start_thread", prompt: "Build it" }, environment,
      });
      await start("ci");
      expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({
        workMode: "local",
        codexEnvironmentRuntime: { environmentId: "ci", environmentName: "CI", executionTarget: "local" },
        rerunCodexEnvironmentSetup: true,
      }));
      await start("dev");
      expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({ codexEnvironmentRuntime: own }));
      expect(registry.startThread.mock.lastCall![0]).not.toHaveProperty("rerunCodexEnvironmentSetup");
      // Another project's card does not reuse this thread's setup.
      await start("dev", true);
      expect(registry.startThread).toHaveBeenLastCalledWith(expect.objectContaining({ rerunCodexEnvironmentSetup: true }));
      await expect(start("missing")).rejects.toThrow();
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("refuses Fast when this machine's Settings turned it off, and starts nothing", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);
    registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [{
      kind: "codex", label: "Codex", codexFastAllowed: false,
      executionModes: [{ mode: "full-access", available: true }],
    }] } as never);
    await expect(runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" }, speed: "fast",
    })).rejects.toThrow("Fast mode is turned off");
    expect(registry.startThread).not.toHaveBeenCalled();
  });

  it("starts an inherited Fast thread at Standard once Settings turned Fast off", async () => {
    const { registry, runners } = fakeRegistry({ ...FULL_ACCESS_SOL, fastMode: true });
    registry.listBackends.mockResolvedValue({ fetchedAt: 0, backends: [{
      kind: "codex", label: "Codex", codexFastAllowed: false,
      executionModes: [{ mode: "full-access", available: true }],
    }] } as never);
    await runners.startThread({
      sourceBackend: "codex", sourceThreadId: "source", crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Build it" },
    });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ fastMode: false }));
  });

  it.each(["pick", "proposal"])("sends a peer the %s model, speed, Where and environment", async (selection) => {
    const registry = {
      readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL),
      startThread: vi.fn(), renameThread: vi.fn(), startTurn: vi.fn(),
      buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
    };
    const federation = vi.fn(async (request: { operation: string }) =>
      request.operation === "list_instance_projects"
        ? { ok: true as const, data: {
            instanceLabel: "win-lab", complete: true,
            projects: [{ key: "peer-repo", label: "repo", path: "C:\\repo", kind: "directory" }],
          } }
        : { ok: true as const, data: {
            backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "win", instanceLabel: "win-lab",
          } });
    const federationWithOrigin = vi.fn(() => federation as unknown as PwrAgentFederationHandler);
    const runners = createThreadTodoRunners({
      federationWithOrigin,
      registry: registry as unknown as ThreadTodoRunnerRegistry, federation: federation as never,
    });
    await runners.startThreadOnInstance!({
      instanceId: "win", sourceBackend: "claude", sourceThreadId: "source",
      project: { key: "local-repo", label: "repo", path: "/repo" }, crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Reproduce it", workMode: "worktree",
        ...(selection === "proposal" ? { backend: "codex" as const, model: "gpt-6.1-sol", reasoningEffort: "high" } : {}),
      },
      ...(selection === "pick" ? { modelSettings: { backend: "codex" as const, model: "gpt-6.1-sol", reasoningEffort: "high" } } : {}),
      cyberAccessProgram: selection === "pick" ? "daybreakBlue" : undefined,
      speed: "fast", workMode: "local", environment: "windows-ci",
    });
    expect(federationWithOrigin).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent" }),
      selection === "pick" ? "daybreakBlue" : undefined);
    const created = federation.mock.calls
      .map(([request]) => request as { operation: string; args: Record<string, unknown> })
      .find((request) => request.operation === "create_instance_thread");
    expect(created?.args).toMatchObject({
      instanceId: "win", projectKey: "peer-repo", backend: "codex", model: "gpt-6.1-sol", reasoningEffort: "high",
      fastMode: true, workMode: "local", environment: "windows-ci", executionMode: "full-access",
    });
    // A card that shares the peer's checkout names no worktree base.
    expect(created?.args).not.toHaveProperty("worktreeBase");
    expect(created?.args).not.toHaveProperty("requiredWorkMode");
  });

  it("starts a peer's new worktree from its default branch", async () => {
    const registry = {
      readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL),
      startThread: vi.fn(), renameThread: vi.fn(), startTurn: vi.fn(),
      buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
    };
    const federation = vi.fn(async (request: { operation: string }) =>
      request.operation === "list_instance_projects"
        ? { ok: true as const, data: {
            instanceLabel: "win-lab", complete: true,
            projects: [{ key: "peer-repo", label: "repo", path: "C:\\repo", kind: "directory" }],
          } }
        : { ok: true as const, data: {
            backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "win", instanceLabel: "win-lab",
          } });
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry, federation: federation as never,
    });
    await runners.startThreadOnInstance!({
      instanceId: "win", sourceBackend: "codex", sourceThreadId: "source",
      project: { key: "local-repo", label: "repo", path: "/repo" }, crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Rewrite the CLI", workMode: "worktree" },
    });
    const created = federation.mock.calls
      .map(([request]) => request as { operation: string; args: Record<string, unknown> })
      .find((request) => request.operation === "create_instance_thread");
    // The peer's checkout can sit on a branch with another thread's
    // unpublished work, as the raising thread's can here. A card that says
    // New worktree must not fall back to sharing that checkout either.
    expect(created?.args).toMatchObject({
      workMode: "worktree", worktreeBase: "default_branch", requiredWorkMode: "worktree",
    });
  });

  it("says when an older peer started a worktree card in its project checkout", async () => {
    const registry = {
      readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL),
      startThread: vi.fn(), renameThread: vi.fn(), startTurn: vi.fn(),
      buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
    };
    const run = async (peerWorkMode: "local" | "worktree") => {
      const federation = vi.fn(async (request: { operation: string }) =>
        request.operation === "list_instance_projects"
          ? { ok: true as const, data: {
              instanceLabel: "win-lab", complete: true,
              projects: [{ key: "peer-repo", label: "repo", path: "C:\\repo", kind: "directory" }],
            } }
          : { ok: true as const, data: {
              backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "win", instanceLabel: "win-lab",
              workMode: peerWorkMode,
            } });
      const runners = createThreadTodoRunners({
        registry: registry as unknown as ThreadTodoRunnerRegistry, federation: federation as never,
      });
      return await runners.startThreadOnInstance!({
        instanceId: "win", sourceBackend: "codex", sourceThreadId: "source",
        project: { key: "local-repo", label: "repo", path: "/repo" }, crossProject: false,
        todo: CARD,
        action: { type: "start_thread", prompt: "Rewrite the CLI", workMode: "worktree" },
      });
    };

    // An owner that predates requiredWorkMode ignores it and falls back.
    // The thread already exists, so the card reports where it runs.
    await expect(run("local")).resolves.toMatchObject({
      threadId: "peer-thread",
      notice: expect.stringMatching(/win-lab.*project checkout/),
    });
    await expect(run("worktree")).resolves.not.toHaveProperty("notice");
  });

  it("refuses Ultrafast on a peer, which create_instance_thread cannot carry", async () => {
    const federation = vi.fn();
    const runners = createThreadTodoRunners({
      registry: { readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL) } as unknown as ThreadTodoRunnerRegistry,
      federation: federation as never,
    });
    await expect(runners.startThreadOnInstance!({
      instanceId: "win", sourceBackend: "codex", sourceThreadId: "source",
      project: { key: "k", label: "repo", path: "/repo" }, crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Go" }, speed: "ultrafast",
    })).rejects.toThrow("Ultrafast");
    expect(federation).not.toHaveBeenCalled();
  });
});

describe("thread to-do Start thread with a plan", () => {
  const PLAN = { title: "Windows smoke test", items: ["Run lint", "Capture screenshots"] };
  const promptOf = (call: Record<string, unknown> | undefined) =>
    ((call?.input as Array<{ text: string }> | undefined) ?? [])[0]?.text;

  function localRunners(raiseHere: (thread: unknown, plan: unknown) => Promise<unknown>) {
    const { registry } = fakeRegistry(FULL_ACCESS_SOL);
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      plans: { raiseHere: vi.fn(raiseHere) },
    });
    return { registry, runners };
  }

  const start = (runners: ReturnType<typeof createThreadTodoRunners>, plan?: typeof PLAN) => runners.startThread({
    sourceBackend: "codex",
    sourceThreadId: "source-thread",
    crossProject: false,
    todo: CARD,
    action: { type: "start_thread", prompt: "Finish the Windows smoke test." },
    ...(plan ? { plan } : {}),
  });

  it("raises the plan on the new thread before its first turn, and names it in the prompt", async () => {
    const order: string[] = [];
    const raiseHere = vi.fn(async (_thread: unknown, _plan: unknown) => { order.push("plan"); });
    const { registry } = fakeRegistry(FULL_ACCESS_SOL);
    registry.startTurn.mockImplementation(async () => { order.push("turn"); return { turnId: "child-turn" }; });
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      plans: { raiseHere },
    });
    await start(runners, PLAN);
    expect(raiseHere).toHaveBeenCalledWith({ backend: "codex", threadId: "child-thread" }, PLAN);
    expect(order).toEqual(["plan", "turn"]);
    expect(promptOf(registry.startTurn.mock.calls[0]?.[0])).toBe(withThreadTodoPlanNote("Finish the Windows smoke test."));
    expect(promptOf(registry.startTurn.mock.calls[0]?.[0])).toContain('update_todo (key "plan"');
  });

  it("sends the prompt alone when the plan card cannot be raised", async () => {
    const { registry, runners } = localRunners(async () => { throw new Error("limit reached"); });
    await start(runners, PLAN);
    expect(promptOf(registry.startTurn.mock.calls[0]?.[0])).toBe("Finish the Windows smoke test.");
  });

  it("raises nothing and sends the prompt alone without plain steps", async () => {
    const raiseHere = vi.fn(async () => undefined);
    const { registry, runners } = localRunners(raiseHere);
    await start(runners);
    expect(raiseHere).not.toHaveBeenCalled();
    expect(promptOf(registry.startTurn.mock.calls[0]?.[0])).toBe("Finish the Windows smoke test.");
  });

  function peerRunners(options: { supports: boolean; isLocal?: boolean; raiseFails?: boolean }) {
    const registry = {
      readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL),
      startThread: vi.fn(),
      renameThread: vi.fn(),
      startTurn: vi.fn(),
      buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
    };
    const federation = vi.fn(async (request: { operation: string }) =>
      request.operation === "list_instance_projects"
        ? { ok: true as const, data: { instanceLabel: "win-lab", complete: true,
            projects: [{ key: "peer-atlas", label: "atlas", path: "/peer/atlas", kind: "directory" }] } }
        : { ok: true as const, data: { backend: "codex", threadId: "peer-thread", isLocal: options.isLocal ?? false,
            instanceId: "win-lab", instanceLabel: "win-lab" } });
    const raiseHere = vi.fn(async () => undefined);
    const peer = {
      supports: vi.fn((_instanceId: string) => options.supports),
      raise: vi.fn(async (_instanceId: string, _request: unknown) => {
        if (options.raiseFails) throw new Error("win-lab is disconnected.");
      }),
    };
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      federation: federation as never,
      plans: { raiseHere, peer },
    });
    const run = (plan?: typeof PLAN) => runners.startThreadOnInstance!({
      instanceId: "win-lab",
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      project: { key: "local-atlas", label: "atlas", path: "/local/atlas" },
      crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Finish the Windows smoke test." },
      ...(plan ? { plan } : {}),
    });
    const createdInput = () => (federation.mock.calls
      .map(([request]) => request as { operation: string; args: Record<string, unknown> })
      .find((request) => request.operation === "create_instance_thread"))?.args.input;
    return { run, peer, raiseHere, createdInput };
  }

  it("raises the plan on a peer that answers raisePlan, after naming it in the prompt", async () => {
    const { run, peer, raiseHere, createdInput } = peerRunners({ supports: true });
    await run(PLAN);
    expect(peer.supports).toHaveBeenCalledWith("win-lab");
    expect(createdInput()).toBe(withThreadTodoPlanNote("Finish the Windows smoke test."));
    expect(peer.raise).toHaveBeenCalledWith("win-lab", {
      backend: "codex", threadId: "peer-thread", title: PLAN.title, items: PLAN.items,
    });
    expect(raiseHere).not.toHaveBeenCalled();
  });

  it("sends an older peer the prompt alone and raises nothing", async () => {
    const { run, peer, createdInput } = peerRunners({ supports: false });
    await run(PLAN);
    expect(createdInput()).toBe("Finish the Windows smoke test.");
    expect(peer.raise).not.toHaveBeenCalled();
  });

  it("raises the plan here when the picked instance is this one", async () => {
    const { run, peer, raiseHere } = peerRunners({ supports: true, isLocal: true });
    await run(PLAN);
    expect(raiseHere).toHaveBeenCalledWith({ backend: "codex", threadId: "peer-thread" }, PLAN);
    expect(peer.raise).not.toHaveBeenCalled();
  });

  it("still reports the started thread when the peer's plan card fails", async () => {
    const { run } = peerRunners({ supports: true, raiseFails: true });
    await expect(run(PLAN)).resolves.toMatchObject({ threadId: "peer-thread", instanceId: "win-lab" });
  });

  it("files the plan card where add_todo would file one the thread raised", async () => {
    const raisePlan = vi.fn((params: Record<string, unknown>) => params as unknown as ThreadTodo);
    const registry = {
      resolveThreadWorkspaceCwd: vi.fn(async () => "/worktrees/atlas"),
      resolveThreadPrimaryDirectory: vi.fn(async () => { throw new Error("not indexed yet"); }),
    };
    await raiseThreadTodoPlan(registry as never, { backend: "codex", threadId: "child" }, PLAN, { raisePlan });
    expect(raisePlan).toHaveBeenCalledWith({ backend: "codex", threadId: "child", cwd: "/worktrees/atlas", plan: PLAN });
  });
});

describe("thread to-do dispatch provenance", () => {
  const TODO_ORIGIN = {
    kind: "agent",
    sourceThread: { backend: "codex", threadId: "source-thread", title: "Source thread" },
    threadTodo: CARD,
  };

  it("labels a local start's prompt with the raising thread and the card", async () => {
    const { registry, runners } = fakeRegistry(FULL_ACCESS_SOL);

    await runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      crossProject: false,
      todo: CARD,
      action: { type: "start_thread", prompt: "Rewrite the CLI" },
    });

    expect(registry.buildThreadTodoMessageOrigin).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "source-thread",
      todo: CARD,
    });
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "child-thread",
      messageOrigin: TODO_ORIGIN,
    }));
    // The operator clicked the card: no agent turn sent the prompt.
    const origin = registry.startTurn.mock.calls[0]![0].messageOrigin as AppServerThreadMessageOrigin;
    expect(origin.sourceThread).not.toHaveProperty("turnId");
  });

  function peerStart(withOrigin: boolean) {
    const { registry } = fakeRegistry(FULL_ACCESS_SOL);
    const answer: PwrAgentFederationHandler = async (request) =>
      request.operation === "list_instance_projects"
        ? { ok: true, data: {
            instanceId: "peer", instanceLabel: "Studio", isLocal: false, complete: true,
            projects: [{ key: "peer-repo", label: "repo", path: "/peer/repo", kind: "directory", hasLaunchpad: true }],
          } as ListInstanceProjectsResult }
        : { ok: true, data: {
            backend: "codex", threadId: "peer-thread", isLocal: false, instanceId: "peer", instanceLabel: "Studio",
          } as CreateInstanceThreadResult };
    const federation = vi.fn<PwrAgentFederationHandler>(answer);
    const originFederation = vi.fn<PwrAgentFederationHandler>(answer);
    const federationWithOrigin = vi.fn((_origin: AppServerThreadMessageOrigin) => originFederation);
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      federation,
      ...(withOrigin ? { federationWithOrigin } : {}),
    });
    const run = () => runners.startThreadOnInstance!({
      instanceId: "peer", sourceBackend: "codex", sourceThreadId: "source-thread",
      project: { key: "local-repo", label: "repo", path: "/local/repo" },
      crossProject: false, todo: CARD, action: { type: "start_thread", prompt: "Go" },
    });
    const operations = (handler: typeof federation) => handler.mock.calls.map(([request]) => request.operation);
    return { registry, run, federation, originFederation, federationWithOrigin, operations };
  }

  it("creates a peer thread through the tools that carry the card's origin", async () => {
    const { registry, run, federation, originFederation, federationWithOrigin, operations } = peerStart(true);

    await run();

    expect(registry.buildThreadTodoMessageOrigin).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "source-thread",
      todo: CARD,
    });
    expect(federationWithOrigin).toHaveBeenCalledWith(TODO_ORIGIN, undefined);
    // The project listing has no prompt to label.
    expect(operations(federation)).toEqual(["list_instance_projects"]);
    expect(operations(originFederation)).toEqual(["create_instance_thread"]);
  });

  it("falls back to the plain federation tools without an origin factory", async () => {
    const { run, federation, originFederation, operations } = peerStart(false);

    await run();

    expect(operations(federation)).toEqual(["list_instance_projects", "create_instance_thread"]);
    expect(originFederation).not.toHaveBeenCalled();
  });

  it("forwards the card to the registry for a sent message", async () => {
    const sendThreadTodoMessage = vi.fn(async () => undefined);
    const runners = createThreadTodoRunners({
      registry: { sendThreadTodoMessage } as unknown as ThreadTodoRunnerRegistry,
    });
    const request = {
      sourceBackend: "codex" as const,
      sourceThreadId: "source-thread",
      target: { backend: "codex" as const, threadId: "target-thread", title: "Target" },
      prompt: "Pick this up",
      todo: CARD,
    };

    await expect(runners.sendMessage!(request)).resolves.toEqual({ summary: "Sent to Target" });

    expect(sendThreadTodoMessage).toHaveBeenCalledWith(request);
  });
});

describe("thread to-do peer start access resolution", () => {
  const modeEntries = (...available: Array<"default" | "auto" | "full-access">) =>
    (["default", "auto", "full-access"] as const).map((mode) => ({ mode, label: mode, available: available.includes(mode) }));

  function setupPeerAccess(params: {
    sourceMode: "default" | "auto" | "full-access";
    remoteSource?: boolean;
    cardMode?: "default" | "auto" | "full-access";
    peerBackend?: "codex" | "claude";
    peerModes?: Array<"default" | "auto" | "full-access">;
  }) {
    const peerBackend = params.peerBackend ?? "claude";
    const peerLabel = peerBackend === "codex" ? "OpenAI" : "Claude";
    const { registry } = fakeRegistry({
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      executionMode: params.sourceMode,
    });
    const federation = vi.fn<PwrAgentFederationHandler>(async (request) =>
      request.operation === "list_instance_projects"
        ? {
            ok: true,
            data: {
              instanceId: "peer",
              instanceLabel: "M5 Max",
              isLocal: false,
              complete: true,
              projects: [{ key: "peer-repo", label: "repo", path: "/peer/repo", kind: "directory", hasLaunchpad: true, backend: peerBackend }],
              ...(params.peerModes
                ? {
                    backends: [{
                      backend: peerBackend,
                      label: peerLabel,
                      models: [peerBackend === "codex" ? "gpt-6.1-sol" : "opus"],
                      executionModes: modeEntries(...params.peerModes),
                    }],
                  }
                : {}),
            } as ListInstanceProjectsResult,
          }
        : {
            ok: true,
            data: {
              backend: peerBackend,
              threadId: "peer-thread",
              isLocal: false,
              instanceId: "peer",
              instanceLabel: "M5 Max",
            } as CreateInstanceThreadResult,
          });
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      federation,
    });
    const run = () => runners.startThreadOnInstance!({
      instanceId: "peer",
      sourceBackend: "codex",
      sourceThreadId: "source-thread",
      ...(params.remoteSource ? { remoteSource: true, sourceExecutionMode: params.sourceMode } : {}),
      project: { key: "local-repo", label: "repo", path: "/local/repo" },
      crossProject: false,
      todo: CARD,
      modelSettings: { backend: peerBackend, model: peerBackend === "codex" ? "gpt-6.1-sol" : "opus" },
      action: {
        type: "start_thread",
        prompt: "Go",
        ...(params.cardMode ? { executionMode: params.cardMode } : {}),
      },
    });
    const createdArgs = () => federation.mock.calls
      .map(([request]) => request)
      .find((request) => request.operation === "create_instance_thread")?.args;
    return { run, createdArgs };
  }

  it.each(["auto", "full-access"] as const)("resolves inherited %s identically through the viewer", async (sourceMode) => {
    const direct = setupPeerAccess({ sourceMode, peerModes: ["default", sourceMode] });
    const viewer = setupPeerAccess({ sourceMode, peerModes: ["default", sourceMode], remoteSource: true });
    await direct.run();
    await viewer.run();
    expect(viewer.createdArgs()).toEqual(direct.createdArgs());
    expect(viewer.createdArgs()).toMatchObject({ executionMode: sourceMode });
  });

  it("lowers an inherited mode that the peer provider lacks to Default Access, matching the card", async () => {
    const { run, createdArgs } = setupPeerAccess({ sourceMode: "auto", peerModes: ["default", "full-access"] });
    await expect(run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(createdArgs()).toMatchObject({ executionMode: "default" });
  });

  it("checks the peer catalog for same-provider inherited access instead of bypassing it", async () => {
    const lowered = setupPeerAccess({ sourceMode: "full-access", peerBackend: "codex", peerModes: ["default", "auto"] });
    await expect(lowered.run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(lowered.createdArgs()).toMatchObject({ executionMode: "default" });

    const refused = setupPeerAccess({ sourceMode: "full-access", peerBackend: "codex", peerModes: [] });
    await expect(refused.run()).rejects.toThrow("OpenAI has no access mode it can start with now, not even Default Access.");
    expect(refused.createdArgs()).toBeUndefined();
  });

  it("refuses a card mode that the peer provider does not offer", async () => {
    const { run, createdArgs } = setupPeerAccess({ sourceMode: "default", cardMode: "full-access", peerModes: ["default", "auto"] });
    await expect(run()).rejects.toThrow("Claude does not offer Full Access. Choose one of its modes.");
    expect(createdArgs()).toBeUndefined();
  });

  it("passes through the card mode when an older peer omits executionModes", async () => {
    const { run, createdArgs } = setupPeerAccess({ sourceMode: "default", cardMode: "full-access" });
    await expect(run()).resolves.toMatchObject({ threadId: "peer-thread" });
    expect(createdArgs()).toMatchObject({ executionMode: "full-access" });
  });
});

it("retains the real raising thread for a machine-specific start from an ordinary agent", async () => {
  const { registry } = fakeRegistry(FULL_ACCESS_SOL);
  const project = { key: "workspace:/projects", label: "Scratch", path: "/projects" };
  const destination = { instanceId: "studio", instanceLabel: "Studio", isLocal: false };
  const federation = vi.fn<PwrAgentFederationHandler>()
    .mockResolvedValueOnce({ ok: true, data: { ...destination, complete: true,
      projects: [{ ...project, kind: "workspace", hasLaunchpad: true }] } })
    .mockResolvedValueOnce({ ok: true, data: { ...destination, backend: "codex", threadId: "child",
      executionMode: "full-access", workMode: "local", groupingMode: "none", message: "Started" } });
  const origin = vi.fn(() => federation);
  const runners = createThreadTodoRunners({
    registry: registry as unknown as ThreadTodoRunnerRegistry, federation, federationWithOrigin: origin,
  });
  await runners.startThreadOnInstance!({
    instanceId: "studio", sourceBackend: "codex", sourceThreadId: "raising", project, crossProject: true, todo: CARD,
    action: { type: "start_thread", prompt: "Start echo", executionMode: "full-access", directorDestination: destination },
  });
  expect(origin).toHaveBeenCalledWith(expect.objectContaining({
    threadTodo: CARD, sourceThread: expect.objectContaining({ threadId: "raising" }),
  }), undefined);
  expect(federation).toHaveBeenLastCalledWith(expect.objectContaining({ operation: "create_instance_thread",
    args: expect.objectContaining({ instanceId: "studio", projectKey: project.key, executionMode: "full-access", workMode: "local" }),
  }));
});

it("refuses a pinned local checkout deleted after preview before starting the backend", async () => {
  const { registry } = fakeRegistry(FULL_ACCESS_SOL);
  const root = await mkdtemp(path.join(os.tmpdir(), "missing-card-"));
  await rm(root, { recursive: true });
  const project = { key: "directory:" + root, label: "Repo", path: root };
  const runners = createThreadTodoRunners({
    registry: registry as unknown as ThreadTodoRunnerRegistry,
    listProjects: async () => [{ ...project, kind: "directory" }],
    isLocalInstance: instance => instance === "local",
  });
  await expect(runners.startThread({
    sourceBackend: "codex", sourceThreadId: "source", crossProject: true, project, todo: CARD,
    action: { type: "start_thread", prompt: "Go", directorDestination: {
      instanceId: "local", instanceLabel: "Here", isLocal: true,
    } },
  })).rejects.toThrow(/checkout/);
  expect(registry.startThread).not.toHaveBeenCalled();
});

it("rejects replacement of the pinned origin even when a secondary remote still matches", async () => {
  const destination = { instanceId: "studio", instanceLabel: "Studio", isLocal: false };
  const row = { key: "directory:/repo", path: "/repo", kind: "directory" as const, label: "Repo", hasLaunchpad: false,
    repositoryKey: "github.com/example/original", repositoryKeys: ["github.com/example/upstream"] };
  const page = (repositoryKey: string) => ({ ok: true as const, data: {
    ...destination, complete: true, projects: [{ ...row, repositoryKey }],
  } });
  const federation = vi.fn<PwrAgentFederationHandler>().mockResolvedValueOnce(page(row.repositoryKey))
    .mockResolvedValueOnce(page("github.com/example/replacement"));
  const context = { backend: "codex" as const, threadId: "source" };
  const { project } = await resolveExactTodoProject(federation, context, "studio", row.key);
  expect(project).toMatchObject({ repositoryKey: row.repositoryKey, repositoryKeys: row.repositoryKeys });
  const { registry } = fakeRegistry(FULL_ACCESS_SOL);
  const runners = createThreadTodoRunners({ registry: registry as unknown as ThreadTodoRunnerRegistry, federation });
  await expect(runners.startThreadOnInstance!({
    instanceId: "studio", sourceBackend: "codex", sourceThreadId: "source", project, crossProject: true, todo: CARD,
    action: { type: "start_thread", prompt: "Go", directorDestination: destination },
  })).rejects.toThrow(/repository/);
  expect(federation).toHaveBeenCalledTimes(2);
});

it("resolves Director proposals with a point lookup on the exact instance", async () => {
  const destination = { instanceId: "studio", instanceLabel: "Studio", isLocal: false };
  const first = { key: "directory:/other", label: "Shared name", path: "/other", kind: "directory" as const, hasLaunchpad: false };
  const project = { ...first, key: "directory:/requested", path: "/requested" };
  const federation = vi.fn<PwrAgentFederationHandler>()
    .mockResolvedValueOnce({ ok: true, data: { ...destination, projects: [project], complete: true } });
  const context = { backend: "codex" as const, threadId: "private-director", turnId: "active" };
  await expect(resolveExactTodoProject(federation, context, "studio", project.key)).resolves.toMatchObject({
    project: { key: project.key, label: project.label, path: project.path }, destination,
  });
  expect(federation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    args: { projectKey: project.key, instanceId: "studio" },
  }));
  federation.mockResolvedValueOnce({
    ok: true, data: { ...destination, instanceId: "different-machine", projects: [project], complete: true },
  });
  await expect(resolveExactTodoProject(federation, context, "studio", project.key)).rejects.toThrow("unavailable");
});

async function dispatchDirectorCard(pages: number, targetPage: number, wrongInstance = false, unexpectedlyLocal = false) {
  const registry = {
    readThreadHandoffSettings: vi.fn(async () => FULL_ACCESS_SOL),
    buildThreadTodoMessageOrigin: buildThreadTodoMessageOrigin(),
  };
  const project = { key: "requested", label: "Repo", path: "/requested" };
  const listProjects = vi.fn(async () => []);
  const federation = vi.fn<PwrAgentFederationHandler>(async (request) => {
    if (request.operation === "list_instance_projects") {
      const { projectKey, cursor } = request.args as { projectKey?: string; cursor?: string };
      const page = Number(cursor ?? 1);
      const directory = { ...project, kind: "directory" as const, hasLaunchpad: true };
      const keyed = projectKey !== undefined;
      return {
        ok: true, data: {
          instanceId: wrongInstance ? "wrong" : "win", instanceLabel: "Studio", isLocal: unexpectedlyLocal,
          complete: keyed || page === pages, ...(!keyed && page < pages ? { nextCursor: String(page + 1) } : {}),
          projects: keyed ? (projectKey === project.key && targetPage <= pages ? [directory] : []) : [
            { key: `other-${page}`, label: "Repo", path: "/other", kind: "directory" as const, hasLaunchpad: true },
            ...(page === targetPage ? [directory] : []),
          ],
        },
      };
    }
    return { ok: true, data: {
      backend: "codex", threadId: "created", isLocal: false, instanceId: "win", instanceLabel: "Studio",
      executionMode: "full-access", workMode: "local", groupingMode: "none", message: "Started",
    } };
  });
  const origin = vi.fn(() => federation);
  const runners = createThreadTodoRunners({
    registry: registry as unknown as ThreadTodoRunnerRegistry,
    federation,
    federationWithOrigin: origin,
    listProjects,
  });
  const running = runners.startThreadOnInstance!({
    instanceId: "win", sourceBackend: "codex", sourceThreadId: "director-todo:opaque", project, crossProject: true,
    todo: CARD,
    action: { type: "start_thread", prompt: "Preserved spoken task", executionMode: "full-access",
      directorDestination: { instanceId: "win", instanceLabel: "Studio", isLocal: false },
    },
  });
  if (targetPage > pages || wrongInstance || unexpectedlyLocal) {
    await expect(running).rejects.toThrow("The named project is unavailable on that machine.");
    expect(origin).not.toHaveBeenCalled();
  } else {
    await running;
    expect(origin).toHaveBeenCalledWith({ kind: "agent", operatorApproved: true, threadTodo: CARD }, undefined);
    expect(federation).toHaveBeenLastCalledWith(expect.objectContaining({
      operation: "create_instance_thread",
      args: expect.objectContaining({
        instanceId: "win", projectKey: project.key, input: "Preserved spoken task", executionMode: "full-access", groupingMode: "none",
      }),
    }));
  }
  expect(registry.readThreadHandoffSettings).not.toHaveBeenCalled();
  expect(registry.buildThreadTodoMessageOrigin).not.toHaveBeenCalled();
  return {
    peerPages: federation.mock.calls.filter(([request]) => request.operation === "list_instance_projects").length,
    localListings: listProjects.mock.calls.length,
  };
}

it("dispatches a Director card with one peer lookup and no local inventory reads", async () => {
  const work = [];
  for (const pages of [16, 32, 64]) work.push(await dispatchDirectorCard(pages, 2));
  expect(work).toEqual(Array.from({ length: 3 }, () => ({ peerPages: 1, localListings: 0 })));
});

it("refuses a Director project returned by the wrong instance", async () => {
  expect(await dispatchDirectorCard(2, 1, true)).toEqual({ peerPages: 1, localListings: 0 });
});

it("does not dispatch a peer proposal to the local owner even if it reports the same ID and project", async () => {
  expect(await dispatchDirectorCard(2, 1, false, true)).toEqual({ peerPages: 1, localListings: 0 });
});

it("uses one lookup regardless of where the requested Director project sits in the peer inventory", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 24 }), fc.integer({ min: 1, max: 25 }),
    async (pages, targetPage) => {
      expect(await dispatchDirectorCard(pages, targetPage)).toEqual({
        peerPages: 1, localListings: 0,
      });
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("rechecks the registered builder project after preflight and claims immediately before isolated dispatch", async () => {
  const { registry } = fakeRegistry(FULL_ACCESS_SOL);
  const project = { key: "directory:/project", label: "Project", path: "/project", kind: "directory" as const };
  const listProjects = vi.fn(async () => [project]);
  const runners = createThreadTodoRunners({ registry: registry as unknown as ThreadTodoRunnerRegistry, listProjects });
  const claimBuilder = vi.fn((row?: ThreadTodoProjectCandidate) => {
    if (!row) throw new Error("Project disappeared");
  });
  const run = (admit?: () => Promise<void>) => runners.startThread({
    sourceBackend: "codex", sourceThreadId: "source", cwd: project.path, project, crossProject: false,
    todo: CARD, action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Fix" },
    claimBuilder,
    ...(admit && { phoneStart: { mode: "default" as const, admit, check() {}, ref: {
      gateway: "gateway", device: "phone", source: "owner", destination: "owner", token: "nonce", operation: "start",
    } } }),
  });
  registry.readBackendModelOptions.mockRejectedValueOnce(new Error("Model unavailable"));
  await expect(run()).rejects.toThrow(/Model unavailable/);
  // Losing phone admission after project preparation must leave the desktop claim available.
  await expect(run(async () => { throw new Error("Locked"); })).rejects.toThrow("phone can no longer start");
  expect(claimBuilder).not.toHaveBeenCalled();
  listProjects.mockResolvedValueOnce([]);
  await expect(run()).rejects.toThrow(/Project disappeared/);
  expect(registry.startThread).not.toHaveBeenCalled();
  await run();
  expect(claimBuilder).toHaveBeenLastCalledWith(project);
  expect(claimBuilder.mock.invocationCallOrder[1]).toBeLessThan(registry.startThread.mock.invocationCallOrder[0]!);
  expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
    cwd: project.path, workMode: "worktree", requiredWorkMode: "worktree", executionMode: "default",
  }));
});

describe("strict Default-only todo starts (phoneStart and Dreaming claimBuilder)", () => {
  it.each([
    { gate: "phoneStart" as const, executionMode: "auto" as const, nativeId: undefined },
    { gate: "phoneStart" as const, executionMode: "auto" as const, nativeId: "Auto" },
    { gate: "phoneStart" as const, executionMode: "default" as const, nativeId: "accept-edits" },
    { gate: "phoneStart" as const, executionMode: "default" as const, nativeId: "auto_edit" },
    { gate: "phoneStart" as const, executionMode: "default" as const, nativeId: "custom_mode" },
    { gate: "claimBuilder" as const, executionMode: "auto" as const, nativeId: undefined },
    { gate: "claimBuilder" as const, executionMode: "default" as const, nativeId: "accept-edits" },
    { gate: "claimBuilder" as const, executionMode: "default" as const, nativeId: "auto_edit" },
  ])("rejects $gate start when resolved ACP native mode exceeds default (executionMode=$executionMode, nativeId=$nativeId)", async ({ gate, executionMode, nativeId }) => {
    const { registry } = fakeRegistry({ executionMode: "default" });
    registry.readBackendModelOptions.mockResolvedValue({ models: [{ id: "gemini", label: "Gemini" }] } as never);
    registry.listBackends.mockResolvedValue({
      backends: [{
        kind: "acp:antigravity",
        label: "Antigravity",
        available: true,
        launchpadOptions: { models: [{ id: "gemini", label: "Gemini" }] },
        executionModes: [
          { mode: "default", available: true },
          { mode: "full-access", available: true },
        ],
        acp: {
          runtime: {
            schemaVersion: 1,
            status: "discovered",
            modes: {
              currentModeId: "default",
              availableModes: [
                { id: "default", label: "Default" },
                { id: "auto", label: "Auto" },
                ...(nativeId ? [{ id: nativeId, label: nativeId }] : []),
                { id: "plan", label: "Plan" },
              ],
            },
          },
        },
      }],
    } as never);
    const project = { key: "directory:/project", label: "Project", path: "/project", kind: "directory" as const };
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      listProjects: async () => [project],
    });
    const admit = vi.fn(async () => {});
    const claimBuilder = vi.fn();

    await expect(runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source",
      cwd: project.path,
      project,
      crossProject: false,
      todo: CARD,
      action: {
        type: "start_thread",
        backend: "acp:antigravity",
        executionMode,
        ...(nativeId ? { nativeAccessMode: { backend: "acp:antigravity", id: nativeId } } : {}),
        prompt: "Fix",
      },
      ...(gate === "claimBuilder" ? { claimBuilder } : {}),
      ...(gate === "phoneStart"
        ? {
            phoneStart: {
              mode: "default" as const,
              admit,
              check() {},
              ref: {
                gateway: "gateway",
                device: "phone",
                source: "owner",
                destination: "owner",
                token: "nonce",
                operation: "start",
              },
            },
          }
        : {}),
    })).rejects.toThrow(
      gate === "phoneStart"
        ? "The phone cannot raise access."
        : "Dreaming repair must start with Default Access",
    );

    expect(admit).not.toHaveBeenCalled();
    expect(claimBuilder).not.toHaveBeenCalled();
    expect(registry.startThread).not.toHaveBeenCalled();
  });

  it.each([
    { gate: "phoneStart" as const, cachedDefault: "auto" },
    { gate: "phoneStart" as const, cachedDefault: "accept-edits" },
    { gate: "claimBuilder" as const, cachedDefault: "auto" },
    { gate: "claimBuilder" as const, cachedDefault: "accept-edits" },
  ])("rejects $gate start BEFORE consuming claim when destination cached ACP default is $cachedDefault", async ({ gate, cachedDefault }) => {
    const { registry } = fakeRegistry({ executionMode: "default" });
    registry.readBackendModelOptions.mockResolvedValue({ models: [{ id: "gemini", label: "Gemini" }] } as never);
    registry.listBackends.mockResolvedValue({
      backends: [{
        kind: "acp:antigravity",
        label: "Antigravity",
        available: true,
        launchpadOptions: { models: [{ id: "gemini", label: "Gemini" }] },
        executionModes: [
          { mode: "default", available: true },
          { mode: "full-access", available: true },
        ],
        acp: {
          runtime: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: cachedDefault,
              values: [
                { value: "default", label: "Default" },
                { value: "accept-edits", label: "Accept Edits" },
                { value: "auto", label: "Auto" },
                { value: "plan", label: "Plan" },
              ],
            }],
          },
        },
      }],
    } as never);
    const project = { key: "directory:/project", label: "Project", path: "/project", kind: "directory" as const };
    const runners = createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      listProjects: async () => [project],
    });
    const admit = vi.fn(async () => {});
    const claimBuilder = vi.fn();

    await expect(runners.startThread({
      sourceBackend: "codex",
      sourceThreadId: "source",
      cwd: project.path,
      project,
      crossProject: false,
      todo: CARD,
      action: {
        type: "start_thread",
        backend: "acp:antigravity",
        executionMode: "default",
        prompt: "Fix",
      },
      ...(gate === "claimBuilder" ? { claimBuilder } : {}),
      ...(gate === "phoneStart"
        ? {
            phoneStart: {
              mode: "default" as const,
              admit,
              check() {},
              ref: {
                gateway: "gateway",
                device: "phone",
                source: "owner",
                destination: "owner",
                token: "nonce",
                operation: "start",
              },
            },
          }
        : {}),
    })).rejects.toThrow(
      gate === "phoneStart"
        ? "The phone cannot raise access."
        : "Dreaming repair must start with Default Access",
    );

    expect(admit).not.toHaveBeenCalled();
    expect(claimBuilder).not.toHaveBeenCalled();
    expect(registry.startThread).not.toHaveBeenCalled();
  });
});
