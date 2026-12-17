import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Offline maintenance only. Authority is the local operator's write access to
// this profile. No host dispatch, script or MCP path can release a revision.
export function recoverScript(profile, revision, runId, reason) {
  if (!profile || !/^[a-f0-9]{64}$/.test(revision) || !/^[a-f0-9-]{36}$/.test(runId)
    || !reason?.trim() || reason.length > 512 || /[\r\n\0]/.test(reason)) {
    throw Error("Expected profile directory, revision SHA-256, incident run UUID and a short reason");
  }
  const root = path.resolve(profile, "state", "script-quarantine", revision);
  const active = path.join(root, "active", runId + ".json");
  const incident = JSON.parse(readFileSync(active, "utf8"));
  if (incident.revision !== revision || incident.runId !== runId) throw Error("Mismatched incident");
  const history = path.join(root, "recovered");
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const audit = { incident, operator: userInfo().username, at: new Date().toISOString(), reason };
  writeFileSync(path.join(history, runId + ".json"), JSON.stringify(audit) + "\n",
    { mode: 0o600, flag: "wx", flush: true });
  unlinkSync(active);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  recoverScript(...process.argv.slice(2));
}
