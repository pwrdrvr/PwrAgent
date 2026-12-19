import { scriptScope } from "@pwragent/owner-core/script-runtime";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AutomationAgentAssignment } from "@pwragent/shared/contracts/automations";
import { scriptRevision, type ScriptRegistry, type ScriptStorePort, type ScriptCursorMerge, type SelectedScript } from "@pwragent/owner-core/script-registry";
import type { ScriptAccess } from "@pwragent/owner-core/script-selection";
import type { ScriptData, ScriptManifest } from "@pwragent/shared/scripts";
import type { ScriptOperation } from "../agent-tools/pwragent-script-agent-tools";

type ManagementOperation = Exclude<ScriptOperation, "script_run" | "script_runs" | "script_test" | "script_action_list" | "script_action_call">;

export function manageScript(
  registry: ScriptRegistry, operation: ManagementOperation, args: ScriptData, root: string | undefined, access: ScriptAccess,
) {
  function published(manifest: ScriptManifest) {
    if (!manifest.publication) throw new Error("Missing publication metadata");
    return { ...manifest, scope: manifest.publication.scope, revision: scriptRevision(manifest) };
  }
  switch (operation) {
    case "script_list": return registry.list(root, args, access);
    case "script_get": return registry.get(args.slug, root, args, access);
    case "script_history": return registry.history(args, access);
    case "script_copy": return published(registry.copy(args, root, access));
    case "script_restore": return published(registry.restore(args, root, access));
    case "script_upsert": return published(registry.upsert(args, root, access));
    case "script_delete":
      registry.delete(args.slug, args, access, root);
      return { deleted: true };
  }
}

// Before scoped publications, built-ins took priority over workspace files.
// Otherwise an old project key belongs to the workspace unless the profile
// also had a flat-file definition. Never guess at overlapping legacy state.
export function repositoryProject(registry: ScriptRegistry, project: string, slug: string): string {
  const isolated = JSON.stringify(["repository", project]);
  if (registry.hasBuiltin(slug)) return isolated;
  if (!registry.store.hasLegacyProfile(slug)) return project;
  // Once isolated, later profile runs cannot make this workspace ambiguous.
  if (registry.store.hasState(scriptScope(isolated, slug))) return isolated;
  if (registry.store.hasState(scriptScope(project, slug))) {
    throw new Error("Ambiguous legacy script state. Reconcile the cursor before using a new repository slug");
  }
  return isolated;
}

export function cursorProject(
  registry: ScriptRegistry, project: string, actor: AutomationAgentAssignment,
  { scope, manifest }: Pick<SelectedScript, "scope" | "manifest">,
): string {
  const { slug, capabilities } = manifest;
  const author = buildThreadIdentityKey(actor.backend, actor.threadId);
  // CI verdicts are private to the Agent that obtained the evidence.
  if (scope === "builtin" && slug === "pr-ci-classify") return JSON.stringify(["ci", project, author]);
  if (scope === "agent") return JSON.stringify(["agent", project, author]);
  if (scope === "repository") return repositoryProject(registry, project, slug);
  if (scope === "profile" && !registry.store.hasLegacyProfile(slug)) {
    // Copies and restores keep their declared tools. list_todos reads the
    // calling thread's cards even when Agents share a project and a script.
    return capabilities.tools?.includes("list_todos")
      ? JSON.stringify(["profile", project, author]) : JSON.stringify(["profile", project]);
  }
  return slug === "stale-todo-sweeper" ? JSON.stringify([project, actor.backend, actor.threadId]) : project;
}

// Bind the receipt to the verified publication, before a scheduler applies
// its shorter deadline. Keep the runner and its single finish transaction.
export function scriptRunStore(
  store: ScriptStorePort, manifest: ScriptManifest, revision: string, merge?: ScriptCursorMerge, recovering = false,
  session?: Pick<ScriptStorePort, "read" | "finish">,
): Pick<ScriptStorePort, "read" | "finish"> {
  const target = session ?? store;
  return {
    read: (scope, key) => target.read(scope, key),
    finish(scope, record, changes) {
      // A crash can follow history insertion but precede the graph checkpoint.
      // Reconstruct only a missing receipt. History reads are capped at 100.
      if (recovering && store.runs(scope).some(item => item.runId === record.runId)) return;
      target.finish(scope, { ...record, revision, sourceHash: manifest.sourceHash }, changes, merge);
    },
  };
}
