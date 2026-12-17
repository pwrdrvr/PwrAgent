import { scriptRevision, type ScriptRegistry, type ScriptStorePort } from "@pwragent/owner-core/script-registry";
import type { ScriptAccess } from "@pwragent/owner-core/script-selection";
import type { ScriptData, ScriptManifest } from "@pwragent/shared/scripts";
import type { ScriptOperation } from "../agent-tools/pwragent-script-agent-tools";

type ManagementOperation = Exclude<ScriptOperation, "script_run" | "script_runs" | "script_test">;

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

// Bind the receipt to the verified publication, before a scheduler applies
// its shorter deadline. Keep the runner and its single finish transaction.
export function scriptRunStore(store: ScriptStorePort, manifest: ScriptManifest, revision: string):
  Pick<ScriptStorePort, "read" | "finish"> {
  return {
    read: (scope, key) => store.read(scope, key),
    finish(scope, record, changes) {
      store.finish(scope, { ...record, revision, sourceHash: manifest.sourceHash }, changes);
    },
  };
}
