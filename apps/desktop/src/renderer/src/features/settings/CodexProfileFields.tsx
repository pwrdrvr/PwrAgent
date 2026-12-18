import type {
  DesktopCodexAuthOverlayProfileStatus,
  DesktopSettingsValue,
} from "@pwragent/shared/contracts/settings";
import { ToggleField } from "./SettingsLayout";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { sourceBadge } from "./settings-fields";

/**
 * Shared history across auth profiles: each auth-profile home keeps its own
 * sign-in and links its history folders to the default Codex home.
 */
export function CodexSharedHistoryField(props: {
  setting: DesktopSettingsValue<boolean>;
  status?: DesktopCodexAuthOverlayProfileStatus[];
  disabled?: boolean;
  onChange: (enabled: boolean) => Promise<unknown>;
}) {
  const enabled = props.setting.value;
  const status = props.status ?? [];
  return (
    <ToggleField
      checked={enabled}
      disabled={props.disabled}
      label="Shared history across accounts"
      source={sourceBadge(props.setting)}
      sub={(
        <>
          Each auth profile keeps its own sign-in (<code>auth.json</code>, <code>models_cache.json</code>).
          Its <code>sessions</code>, <code>archived_sessions</code>, <code>sqlite</code>, and <code>skills</code> folders
          link to the default Codex home, so threads from every account stay in one history.
        </>
      )}
      help={enabled
        ? status.length ? undefined : "No other auth profiles yet. A new one links when Codex first starts with it."
        : "Off. Each auth profile keeps its own history. Turning it off removes only the links PwrAgent made; history is never moved or deleted."}
      actions={enabled && status.length ? (
        <div aria-label="Shared history by auth profile" className="settings-paths" role="group">
          {status.map((profile) => (
            <SettingsPathRow
              key={profile.codexHome}
              chips={sharedHistoryChips(profile)}
              path={sharedHistorySummary(profile)}
              pathIsDetail
              selected={false}
              title={profile.displayName || profile.profile}
            />
          ))}
        </div>
      ) : undefined}
      onChange={props.onChange}
    />
  );
}

const KEPT_REASON: Record<string, string> = {
  "kept-directory": "holds this account's own history",
  "kept-file": "is a file",
  "kept-link": "links somewhere else",
};

/** One line per profile; names only folders, never their contents. */
export function sharedHistorySummary(profile: DesktopCodexAuthOverlayProfileStatus): string {
  if (profile.error) return profile.error;
  const linked = profile.entries.filter((entry) => entry.state === "linked").length;
  const kept = profile.entries.filter((entry) => entry.state.startsWith("kept-"));
  const missing = profile.entries.filter((entry) => entry.state === "missing").length;
  const parts: string[] = [];
  if (linked) parts.push(`${linked} ${linked === 1 ? "folder" : "folders"} linked`);
  for (const entry of kept) parts.push(`${entry.name}/ kept: it ${KEPT_REASON[entry.state]}`);
  if (missing) parts.push(`${missing === profile.entries.length ? "Links" : "The rest link"} when Codex next starts with this profile`);
  return parts.join(" · ");
}

function sharedHistoryChips(profile: DesktopCodexAuthOverlayProfileStatus): SettingsPathRowChip[] {
  if (profile.error) return [{ key: "error", label: "Not linked", tone: "err" }];
  const kept = profile.entries.filter((entry) => entry.state.startsWith("kept-")).length;
  if (kept) return [{ key: "kept", label: kept === 1 ? "Kept 1 folder" : `Kept ${kept} folders`, tone: "warn" }];
  if (profile.entries.length && profile.entries.every((entry) => entry.state === "linked")) {
    return [{ key: "linked", label: "Linked", tone: "ok" }];
  }
  return [{ key: "pending", label: "Not linked yet", tone: "muted" }];
}
