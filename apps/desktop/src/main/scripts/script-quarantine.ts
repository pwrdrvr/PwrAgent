import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scriptRevision } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest } from "@pwragent/shared/scripts";
import { resolveActiveProfilePath } from "../profile";

// If no marker could be created, keep this owner blocked. A partial marker
// itself blocks admission until the operator archives its original bytes.
const failedWrites = new Set<string>();

export function scriptQuarantine(manifest: ScriptManifest, runId: string) {
  const revision = scriptRevision(manifest);
  const active = path.join(resolveActiveProfilePath("state"), "script-quarantine", revision, "active");
  const { slug, version, sourceHash } = manifest;
  return {
    blocked() {
      if (failedWrites.has(active)) return true;
      try {
        return readdirSync(active).length !== 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw new Error("Cannot check script quarantine", { cause: error });
      }
    },
    block(violation: "INVALID_FRAME" | "UNKNOWN_OPERATION" | "VALIDATION_LIMIT") {
      const incident = { revision, slug, version, sourceHash, runId, violation, at: new Date().toISOString() };
      const marker = path.join(active, runId + ".json");
      try {
        mkdirSync(active, { mode: 0o700, recursive: true });
        writeFileSync(marker, JSON.stringify(incident) + "\n",
          { mode: 0o600, flag: "wx", flush: true });
      } catch {
        if (!existsSync(marker)) failedWrites.add(active);
        throw new Error("Cannot persist script quarantine");
      }
    },
  };
}
