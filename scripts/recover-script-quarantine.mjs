import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

function readIncident(active, revision, runId) {
  const evidence = readFileSync(active);
  let incident;
  try {
    incident = JSON.parse(evidence.toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // An interrupted write may even split a UTF-8 codepoint. Keep the bytes.
    return { revision, runId, partialBase64: evidence.toString("base64") };
  }
  if (incident?.revision !== revision || incident.runId !== runId) throw Error("Mismatched incident");
  return incident;
}

function archiveIncident(destination, audit) {
  const temporary = destination + "." + randomUUID();
  try {
    // Publish a complete, flushed file without replacing an earlier audit.
    writeFileSync(temporary, JSON.stringify(audit) + "\n", { mode: 0o600, flag: "wx", flush: true });
    try {
      linkSync(temporary, destination);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // A prior recovery may have stopped between publication and removal.
      const prior = JSON.parse(readFileSync(destination, "utf8"));
      if (!isDeepStrictEqual(prior.incident, audit.incident) || !prior.operator?.trim()
        || !prior.reason?.trim() || !Number.isFinite(Date.parse(prior.at))) {
        throw Error("Existing audit does not match the active incident");
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Offline maintenance only. Authority is the local operator's write access to
// this profile. No host dispatch, script or MCP path can release a revision.
export function recoverScript(profile, revision, runId, reason) {
  if (!profile || !/^[a-f0-9]{64}$/.test(revision) || !/^[a-f0-9-]{36}$/.test(runId)
    || !reason?.trim() || reason.length > 512 || /[\r\n\0]/.test(reason)) {
    throw Error("Expected profile directory, revision SHA-256, incident run UUID and a short reason");
  }
  const root = path.resolve(profile, "state", "script-quarantine", revision);
  const active = path.join(root, "active", runId + ".json");
  const incident = readIncident(active, revision, runId);
  const history = path.join(root, "recovered");
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const audit = { incident, operator: userInfo().username, at: new Date().toISOString(), reason };
  archiveIncident(path.join(history, runId + ".json"), audit);
  if (!isDeepStrictEqual(incident, readIncident(active, revision, runId))) throw Error("Incident changed during recovery");
  unlinkSync(active);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  recoverScript(...process.argv.slice(2));
}
