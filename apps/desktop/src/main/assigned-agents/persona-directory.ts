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
import { EMBEDDINGS_EMBED_TOOL } from "@pwragent/shared/embeddings";
import { toSavedPromptName } from "@pwragent/shared/saved-prompts";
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
    name: "knowledge_recall",
    label: "Read shared knowledge",
    description: "Search notes shared with this project and role. Requires Full Access.",
    category: "memory",
    requiresFullAccess: true,
  },
  {
    name: EMBEDDINGS_EMBED_TOOL,
    label: "Use embeddings",
    description: "Enable local semantic recall with Read shared knowledge. Also allows direct embedding calls. With Full Access and hosted access enabled, direct calls can send text to OpenAI and incur charges.",
    category: "memory",
  },
  {
    name: "knowledge_note",
    label: "Manage shared knowledge",
    description: "Publish or delete shared project and role notes. Requires Full Access.",
    category: "memory",
    requiresFullAccess: true,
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
    name: "read_factory_project_setup",
    label: "Read Factory setup",
    description: "Inspect project settings, available models and approval holds.",
    category: "factory",
  },
  {
    name: "setup_discover",
    label: "Preview a setup proposal",
    description: "See which project settings the operator could review.",
    category: "factory",
  },
  {
    name: "setup_request",
    label: "Propose project setup",
    description: "Request operator review without approving or applying settings.",
    category: "factory",
  },
  {
    name: "setup_status",
    label: "Read proposal results",
    description: "Read the outcome of this thread’s setup proposal.",
    category: "factory",
  },
  {
    name: "dreaming_preview",
    label: "Preview Dreaming",
    description: "Inspect recurring work and suggested repairs. Project roles can preview only their own project. Requires Full access.",
    category: "factory",
    requiresFullAccess: true,
  },
  {
    name: "read_factory_portfolio",
    label: "Read Factory groups",
    description: "Preview project dependencies and read coordinated work.",
    category: "factory",
  },
  {
    name: "manage_factory_portfolio",
    label: "Coordinate Factory projects",
    description: "Manage local groups and queue ready work. Requires Configure Factory workflow and Full access.",
    category: "factory",
    requiresFullAccess: true,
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

export function uniqueManagedPromptName(baseName: string, usedNames: ReadonlySet<string>): string {
  const base = toSavedPromptName(baseName) || "role-instructions";
  if (!usedNames.has(base)) return base;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${base.slice(0, 60)}-${i}`;
    if (!usedNames.has(candidate)) return candidate;
  }
  return `${base.slice(0, 52)}-${Date.now().toString(36)}`;
}

/**
 * Validate a role mutation before creating or updating prompt templates on disk,
 * and fork a new managed prompt if an inline edit would overwrite a template shared
 * by another role.
 */
export async function preparePersonaMutationWithPrompts(params: {
  input: PersonaMutation;
  roles: AssignedAgent[];
  projects: string[];
  allowedGrantTools: ReadonlySet<string>;
  promptService: Pick<PromptTemplateService, "catalog" | "upsert">;
  isRoleWritable?: (roleId: string) => boolean;
}): Promise<{
  definition: AgentDefinition;
  previous?: AssignedAgent;
  remove?: boolean;
}> {
  const { input, roles, projects, allowedGrantTools, promptService, isRoleWritable } = params;
  const initialCatalog = await promptService.catalog();
  const promptNames = new Set(initialCatalog.prompts.map((item) => item.name));
  let effectiveInput: PersonaMutation = input;

  if (input.action === "create" && typeof input.instructions === "string") {
    const text = input.instructions.trim();
    if (text) {
      // Validate all role fields BEFORE writing a prompt template to disk so rejected creates leave zero orphans.
      roleChange(
        { action: "create", definition: { ...input.definition, instructionsTemplateId: undefined } },
        roles,
        projects,
        { availablePromptNames: promptNames, allowedGrantTools },
      );
      const usedByRoles = new Set(
        roles.map((role) => role.instructionsTemplateId).filter((id): id is string => Boolean(id)),
      );
      const promptName = uniqueManagedPromptName(
        `${input.definition.name.trim() || input.definition.slug} instructions`,
        new Set([...promptNames, ...usedByRoles]),
      );
      const saved = await promptService.upsert({
        name: promptName,
        body: text,
        description: `${input.definition.name.trim() || input.definition.slug} instructions`,
        reason: "Create role instructions",
      });
      promptNames.add(saved.name);
      effectiveInput = {
        ...input,
        definition: { ...input.definition, instructionsTemplateId: saved.name },
      };
    }
  } else if (input.action === "edit" && typeof input.instructions === "string") {
    const previous = roles.find((role) => role.id === input.id);
    if (!previous || previous.updatedAt !== input.updatedAt) {
      throw new Error("Role changed. Refresh the directory.");
    }
    if (isRoleWritable && !isRoleWritable(previous.id)) {
      throw new Error("Assigned agent has pending work");
    }
    // Validate editable fields BEFORE mutating any prompt template on disk.
    roleChange(
      { action: "edit", id: input.id, updatedAt: input.updatedAt, name: input.name, description: input.description },
      roles,
      projects,
      { availablePromptNames: promptNames, allowedGrantTools },
    );
    const text = input.instructions.trim();
    if (text) {
      const displayName = (input.name ?? previous.name).trim() || previous.slug;
      const requestedTarget = typeof input.instructionsTemplateId === "string" && input.instructionsTemplateId.trim()
        ? input.instructionsTemplateId.trim()
        : undefined;
      const existingPersonal = previous.instructionsTemplateId
        ? initialCatalog.prompts.find((item) =>
            item.name === previous.instructionsTemplateId && item.source === "personal",
          )
        : undefined;
      const sharedWithOtherRole = Boolean(
        existingPersonal && roles.some((other) => other.id !== previous.id && other.instructionsTemplateId === existingPersonal.name),
      );
      const usedByRoles = new Set(
        roles.map((role) => role.instructionsTemplateId).filter((id): id is string => Boolean(id)),
      );
      const targetName = requestedTarget
        ?? (!sharedWithOtherRole ? existingPersonal?.name : undefined)
        ?? uniqueManagedPromptName(`${displayName} instructions`, new Set([...promptNames, ...usedByRoles]));
      const saved = await promptService.upsert({
        name: targetName,
        body: text,
        description: `${displayName} instructions`,
        reason: "Update role instructions",
      });
      promptNames.add(saved.name);
      effectiveInput = {
        ...input,
        instructionsTemplateId: saved.name,
      };
    } else if (input.instructionsTemplateId === undefined) {
      effectiveInput = {
        ...input,
        instructionsTemplateId: null,
      };
    }
  }

  return roleChange(effectiveInput, roles, projects, {
    availablePromptNames: promptNames,
    allowedGrantTools,
  });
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
  const edgeSummaries: Array<{ key: string; edge: TaskEdge; summary: PersonaTaskSummary }> = [];

  for (const edge of input.recent) {
    if (!edge.roleId && !edge.roleSlug) continue;
    const role = edge.roleId ? roleById.get(edge.roleId) : undefined;
    const key = taskKey(edge.child);
    const summary: PersonaTaskSummary = {
      id: key,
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
    edgeSummaries.push({ key, edge, summary });
    if (edge.parent.turnId) {
      const pKey = taskKey(edge.parent);
      const list = childrenByParentTurn.get(pKey) ?? [];
      list.push(summary);
      childrenByParentTurn.set(pKey, list);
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

  for (const { key, edge, summary } of edgeSummaries) {
    if (dispatchByTurn.has(key) || attachedChildren.has(key)) continue;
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
 * turned-off overrides before dispatch. Deduplicates disk reads per (project, template).
 */
export async function resolveRoleInstructions(
  root: string,
  roles: AssignedAgent[],
  globalPromptMap: ReadonlyMap<string, PersonaPromptOption>,
): Promise<Record<string, PersonaInstructionSummary>> {
  const result: Record<string, PersonaInstructionSummary> = {};
  const projectServices = new Map<string, PromptTemplateService>();
  const resolvedCache = new Map<string, PersonaInstructionSummary>();
  const globalService = new PromptTemplateService(root);

  for (const role of roles) {
    if (!role.instructionsTemplateId) continue;
    const templateId = role.instructionsTemplateId;
    const isProjectScoped = role.scope === "project" && Boolean(role.projectKey);
    const cacheKey = `${isProjectScoped ? role.projectKey : ""}\0${templateId}`;
    const cached = resolvedCache.get(cacheKey);
    if (cached) {
      result[role.id] = cached;
      continue;
    }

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
        const missingSummary: PersonaInstructionSummary = { templateId, missing: true };
        resolvedCache.set(cacheKey, missingSummary);
        result[role.id] = missingSummary;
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
      const summary: PersonaInstructionSummary = {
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
      resolvedCache.set(cacheKey, summary);
      result[role.id] = summary;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const summary: PersonaInstructionSummary = {
        templateId,
        body: rawBody,
        ...(dependsOnProject ? { dependsOnProject: true } : {}),
        renderError: message,
        version,
        scope,
      };
      resolvedCache.set(cacheKey, summary);
      result[role.id] = summary;
    }
  }
  return result;
}
