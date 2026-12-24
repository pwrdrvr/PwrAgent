import { decimal } from "./pwf3-history-entry";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53, union, type Schema } from "./pwf3-schema";

const id = text(1024, 1);
const label = text(4096);
const body = text(32768);
export const load = row({
  loadAvg1: decimal, loadAvg5: decimal, loadAvg15: decimal, cpuCount: opt(u32), availableMemoryBytes: u53,
  totalMemoryBytes: opt(u53), diskFreeBytes: opt(u53), sampledAt: u53,
});
export const capture = row({
  connectionId: lit("pwrsnap"), displayName: lit("PwrSnap"), availability: one("not_installed", "installed", "running"),
  configured: bool, detail: opt(body),
});
const channel = one("telegram", "discord", "slack", "mattermost", "feishu", "googlechat", "msteams", "matrix", "irc",
  "imessage", "signal", "whatsapp", "line", "zalo", "nextcloud-talk", "synology-chat", "twitch", "nostr", "qqbot",
  "bluebubbles", "tlon", "voice-call", "custom");
const reason = {
  key: id, message: opt(body), startedAt: u53, scope: opt(row({
    platform: channel, id, kind: one("global", "dm", "group", "channel", "thread", "topic", "route", "workspace", "server", "custom"),
    label: opt(label), parentId: opt(id), bucketId: opt(id), budget: opt(row({
      limit: u53, intervalMs: u53, reserved: opt(u53), minSpacingMs: opt(u53), countStreamPartials: opt(bool),
    })),
  })),
};
export const platforms = array(row({
  platform: channel, health: one("enabled", "degraded", "suspended", "errored", "unknown"), changedAt: u53,
  startupFailure: opt(bool), account: opt(label), detail: opt(body), reason: opt(body), lastActivityAt: opt(u53),
  degradationReasons: opt(array(union(
    row({ kind: lit("rate-limited"), ...reason, retryAfterMs: opt(u53), expiresAt: u53 }),
    row({ kind: lit("reconnecting"), ...reason, attemptCount: opt(u32), lastFailureReason: opt(body) }),
    row({ kind: lit("missing-permission"), ...reason, bindingId: opt(id), permission: opt(label) }),
    row({ kind: lit("warning"), ...reason, expiresAt: opt(u53) }),
  ), 256)),
}), 200);

function setting<T>(value: Schema<T>) {
  return row({ value, source: one("default", "config", "env"), overriddenByEnv: opt(bool), error: opt(body) });
}
const app = row({
  id, name: label, kind: one("editor", "terminal"), source: one("application", "path"), appPath: opt(label),
  executablePath: opt(label), iconDataUrl: opt(text(131072)), canOpenWorkspace: bool,
});
const forgeSource = one("env", "config", "path", "homebrew", "macports", "user", "windows");
const gitSource = one("bundled", "managed", "env", "config", "path", "homebrew", "xcode", "user");
const candidate = {
  command: label, executable: bool, selected: bool, version: opt(label), versionFailureReason: opt(body), failureReason: opt(body),
};
const forge = {
  enabled: setting(bool), path: setting(label), hostSelection: opt(setting(one("all", "selected"))), allowedHosts: opt(setting(array(id, 256))),
  discovery: row({ selectedCommand: opt(label), selectedSource: opt(forgeSource),
    candidates: array(row({ ...candidate, source: forgeSource }), 256), error: opt(body) }),
};
const blocked = row({ version: id, reason: body });
const managed = row({
  supported: bool, bundledVersion: label, track: one("latest", "prerelease"),
  tracks: row({ latestTag: opt(label), prereleaseTag: opt(label), latestBlocked: opt(blocked), prereleaseBlocked: opt(blocked) }),
  selected: opt(id), previous: opt(union(row({ kind: lit("bundled") }), row({ kind: lit("managed"), generation: id }),
    row({ kind: lit("path"), path: label }))),
  releases: array(row({ generation: id, version: id, tag: id, executable: label, lfsVersion: opt(label), installedAt: u53,
    failure: opt(body) }), 256),
  check: opt(row({ checkedAt: u53, available: opt(row({ tag: id, version: id, generation: id, archiveBytes: opt(u53) })),
    error: opt(body) })), installing: opt(id),
});
export const applications = row({
  editors: array(app, 256), terminals: array(app, 256), preferredEditorId: setting(label), preferredTerminalId: setting(label),
  gh: row(forge), glab: opt(row({ ...forge, host: setting(label) })),
  git: row({ path: setting(label), managed: opt(managed), discovery: row({
    selectedCommand: opt(label), selectedSource: opt(gitSource), installedLfs: opt(bool), error: opt(body),
    candidates: array(row({ ...candidate, source: gitSource, generation: opt(id), lfsVersion: opt(label) }), 256),
  }) }),
});
