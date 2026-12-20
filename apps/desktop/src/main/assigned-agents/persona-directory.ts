import type { AgentDefinition, AssignedAgent, TaskEdge, TaskThread } from "@pwragent/shared/assigned-agents";
import { isAppServerBackendKind, parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { PersonaDirectory, PersonaMutation, PersonaWorker } from "@pwragent/shared/persona-directory";

function field(value: unknown, limit = 256, optional = false) {
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > limit || value.includes("\0")) {
    throw new Error("Invalid role field");
  }
  return value.trim();
}

// Never spread renderer data into the role registry. In particular, a duplicate
// cannot inherit a binding, tools, or an instruction template.
export function roleChange(input: PersonaMutation, roles: AssignedAgent[], projects: string[]): {
  definition: AgentDefinition;
  previous?: AssignedAgent;
  remove?: boolean;
} {
  if (input.action === "create") {
    const d = input.definition;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(field(d.slug))
      || !isAppServerBackendKind(d.defaultBackend)
      || (d.mode !== "singleton" && d.mode !== "isolated")
      || (d.scope !== "profile" && d.scope !== "project")
      || (d.scope === "project" ? !d.projectKey || !projects.includes(d.projectKey) : d.projectKey !== undefined)
      || d.toolAllowlist?.length || d.instructionsTemplateId) throw new Error("Invalid role or scope");
    return { definition: {
      slug: d.slug.trim(), name: field(d.name), description: field(d.description, 2048, true),
      mode: d.mode, scope: d.scope, projectKey: d.projectKey, defaultBackend: d.defaultBackend,
      defaultModel: field(d.defaultModel), defaultReasoningEffort: field(d.defaultReasoningEffort), toolAllowlist: [],
    } };
  }
  const previous = roles.find(role => role.id === input.id);
  if (!previous || previous.updatedAt !== input.updatedAt) throw new Error("Role changed. Refresh the directory.");
  const definition: AgentDefinition = { ...previous };
  switch (input.action) {
    case "edit":
      definition.name = field(input.name);
      definition.description = field(input.description, 2048, true);
      break;
    case "pause":
    case "resume":
      definition.paused = input.action === "pause";
      break;
    case "remove":
      return { definition, previous, remove: true };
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
