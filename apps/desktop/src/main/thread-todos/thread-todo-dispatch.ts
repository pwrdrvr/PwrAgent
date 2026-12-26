import { stat } from "node:fs/promises";
import path from "node:path";
import type { BackendLaunchpadOptions, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { CodexSpeed } from "@pwragent/shared/codex-speed";
import type { CodexThreadEnvironmentRuntime } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ListThreadTodoDispatchEnvironmentsRequest,
  ListThreadTodoDispatchEnvironmentsResponse,
  ThreadTodo,
  ThreadTodoProject,
} from "@pwragent/shared/contracts/thread-todos";
import { CODEX_SPEED_LABELS, codexSpeedSettings, selectedCodexSpeed } from "@pwragent/shared/codex-speed";
import { threadTodoActionProject, threadTodoStartActionForRun } from "@pwragent/shared/contracts/thread-todos";
import { THREAD_ENVIRONMENT_NONE } from "@pwragent/shared/contracts/agent";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import {
  listCodexEnvironmentOptions,
  resolveCodexEnvironmentSelector,
} from "../app-server/codex-environment-config.js";
import {
  findExactThreadTodoDirectory,
  findPeerThreadTodoProject,
  threadTodoProjectIdentity,
  type ThreadTodoProjectCandidate,
} from "./thread-todo-projects.js";
import { ThreadTodoError } from "./thread-todo-service.js";

type SpeedSettings = { serviceTier?: string; fastMode?: boolean };

/**
 * The speed a handoff card's local start runs at.
 *
 * Allow Fast mode off in Settings refuses a Fast or Ultrafast pick, and
 * turns an inherited one into Standard. A pick the chosen model's catalog
 * entry says it lacks is refused too; a catalog that says nothing refutes
 * nothing, and the registry still applies its own limits. With no pick, a
 * same-provider start inherits the raising thread's speed.
 */
export function resolveThreadTodoStartSpeed(params: {
  destination?: Pick<BackendSummary, "kind" | "codexFastAllowed">;
  catalog?: Pick<BackendLaunchpadOptions, "models">;
  model?: string;
  requested?: CodexSpeed;
  inherited?: SpeedSettings;
}): SpeedSettings {
  const { requested } = params;
  const inherited = params.inherited ? pickSpeed(params.inherited) : {};
  const codex = params.destination ? params.destination.kind === "codex" : true;
  const fastAllowed = params.destination?.codexFastAllowed !== false;
  if (requested && requested !== "standard") {
    if (!codex) {
      throw new ThreadTodoError("invalid_arguments", `${CODEX_SPEED_LABELS[requested]} speed is available only for Codex threads.`);
    }
    if (!fastAllowed) {
      throw new ThreadTodoError("invalid_arguments", "Fast mode is turned off in Settings → Models on this PwrAgent.");
    }
    const model = findModelOption(params.catalog?.models ?? [], params.model);
    const lacks = requested === "fast"
      ? model?.supportsFast === false
      : model !== undefined && !(model.serviceTiers ?? []).includes("ultrafast");
    if (lacks) {
      throw new ThreadTodoError("invalid_arguments", `${model?.label ?? params.model} has no ${CODEX_SPEED_LABELS[requested]} speed.`);
    }
  }
  if (requested) {
    const settings = codexSpeedSettings(requested);
    return {
      fastMode: settings.fastMode,
      ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
    };
  }
  if (codex && !fastAllowed && selectedCodexSpeed(inherited) !== "standard") return { fastMode: false };
  return inherited;
}

function pickSpeed(settings: SpeedSettings): SpeedSettings {
  return {
    ...(settings.serviceTier !== undefined ? { serviceTier: settings.serviceTier } : {}),
    ...(settings.fastMode !== undefined ? { fastMode: settings.fastMode } : {}),
  };
}

/**
 * A removed worktree cannot supply environments or seed a new workspace.
 * Use its linked project checkout when it still exists. An existing
 * worktree keeps its own catalog, even when that catalog is empty.
 */
export async function resolveThreadTodoStartCwd(params: {
  cwd?: string;
  project?: ThreadTodoProject;
}): Promise<string | undefined> {
  const cwd = params.cwd;
  const projectPath = params.project?.path;
  if (!projectPath || (cwd && path.resolve(cwd) === path.resolve(projectPath))) return cwd;
  const isDirectory = async (directory: string): Promise<boolean> => {
    try {
      return (await stat(directory)).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  };
  if (cwd && await isDirectory(cwd)) return cwd;
  return await isDirectory(projectPath) ? projectPath : cwd;
}

/**
 * The environment a handoff card's local start runs with, resolved in the
 * checkout the start uses. Absent and `none` start without one. The raising
 * thread's own environment is reused as it is; any other runs its setup in
 * the new thread's workspace.
 */
export async function resolveThreadTodoStartEnvironment(params: {
  requested?: string;
  cwd?: string;
  /** The raising thread's environment, when the start is in its project. */
  source?: CodexThreadEnvironmentRuntime;
  listOptions?: typeof listCodexEnvironmentOptions;
}): Promise<{ runtime: CodexThreadEnvironmentRuntime; rerunSetup: boolean } | undefined> {
  const requested = params.requested?.trim();
  if (!requested || requested.toLowerCase() === THREAD_ENVIRONMENT_NONE) return undefined;
  const cwd = params.cwd?.trim();
  if (!cwd) {
    throw new ThreadTodoError("invalid_arguments", "This to-do has no project directory to run an environment in.");
  }
  const options = await (params.listOptions ?? listCodexEnvironmentOptions)(cwd);
  const resolution = resolveCodexEnvironmentSelector(requested, options, path.basename(cwd));
  if (resolution.kind === "missing") {
    throw new ThreadTodoError("invalid_arguments", resolution.message);
  }
  const environment = resolution.environment;
  if (params.source?.environmentId === environment.id) {
    return { runtime: params.source, rerunSetup: false };
  }
  return {
    runtime: { environmentId: environment.id, environmentName: environment.name, executionTarget: "local" },
    rerunSetup: true,
  };
}

type EnvironmentPlace = {
  cwd?: string;
  project?: { key: string; label: string };
  threadEnvironmentId?: () => Promise<string | undefined>;
};

type EnvironmentDefaults = {
  readThreadEnvironmentId: (thread: { backend: ThreadTodo["backend"]; threadId: string }) => Promise<string | undefined>;
  readProjectPresetId: (directoryKey: string) => Promise<string | undefined>;
  listOptions?: typeof listCodexEnvironmentOptions;
};

async function describeEnvironments(
  params: EnvironmentPlace,
  deps: EnvironmentDefaults,
): Promise<ListThreadTodoDispatchEnvironmentsResponse> {
  const options = params.cwd ? await (deps.listOptions ?? listCodexEnvironmentOptions)(params.cwd) : [];
  const environments = options.map((option) => ({ id: option.id, name: option.name }));
  const base = { projectFound: true, ...(params.project ? { projectLabel: params.project.label } : {}), environments };
  if (environments.length === 0) return { ...base, defaultSource: "none" };
  const offered = (id: string | undefined) => id !== undefined && environments.some((entry) => entry.id === id);
  const threadId = await params.threadEnvironmentId?.().catch(() => undefined);
  if (offered(threadId)) return { ...base, defaultEnvironmentId: threadId, defaultSource: "thread" };
  const presetId = params.project ? await deps.readProjectPresetId(params.project.key).catch(() => undefined) : undefined;
  if (offered(presetId)) return { ...base, defaultEnvironmentId: presetId, defaultSource: "project" };
  return { ...base, defaultSource: "none" };
}

/**
 * The environments a handoff card this thread raises in its own project
 * would offer, without a card.
 */
export async function listThreadEnvironments(
  thread: { backend: ThreadTodo["backend"]; threadId: string },
  placement: { cwd?: string; sourceProject?: ThreadTodoProject },
  deps: EnvironmentDefaults,
): Promise<ListThreadTodoDispatchEnvironmentsResponse> {
  const project = placement.sourceProject;
  return await describeEnvironments({
    cwd: await resolveThreadTodoStartCwd({ cwd: placement.cwd, project }),
    ...(project ? { project } : {}),
    threadEnvironmentId: () => deps.readThreadEnvironmentId(thread),
  }, deps);
}

/**
 * The environments a handoff card can start with on this machine, and the
 * one it starts with unless the operator picks.
 *
 * Asked by card id, this machine owns the card: the environments are the
 * ones in the checkout the start uses, and the default is the raising
 * thread's environment when the card stays in its project, else the
 * project's preset. Asked by project, this machine is another start target:
 * it finds its own copy of the project, as Start thread on a peer does, and
 * the default is that copy's preset.
 */
export async function listThreadTodoDispatchEnvironments(
  request: Pick<ListThreadTodoDispatchEnvironmentsRequest, "id" | "project" | "projectKey" | "repositoryOnly">,
  deps: {
    getTodo: (id: string) => ThreadTodo;
    listProjects: (key?: string) => Promise<ThreadTodoProjectCandidate[]>;
  } & EnvironmentDefaults,
): Promise<ListThreadTodoDispatchEnvironmentsResponse> {
  const describe = (params: EnvironmentPlace) => describeEnvironments(params, deps);
  const missing: ListThreadTodoDispatchEnvironmentsResponse = { projectFound: false, environments: [], defaultSource: "none" };
  const describeExact = async (key: string | undefined): Promise<ListThreadTodoDispatchEnvironmentsResponse> => {
    const project = key ? findExactThreadTodoDirectory(await deps.listProjects(key), key) : undefined;
    return project
      ? await describe({ cwd: project.path, project })
      : missing;
  };
  if (typeof request.id === "string") {
    const todo = deps.getTodo(request.id);
    if (!threadTodoStartActionForRun(todo.action, { startNewThread: true })) {
      throw new ThreadTodoError("invalid_arguments", "Only a handoff card has environments to choose.");
    }
    const project = threadTodoActionProject(todo);
    if (todo.action?.type === "start_thread" && todo.action.directorDestination) {
      return await describeExact(todo.action.directorDestination.isLocal ? project?.key : undefined);
    }
    if (request.repositoryOnly === true) {
      // Only the repository, which lets another machine find its copy under
      // another name. Environments are read there, not here.
      let candidates: ThreadTodoProjectCandidate[] = [];
      if (project) {
        candidates = await deps.listProjects(project.key).catch(() => []);
        if (!candidates.some((candidate) => candidate.key === project.key)) {
          candidates = await deps.listProjects().catch(() => []);
        }
      }
      const identity = project
        ? threadTodoProjectIdentity(project, candidates)
        : undefined;
      return {
        projectFound: project !== undefined,
        ...(project ? { projectLabel: project.label } : {}),
        environments: [],
        defaultSource: "none",
        ...(identity?.repositoryKey ? { repositoryKey: identity.repositoryKey } : {}),
        ...(identity?.repositoryKeys?.length ? { repositoryKeys: [...identity.repositoryKeys] } : {}),
      };
    }
    return await describe({
      cwd: await resolveThreadTodoStartCwd({ cwd: todo.targetProject?.path ?? todo.cwd, project }),
      ...(project ? { project } : {}),
      ...(todo.targetProject ? {} : { threadEnvironmentId: () => deps.readThreadEnvironmentId(todo) }),
    });
  }
  if (typeof request.projectKey === "string") return await describeExact(request.projectKey);
  if (!request.project || typeof request.project.label !== "string" || typeof request.project.path !== "string") {
    throw new ThreadTodoError("invalid_arguments", "Name the card or its project.");
  }
  const candidates = await deps.listProjects();
  // A key is a path, and the same path can hold another repository here, so
  // the key decides only when the request names no repository.
  const named =
    (typeof request.project.repositoryKey === "string" && request.project.repositoryKey.length > 0)
    || (Array.isArray(request.project.repositoryKeys) && request.project.repositoryKeys.length > 0);
  const counterpart = (named ? undefined : candidates.find((candidate) =>
    candidate.kind === "directory"
    && candidate.localAvailability !== "unconfigured"
    && candidate.key === request.project!.key))
    ?? findPeerThreadTodoProject(request.project, candidates);
  if (!counterpart) return missing;
  return await describe({
    ...(counterpart.path ? { cwd: counterpart.path } : {}),
    project: { key: counterpart.key, label: counterpart.label },
  });
}
