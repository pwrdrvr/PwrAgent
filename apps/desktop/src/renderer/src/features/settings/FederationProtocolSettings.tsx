import type {
  DesktopFederationProtocolMode,
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { SettingsSection, ToggleField } from "./SettingsLayout";
import { sourceBadge } from "./settings-fields";

/**
 * Whether a protocol mode counts as on for the switch. `auto` and
 * `experimental_v3` both upgrade peers to PWF3; `legacy` and `force_legacy`
 * keep every peer on the legacy protocol.
 */
export function isFederationProtocolV3Enabled(mode: DesktopFederationProtocolMode): boolean {
  return mode === "auto" || mode === "experimental_v3";
}

/** The mode each switch position writes. */
export function federationProtocolModeFor(enabled: boolean): DesktopFederationProtocolMode {
  return enabled ? "auto" : "legacy";
}

/** Names a hand-set mode the switch alone would not explain. */
function configuredModeNote(mode: DesktopFederationProtocolMode): string | undefined {
  if (mode === "experimental_v3") {
    return "config.toml sets protocol_mode = \"experimental_v3\". Turning this off restores the legacy protocol.";
  }
  if (mode === "force_legacy") {
    return "config.toml sets protocol_mode = \"force_legacy\", which keeps every peer on the legacy protocol. Turning this on replaces it.";
  }
  return undefined;
}

export function FederationProtocolSettings(props: {
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
}) {
  const protocolMode = props.snapshot.federation.protocolMode;
  const enabled = isFederationProtocolV3Enabled(protocolMode.value);

  return (
    <SettingsSection
      eyebrow="Experimental"
      title="Federation protocol v3"
      description="Upgrade connections to paired peers that support Federation Protocol v3 (PWF3). Peers that do not support it stay on the legacy protocol. Off by default."
      chip={enabled ? "On" : "Off"}
      chipKind={enabled ? "ok" : "default"}
    >
      <div className="settings-fields">
        <ToggleField
          checked={enabled}
          disabled={props.saving}
          label="Use Federation protocol v3"
          sub={configuredModeNote(protocolMode.value)}
          help="Changing this restarts Federation connections."
          source={sourceBadge(protocolMode)}
          searchKeywords={["PWF3", "protocol_mode", "federation protocol"]}
          onChange={async (value) => {
            await props.onWriteConfig({ federation: { protocolMode: federationProtocolModeFor(value) } });
          }}
        />
      </div>
    </SettingsSection>
  );
}
