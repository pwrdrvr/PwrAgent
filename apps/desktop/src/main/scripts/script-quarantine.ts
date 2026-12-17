import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scriptRevision } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest } from "@pwragent/shared/scripts";
import { resolveActiveProfilePath } from "../profile";

// If the disk fails mid-incident, never admit another run in this owner.
// A partial marker is also a block. No reader relies on parsing its body.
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
      try {
        mkdirSync(active, { mode: 0o700, recursive: true });
        writeFileSync(path.join(active, runId + ".json"), JSON.stringify(incident) + "\n",
          { mode: 0o600, flag: "wx", flush: true });
      } catch {
        failedWrites.add(active);
        throw new Error("Cannot persist script quarantine");
      }
    },
  };
}
