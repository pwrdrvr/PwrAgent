import { describe, expect, it, vi } from "vitest";
import type { CodexEnvironmentOption } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  listThreadTodoDispatchEnvironments,
  resolveThreadTodoStartEnvironment,
  resolveThreadTodoStartSpeed,
} from "../thread-todos/thread-todo-dispatch";

const CODEX = { kind: "codex" as const, codexFastAllowed: true };
const ENVIRONMENTS: CodexEnvironmentOption[] = [
  { id: "dev", name: "Dev", sourcePath: "/repo/.codex/environments/dev.toml", actions: [] },
  { id: "ci", name: "CI", sourcePath: "/repo/.codex/environments/ci.toml", actions: [] },
];

describe("resolveThreadTodoStartSpeed", () => {
  it("applies a pick the destination allows", () => {
    expect(resolveThreadTodoStartSpeed({ destination: CODEX, requested: "fast" })).toEqual({ fastMode: true });
    expect(resolveThreadTodoStartSpeed({ destination: CODEX, requested: "standard", inherited: { fastMode: true } }))
      .toEqual({ fastMode: false });
  });

  it("refuses Fast and Ultrafast when Settings turned Fast off", () => {
    const off = { kind: "codex" as const, codexFastAllowed: false };
    expect(() => resolveThreadTodoStartSpeed({ destination: off, requested: "fast" })).toThrow("turned off");
    expect(() => resolveThreadTodoStartSpeed({ destination: off, requested: "ultrafast" })).toThrow("turned off");
    expect(resolveThreadTodoStartSpeed({ destination: off, inherited: { serviceTier: "ultrafast" } })).toEqual({ fastMode: false });
    expect(resolveThreadTodoStartSpeed({ destination: off, inherited: { fastMode: false } })).toEqual({ fastMode: false });
  });

  it("refuses a speed the model's catalog entry lacks, and trusts a silent catalog", () => {
    const catalog = { models: [{ id: "mini", supportsFast: false }, { id: "sol", supportsFast: true, serviceTiers: ["ultrafast"] }] };
    expect(() => resolveThreadTodoStartSpeed({ destination: CODEX, catalog, model: "mini", requested: "fast" })).toThrow("no Fast");
    expect(() => resolveThreadTodoStartSpeed({ destination: CODEX, catalog, model: "mini", requested: "ultrafast" })).toThrow("no Ultrafast");
    expect(resolveThreadTodoStartSpeed({ destination: CODEX, catalog, model: "sol", requested: "ultrafast" }))
      .toEqual({ fastMode: false, serviceTier: "ultrafast" });
    expect(resolveThreadTodoStartSpeed({ destination: CODEX, catalog: { models: [] }, model: "x", requested: "fast" }))
      .toEqual({ fastMode: true });
  });

  it("keeps a non-Codex provider's inherited settings and refuses a speed there", () => {
    const claude = { kind: "claude" as const };
    expect(resolveThreadTodoStartSpeed({ destination: claude, inherited: { fastMode: true } })).toEqual({ fastMode: true });
    expect(() => resolveThreadTodoStartSpeed({ destination: claude, requested: "fast" })).toThrow("only for Codex");
  });
});

describe("resolveThreadTodoStartEnvironment", () => {
  const listOptions = vi.fn(async () => ENVIRONMENTS);

  it("starts without one for none or no pick", async () => {
    expect(await resolveThreadTodoStartEnvironment({ requested: "none", cwd: "/repo", listOptions })).toBeUndefined();
    expect(await resolveThreadTodoStartEnvironment({ cwd: "/repo", listOptions })).toBeUndefined();
  });

  it("reuses the raising thread's own environment and runs setup for another", async () => {
    const source = { environmentId: "dev", environmentName: "Dev", executionTarget: "local" as const, setupStatus: "completed" as const };
    expect(await resolveThreadTodoStartEnvironment({ requested: "dev", cwd: "/repo", source, listOptions }))
      .toEqual({ runtime: source, rerunSetup: false });
    expect(await resolveThreadTodoStartEnvironment({ requested: "CI", cwd: "/repo", source, listOptions }))
      .toEqual({ runtime: { environmentId: "ci", environmentName: "CI", executionTarget: "local" }, rerunSetup: true });
  });

  it("refuses an environment the checkout does not have", async () => {
    await expect(resolveThreadTodoStartEnvironment({ requested: "nope", cwd: "/repo", listOptions })).rejects.toThrow();
    await expect(resolveThreadTodoStartEnvironment({ requested: "dev", listOptions })).rejects.toThrow("no project directory");
  });
});

describe("listThreadTodoDispatchEnvironments", () => {
  const card = (overrides: Partial<ThreadTodo> = {}): ThreadTodo => ({
    id: "todo-1", backend: "codex", threadId: "source", kind: "handoff", status: "open", title: "Go",
    action: { type: "start_thread", prompt: "Go" }, cwd: "/wt/repo",
    sourceProject: { key: "directory:/repo", label: "repo", path: "/repo" },
    createdAt: 0, updatedAt: 0, ...overrides,
  });
  const deps = (todo: ThreadTodo) => ({
    getTodo: () => todo,
    directoryExists: async () => true,
    listProjects: async () => [
      { key: "directory:C:/src/repo", label: "repo", kind: "directory" as const, path: "C:/src/repo" },
    ],
    readThreadEnvironmentId: vi.fn(async () => "dev"),
    readProjectPresetId: vi.fn(async () => "ci"),
    listOptions: vi.fn(async () => ENVIRONMENTS),
  });

  it("defaults the owner's start to the raising thread's environment, read in its checkout", async () => {
    const d = deps(card());
    expect(await listThreadTodoDispatchEnvironments({ id: "todo-1" }, d)).toEqual({
      projectFound: true, projectLabel: "repo",
      environments: [{ id: "dev", name: "Dev" }, { id: "ci", name: "CI" }],
      defaultEnvironmentId: "dev", defaultSource: "thread",
    });
    expect(d.listOptions).toHaveBeenCalledWith("/wt/repo");
  });

  it("uses the target project's preset when the card is for another project", async () => {
    const d = deps(card({ targetProject: { key: "directory:/snap", label: "snap", path: "/snap" } }));
    const listed = await listThreadTodoDispatchEnvironments({ id: "todo-1" }, d);
    expect(listed).toMatchObject({ projectLabel: "snap", defaultEnvironmentId: "ci", defaultSource: "project" });
    expect(d.readThreadEnvironmentId).not.toHaveBeenCalled();
    expect(d.listOptions).toHaveBeenCalledWith("/snap");
  });

  it("finds this machine's copy of another machine's project and uses its preset", async () => {
    const d = deps(card());
    const listed = await listThreadTodoDispatchEnvironments({ project: { key: "directory:/repo", label: "repo", path: "/repo" } }, d);
    expect(listed).toMatchObject({ projectFound: true, defaultEnvironmentId: "ci", defaultSource: "project" });
    expect(d.readProjectPresetId).toHaveBeenCalledWith("directory:C:/src/repo");
    expect(d.listOptions).toHaveBeenCalledWith("C:/src/repo");
  });

  it("tells another machine which repository the card's project clones", async () => {
    const d = {
      ...deps(card({ sourceProject: { key: "directory:/src/PwrAgnt", label: "PwrAgnt", path: "/src/PwrAgnt" } })),
      listProjects: async () => [{
        key: "directory:/src/PwrAgnt", label: "PwrAgnt", kind: "directory" as const, path: "/src/PwrAgnt",
        repositoryKey: "github.com/pwrdrvr/pwragent", repositoryKeys: ["github.com/fixture-user/pwragent"],
      }],
    };
    expect(await listThreadTodoDispatchEnvironments({ id: "todo-1", repositoryOnly: true }, d)).toEqual({
      projectFound: true,
      projectLabel: "PwrAgnt",
      environments: [],
      defaultSource: "none",
      repositoryKey: "github.com/pwrdrvr/pwragent",
      repositoryKeys: ["github.com/fixture-user/pwragent"],
    });
    // Environments are read on the other machine, not here.
    expect(d.listOptions).not.toHaveBeenCalled();
  });

  it("reads no project list for the owner's own environments", async () => {
    const listProjects = vi.fn(async () => []);
    const listed = await listThreadTodoDispatchEnvironments({ id: "todo-1" }, { ...deps(card()), listProjects });
    expect(listed).not.toHaveProperty("repositoryKey");
    expect(listProjects).not.toHaveBeenCalled();
  });

  it("lets the origin, not a shared path, pick this machine's copy", async () => {
    const d = {
      ...deps(card()),
      listProjects: async () => [
        { key: "directory:/src/app", label: "app", kind: "directory" as const, path: "/src/app",
          repositoryKey: "github.com/fixture-org/other-app" },
        { key: "directory:/src/app-v2", label: "app-v2", kind: "directory" as const, path: "/src/app-v2",
          repositoryKey: "github.com/fixture-org/app" },
      ],
    };
    const project = { key: "directory:/src/app", label: "app", path: "/src/app" };
    expect(await listThreadTodoDispatchEnvironments({ project: { ...project, repositoryKey: "github.com/fixture-org/app" } }, d))
      .toMatchObject({ projectLabel: "app-v2" });
    // Without a repository the path still decides.
    expect(await listThreadTodoDispatchEnvironments({ project }, d)).toMatchObject({ projectLabel: "app" });
  });

  it("finds this machine's copy filed under another name by its origin", async () => {
    const d = {
      ...deps(card()),
      listProjects: async () => [
        { key: "directory:C:/scratch/PwrAgnt", label: "PwrAgnt", kind: "directory" as const, path: "C:/scratch/PwrAgnt",
          repositoryKey: "github.com/fixture-user/pwragnt-notes" },
        { key: "directory:C:/src/PwrAgent", label: "PwrAgent", kind: "directory" as const, path: "C:/src/PwrAgent",
          repositoryKey: "github.com/pwrdrvr/pwragent" },
      ],
    };
    const listed = await listThreadTodoDispatchEnvironments({
      project: { key: "directory:/src/PwrAgnt", label: "PwrAgnt", path: "/src/PwrAgnt", repositoryKey: "github.com/pwrdrvr/pwragent" },
    }, d);
    expect(listed).toMatchObject({ projectFound: true, projectLabel: "PwrAgent" });
    expect(d.listOptions).toHaveBeenCalledWith("C:/src/PwrAgent");
  });

  it.each(["match", "exact"] as const)("does not offer a missing checkout from a stale %s row", async kind => {
    const d = deps(card());
    const [project] = await d.listProjects();
    const request = kind === "match" ? { project } : { projectKey: project!.key };
    const directoryExists = vi.fn(async () => false);
    expect(await listThreadTodoDispatchEnvironments(request, { ...d, directoryExists }))
      .toMatchObject({ projectFound: false });
    expect(directoryExists).toHaveBeenCalledWith(project!.path);
    expect(d.listOptions).not.toHaveBeenCalled();
  });

  it("offers the owner's exact Scratch project without probing it as an existing checkout", async () => {
    const project = { key: "workspace:/scratch", kind: "workspace" as const, path: "/scratch", label: "Scratch" };
    const d = { ...deps(card()), listProjects: async () => [project], directoryExists: vi.fn(async () => false) };
    expect(await listThreadTodoDispatchEnvironments({ projectKey: project.key }, d))
      .toEqual({ projectFound: true, projectLabel: "Scratch", environments: [], defaultSource: "none" });
    expect(d.directoryExists).not.toHaveBeenCalled();
  });

  it("says when this machine has no copy of the project", async () => {
    const d = { ...deps(card()), listProjects: async () => [] };
    expect(await listThreadTodoDispatchEnvironments({ project: { key: "k", label: "other", path: "/other" } }, d))
      .toEqual({ projectFound: false, environments: [], defaultSource: "none" });
  });

  it.each(["local", "peer"] as const)("checks the exact %s Director project before offering environments", async (scope) => {
    const project = { key: "directory:/chosen/repo", label: "repo", path: "/chosen/repo" };
    const todo = card({
      targetProject: project,
      action: {
        type: "start_thread", prompt: "Go",
        directorDestination: { instanceId: "target", instanceLabel: "Target", isLocal: scope === "local" },
      },
    });
    const d = deps(todo);
    const sameName = { key: "directory:/other/repo", label: "repo", path: "/other/repo", kind: "directory" as const };
    const listProjects = vi.fn().mockResolvedValue([sameName]);
    const request = scope === "local" ? { id: todo.id } : { projectKey: project.key };
    expect(await listThreadTodoDispatchEnvironments(request, { ...d, listProjects }))
      .toEqual({ projectFound: false, environments: [], defaultSource: "none" });
    expect(d.listOptions).not.toHaveBeenCalled();
    listProjects.mockResolvedValue([sameName, { ...project, kind: "directory" }]);
    expect(await listThreadTodoDispatchEnvironments(request, { ...d, listProjects }))
      .toMatchObject({ projectFound: true, defaultSource: "project" });
    expect(d.listOptions).toHaveBeenCalledExactlyOnceWith(project.path);
    expect(listProjects.mock.calls).toEqual([[project.key], [project.key]]);
    expect(d.readThreadEnvironmentId).not.toHaveBeenCalled();
  });

  it("falls back to none when neither default is in the list", async () => {
    const d = { ...deps(card()), readThreadEnvironmentId: vi.fn(async () => "gone"), readProjectPresetId: vi.fn(async () => undefined) };
    expect(await listThreadTodoDispatchEnvironments({ id: "todo-1" }, d)).toMatchObject({ defaultSource: "none" });
  });
});
