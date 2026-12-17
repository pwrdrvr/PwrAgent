import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { scriptRevision } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest } from "@pwragent/shared/scripts";
import { resolveActiveProfilePath } from "../profile";

// If no marker could be created, keep this owner blocked. A partial marker
// itself blocks admission until the operator archives its original bytes.
const failedWrites = new Set<string>();
// At most eight engines share this owner. Use the full marker directory so
// only runs of this revision in this profile are stopped together.
const liveRuns = new Map<string, { active: string; stop: () => void }>();

export function scriptQuarantine(manifest: ScriptManifest, runId: string) {
  const revision = scriptRevision(manifest);
  const active = path.join(resolveActiveProfilePath("state"), "script-quarantine", revision, "active");
  const { slug, version, sourceHash } = manifest;
  return {
    watch(signal: AbortSignal, stop: () => void) {
      liveRuns.set(runId, { active, stop });
      signal.addEventListener("abort", () => liveRuns.delete(runId), { once: true });
    },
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
      } finally {
        // The block must be visible before any abort listener can re-enter.
        for (const [id, run] of liveRuns) {
          if (id !== runId && run.active === active) run.stop();
        }
      }
    },
  };
}
