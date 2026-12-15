import type {
  DesktopCodexAuthOverlayProfileStatus,
  DesktopCodexConfigProfileSnapshot,
  DesktopSettingsValue,
} from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import { SettingsField, ToggleField, useSettingsFieldPending } from "./SettingsLayout";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { optionalStringSourceBadge, sourceBadge } from "./settings-fields";

const NONE = "";

/**
 * Codex's own `--profile`: a `<name>.config.toml` layered over the Codex
 * home's `config.toml`. Kept apart from the auth profile, which picks the
 * Codex home folder.
 */
export function CodexConfigProfileField(props: {
  setting: DesktopSettingsValue<string>;
  profiles?: DesktopCodexConfigProfileSnapshot;
  disabled?: boolean;
  onSave: (profile: string) => Promise<unknown>;
}) {
  const { pending, track } = useSettingsFieldPending();
  const current = props.setting.value.trim();
  const available = props.profiles?.available ?? [];
  const options: SelectOption[] = [
    { value: NONE, label: "None", description: "Use config.toml as it is" },
    ...available.map((name) => ({ value: name, label: name, description: `${name}.config.toml` })),
    ...(current && !available.includes(current)
      ? [{ value: current, label: current, description: `${current}.config.toml is not in this Codex home` }]
      : []),
  ];
  const supported = props.profiles?.appServerSupportsProfile;
  const version = props.profiles?.codexVersion;
  return (
    <SettingsField
      layout="trailing"
      label="Config profile"
      sub={(
        <>
          Codex layers <code>&lt;name&gt;.config.toml</code> from the active Codex home over
          its <code>config.toml</code>, as <code>codex --profile</code> does. Use it for a gateway
          provider or model defaults. The auth profile above picks the home.
        </>
      )}
      source={optionalStringSourceBadge(props.setting)}
      pending={pending}
      control={(
        <Select
          aria-label="Codex config profile"
          className="settings-input"
          disabled={props.disabled}
          options={options}
          value={current}
          onChange={(value) => {
            if (value !== current) track(props.onSave(value));
          }}
        />
      )}
      help={current && supported === false ? (
        <span className="codex-config-profile__status">
          <span className="settings-pathrow__chip settings-pathrow__chip--warn">Not applied</span>
          <span>
            Codex{version ? ` ${version}` : ""} does not accept <code>--profile</code> for its app
            server. PwrAgent keeps this choice and passes it once the selected Codex lists the flag.
          </span>
        </span>
      ) : current && supported === true ? (
        <>Codex starts with <code>--profile {current}</code>.</>
      ) : undefined}
    />
  );
}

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
