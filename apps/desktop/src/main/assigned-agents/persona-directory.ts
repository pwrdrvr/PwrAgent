import path from "node:path";
import { taskKey, taskPhase, type AgentDefinition, type AssignedAgent, type TaskActor, type TaskEdge, type TaskThread } from "@pwragent/shared/assigned-agents";
import { isAppServerBackendKind, parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PersonaDirectory,
  PersonaInstructionSummary,
  PersonaMutation,
  PersonaPromptOption,
  PersonaTaskSummary,
  PersonaToolOption,
  PersonaWorker,
} from "@pwragent/shared/persona-directory";
import type { AssignedDispatchRecord } from "@pwragent/sqlite-storage/assigned-agent-store";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";

/** Tools that modify role definitions or app lifecycle are never grantable to workers. */
export const FORBIDDEN_ROLE_WORKER_TOOLS: ReadonlySet<string> = new Set([
  "assigned_agent_upsert",
  "assigned_agent_delete",
  "manage_pwragent",
]);

/** Curated descriptions for owner tools an operator may explicitly allow on a role. */
export const ROLE_CONFIGURABLE_TOOLS: readonly PersonaToolOption[] = [
  {
    name: "assigned_agent_list",
    label: "List roles",
    description: "List roles in this project and profile.",
    category: "delegation",
  },
  {
    name: "assigned_agent_get",
    label: "Read role details",
    description: "Read a role’s settings and scope.",
    category: "delegation",
  },
  {
    name: "assigned_agent_dispatch",
    label: "Delegate to role",
    description: "Send a task to another role.",
    category: "delegation",
  },
  {
    name: "handoff_task",
    label: "Handoff thread",
    description: "Start a child conversation for follow-up work.",
    category: "delegation",
  },
  {
    name: "task_lineage_get",
    label: "Read task lineage",
    description: "See sub-tasks and their status for a task.",
    category: "delegation",
  },
  {
    name: "search_threads",
    label: "Search threads",
    description: "Find existing conversations by title or content.",
    category: "threads",
  },
  {
    name: "read_thread",
    label: "Read thread",
    description: "Read summaries or messages from existing conversations.",
    category: "threads",
  },
  {
    name: "get_thread_status",
    label: "Read thread status",
    description: "Check whether a conversation is active, idle, or waiting.",
    category: "threads",
  },
  {
    name: "add_todo",
    label: "Create to-do card",
    description: "Add a to-do card for you to review.",
    category: "threads",
  },
  {
    name: "agent_memory",
    label: "Durable Agent memory",
    description: "Read and save notes for this role.",
    category: "memory",
  },
  {
    name: "prompt_template_list",
    label: "List prompt templates",
    description: "See saved prompts.",
    category: "prompts",
  },
  {
    name: "prompt_template_render",
    label: "Render prompt templates",
    description: "Render a saved prompt with values.",
    category: "prompts",
  },
  {
    name: "configure_factory_project_workflow",
    label: "Configure Factory workflow",
    description: "Update a project’s Factory workflow settings. Also requires Full access on the worker.",
    category: "factory",
    requiresFullAccess: true,
  },
];

export function resolveConfigurableRoleTools(registeredToolNames?: ReadonlySet<string>): PersonaToolOption[] {
  if (!registeredToolNames) return [...ROLE_CONFIGURABLE_TOOLS];
  return ROLE_CONFIGURABLE_TOOLS.filter((tool) =>
    !FORBIDDEN_ROLE_WORKER_TOOLS.has(tool.name) && registeredToolNames.has(tool.name),
  );
}

const VALID_ROLE_TOOL_NAME = /^(?!mcp__)[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

function field(value: unknown, limit = 256, optional = false) {
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > limit || value.includes("\0")) {
    throw new Error("Invalid role field");
  }
  return value.trim();
}

export type RoleChangeOptions = {
  availablePromptNames?: ReadonlySet<string>;
  allowedGrantTools?: ReadonlySet<string>;
};

// Never spread renderer data into the role registry. In particular, a duplicate
// cannot inherit a binding, tools, or an unverified instruction template.
export function roleChange(
  input: PersonaMutation,
  roles: AssignedAgent[],
  projects: string[],
  options?: RoleChangeOptions,
): {
  definition: AgentDefinition;
  previous?: AssignedAgent;
  remove?: boolean;
} {
  if (input.action === "create") {
    const d = input.definition;
    const templateId = d.instructionsTemplateId === undefined
      ? undefined
      : field(d.instructionsTemplateId, 128);
    if (templateId !== undefined && !options?.availablePromptNames?.has(templateId)) {
      throw new Error("Invalid role or scope");
    }
    const slug = field(d.slug);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug)
      || roles.some((existing) => existing.slug === slug && (existing.projectKey ?? "") === (d.projectKey ?? ""))
      || !isAppServerBackendKind(d.defaultBackend)
      || (d.mode !== "singleton" && d.mode !== "isolated")
      || (d.scope !== "profile" && d.scope !== "project")
      || (d.scope === "project" ? !d.projectKey || !projects.includes(d.projectKey) : d.projectKey !== undefined)
      || d.toolAllowlist?.length) throw new Error("Invalid role or scope");
    return {
      definition: {
        slug,
        name: field(d.name),
        description: field(d.description, 2048, true),
        mode: d.mode,
        scope: d.scope,
        projectKey: d.projectKey,
        defaultBackend: d.defaultBackend,
        defaultModel: field(d.defaultModel),
        defaultReasoningEffort: field(d.defaultReasoningEffort),
        ...(templateId ? { instructionsTemplateId: templateId } : {}),
        toolAllowlist: [],
      },
    };
  }
  const previous = roles.find(role => role.id === input.id);
  if (!previous || previous.updatedAt !== input.updatedAt) throw new Error("Role changed. Refresh the directory.");
  const definition: AgentDefinition = { ...previous };
  switch (input.action) {
    case "edit":
      definition.name = field(input.name);
      definition.description = field(input.description, 2048, true);
      if (input.instructionsTemplateId !== undefined) {
        if (input.instructionsTemplateId === null || input.instructionsTemplateId === "") {
          delete definition.instructionsTemplateId;
        } else {
          const templateId = field(input.instructionsTemplateId, 128);
          if (!options?.availablePromptNames?.has(templateId)) {
            throw new Error("Unknown instructions template.");
          }
          definition.instructionsTemplateId = templateId;
        }
      }
      break;
    case "pause":
    case "resume":
      definition.paused = input.action === "pause";
      break;
    case "remove":
      return { definition, previous, remove: true };
    case "grant": {
      if (!Array.isArray(input.tools) || input.tools.length === 0 || input.tools.length > 64) {
        throw new Error("Select at least one tool to allow.");
      }
      const allowed = options?.allowedGrantTools;
      if (!allowed) throw new Error("Tool catalog unavailable.");
      const existing = new Set(previous.toolAllowlist ?? []);
      const next = previous.toolAllowlist ? [...previous.toolAllowlist] : [];
      for (const raw of input.tools) {
        if (typeof raw !== "string" || !VALID_ROLE_TOOL_NAME.test(raw)
          || FORBIDDEN_ROLE_WORKER_TOOLS.has(raw) || !allowed.has(raw)) {
          throw new Error("Unsupported tool grant: " + String(raw));
        }
        if (!existing.has(raw)) {
          existing.add(raw);
          next.push(raw);
        }
      }
      definition.toolAllowlist = next;
      break;
    }
    case "revoke":
      if (!input.grant || !previous.toolAllowlist?.includes(input.grant)) throw new Error("Unknown grant");
      definition.toolAllowlist = previous.toolAllowlist.filter(tool => tool !== input.grant);
      break;
    default:
      throw new Error("Unknown role change");
  }
  return { previous, definition };
}

type DirectoryInput = {
  roles: AssignedAgent[];
  agents: { key: string; name: string }[];
  recent: TaskEdge[];
  automations: (TaskThread & { name: string; status: string })[];
  summary(ref: TaskThread): AppServerThreadSummary | undefined;
};

export function describeWorkers(input: DirectoryInput): Pick<PersonaDirectory, "relationships" | "workers"> {
  const identities = new Map<string, TaskThread>();
  const names = new Map<string, string>();
  const bindings = new Map<string, AssignedAgent>();
  const relationships: PersonaDirectory["relationships"] = [];
  const roles = new Map(input.roles.map(role => [role.id, role]));
  function remember({ backend, threadId }: TaskThread) {
    const key = JSON.stringify([backend, threadId]);
    identities.set(key, { backend, threadId });
    return key;
  }
  for (const agent of input.agents) {
    const ref = parseThreadIdentityKey(agent.key);
    if (ref) names.set(remember(ref), agent.name);
  }
  for (const role of input.roles) {
    if (role.activeSingletonThreadRef) bindings.set(remember(role.activeSingletonThreadRef), role);
  }
  for (const edge of input.recent) {
    const role = edge.roleId && roles.get(edge.roleId);
    if (!role) {
      const { backend, threadId } = edge.child;
      if (edge.workflow && names.has(JSON.stringify([backend, threadId]))) {
        relationships.push({
          worker: { backend, threadId }, kind: "workflow", label: edge.workflow.slug + " · " + edge.workflow.nodeId,
        });
      }
      continue;
    }
    const key = remember(edge.child);
    if (role.mode === "isolated" && !bindings.has(key)) bindings.set(key, role);
    relationships.push({ worker: edge.parent, target: edge.child, kind: "delegates", label: role.name });
    if (edge.workflow) relationships.push({ roleId: role.id, kind: "workflow", label: edge.workflow.slug });
  }
  for (const { backend, threadId, name, status } of input.automations) {
    const worker = { backend, threadId };
    relationships.push({ worker, roleId: bindings.get(remember(worker))?.id, kind: "automation", label: name + " · " + status });
  }
  const workers: PersonaWorker[] = [];
  for (const [key, ref] of identities) {
    const summary = input.summary(ref);
    const agentName = names.get(key);
    const role = bindings.get(key);
    const fullAccess = summary?.executionMode === "full-access";
    const blockedReason = !summary ? "Thread unavailable" : role?.paused ? "Role paused"
      : !agentName ? "No Agent assigned" : !fullAccess ? "Factory requires Full access"
      : undefined;
    const linked = summary?.linkedDirectories;
    const onlyPath = linked?.length === 1 ? linked[0]?.path : undefined;
    const projectKey = summary?.projectKey ?? (onlyPath ? "directory:" + onlyPath : role?.projectKey);
    workers.push({
      ...ref, agentName, name: summary?.title || ref.threadId, status: summary?.threadStatus ?? "unknown",
      roleId: role?.id, projectKey, fullAccess, grants: [], blockedReason,
    });
  }
  return { workers, relationships };
}

/** Build a bounded, linear-time task summary list combining durable operator dispatches and recent task edges. */
export function describeTasks(input: {
  roles: AssignedAgent[];
  dispatches: AssignedDispatchRecord[];
  recent: TaskEdge[];
  excerptForRequest?: (requestId: string) => string | undefined;
  excerptForTurn?: (child: TaskActor) => string | undefined;
  originTitleFor?: (origin: TaskThread) => string | undefined;
}): PersonaTaskSummary[] {
  const roleById = new Map(input.roles.map(role => [role.id, role]));
  const childrenByParentTurn = new Map<string, PersonaTaskSummary[]>();
  const childrenByParentThread = new Map<string, PersonaTaskSummary[]>();

  const toEdgeTask = (edge: TaskEdge): PersonaTaskSummary => {
    const role = edge.roleId ? roleById.get(edge.roleId) : undefined;
    return {
      id: taskKey(edge.child),
      roleId: edge.roleId,
      roleSlug: edge.roleSlug ?? role?.slug,
      roleName: edge.roleName ?? role?.name,
      agentMode: edge.agentMode ?? role?.mode,
      projectKey: role?.projectKey,
      title: edge.title,
      status: edge.status,
      phase: taskPhase(edge.status),
      startedAt: edge.startedAt,
      finishedAt: edge.finishedAt,
      parent: edge.parent,
      child: edge.child,
      startedByLabel: edge.startedByLabel,
      resultExcerpt: input.excerptForTurn?.(edge.child),
    };
  };

  for (const edge of input.recent) {
    if (!edge.roleId && !edge.roleSlug) continue;
    const summary = toEdgeTask(edge);
    if (edge.parent.turnId) {
      const pKey = taskKey(edge.parent);
      const list = childrenByParentTurn.get(pKey) ?? [];
      list.push(summary);
      childrenByParentTurn.set(pKey, list);
    } else {
      const pKey = taskKey({ backend: edge.parent.backend, threadId: edge.parent.threadId });
      const list = childrenByParentThread.get(pKey) ?? [];
      list.push(summary);
      childrenByParentThread.set(pKey, list);
    }
  }

  const dispatchByTurn = new Set<string>();
  const attachedChildren = new Set<string>();
  const tasks: PersonaTaskSummary[] = [];

  for (const d of input.dispatches) {
    const role = roleById.get(d.roleId);
    const childKey = d.worker?.turnId ? taskKey(d.worker) : undefined;
    if (childKey) dispatchByTurn.add(childKey);
    const children = childKey ? childrenByParentTurn.get(childKey) : undefined;
    if (children) {
      for (const child of children) {
        if (child.child) attachedChildren.add(taskKey(child.child));
      }
    }
    tasks.push({
      id: "dispatch:" + d.requestId,
      requestId: d.requestId,
      roleId: d.roleId,
      roleSlug: d.roleSlug,
      roleName: role?.name ?? d.roleName,
      agentMode: role?.mode,
      projectKey: d.projectKey ?? role?.projectKey,
      title: d.title,
      status: d.status,
      phase: d.status === "submitting" ? "live" : d.status === "uncertain" ? "failed" : taskPhase(d.status),
      error: d.error,
      startedAt: d.createdAt,
      finishedAt: d.status === "completed" || d.status === "failed" || d.status === "interrupted" || d.status === "uncertain"
        ? d.updatedAt : undefined,
      parent: d.origin,
      child: d.worker,
      startedByLabel: d.origin
        ? (input.originTitleFor?.(d.origin)?.trim() || "conversation")
        : "Agents",
      resultExcerpt: input.excerptForRequest?.(d.requestId) ?? (d.worker ? input.excerptForTurn?.(d.worker) : undefined),
      resultDelivered: d.resultDelivered,
      ...(d.deliveryState !== "none" ? { deliveryState: d.deliveryState } : {}),
      ...(d.deliveryError ? { deliveryError: d.deliveryError } : {}),
      ...(children?.length ? { children } : {}),
    });
  }

  for (const edge of input.recent) {
    if (!edge.roleId && !edge.roleSlug) continue;
    const key = taskKey(edge.child);
    if (dispatchByTurn.has(key) || attachedChildren.has(key)) continue;
    const summary = toEdgeTask(edge);
    const childKey = edge.child.turnId ? key : undefined;
    const children = childKey ? childrenByParentTurn.get(childKey) : undefined;
    if (children?.length) summary.children = children;
    tasks.push(summary);
  }

  tasks.sort((a, b) => b.startedAt - a.startedAt);
  return tasks;
}

const PROJECT_CONTEXT_TOKEN_RE = /\{\{\s*(?:project|repo|git)\b/;

/**
 * Resolve each role's instructions preview, distinguishing template source from
 * rendered output (as dispatched to the worker) and surfacing render errors or
 * turned-off overrides before dispatch.
 */
export async function resolveRoleInstructions(
  root: string,
  roles: AssignedAgent[],
  globalPromptMap: ReadonlyMap<string, PersonaPromptOption>,
): Promise<Record<string, PersonaInstructionSummary>> {
  const result: Record<string, PersonaInstructionSummary> = {};
  const projectServices = new Map<string, PromptTemplateService>();
  const globalService = new PromptTemplateService(root);

  for (const role of roles) {
    if (!role.instructionsTemplateId) continue;
    const templateId = role.instructionsTemplateId;
    const isProjectScoped = role.scope === "project" && Boolean(role.projectKey);
    let service = globalService;
    if (isProjectScoped && role.projectKey) {
      const projectPath = role.projectKey.replace(/^directory:/, "");
      let scoped = projectServices.get(projectPath);
      if (!scoped) {
        scoped = new PromptTemplateService(root, {
          projectPath,
          repo: { name: path.basename(projectPath), path: projectPath },
        });
        projectServices.set(projectPath, scoped);
      }
      service = scoped;
    }

    let rawBody: string | undefined;
    let version: string | undefined;
    let scope: string | undefined;
    try {
      const resolved = await service.get(templateId);
      rawBody = resolved.body;
      version = resolved.version;
      scope = resolved.scope;
    } catch {
      const globalHit = globalPromptMap.get(templateId);
      if (globalHit) {
        rawBody = globalHit.body;
        version = globalHit.version;
        scope = globalHit.scope;
      } else {
        result[role.id] = { templateId, missing: true };
        continue;
      }
    }

    const dependsOnProject = !isProjectScoped && PROJECT_CONTEXT_TOKEN_RE.test(rawBody);
    try {
      const preview = dependsOnProject
        ? await service.preview(templateId, {
            context: {
              projectPath: "/project",
              repo: { name: "project", path: "/project" },
              git: { branch: "main", base: "main", diff_stat: "0 files, +0 -0" },
            },
          })
        : await service.preview(templateId);
      const skipped = preview.receipt.skipped ? true : undefined;
      const renderError = !skipped && preview.errors.length > 0 ? preview.errors.join("\n") : undefined;
      const rendered = !skipped && !renderError && !dependsOnProject ? preview.text : undefined;
      const renderedDiffers = rendered !== undefined && rendered !== rawBody;
      result[role.id] = {
        templateId,
        body: rawBody,
        ...(rendered !== undefined ? { rendered } : {}),
        ...(renderedDiffers ? { renderedDiffers: true } : {}),
        ...(dependsOnProject ? { dependsOnProject: true } : {}),
        ...(renderError ? { renderError } : {}),
        ...(skipped ? { skipped: true } : {}),
        version,
        scope,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result[role.id] = {
        templateId,
        body: rawBody,
        ...(dependsOnProject ? { dependsOnProject: true } : {}),
        renderError: message,
        version,
        scope,
      };
    }
  }
  return result;
}
